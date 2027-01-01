import { existsSync, lstatSync, readdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { readJson, UsageError } from '../lib/harness.mjs'
import { fingerprint, save } from './isolation.mjs'
import { explanation, inputFailure } from './diagnosis.mjs'
import { budgetFor, controlHash, hash, model, recordedLimits, recoveryTokens, revisions, seedCommit, stages, thread } from './chat/policy.mjs'
import { finding, rejectedControl } from './chat/control.mjs'
import { assignment } from './chat/study.mjs'
import { learningResult, verifyStudy } from './learning.mjs'

const unknown = { interventions: null, avoidable: null, rescues: null, humanSeconds: null }
const count = n => Number.isSafeInteger(n) && n >= 0
const sum = values => values.length && values.every(Number.isFinite) ? values.reduce((a, b) => a + b, 0) : null
const arms = ['baseline', 'candidate']
const study = config => ['learning', 'claude-learning'].includes(config.exercise)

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
  const pair = study(config) ? config.memory.pair : null
  for (let repeat = 1; repeat <= repeats; repeat++) {
    const order = config.exercise === 'recovery' ? ['candidate'] : repeat % 2 ? arms : ['candidate', 'baseline']
    for (const arm of order) {
      const { commit, engine } = revisions[arm]
      slots.push({ runId: 'lab-' + randomUUID(), arm, repeat: pair ?? repeat, commit, engine,
        ...(pair && { condition: assignment(pair, arm) }) })
    }
  }
  if (study(config)) verifyStudy(config, slots)
  const plan = { version: 1, experiment: randomUUID(), createdAt: new Date().toISOString(), config, slots }
  seal(join(dir, 'manifest.json'), plan)
  return plan
}

export async function executePair(dir, measure, received) {
  const plan = read(join(dir, 'manifest.json'))
  if (study(plan.config)) verifyStudy(plan.config, plan.slots)
  const manifest = fingerprint(plan)
  for (const slot of plan.slots) {
    const prefix = join(dir, slot.runId)
    seal(prefix + '.claim.json', { runId: slot.runId, manifest })
    const result = await measure(slot, plan.config)
    seal(prefix + '.json', { ...result, manifest, ...slot })
    const checked = compare(dir) // Detect reused sessions or worktrees before authorizing another slot.
    received?.(checked.runs.find(run => run.runId === slot.runId))
    if (result.accepted === null || result.duplicates !== 0) break
  }
  const report = compare(dir)
  save(join(dir, plan.config.exercise === 'recovery' ? 'recovery.json' : 'comparison.json'), report)
  return report
}

export function apiRecorder(dir) {
  const manifest = fingerprint(read(join(dir, 'manifest.json')))
  return (row, name) => seal(join(dir, 'api-' + row.index + '.' + name + '.json'), { manifest, ...row })
}

function apiReceipts(dir, manifest, runs, config) {
  const real = config.provider === 'groq'
  const recovery = config.exercise === 'recovery'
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
        (recovery && index > 1 && (claim.arm !== 'candidate' || claim.stage !== stages[index - 2])) ||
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
    const measured = recovery ? run.attempts.filter((_, i) => i !== 1 && i !== 2) : run.attempts
    if (measured.length !== (run.reason === 'check-exhausted' ? 2 : 3)) invalid()
    for (const [i, attempt] of measured.entries()) {
      const row = receipts[position++]
      if (row?.arm !== run.arm || row.outcome !== 'ok' || row.stage !== stages[i] || attempt.role !== row.stage ||
          attempt.session !== hash(thread(row.response)) ||
          ['input', 'output', 'cached', 'usd'].some(key => (row[key] ?? null) !== attempt[key])) invalid()
    }
  }
  if (runs.every(run => run.accepted !== null) && receipts.length !== position) invalid()
  return receipts
}

