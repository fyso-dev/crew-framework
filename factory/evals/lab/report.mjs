import { existsSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { readJson, UsageError } from '../lib/harness.mjs'
import { fingerprint, save } from './isolation.mjs'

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
  for (const run of report.runs) {
    const failed = Object.entries(run.checks ?? {}).filter(([, pass]) => !pass).map(([id]) => id)
    lines.push([run.arm + ' ' + run.repeat, run.commit, 'Factory ' + field(run.phase),
      run.reason + (failed.length ? ' (' + failed.join(', ') + ')' : ''), run.elapsedMs == null ? 'tiempo sin dato' : run.elapsedMs + ' ms',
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
