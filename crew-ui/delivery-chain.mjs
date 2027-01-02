// A single, attended operator turn may queue several independent deliveries.
// The chain owns no scheduler or approvals. Dagu owns the currently running task.
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { git } from '../factory/src/github.js'
import { checkStart, flowSpec, flowTaskKeys, promptMaxBytes, startFlow, templateVersion } from './flows.mjs'
import { area, identityPattern, uuidPattern, withMutex, writeJson } from './operator.mjs'
import { processIdentity, sameProcess } from './processes.mjs'
import { redact } from './redact.mjs'
import { checkDeliveryFlow, validIntegration } from './operator-delivery.mjs'
import { maxWaitSeconds, waitForFlow } from './session-wait.mjs'

const sha = value => createHash('sha256').update(value).digest('hex')
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const oid = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
const id = value => typeof value === 'string' && uuidPattern.test(value)
const name = value => typeof value === 'string' && identityPattern.test(value)
const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
const now = () => new Date().toISOString()
const keyOf = (sessionId, flow, tasks) => sha(JSON.stringify([sessionId, flow, tasks.map(({ task, prompt }) => [task, prompt])]))
const only = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => fields.includes(key))
const requireValid = ok => { if (!ok) throw Error('Invalid or changed Factory delivery chain') }
const approved = row => row.review === 'approved' && Number.isSafeInteger(row.checksPassed) && row.checksPassed > 0
class Denied extends Error {}

function validPlan(flow, tasks) {
  return name(flow) && Array.isArray(tasks) && tasks.length >= 2 && tasks.length <= 14 &&
    tasks.every(row => name(row?.task) && typeof row.prompt === 'string' && row.prompt.trim() &&
      Buffer.byteLength(row.prompt) <= promptMaxBytes) &&
    new Set(tasks.map(row => row.task.toLowerCase())).size === tasks.length
}

function validateRecord(chain, sessionId, chainId) {
  requireValid(chain?.version === 1 && chain.sessionId === sessionId && chain.chainId === chainId &&
    validPlan(chain.flow, chain.tasks) && chainId === keyOf(sessionId, chain.flow, chain.tasks) &&
    hex(chain.templateVersion) && oid(chain.seed) && typeof chain.branch === 'string' && chain.branch.startsWith('refs/heads/') &&
    date(chain.createdAt) && date(chain.updatedAt) && chain.createdAt <= chain.updatedAt)
  requireValid(chain.integration === undefined ? chain.integrationVersion === undefined :
    validIntegration(chain.integration) && hex(chain.integrationVersion))
  let pending = false
  const started = new Set()
  for (const row of chain.tasks) {
    requireValid(['queued', 'running', 'committed', 'blocked'].includes(row.status) && (!pending || row.status === 'queued'))
    if (row.runId !== undefined) {
      requireValid(id(row.runId) && date(row.startedAt) && row.startedAt >= chain.createdAt &&
        row.startedAt <= chain.updatedAt && !started.has(row.runId) && row.status !== 'queued')
      started.add(row.runId)
    } else requireValid(row.status === 'queued' || row.status === 'blocked')
    if (row.status === 'committed') requireValid(oid(row.commit) && oid(row.tree) && approved(row) && date(row.committedAt) &&
      row.committedAt >= row.startedAt && row.committedAt <= chain.updatedAt && row.committing === undefined)
    else {
      requireValid(row.committing === undefined || !chain.integration && row.committing === true && row.runId)
      pending = true
    }
  }
  requireValid(chain.status === (pending ? chain.tasks.some(row => row.status === 'blocked') ? 'blocked' : 'waiting' : 'completed'))
}

// Never serialize the private instructions, policy, paths or a provider error to MCP.
function summary({ chainId, status, tasks }) {
  return { chainId, status, tasks: tasks.map(({ task, status, runId, commit, tree, review, checksPassed }) =>
    ({ task, status, ...(runId && { runId }), ...(status === 'committed' && { commit, tree, review, checksPassed }) })) }
}

async function privateRecord(path, limit = 256 * 1024, since = 0) {
  let file
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await file.stat()
    requireValid(info.isFile() && info.nlink === 1 && info.uid === process.getuid() && !(info.mode & 0o077) && info.size <= limit)
    if (info.mtimeMs < since) return undefined
    const bytes = await file.readFile()
    requireValid(bytes.length === info.size)
    return JSON.parse(bytes.toString('utf8'))
  } catch (error) {
    if (!file && error.code === 'ENOENT') return undefined
    throw Error('Invalid private delivery record')
  } finally { await file?.close() }
}

const displayKey = key => !id(key.toLowerCase()) && !oid(key.toLowerCase()) && redact(key) === key