// A final 7/7 alone cannot stand in for an observed rejection, transfer of
// the finding and a different, checked candidate in the same Factory run.
function verifyRecovery(config, runs) {
  const [run] = runs
  const invalid = () => { throw new UsageError('Recuperación incompatible') }
  if (runs.length !== 1 || run.repeat !== 1 || run.arm !== 'candidate' || run.commit !== revisions.candidate ||
      config.seed !== seedCommit || config.memory?.mode !== 'off' || config.maxAttempts !== 2 || config.maxCalls !== 5 ||
      config.control !== controlHash || config.reservationTokens !== recoveryTokens ||
      !['groq', 'chat-fixture'].includes(config.provider) || config.model !== model) invalid()
  if (run.accepted === null) return
  const { initial, reviews, attempts } = run
  const skipped = run.reason === 'check-exhausted'
  const rejected = run.reason === 'review-exhausted'
  if (initial?.runId !== run.runId || !initial.visible || initial.worktree !== run.worktree ||
      !rejectedControl(initial.checks, initial.inputFailure) || initial.feedback !== fingerprint(finding) ||
      initial.candidate?.base !== config.seed || !initial.candidate.tree || !initial.candidate.digest ||
      run.candidate?.base !== config.seed || run.retries !== 1 || run.duplicates !== 0 || run.operatorEvents !== 0 ||
      reviews?.length !== (skipped ? 1 : 2) || reviews[0].verdict !== 'changes-requested' || reviews[0].attempt !== 1 ||
      reviews[0].candidate !== initial.candidate.digest || reviews[0].findings?.length !== 1 ||
      reviews[0].findings[0] !== initial.feedback || attempts.length !== (skipped ? 4 : 5) ||
      attempts.some((a, i) => !/^[a-f0-9]{64}$/.test(a.session) || a.error || !a.finishedAt ||
        a.attempt !== (i < 3 ? 1 : 2) || a.role !== ['plan', 'worker', 'review', 'worker', 'review'][i]) ||
      ![attempts[2].startedAt, initial.checkedAt, attempts[2].finishedAt, attempts[3].startedAt]
        .every((at, i, times) => Number.isFinite(Date.parse(at)) && (!i || Date.parse(at) >= Date.parse(times[i - 1])))) invalid()
  if (!skipped && (!run.visible || reviews[1].attempt !== 2 || reviews[1].candidate !== run.candidate.digest ||
      reviews[1].verdict !== (rejected ? 'changes-requested' : 'approved'))) invalid()
  if (skipped || rejected) {
    if (run.accepted !== false || run.checks !== null || run.phase !== 'paused') invalid()
    return
  }
  const keys = Object.keys(initial.checks)
  if (run.phase !== 'review' || !run.checks || Object.keys(run.checks).length !== keys.length ||
      keys.some(key => typeof run.checks[key] !== 'boolean') || run.accepted !== keys.every(key => run.checks[key]) ||
      run.reason !== (run.accepted ? 'accepted' : 'acceptance-failed') || !Number.isFinite(Date.parse(run.gradedAt)) ||
      !(Date.parse(attempts[4].finishedAt) <= Date.parse(run.gradedAt) && Date.parse(run.gradedAt) <= Date.parse(run.finishedAt)) ||
      (run.accepted && (!run.candidate.tree || run.candidate.tree === initial.candidate.tree ||
        run.candidate.digest === initial.candidate.digest))) invalid()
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
  if (config.exercise === 'claude-learning' || config.memory?.mode === 'claude-learning') {
    if (config.exercise !== 'claude-learning') throw new UsageError('Ensayo de Claude incompatible')
    report.learning = learningResult(report)
    return report
  }
  const recovery = config.exercise === 'recovery'
  const learning = config.exercise === 'learning' || config.memory?.mode === 'learning' || slots.some(s => 'condition' in s)
  if (learning && (!['chat-fixture', 'groq'].includes(config.provider) || recovery)) {
    throw new UsageError('Par de aprendizaje incompatible')
  }
  if (recovery) {
    verifyRecovery(config, runs)
    report.recovery = { complete: false }
  }
  if (config.provider === 'chat-fixture' || config.provider === 'groq') {
    report.api = apiReceipts(dir, fingerprint(manifest), runs, config)
    for (const run of runs) {
      // Smoke and inter-run setup are outside each Factory measurement.
      const rows = report.api.filter(row => row.arm === run.arm && row.dispatch !== 'pre-dispatch')
      if (recovery) {
        for (const field of ['input', 'output', 'cached']) run[field] = sum(rows.map(row => row[field]))
      }
      run.quotaWaitMs = sum(rows.map(row => row.quotaWaitMs))
      run.networkMs = sum(rows.map(row => row.networkMs))
      run.withoutQuotaWaitMs = count(run.elapsedMs) && count(run.quotaWaitMs) && run.elapsedMs >= run.quotaWaitMs
        ? run.elapsedMs - run.quotaWaitMs : null
    }
    if (learning) {
      report.learning = learningResult(report)
      return report
    }
    if (!report.api.length || report.api.some(row => row.outcome !== 'ok')) return report
  }
  if (runs.some(run => run.accepted === null || run.duplicates !== 0)) return report
  if (recovery) {
    report.recovery.complete = true
    return report
  }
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
  const selection = config.models ? 'plan ' + config.models.plan + ', implementación ' + config.models.worker +
    ', revisión ' + config.models.review : config.scenario ?? config.model
  const lines = [config.case + ' · ' + config.provider + '/' + selection +
    ' · memoria ' + config.memory.mode + ' · semilla ' + config.seed]
  const field = value => value ?? 'sin dato'
  if (config.exercise === 'claude-learning') lines.push('Claude Code · ensayo sin inferencia · solo cambia la entrada del plan')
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
    lines.push([(run.condition ?? run.arm) + ' ' + run.repeat, run.commit, 'Factory ' + field(run.phase),
      run.reason + (failed.length ? ' (' + failed.join(', ') + ')' : ''), run.elapsedMs == null ? 'tiempo sin dato' : run.elapsedMs + ' ms',
      ...(detail ? ['invalid-input · ' + explanation(detail)] : []),
      ...(report.learning ? ['original ' + score(run.checks), 'variantes ' + score(run.holdouts),
        'eventos de operador ' + field(run.operatorEvents)] : []),
      ...(config.provider === 'groq' ? ['espera por cuota (ms) ' + field(run.quotaWaitMs),
        'tiempo sin pausa por cuota (ms) ' + field(run.withoutQuotaWaitMs)] : []),
      'reintentos ' + field(run.retries), 'intervenciones ' + field(run.interventions),
      'tokens ' + field(run.input) + '/' + field(run.output),
      (config.provider === 'claude' ? 'USD estimados por la CLI ' : 'USD ') + field(run.usd), run.runId].join(' · '))
  }
  if (report.learning) {
    lines.push('Mismo motor · par ' + config.memory.pair + ' · orden ' + config.memory.order +
      ' · ' + report.learning.signal + ' · una pareja no demuestra aprendizaje ni ahorro.')
  } else if (report.recovery) {
    const [run] = report.runs
    lines.push('Recuperación · un solo brazo · primer candidato controlado · ' +
      (run.initial ? 'rechazo externo 6/7' : 'rechazo sin confirmar') + ' · ' +
      (!report.recovery.complete ? 'incompleta' : run.accepted ? 'aceptación final 7/7' : 'sin aceptación final'))
  } else if (!comparison) lines.push('Comparación incompleta. Investigá los recibos antes de iniciar otro experimento.')
  else lines.push((comparison.sameEngine ? 'Mismo motor. ' : '') +
    'Aceptación de base → candidata ' + comparison.baseline.accepted + '/' + comparison.baseline.runs +
    ' → ' + comparison.candidate.accepted + '/' + comparison.candidate.runs +
    ' · diferencia de intervenciones evitables ' + field(comparison.delta.avoidable))
  return lines.join('\n')
}

function score(checks) {
  return checks ? Object.values(checks).filter(Boolean).length + '/' + Object.keys(checks).length : 'sin dato'
}
