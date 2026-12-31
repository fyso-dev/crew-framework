import { setTimeout as delay } from 'node:timers/promises'
import { events, runIds } from './events.js'
import { runState, validateId } from './run-state.js'

const number = new Intl.NumberFormat('es-AR')
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null
const validAttempt = value => Number.isSafeInteger(value) && value > 0

export function isClaudeReportedModel(model) {
  return typeof model === 'string' && /^claude-[a-z0-9.-]+$/i.test(model)
}

// Codex includes cache hits in input_tokens. Claude reports them separately.
export function recordUsage(log, provider, event) {
  const usage = event.usage
  const claude = provider === 'claude'
  const cached = count(claude ? usage?.cache_read_input_tokens : usage?.cached_input_tokens)
  const created = claude ? count(usage?.cache_creation_input_tokens) : null
  const input = count(usage?.input_tokens)
  const output = count(usage?.output_tokens)
  const usd = claude && Number.isFinite(event.total_cost_usd) && event.total_cost_usd >= 0
    ? event.total_cost_usd : null
  if ([input, output, cached, created, usd].every(value => value === null)) return
  log({
    type: 'usage', message: 'Consumo registrado · crew usage',
    input: input === null ? null : input + (claude ? (cached ?? 0) + (created ?? 0) : 0),
    cached, output, usd,
  })
}

const kinds = new Map([['planning', 'plan'], ['attempt', 'worker'], ['reviewing', 'review']])
const usageFields = ['input', 'cached', 'output', 'usd']
const format = value => value == null ? '—' : number.format(value)

function addObserved(total, record) {
  for (const field of usageFields) {
    if (Number.isFinite(record[field])) total[field] = (total[field] ?? 0) + record[field]
  }
}

function money(value, partial, missing = '—') {
  return value == null ? missing : value.toFixed(4) + (partial ? ' parcial' : '')
}

const simpleWorkerEvidence = new Set(['activity', 'usage', 'check'])
const workerOutcomes = new Set(['failed', 'paused', 'interrupted', 'review'])

export function workerDispatches(history) {
  const dispatched = new Set()
  let pending
  for (const event of history) {
    if (event.type === 'attempt') {
      pending = event.stage === undefined ? event : undefined
      if (event.stage === 'executing') dispatched.add(event)
    } else if (pending && simpleWorkerEvidence.has(event.type)) {
      // Simple tasks record the attempt before preparing the workspace.
      dispatched.add(pending)
      pending = undefined
    } else if (workerOutcomes.has(event.type)) {
      pending = undefined
    }
  }
  return dispatched
}

export function usageAttempts(directory, id, history, dispatched) {
  return [...readRun(directory, id, history, dispatched).rows, ...blockRows(directory, id)]
}

// Each block keeps its own journal. Its usage belongs to the run that integrates it.
function blockRows(directory, id) {
  const blocks = runState(directory, id).blocksDirectory
  return runIds(blocks).flatMap(block => readRun(blocks, block).rows.map(row => ({ ...row, id, role: block + ' ' + row.role })))
}

function readRun(directory, id, history = events(directory, id), dispatched) {
  // Reviewing a pull request can happen before any worker, at attempt zero.
  const unstarted = history.some(event => event.type === 'plan' && event.pullRequest)
  const counted = (attempt, event) => validAttempt(attempt) || (unstarted && attempt === 0 && event.type !== 'attempt')
  const workflow = history.some(event => event.workflow || ['planning', 'reviewing'].includes(event.type))
  const legacy = !workflow && !history.some(event => event.type === 'attempt')
  const rows = []
  const verdicts = new Map()
  let current
  const integrations = new Set()
  for (const event of history) {
    if (event.type === 'attempt' && event.provider === 'crew') {
      integrations.add(event.attempt)
      current = undefined
      continue
    }
    const kind = legacy && event.type === 'plan' ? 'worker' : kinds.get(event.type)
    if (kind) {
      if (current && ['en curso', 'check'].includes(current.status)) current.status = 'etapa reemplazada'
      const attempt = event.attempt ?? 1
      if (!counted(attempt, event) || (event.type === 'attempt' && dispatched && !dispatched.has(event))) {
        current = undefined
        continue
      }
      const provider = typeof event.provider === 'string' ? event.provider : undefined
      const model = typeof event.model === 'string' ? event.model : undefined
      current = {
        id, kind, attempt, role: { plan: 'plan', worker: 'impl. ' + attempt, review: attempt ? 'review ' + attempt : 'review' }[kind],
        agent: [provider, model].filter(Boolean).join('/') || '—',
        provider: provider ?? '—', model: model ?? '—', status: 'en curso',
      }
      rows.push(current)
    } else if (event.type === 'worker-preparing') {
      current = undefined
    } else if (event.type === 'activity' && current?.kind === 'worker' &&
        current.provider === 'claude' && isClaudeReportedModel(event.reportedModel)) {
      current.model = event.reportedModel
      current.agent = 'claude/' + current.model
    } else if (event.type === 'review-verdict') {
      const attempt = event.attempt ?? current?.attempt ?? 1
      if (!counted(attempt, event)) continue
      verdicts.set(attempt, event.verdict)
      if (current?.kind === 'review' && attempt === current.attempt) {
        current.status = event.verdict
      }
    } else if (current && event.type === 'usage') {
      addObserved(current, event)
      if (!Number.isFinite(event.usd)) current.costMissing = true
      if (!Number.isFinite(event.input) || !Number.isFinite(event.output)) current.tokensMissing = true
    } else if (current && ['paused', 'interrupted', 'failed', 'check'].includes(event.type)) {
      const reviewDecided = current.kind === 'review' && current.status === verdicts.get(current.attempt)
      if (event.type !== 'paused' || !reviewDecided) current.status = event.type
    } else if (current && event.type === 'workflow-plan') {
      current.status = 'plan listo'
    } else if (current && ['review', 'completed'].includes(event.type) && ['en curso', 'check'].includes(current.status)) {
      current.status = event.type
    }
  }
  const hasIndependentReview = history.some(event =>
    event.type === 'reviewing' || event.type === 'review-verdict')
  const hasModernWorker = history.some(event => event.type === 'attempt' && event.stage === 'executing')
  const hasWorkflowContext = history.some(event => event.workflow || event.type === 'planning')
  return { rows, requiresApproval: hasIndependentReview || (hasWorkflowContext && hasModernWorker), verdicts, integrations }
}

