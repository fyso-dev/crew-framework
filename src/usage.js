import { setTimeout as delay } from 'node:timers/promises'
import { events, runIds } from './events.js'
import { validateId } from './run-state.js'

const number = new Intl.NumberFormat('es-AR')
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null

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

export function usageAttempts(directory, id, history = events(directory, id)) {
  const rows = []
  let current
  const legacy = !history.some(event => ['planning', 'attempt'].includes(event.type))
  for (const event of history) {
    if (['planning', 'attempt', 'reviewing'].includes(event.type) || (legacy && event.type === 'plan')) {
      const role = { planning: 'plan', reviewing: 'review ' + event.attempt }[event.type]
      current = {
        id, role: role ?? 'impl. ' + (event.attempt ?? 1),
        agent: [event.provider, event.model].filter(Boolean).join('/') || '—',
        status: 'en curso',
      }
      rows.push(current)
    } else if (current && event.type === 'usage') {
      for (const field of ['input', 'output', 'cached', 'usd']) {
        if (Number.isFinite(event[field])) current[field] = (current[field] ?? 0) + event[field]
      }
    } else if (current && event.type === 'review-verdict') {
      current.status = event.verdict
    } else if (current && ['workflow-plan', 'paused', 'interrupted', 'failed', 'check'].includes(event.type)) {
      current.status = event.type === 'workflow-plan' ? 'plan listo' : event.type
    } else if (current && event.type === 'review' && current.status !== 'approved') {
      current.status = event.type
    }
  }
  return rows
}

export function usageReport(directory, id) {
  const ids = id ? [id] : runIds(directory)
  const rows = ids.flatMap(run => usageAttempts(directory, run))
  if (!rows.length) return 'Sin intentos registrados.'
  const format = value => value == null ? '—' : number.format(value)
  const money = value => value == null ? '—' : value.toFixed(4)
  const sum = key => {
    const values = rows.map(row => row[key]).filter(Number.isFinite)
    return values.length ? values.reduce((a, b) => a + b, 0) : null
  }
  const table = [
    ['TAREA', 'ETAPA', 'AGENTE', 'ENTRADA', 'CACHÉ LEÍDA', 'SALIDA', 'USD EST.', 'ESTADO'],
    ...rows.map(row => [row.id, row.role, row.agent, format(row.input), format(row.cached),
      format(row.output), money(row.usd), row.status]),
    ['REGISTRADO', '', '', format(sum('input')), format(sum('cached')), format(sum('output')), money(sum('usd')), ''],
  ]
  const widths = table[0].map((_, index) => Math.max(...table.map(row => row[index].length)))
  return table.map(row => row.map((cell, i) => i >= 3 && i <= 6
    ? cell.padStart(widths[i]) : cell.padEnd(widths[i])).join('  ').trimEnd()).join('\n') +
    '\nCaché incluida en entrada. — indica dato pendiente o no informado. USD estimados por el proveedor.'
}

export async function showUsage(directory, args) {
  const watch = args.includes('--watch')
  const ids = args.filter(arg => arg !== '--watch')
  if (ids.length > 1 || args.length !== ids.length + Number(watch)) throw Error('Uso: crew usage [id] [--watch]')
  const [id] = ids
  if (id !== undefined) validateId(id)
  if (id && !runIds(directory).includes(id)) throw Error('No existe la ejecución ' + id)
  let previous
  do {
    const report = usageReport(directory, id)
    if (report !== previous) {
      if (watch && process.stdout.isTTY) console.clear()
      console.log(report)
      previous = report
    }
    if (watch) await delay(1000)
  } while (watch)
}
