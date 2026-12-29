import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCostsReader } from './costs-reader.mjs'
import { costOperator, costRange } from './costs-summary.mjs'
import { schedulePreview } from './scheduler.mjs'
import { flowViews } from './flows.mjs'

const packageDir = new URL('./blood/', import.meta.url)
const dollars = value => Number.isFinite(value) ? `USD ${value.toFixed(4)}` : 'Unknown'
const waiting = new Set(['blocked', 'approval', 'waiting-human', 'waiting-ci'])
const clean = value => String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')

const statusLabels = {
  pending: 'Queued', queued: 'Queued', dispatching: 'Dispatching', running: 'Running',
  approval: 'Awaiting approval', blocked: 'Blocked', 'waiting-human': 'Waiting for input',
  'waiting-ci': 'Waiting for CI', completed: 'Completed', cancelled: 'Cancelled',
}

export function formatMonitor(project, flows, jobs, report, updatedAt) {
  const totals = report?.totals
  const operator = report?.operator?.sessions ? costOperator(report.operator, costRange()) : null
  const costs = new Map(report?.tickets.map(ticket => [ticket.ticket, ticket]))
  const cost = ticket => dollars(ticket?.costUsd) + (Number.isFinite(ticket?.costUsd) && ticket.missing ? ' (partial)' : '')
  const table = (type, ...cells) => [type, ...cells.map(clean)].join('\t')
  const current = flows.filter(flow => !['completed', 'cancelled', 'discarded'].includes(flow.status))
  const byAttempt = new Map(current.filter(flow => flow.attemptId).map(flow => [flow.attemptId, flow]))
  const queuedFlows = new Set(jobs.filter(job => job.kind === 'flow-stage').map(job => job.id))
  const flowRow = (flow, status, due) => [
    flow.task, status, `${flow.step}/${flow.steps.length} · ${flow.steps[flow.step - 1]?.status ?? 'Unknown'}`, due, cost(costs.get(flow.task)),
  ]
  const formatDate = new Intl.DateTimeFormat(undefined, {dateStyle: 'short', timeStyle: 'short'})
  const queue = jobs.map(job => {
    const due = formatDate.format(new Date(job.dueAt))
    const status = statusLabels[job.status] ?? job.status
    const flow = job.kind === 'flow-stage' ? byAttempt.get(job.id) : undefined
    if (flow) return flowRow(flow, status, due)
    return [job.session ?? job.agent ?? job.kind ?? job.id, status, job.agent ?? job.kind ?? 'Scheduled job', due, '—']
  })
  const active = current.filter(flow => !queuedFlows.has(flow.attemptId)).sort((a, b) =>
    Number(waiting.has(b.status)) - Number(waiting.has(a.status)) || String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
  return [
    table('project', project, formatDate.format(new Date(updatedAt))),
    table('metrics', queue.length, current.filter(flow => waiting.has(flow.status)).length,
      totals ? dollars(totals.costUsd) : 'Unavailable'),
    table('section', 'queue', 'Scheduler queue', queue.length ? '' : 'No jobs queued for this project'),
    ...queue.map(row => table('queue', ...row)),
    table('section', 'queue', 'Work in progress', active.length ? '' : 'No other active flows for this project'),
    ...active.map(flow => table('queue', ...flowRow(flow, statusLabels[flow.status] ?? flow.status, '—'))),
    table('section', 'cost', 'Recorded task costs', totals
      ? `${totals.ticketsWithCost} of ${totals.tickets} tasks priced · ${totals.missingAttempts} unpriced attempts`
      : 'Cost report unavailable'),
    ...[...costs.values()].map(ticket => table('cost', ticket.ticket, ticket.delivered ? 'Delivered' : 'Delivery unconfirmed', cost(ticket))),
    ...(operator ? [table('section', 'cost', 'Operator activity', `${dollars(operator.costUsd)} · ${operator.withoutCost} unpriced · ${operator.partial} partial sessions`)] : []),
    ...(report?.operator?.unreadable ? [table('section', 'cost', 'Operator activity', 'Cost report unavailable')] : []),
  ].join('\n')
}

export async function startBloodMonitor(stateRoot, args) {
  const [mode, checkout] = args
  if (args.length && (args.length !== 2 || mode !== '--factory' || !checkout?.trim())) {
    throw Error('Usage: crew monitor [--state-root <path> | --factory <checkout>]')
  }
  const readFactory = checkout ? await import('./blood-factory.mjs').then(({factorySnapshot}) => factorySnapshot(checkout)) : null
  const state = join(stateRoot, '.crew')
  const readCosts = createCostsReader({state})
  const directory = await mkdtemp(join(tmpdir(), 'crew-monitor-'))
  const snapshot = join(directory, 'snapshot.txt')
  let timer, refresh
  const readFramework = async () => {
    const [flows, jobs, report] = await Promise.all([
      flowViews(state),
      schedulePreview(state),
      readCosts().then(JSON.parse).catch(() => null),
    ])
    return formatMonitor(stateRoot, flows, jobs, report, new Date().toISOString())
  }
  const update = async () => {
    const text = await (readFactory ?? readFramework)()
    await writeFile(snapshot + '.next', text, {mode: 0o600})
    await rename(snapshot + '.next', snapshot)
  }

  try {
    await update()
    const child = spawn(process.env.CREW_BLOOD ?? 'blood', ['run', '--', snapshot], {
      cwd: packageDir,
      stdio: 'inherit',
    })
    const stop = () => child.kill()
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    timer = setInterval(() => {
      refresh ??= update().catch(() => {
        process.stderr.write('Crew monitor could not refresh the project snapshot.\n')
      }).finally(() => { refresh = undefined })
    }, 5000)
    try {
      const [code] = await once(child, 'exit')
      return code ?? 1
    } catch (error) {
      if (error.code === 'ENOENT') throw Error('Install Blood 0.0.26 or set CREW_BLOOD to its executable path.')
      throw error
    } finally {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
    }
  } finally {
    clearInterval(timer)
    await refresh
    await rm(directory, {recursive: true, force: true})
  }
}
