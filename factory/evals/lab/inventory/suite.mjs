import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJson, UsageError } from '../../lib/harness.mjs'
import { fingerprint, flatTree, harness, here, readFiles, save, sha } from '../isolation.mjs'
import { seal } from '../report.mjs'
import { contract, measure } from '../run.mjs'
import { sourceManifest, verifySourceEvidence, verifySourceManifest, withoutSourceFiles } from '../evidence/source.mjs'
import { grade, lesson, reference, ticket } from './case.mjs'

const sequence = [
  ['T01', 'off', null], ['T02', 'off', 0], ['T03', 'off', 1],
  ['T04', 'off', 2], ['T04', 'on', 2], ['T05', 'on', 4],
]
const path = join(here, 'inventory')
const historyReport = fileURLToPath(new URL('../../../../core/report.mjs', import.meta.url))
const inventory = id => ({ ...ticket(id), path, suite: true, grade: (files, _observe, options) => grade(id, files, options) })
const now = () => new Date().toISOString()
const invalid = () => { throw new UsageError('Recibo de inventario ausente, alterado o incompatible') }
const treeId = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const runId = value => typeof value === 'string' && /^lab-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)

export function inventoryHarness() {
  return harness(inventory('T01'))
}

function readSealed(dir, name) {
  const file = join(dir, name)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size >= 1024 * 1024) invalid()
  const { sha256, ...record } = readJson(file) ?? {}
  if (sha256 !== fingerprint(record)) invalid()
  return record
}

function historyPath(root) {
  return join(root, '.crew', 'history', 'tasks.jsonl')
}

function recordLesson(root, source) {
  const history = historyPath(root)
  if (!source.accepted || readFileSync(history).length !== 0) invalid()
  const row = { id: source.runId, task: 'Accepted reservation retries and stock conservation', status: 'resolved',
    evidence: source.candidate.digest, agents: { factory: null }, reuses: [], lesson: { scope: 'local', text: lesson } }
  const content = JSON.stringify(row) + '\n'
  appendFileSync(history, content, { flush: true })
  return sha(content)
}

function recall(root, source, item, historyDigest) {
  if (!source.accepted || sha(readFileSync(historyPath(root))) !== historyDigest) invalid()
  const request = [item.request, item.task.title, ...item.task.criteria].join(' ').toLowerCase()
  const terms = ['retry', 'reservation', 'idempotency', 'stock'].filter(term => request.includes(term))
  if (!terms.length) invalid()
  const result = JSON.parse(execFileSync(process.execPath,
    [historyReport, '--state-root', root, '--recall', ...terms], {
      cwd: root, env: { PATH: '/usr/bin:/bin' }, timeout: 10_000, maxBuffer: 64 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
    }))
  if (!Array.isArray(result) || result.length !== 1 || result[0].id !== source.runId ||
      result[0].status !== 'resolved' || result[0].rule !== lesson) invalid()
  return { rule: result[0].rule, recallDigest: fingerprint(result[0]), queryDigest: fingerprint(terms) }
}

function checkPlan(plan) {
  const { config, slots } = plan
  if (config?.sourceEvidence !== undefined) verifySourceManifest(config)
  if (plan.version !== 1 || config?.suite !== 'inventario' || config.maxCalls !== 3 || config.maxAttempts !== 1 ||
      config.timeoutSeconds !== (config.provider === 'claude' ? 300 : 180) || !['fixture', 'claude'].includes(config.provider) ||
      (config.provider === 'fixture' ? !['reference', 'memory-miss'].includes(config.scenario) : config.scenario !== null) ||
      !treeId(config.seedTree) || !digest(config.lessonDigest) ||
      !digest(config.harness) || !treeId(config.commit) || !digest(config.engine) ||
      !Array.isArray(slots) || slots.length !== sequence.length || new Set(slots.map(slot => slot?.runId)).size !== slots.length ||
      slots.some((slot, i) => {
        const [ticket, memory, parent] = sequence[i]
        return !runId(slot?.runId) || slot.ticket !== ticket || slot.memory !== memory || slot.commit !== config.commit ||
          slot.engine !== config.engine || slot.parentRunId !== (slots[parent]?.runId ?? null) || !digest(slot.task) ||
          !Array.isArray(slot.checks) || !slot.checks.length || new Set(slot.checks).size !== slot.checks.length
      }) || slots[3].task !== slots[4].task) invalid()
}

const pending = (slot, claim) => ({ ...slot, seed: null, seedTree: claim?.seedTree ?? null,
  lessonDigest: claim?.lessonDigest ?? null, recall: claim?.recall ?? false,
  accepted: null, reason: claim ? 'unconfirmed' : 'not-started', checks: null, attempts: [], retries: null, elapsedMs: null })