// jobs.json can contain many retained conversations. Cache only the active
// identities until its next atomic replacement or metadata change.
let lastTurns
async function directTurns(state, workspace) {
  const path = join(area(state), 'jobs.json')
  const info = await lstat(path, { bigint: true })
  const version = [workspace, info.dev, info.ino, info.ctimeNs, info.size].join('\0')
  if (lastTurns?.version === version) return lastTurns.active
  const data = await privateRecord(path, 32 * 1024 * 1024)
  requireValid(data?.workspace === workspace && Array.isArray(data.jobs) && Array.isArray(data.sessions))
  const active = new Map()
  for (const job of data.jobs) {
    if (job?.status !== 'running' || job.scope !== 'global' || job.spawned !== true || job.cancelling ||
        job.scheduled || job.delegated || job.autopilot || job.actionId || job.appliesAction || job.task || job.etendo) continue
    const { sessionId, pid, started, startedAt } = job
    requireValid(id(job.id) && id(job.thread) && id(sessionId) && data.sessions.includes(sessionId) && !active.has(sessionId))
    active.set(sessionId, { sessionId, pid, started, startedAt })
  }
  lastTurns = { version, active }
  return active
}

// Only the unreserved tail belongs in the queue. Active tasks are already
// represented by their flows. No Git reads, mutexes or scheduler calls on a poll.
export async function deliveryQueue(state) {
  const directory = join(state, 'delivery-chains')
  try {
    const folder = await lstat(directory)
    if (!folder.isDirectory() || folder.uid !== process.getuid() || folder.mode & 0o077) return []
    const workspace = await realpath(dirname(state))
    if (await realpath(area(state)) !== join(workspace, '.crew', 'operator-chat')) return []
    const active = await directTurns(state, workspace)
    if (!active.size) return []
    // Global sessions are unique per turn. Skip historical contents and probe
    // only the processes that have at least one live queue item.
    const since = Math.min(...Array.from(active.values(), job => job.startedAt ?? 0))
    const visible = new Map()
    const rows = []
    for (const file of await readdir(directory)) {
      if (!/^[a-f0-9]{64}\.json$/.test(file)) continue
      try {
        const chain = await privateRecord(join(directory, file), undefined, since)
        const job = active.get(chain?.sessionId)
        if (!job || chain.status === 'completed') continue
        validateRecord(chain, job.sessionId, file.slice(0, -5))
        if (!displayKey(chain.flow) || !chain.tasks.every(row => displayKey(row.task))) continue
        if (!chain.tasks.some(row => row.status === 'queued')) continue
        if (!visible.has(job)) visible.set(job, sameProcess(job, await processIdentity(job.pid)))
        if (!visible.get(job)) continue
        for (const [index, row] of chain.tasks.entries()) if (row.status === 'queued') {
          rows.push({ task: row.task, flow: chain.flow, after: chain.tasks[index - 1]?.task ?? null, blocked: chain.status === 'blocked' })
        }
      } catch { /* An unreadable or invalid record is not work to display. */ }
    }
    return rows
  } catch { return [] }
}

function repository(workspace) {
  requireValid(!['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR', 'GIT_NAMESPACE']
    .some(key => process.env[key]))
  const read = (...args) => git(workspace, ['-c', 'core.fsmonitor=false', ...args], {
    timeout: 5000, env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' },
  })
  requireValid(read('rev-parse', '--show-toplevel') === workspace)
  const branch = () => read('symbolic-ref', '-q', 'HEAD')
  const head = () => read('rev-parse', '--verify', 'HEAD^{commit}')
  const receipts = join(read('rev-parse', '--path-format=absolute', '--git-common-dir'), 'crew-commit-receipts')
  function check(chain, base, clean = false) {
    requireValid(branch() === chain.branch && head() === base)
    if (clean) requireValid(!read('status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none'))
  }
  async function receipt(row, base) {
    const dir = await lstat(receipts).catch(error => { if (error.code !== 'ENOENT') throw error })
    if (!dir) return null
    requireValid(dir.isDirectory() && dir.uid === process.getuid() && !(dir.mode & 0o022))
    const file = join(receipts, sha(row.task + '\0' + row.runId) + '.json')
    const saved = await privateRecord(file)
    if (!saved) return null
    const { commit, tree, verification, completedAt } = saved
    requireValid(saved.version === 1 && saved.task === row.task && saved.runId === row.runId &&
      oid(commit) && oid(tree) && verification && approved(verification) && date(completedAt))
    const headers = read('cat-file', 'commit', commit).split('\n\n', 1)[0].split('\n')
    const parents = headers.filter(line => line.startsWith('parent '))
    requireValid(headers[0] === 'tree ' + tree && parents.length === 1 && parents[0] === 'parent ' + base)
    return { commit, tree, review: verification.review, checksPassed: verification.checksPassed, committedAt: completedAt }
  }
  return { head, branch, check, receipt }
}

