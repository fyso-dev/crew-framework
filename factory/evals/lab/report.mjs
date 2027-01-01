import { existsSync, lstatSync, readdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { readJson, UsageError } from '../lib/harness.mjs'
import { fingerprint, save } from './isolation.mjs'
import { explanation, inputFailure } from './diagnosis.mjs'
import { budgetFor, hash, model, recordedLimits, stages, thread } from './chat/policy.mjs'

const unknown = { interventions: null, avoidable: null, rescues: null, humanSeconds: null }
const count = n => Number.isSafeInteger(n) && n >= 0
const sum = values => values.length && values.every(Number.isFinite) ? values.reduce((a, b) => a + b, 0) : null
const arms = ['baseline', 'candidate']

export function seal(path, record) {
  save(path, { ...record, sha256: fingerprint(record) })
}

function read(path) {
  const file = lstatSync(path, { throwIfNoEntry: false })
  const data = file?.isFile() && file.size < 1024 * 1024 && readJson(path)
  const { sha256, ...record } = data || {}
  if (sha256 !== fingerprint(record)) throw new UsageError('Recibo ausente o alterado')
  return record
}

export function createPair(dir, config, revisions, repeats = 1) {
  const slots = []
  for (let repeat = 1; repeat <= repeats; repeat++) {
    for (const arm of repeat % 2 ? arms : ['candidate', 'baseline']) {
      const { commit, engine } = revisions[arm]
      slots.push({ runId: 'lab-' + randomUUID(), arm, repeat, commit, engine })
    }
  }
  const plan = { version: 1, experiment: randomUUID(), createdAt: new Date().toISOString(), config, slots }
  seal(join(dir, 'manifest.json'), plan)
  return plan
}

export async function executePair(dir, measure) {
  const plan = read(join(dir, 'manifest.json'))
  const manifest = fingerprint(plan)
  for (const slot of plan.slots) {
    const prefix = join(dir, slot.runId)
    seal(prefix + '.claim.json', { runId: slot.runId, manifest })
    const result = await measure(slot, plan.config)
    seal(prefix + '.json', { ...result, manifest, ...slot })
    compare(dir) // Detect reused sessions or worktrees before authorizing another slot.
    if (result.accepted === null || result.duplicates !== 0) break
  }
  const report = compare(dir)
  save(join(dir, 'comparison.json'), report)
  return report
}

export function apiRecorder(dir) {
  const manifest = fingerprint(read(join(dir, 'manifest.json')))
  return (row, name) => seal(join(dir, 'api-' + row.index + '.' + name + '.json'), { manifest, ...row })
}

function apiReceipts(dir, manifest, runs, config) {
  const real = config.provider === 'groq'
  const limits = recordedLimits(config)
  const receipts = []
  const invalid = () => { throw new UsageError('Recibo de proveedor incompatible') }
  if (config.limits && fingerprint(config.limits) !== fingerprint(limits)) invalid()
  const pending = new Set(readdirSync(dir).filter(name => name.startsWith('api-')))
  const seen = new Set()
  for (let index = 1; index <= limits.calls; index++) {
    const prefix = join(dir, 'api-' + index)
    if (!pending.delete('api-' + index + '.claim.json')) break
    const claim = read(prefix + '.claim.json')
    const receipt = pending.delete('api-' + index + '.result.json')
      ? read(prefix + '.result.json') : { ...claim, outcome: 'unconfirmed' }
    const previous = receipts.at(-1)
    if (claim.manifest !== manifest || claim.index !== index || Object.keys(claim).some(k => claim[k] !== receipt[k]) ||
        (previous && previous.outcome !== 'ok') ||
        (index === 1 && (claim.arm !== 'smoke' || claim.stage !== 'smoke'))) invalid()
    if ('dispatch' in receipt) {
      // Missing usage, a lost reply or an oversized response cannot prove non-dispatch.
      const local = ['manifest', 'index', 'arm', 'stage', 'startedAt', 'dispatch', 'outcome', 'inputBytes', 'limitBytes']
      if (receipt.dispatch !== 'pre-dispatch' || receipt.outcome !== 'size-limit' ||
          !arms.includes(receipt.arm) || !['worker', 'review'].includes(receipt.stage) ||
          previous?.arm !== receipt.arm || previous.stage !== stages[stages.indexOf(receipt.stage) - 1] ||
          receipt.limitBytes !== limits.inputBytes[receipt.stage] ||
          !count(receipt.inputBytes) || receipt.inputBytes <= receipt.limitBytes ||
          Object.keys(receipt).some(key => !local.includes(key))) invalid()
    }
    if (receipt.outcome === 'ok') {
      if (!/^[a-f0-9]{64}$/.test(receipt.response) || seen.has(receipt.response) ||
          !/^[a-f0-9]{64}$/.test(receipt.request)) invalid()
      if (real) {
        if (receipt.model !== model || receipt.rpd !== 100 || receipt.tpm !== 8000 || receipt.httpStatus !== 200 ||
            !count(receipt.quotaWaitMs) || !count(receipt.networkMs) ||
            !count(receipt.inputBytes) || receipt.inputBytes > limits.inputBytes[receipt.stage] ||
            (receipt.stage === 'review' && receipt.inputBytes < (limits.reviewPrefix?.bytes ?? 0)) ||
            receipt.budgetTokens !== budgetFor(receipt.stage, receipt.inputBytes, limits) ||
            !count(receipt.input) || !count(receipt.output) || receipt.total !== receipt.input + receipt.output ||
            receipt.input > receipt.budgetTokens - limits.output[receipt.stage] ||
            receipt.output > limits.output[receipt.stage] ||
            receipt.total > (index === 1 ? limits.smokeTokens : limits.stageTokens)) invalid()
      } else if (receipt.total != null || receipt.model != null) invalid()
      seen.add(receipt.response)
    }
    receipts.push(receipt)
  }
  if (pending.size) invalid()
  let position = 1
  for (const run of runs) {
    if (run.accepted === null) break
    if (run.attempts.length !== (run.reason === 'check-exhausted' ? 2 : 3)) invalid()
    for (const [i, attempt] of run.attempts.entries()) {
      const row = receipts[position++]
      if (row?.arm !== run.arm || row.outcome !== 'ok' || row.stage !== stages[i] || attempt.role !== row.stage ||
          attempt.session !== hash(thread(row.response)) ||
          ['input', 'output', 'cached', 'usd'].some(key => (row[key] ?? null) !== attempt[key])) invalid()
    }
  }
  if (runs.every(run => run.accepted !== null) && receipts.length !== position) invalid()
  return receipts
}

// Like paired-pilot, only a complete observer bound to the exact end of the run can supply a zero.
function observed(run, observations) {
  const entry = observations.find(row => row.runId === run.runId)
  if (!entry) return unknown
  if (!run.through || run.accepted === null || entry.through !== run.through || entry.coverage !== 'complete' ||
      !Array.isArray(entry.interventions) || entry.interventions.some(event =>
        !['approval', 'assistance', 'consultation'].includes(event?.kind) ||
        typeof event.avoidable !== 'boolean' || typeof event.rescue !== 'boolean' || !count(event.seconds))) {
    throw new UsageError('Observación inválida o desactualizada')
  }
  return {
    interventions: entry.interventions.length,
    avoidable: entry.interventions.filter(event => event.avoidable).length,
    rescues: entry.interventions.filter(event => event.rescue).length,
    humanSeconds: entry.interventions.reduce((total, event) => total + event.seconds, 0),
  }
}

export function totals(runs) {
  const result = { runs: runs.length, accepted: runs.filter(run => run.accepted).length }
  for (const field of ['elapsedMs', 'retries', 'duplicates', ...Object.keys(unknown), 'input', 'cached', 'output', 'usd']) {
    result[field] = sum(runs.map(run => run[field]))
  }
  return result
}

function receipt(dir, slot, manifest) {
  const prefix = join(dir, slot.runId)
  const claim = prefix + '.claim.json'
  const receipt = prefix + '.json'
  const incomplete = { ...slot, accepted: null, attempts: [], through: null }
  if (!existsSync(claim) && !existsSync(receipt)) return { ...incomplete, reason: 'not-started' }
  const reserved = read(claim)
  if (reserved.manifest !== manifest || reserved.runId !== slot.runId) throw new UsageError('Reserva incorrecta')
  if (!existsSync(receipt)) return { ...incomplete, reason: 'unconfirmed' }
  const record = read(receipt)
  if (record.manifest !== manifest || Object.keys(slot).some(key => slot[key] !== record[key]) ||
      ![true, false, null].includes(record.accepted)) throw new UsageError('Recibo fuera del experimento')
  const usage = Object.fromEntries(['input', 'cached', 'output', 'usd'].map(field =>
    [field, sum(record.attempts.map(row => row[field]))]))
  return { ...record, ...usage, through: fingerprint(record) }
}

export function compare(dir, observations = []) {
  const manifest = read(join(dir, 'manifest.json'))
  const { slots, config, experiment } = manifest
  const ids = new Set(slots.map(slot => slot.runId))
  if (manifest.version !== 1 || ids.size !== slots.length || !slots.length ||
      slots.some(slot => !/^lab-[a-f0-9-]{36}$/.test(slot.runId)) ||
      !Array.isArray(observations) || observations.some(row => !ids.has(row?.runId)) ||
      new Set(observations.map(row => row.runId)).size !== observations.length) {
    throw new UsageError('Experimento u observaciones incompatibles')
  }
  const sessions = new Set()
  const worktrees = new Set()
  const runs = slots.map(slot => {
    const run = receipt(dir, slot, fingerprint(manifest))
    if (run.worktree && worktrees.has(run.worktree)) throw new UsageError('Worktree repetido')
    if (run.worktree) worktrees.add(run.worktree)
    for (const { session } of run.attempts) {
      if (!session) continue
      if (sessions.has(session)) throw new UsageError('Sesión repetida')
      sessions.add(session)
    }
    return { ...run, ...observed(run, observations) }
  })
  const report = { experiment, config, runs, comparison: null }
  if (config.provider === 'chat-fixture' || config.provider === 'groq') {
    report.api = apiReceipts(dir, fingerprint(manifest), runs, config)
    for (const run of runs) {
      // Smoke and inter-run setup are outside each Factory measurement.
      const rows = report.api.filter(row => row.arm === run.arm && row.dispatch !== 'pre-dispatch')
      run.quotaWaitMs = sum(rows.map(row => row.quotaWaitMs))
      run.networkMs = sum(rows.map(row => row.networkMs))
      run.withoutQuotaWaitMs = count(run.elapsedMs) && count(run.quotaWaitMs) && run.elapsedMs >= run.quotaWaitMs
        ? run.elapsedMs - run.quotaWaitMs : null
    }
    if (!report.api.length || report.api.some(row => row.outcome !== 'ok')) return report
  }
  if (runs.some(run => run.accepted === null || run.duplicates !== 0)) return report
  const [baseline, candidate] = arms.map(arm => totals(runs.filter(run => run.arm === arm)))
  const delta = Object.fromEntries(Object.keys(baseline).map(key => [key,
    candidate[key] === null || baseline[key] === null ? null : candidate[key] - baseline[key]]))
  const pairs = runs.filter(run => run.arm === 'baseline').map(run => {
    const other = runs.find(row => row.arm === 'candidate' && row.repeat === run.repeat)
    return { repeat: run.repeat, baseline: run.accepted, candidate: other.accepted }
  })
  report.comparison = { pairs, baseline, candidate, delta, sameEngine: runs[0].engine === runs[1].engine }
  return report
}

export function summary(report) {
  const { config, comparison } = report
  const lines = [config.case + ' · ' + config.provider + '/' + (config.scenario ?? config.model) +
    ' · memoria ' + config.memory.mode + ' · semilla ' + config.seed]
  const field = value => value ?? 'sin dato'
  if (report.api) {
    const smoke = report.api.find(row => row.arm === 'smoke')
    const outcome = report.api.find(row => row.outcome !== 'ok')
    lines.push((config.provider === 'groq' ? 'Groq · piloto solicitado' : 'Groq · simulación sin inferencia') +
      ' · prueba inicial ' + field(smoke?.outcome) + ' · operaciones registradas ' + report.api.length +
      (outcome ? ' · detención ' + outcome.outcome : '') +
      (outcome?.dispatch === 'pre-dispatch' ? ' · sin enviar · ' + outcome.inputBytes + '/' + outcome.limitBytes + ' bytes' : ''))
  }
  for (const run of report.runs) {
    const failed = Object.entries(run.checks ?? {}).filter(([, pass]) => !pass).map(([id]) => id)
    const detail = inputFailure(config.case, run)
    lines.push([run.arm + ' ' + run.repeat, run.commit, 'Factory ' + field(run.phase),
      run.reason + (failed.length ? ' (' + failed.join(', ') + ')' : ''), run.elapsedMs == null ? 'tiempo sin dato' : run.elapsedMs + ' ms',
      ...(detail ? ['invalid-input · ' + explanation(detail)] : []),
      ...(config.provider === 'groq' ? ['espera por cuota (ms) ' + field(run.quotaWaitMs),
        'tiempo sin pausa por cuota (ms) ' + field(run.withoutQuotaWaitMs)] : []),
      'reintentos ' + field(run.retries), 'intervenciones ' + field(run.interventions),
      'tokens ' + field(run.input) + '/' + field(run.output), 'USD ' + field(run.usd), run.runId].join(' · '))
  }
  if (!comparison) lines.push('Comparación incompleta. Investigá los recibos antes de iniciar otro experimento.')
  else lines.push((comparison.sameEngine ? 'Mismo motor. ' : '') +
    'Aceptación de base → candidata ' + comparison.baseline.accepted + '/' + comparison.baseline.runs +
    ' → ' + comparison.candidate.accepted + '/' + comparison.candidate.runs +
    ' · diferencia de intervenciones evitables ' + field(comparison.delta.avoidable))
  return lines.join('\n')
}