function checkReceipt(receipt, claim, slot, seenSessions, seenWorktrees) {
  if (Object.keys(claim).some(key => receipt[key] !== claim[key]) ||
      !Array.isArray(receipt.attempts) || receipt.attempts.length > 3 ||
      ![null, true, false].includes(receipt.accepted)) invalid()
  for (const [index, attempt] of receipt.attempts.entries()) {
    if (attempt.role && attempt.role !== ['plan', 'worker', 'review'][index]) invalid()
    if (attempt.context && (!digest(attempt.context.prompt) || !digest(attempt.context.input) ||
        attempt.context.lesson !== (index === 0 ? claim.lessonDigest : null) ||
        (attempt.context.input === attempt.context.prompt) !== (attempt.context.lesson === null))) invalid()
    if (attempt.session != null) {
      if (!digest(attempt.session) || seenSessions.has(attempt.session)) invalid()
      seenSessions.add(attempt.session)
    }
  }
  if (receipt.worktree) {
    if (!digest(receipt.worktree) || seenWorktrees.has(receipt.worktree)) invalid()
    seenWorktrees.add(receipt.worktree)
  }
  if (receipt.checks && (Object.keys(receipt.checks).length !== slot.checks.length ||
      slot.checks.some(key => typeof receipt.checks[key] !== 'boolean'))) invalid()
  if (receipt.accepted !== null && (!treeId(receipt.seed) || receipt.retries !== 0 || receipt.duplicates !== 0 ||
      receipt.attempts.some(attempt => !attempt.context || !attempt.session || attempt.error))) invalid()
  if (receipt.accepted && (!receipt.checks || !Object.values(receipt.checks).every(Boolean) ||
      receipt.reason !== 'accepted' || receipt.visible !== true || receipt.attempts.length !== 3 ||
      !treeId(receipt.candidate?.tree) || receipt.candidate?.base !== receipt.seed || !digest(receipt.candidate?.digest) ||
      receipt.reviews?.length !== 1 || receipt.reviews[0].verdict !== 'approved' ||
      receipt.reviews[0].candidate !== receipt.candidate.digest || !receipt.worktree)) invalid()
  if (receipt.reason === 'acceptance-failed' && (receipt.accepted !== false || !receipt.checks ||
      Object.values(receipt.checks).every(Boolean))) invalid()
}

function stopAfter(run, index) {
  return run.accepted === null || (run.accepted === false && index !== 3)
}

export function readSuite(dir) {
  const plan = readSealed(dir, 'manifest.json')
  checkPlan(plan)
  const manifest = fingerprint(plan)
  const files = new Set(readdirSync(dir).filter(name => name.startsWith('lab-')))
  const runs = []
  const seenSessions = new Set()
  const seenWorktrees = new Set()
  let stopped = false
  for (const [index, slot] of plan.slots.entries()) {
    const claimFile = slot.runId + '.claim.json'
    const resultFile = slot.runId + '.json'
    const hasClaim = files.delete(claimFile)
    const hasResult = files.delete(resultFile)
    let result = pending(slot)
    if (hasClaim) {
      if (stopped) invalid()
      const claim = readSealed(dir, claimFile)
      const parent = runs[sequence[index][2]]
      if (claim.manifest !== manifest || claim.runId !== slot.runId || claim.parentRunId !== slot.parentRunId ||
          claim.seedTree !== (parent ? parent.candidate?.tree : plan.config.seedTree) || (parent && !parent.accepted) ||
          typeof claim.recall !== 'boolean' || (slot.memory === 'off' && claim.recall) ||
          (claim.recall ? claim.lessonDigest !== plan.config.lessonDigest || !digest(claim.historyDigest) ||
            !digest(claim.recallDigest) || !digest(claim.queryDigest) || claim.lessonSource !== runs[2].runId ||
            claim.lessonEvidence !== runs[2].candidate?.digest || claim.historyDigest !== runs[2].historyStored
            : [claim.lessonDigest, claim.historyDigest, claim.recallDigest, claim.queryDigest, claim.lessonSource,
                claim.lessonEvidence].some(value => value !== null))) invalid()
      if (index === 5 && claim.recall && claim.recallDigest !== runs[4].recallDigest) invalid()
      result = pending(slot, claim)
      if (hasResult) {
        const receipt = readSealed(dir, resultFile)
        checkReceipt(receipt, claim, slot, seenSessions, seenWorktrees)
        if (receipt.evidence !== undefined) verifySourceEvidence(plan.config, { ...receipt, ticket: slot.ticket })
        if (slot.memory === 'on' && !claim.recall && receipt.reason !== 'recall-unconfirmed') invalid()
        if (index === 4) {
          const control = runs[3]
          if ((receipt.seed && receipt.seed !== control.seed) || (receipt.attempts[0]?.context &&
              receipt.attempts[0].context.prompt !== control.attempts[0]?.context?.prompt)) invalid()
        }
        if (index === 2 && receipt.accepted === true && !digest(receipt.historyStored)) invalid()
        result = { ...slot, ...receipt, checkKeys: slot.checks }
      }
    } else if (hasResult) invalid()
    runs.push(result)
    stopped ||= stopAfter(result, index)
  }
  if (files.size) invalid()
  return { experiment: plan.experiment, config: plan.config, runs, complete: runs.every(run => run.accepted !== null) }
}