async function pinnedVersion(state, flow) {
  const spec = await flowSpec(state, flow)
  const integration = await checkDeliveryFlow(state, spec)
  return { templateVersion: templateVersion(spec.steps, spec.after, spec.plan), ...integration }
}

async function unchanged(state, chain) {
  const current = await pinnedVersion(state, chain.flow)
  requireValid(current.templateVersion === chain.templateVersion &&
    current.integrationVersion === chain.integrationVersion && isDeepStrictEqual(current.integration, chain.integration))
}

// While a flow is integrating its commit, another chain cannot build on
// that commit before the last configured step has been accepted by Dagu.
async function requireNoIntegrationInProgress(state) {
  const directory = join(state, 'delivery-chains')
  for (const file of await readdir(directory)) {
    if (!/^[a-f0-9]{64}\.json$/.test(file)) continue
    const other = await privateRecord(join(directory, file))
    if (other?.integration && other.status !== 'completed') {
      validateRecord(other, other.sessionId, file.slice(0, -5))
      requireValid(!other.tasks.some(row => row.runId && row.status !== 'committed'))
    }
  }
}

// Keep keys distinct even where two differently cased flow filenames alias.
async function requireUnreserved(state, tasks) {
  const reserved = new Set([...await flowTaskKeys(state)].map(([key]) => key.toLowerCase()))
  requireValid(tasks.every(({ task, runId }) => runId || !reserved.has(task.toLowerCase())))
}

async function prepare({ workspace, state, sessionId }, args, chainId, repo) {
  const { flow } = args
  const version = await pinnedVersion(state, flow)
  if (version.integration) await requireNoIntegrationInProgress(state)
  await requireUnreserved(state, args.tasks)
  for (const { task, prompt } of args.tasks) {
    await checkStart({ workspace, state, flow, task, prompt, expectedVersion: version.templateVersion })
  }
  const createdAt = now()
  const chain = { version: 1, chainId, sessionId, flow, ...version, branch: repo.branch(), seed: repo.head(),
    createdAt, updatedAt: createdAt, status: 'waiting', tasks: args.tasks.map(({ task, prompt }) => ({ task, prompt, status: 'queued' })) }
  repo.check(chain, chain.seed, true)
  return chain
}

const native = {
  startFlow,
  waitForFlow,
  commitFactoryFlow: async args => (await import('./factory-commit.mjs')).commitFactoryFlow(args),
}