function readRuns(directory, id) {
  return (id ? [id] : runIds(directory)).map(run => {
    const result = readRun(directory, run)
    return { ...result, launches: result.rows, rows: [...result.rows, ...blockRows(directory, run)] }
  })
}

export function usageSummary(directory, id) {
  const runs = readRuns(directory, id)
  const rows = runs.flatMap(run => run.rows)
  if (!rows.length) return 'Sin intentos registrados.'
  const groups = new Map()
  for (const row of rows) {
    const key = `${row.provider}\0${row.model}\0${row.kind}`
    const group = groups.get(key) ?? { provider: row.provider, model: row.model, role: row.kind, attempts: 0, costs: 0 }
    group.attempts++
    addObserved(group, row)
    if (row.usd != null) group.costs++
    if (row.costMissing) group.partial = true
    groups.set(key, group)
  }
  const table = [['PROVEEDOR', 'MODELO', 'ROL', 'INTENTOS', 'ENTRADA', 'CACHÉ LEÍDA', 'SALIDA', 'USD', 'COBERTURA'],
    ...[...groups.values()].map(g => [g.provider, g.model, g.role, format(g.attempts), format(g.input), format(g.cached),
      format(g.output), money(g.usd, g.partial || g.costs < g.attempts, 'desconocido'), `${g.costs}/${g.attempts}`])]
  const widths = table[0].map((_, i) => Math.max(...table.map(row => row[i].length)))

  let first = 0
  let corrected = 0
  let unresolvedAttempts = 0
  let unresolvedRuns = 0
  for (const { launches, requiresApproval, verdicts, integrations } of runs) {
    if (!requiresApproval) continue
    const workers = new Set([...integrations, ...launches.filter(row => row.kind === 'worker').map(row => row.attempt)])
    if (!workers.size) continue
    for (const attempt of workers) {
      if (verdicts.get(attempt) !== 'approved') unresolvedAttempts++
    }
    if (verdicts.get(1) === 'approved') first++
    else if ([...verdicts].some(([attempt, verdict]) => attempt > 1 && verdict === 'approved')) corrected++
    else unresolvedRuns++
  }
  return table.map(row => row.map((cell, i) => i >= 3 ? cell.padStart(widths[i]) : cell.padEnd(widths[i])).join('  ').trimEnd()).join('\n') +
    `\nAprobadas al primer intento: ${first}. Aprobadas tras correcciones: ${corrected}. Intentos worker sin aprobación: ${unresolvedAttempts}. Ejecuciones sin aprobación: ${unresolvedRuns}.` +
    '\nCaché incluida en entrada. USD solo informados; cobertura = intentos con costo / intentos registrados.'
}

export function usageReport(directory, id) {
  const rows = readRuns(directory, id).flatMap(run => run.rows)
  if (!rows.length) return 'Sin intentos registrados.'
  const totals = {}
  for (const row of rows) addObserved(totals, row)
  const partial = rows.some(row => row.usd == null || row.costMissing)
  const table = [
    ['TAREA', 'ETAPA', 'AGENTE', 'ENTRADA', 'CACHÉ LEÍDA', 'SALIDA', 'USD EST.', 'ESTADO'],
    ...rows.map(row => [row.id, row.role, row.agent, format(row.input), format(row.cached),
      format(row.output), money(row.usd, row.costMissing), row.status]),
    ['REGISTRADO', '', '', format(totals.input), format(totals.cached), format(totals.output), money(totals.usd, partial), ''],
  ]
  const widths = table[0].map((_, index) => Math.max(...table.map(row => row[index].length)))
  return table.map(row => row.map((cell, i) => i >= 3 && i <= 6
    ? cell.padStart(widths[i]) : cell.padEnd(widths[i])).join('  ').trimEnd()).join('\n') +
    '\nCaché incluida en entrada. — indica dato pendiente o no informado. USD estimados por el proveedor.'
}

export async function showUsage(directory, args) {
  const watch = args.includes('--watch')
  const summary = args.includes('--summary')
  const ids = args.filter(arg => arg !== '--watch' && arg !== '--summary')
  if (ids.length > 1 || args.length !== ids.length + Number(watch) + Number(summary)) throw Error('Uso: crew usage [id] [--summary] [--watch]')
  const [id] = ids
  if (id !== undefined) validateId(id)
  if (id && !runIds(directory).includes(id)) throw Error('No existe la ejecución ' + id)
  let previous
  do {
    const report = summary ? usageSummary(directory, id) : usageReport(directory, id)
    if (report !== previous) {
      if (watch && process.stdout.isTTY) console.clear()
      console.log(report)
      previous = report
    }
    if (watch) await delay(1000)
  } while (watch)
}