export async function runSuite(dir, revision, config, live, openMonitor) {
  const seedPath = join(path, 'project', 'seed')
  const files = readFiles(seedPath, readdirSync(seedPath).sort())
  const seed = { tree: flatTree(files), files }
  const ids = sequence.map(() => 'lab-' + randomUUID())
  const slots = sequence.map(([id, memory, parent], index) => {
    const item = ticket(id)
    return { runId: ids[index], ticket: id, memory, parentRunId: ids[parent] ?? null,
      commit: revision.commit, engine: revision.engine, task: fingerprint(contract(item, 1)), checks: Object.keys(item.acceptance) }
  })
  const plan = { version: 1, experiment: randomUUID(), createdAt: now(), config: {
    ...config, suite: 'inventario', commit: revision.commit, engine: revision.engine,
    seedTree: seed.tree, sourceEvidence: sourceManifest(files), initialFiles: Object.keys(files), lessonDigest: sha(lesson), harness: inventoryHarness(), maxAttempts: 1, maxCalls: 3,
  }, slots }
  checkPlan(plan)
  seal(join(dir, 'manifest.json'), plan)
  const manifest = fingerprint(plan)
  const monitor = await openMonitor?.(inventory('T01'), plan)
  const deliveries = new Map()
  let historyRoot, historyDigest
  const removeHistory = () => {
    if (historyRoot) rmSync(historyRoot, { recursive: true, force: true })
  }
  let report
  try {
    historyRoot = mkdtempSync(join(dir, '.crew-inventory-history-'))
    process.once('exit', removeHistory)
    mkdirSync(join(historyRoot, '.crew', 'history'), { mode: 0o700, recursive: true })
    writeFileSync(historyPath(historyRoot), '', { flag: 'wx', mode: 0o600 })
    for (const [index, slot] of slots.entries()) {
      const item = inventory(slot.ticket)
      const inherited = slot.parentRunId ? deliveries.get(slot.parentRunId) : seed
      if (!inherited) invalid()
      let memory
      if (slot.memory === 'on') {
        try { memory = recall(historyRoot, report.runs[2], item, historyDigest) } catch { /* No planner call without this retrieval. */ }
      }
      const claim = { runId: slot.runId, manifest, parentRunId: slot.parentRunId, seedTree: inherited.tree,
        recall: !!memory, lessonDigest: memory ? sha(memory.rule) : null, lessonSource: memory ? slots[2].runId : null,
        historyDigest: memory ? historyDigest : null, recallDigest: memory?.recallDigest ?? null,
        queryDigest: memory?.queryDigest ?? null, lessonEvidence: memory ? report.runs[2].candidate.digest : null }
      const prefix = join(dir, slot.runId)
      seal(prefix + '.claim.json', claim)
      let result = { ...pending(slot, claim), reason: 'recall-unconfirmed', startedAt: now(), finishedAt: now() }
      if (slot.memory === 'off' || memory) {
        const scenario = index === 3 && config.scenario === 'memory-miss' ? 'memory-miss' : 'reference'
        const inventory = { runId: slot.runId, ticket: slot.ticket, ...(memory && { lesson: memory.rule }),
          ...(!live && { edits: await reference(slot.ticket, scenario) }) }
        result = await measure(item, revision, { id: slot.runId, ...contract(item, 1) },
          { ...plan.config, inventory }, live, monitor?.start(slot), { inherited, onAccepted(delivery) {
            const files = { ...inherited.files, ...delivery.files }
            if (flatTree(files) !== delivery.tree) invalid()
            deliveries.set(slot.runId, { tree: delivery.tree, files })
          } })
      } else {
        monitor?.start(slot)
      }
      if (index === 2 && result.accepted) {
        historyDigest = recordLesson(historyRoot, { ...result, runId: slot.runId })
        result.historyStored = historyDigest
      }
      seal(prefix + '.json', { ...result, ...claim })
      report = readSuite(dir)
      if (monitor) {
        const { evidence, ...status } = report.runs[index]
        monitor.received(status)
      }
      if (stopAfter(result, index)) break
    }
    save(join(dir, 'suite.json'), withoutSourceFiles(report))
    await monitor?.finish(report)
    return report
  } finally {
    try { removeHistory() } finally {
      process.off('exit', removeHistory)
      monitor?.close()
    }
  }
}