async function run(options, operations, path, chainId, deadline, permit) {
  const { workspace, state, sessionId, args, signal } = options
  const repo = repository(workspace)
  const expired = () => signal?.aborted || performance.now() >= deadline
  let chain = await privateRecord(path)
  const persist = async () => {
    await permit()
    chain.updatedAt = now()
    validateRecord(chain, sessionId, chainId)
    await writeJson(path, chain)
  }
  if (chain === undefined) {
    requireValid(!args.chainId)
    chain = await prepare(options, args, chainId, repo)
    await persist()
  } else validateRecord(chain, sessionId, chainId)

  const { flow, templateVersion: expectedVersion } = chain
  let base = chain.seed
  for (const row of chain.tasks) {
    const { task, prompt } = row
    if (row.status === 'committed') {
      const proof = await repo.receipt(row, base)
      requireValid(proof && Object.entries(proof).every(([key, value]) => row[key] === value))
      base = row.commit
      continue
    }
    if (expired()) break
    const guard = async (pinned, expectedHead = base) => {
      if (pinned) {
        // Recheck once inside startFlow's reservation lock.
        await requireUnreserved(state, chain.tasks)
        await checkDeliveryFlow(state, pinned, pinned.localStages ?? {})
        requireValid(templateVersion(pinned.steps, pinned.after, pinned.plan) === expectedVersion)
      }
      await unchanged(state, chain)
      await permit()
      requireValid(!expired())
      repo.check(chain, expectedHead, !row.runId)
      return true
    }
    let timeout
    try {
      if (!row.runId) {
        await guard()
        const launched = await operations.startFlow({ workspace, state, flow, task, prompt, expectedVersion, guard, alone: true,
          async onReserve(runId) {
            await guard()
            requireValid(id(runId))
            Object.assign(row, { runId, status: 'running', startedAt: now() })
            chain.status = 'waiting'
            await persist()
          },
        })
        requireValid(row.runId && launched.task === task && launched.runId === row.runId && launched.flow === flow)
      }
      if (expired()) break
      // A native integration step may already have committed while this
      // caller was away. Only its exact receipt justifies a different HEAD.
      const staged = chain.integration && await repo.receipt(row, base)
      const resumeHead = row.committing ? repo.head() : (staged?.commit ?? base)
      await guard(undefined, resumeHead)
      const { runId } = row
      const remaining = Math.max(1, Math.ceil(deadline - performance.now()))
      timeout = AbortSignal.timeout(remaining)
      const result = await operations.waitForFlow(state, { task, runId, timeout_s: Math.ceil(remaining / 1000) },
        signal ? AbortSignal.any([signal, timeout]) : timeout)
      await permit()
      requireValid(result?.task === task && result.runId === runId && result.flow === flow)
      if (result.timedOut || expired()) {
        row.status = 'running'
        chain.status = 'waiting'
        await persist()
        break
      }
      requireValid(result.status === 'completed')
      // After a crash between updating the ref and checkpointing the chain,
      // reuse the verified receipt. The commit helper can recover a lost receipt.
      let proof = (row.committing || chain.integration) && await repo.receipt(row, base)
      if (chain.integration) {
        requireValid(proof && result.step === chain.integration.length + 1 && result.stage === chain.integration.at(-1) &&
          result.dagu?.runId === runId && result.dagu.status === 'succeeded' && result.dagu.stepId === null && !result.dagu.pending)
        await guard(undefined, proof.commit)
      } else if (!proof) {
        if (!row.committing) {
          await guard()
          row.committing = true
          await persist()
        }
        await guard(undefined, resumeHead)
        // First authorization also permits the helper to recognize a previously
        // delivered commit without a receipt. A ref update always needs the original base.
        let first = true
        const outcome = await operations.commitFactoryFlow({ workspace, state, task, runId, authorize: async () => {
          const head = first ? resumeHead : base
          first = false
          return guard(undefined, head)
        } })
        proof = await repo.receipt(row, base)
        requireValid(proof && outcome.commit === proof.commit && outcome.tree === proof.tree)
      }
      repo.check(chain, proof.commit, true)
      delete row.committing
      Object.assign(row, proof, { status: 'committed' })
      base = proof.commit
      chain.status = row === chain.tasks.at(-1) ? 'completed' : 'waiting'
      await persist()
    } catch (error) {
      if (error instanceof Denied) throw error
      if (expired() || timeout?.aborted) {
        if (row.status === 'blocked' && row.runId) {
          row.status = 'running'
          chain.status = 'waiting'
          await persist()
        }
        break
      }
      row.status = 'blocked'
      chain.status = 'blocked'
      await persist()
      break
    }
  }
  if (chain.status === 'completed') repo.check(chain, base, true)
  return summary(chain)
}

export async function runDeliveryChain(options, operations = native) {
  const { workspace, state, sessionId, authorize, args } = options
  const permit = async () => {
    try { if (await authorize() === true) return } catch { /* Authority lookup failures are denials. Never expose their details. */ }
    throw new Denied('Factory delivery is no longer authorized')
  }
  await permit()
  const seconds = args?.timeout_s === undefined ? 500 : args.timeout_s
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > maxWaitSeconds)
    throw Error('timeout_s must be a whole number from 1 to ' + maxWaitSeconds)
  requireValid(id(sessionId))
  if (!(only(args, ['chainId', 'timeout_s']) && hex(args.chainId) ||
      only(args, ['flow', 'tasks', 'timeout_s']) && validPlan(args.flow, args.tasks) && args.tasks.every(row => only(row, ['task', 'prompt']))))
    throw Error('Use the original chainId, or one flow and 2–14 distinct task keys with nonempty prompts of at most ' + promptMaxBytes + ' UTF-8 bytes.')
  const chainId = args.chainId ?? keyOf(sessionId, args.flow, args.tasks)
  const deadline = performance.now() + seconds * 1000
  const directory = join(state, 'delivery-chains')
  const path = join(directory, chainId + '.json')
  try {
    requireValid(await realpath(workspace) === workspace && await realpath(state) === join(workspace, '.crew'))
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const info = await lstat(directory)
    requireValid(info.isDirectory() && info.uid === process.getuid() && !(info.mode & 0o077))
    const result = await withMutex(state, 'delivery-chain', () => run(options, operations, path, chainId, deadline, permit))
      .catch(async error => {
        if (error?.status !== 503) throw error
        const active = await privateRecord(path)
        validateRecord(active, sessionId, chainId)
        return summary(active)
      })
    await permit()
    return result
  } catch (error) {
    if (error instanceof Denied) throw error
    throw Error('Could not verify the Factory delivery chain. Check the template, task keys, Git state and original operator session.')
  }
}
