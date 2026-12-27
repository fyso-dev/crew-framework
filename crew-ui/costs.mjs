// What each task cost, per stage and per attempt, out of the usage insights. Only identifiers and numbers leave:
// no session ids, paths or free text.
import { costMarkRepeats, costModelName, costRunAt, costView, sortCostTickets } from './costs-summary.mjs'

const tokensOf = tokens => tokens ? {total:tokens.total, input:tokens.input, cacheRead:tokens.cacheRead,
  cacheWrite:tokens.cacheWrite, output:tokens.output} : null

const attemptRow = row => ({
  stage:row.stage, agent:row.agent, tryIndex:row.tryIndex, returnIndex:row.returnIndex, outcome:row.outcome,
  model:row.model ?? null, models:row.models ?? [], effort:row.effort ?? null, tokens:tokensOf(row.tokens),
  costUsd:row.costUsd ?? null, costShared:row.costShared === true, sharedSession:null,
  // Ended without ever running and without a transcript, such as a stage the project redirected before launch.
  notRun:row.transcript !== true && !row.runningAt && !!row.endedAt,
  runMin:row.runMin ?? null, queuedAt:row.queuedAt, runningAt:row.runningAt ?? null, endedAt:row.endedAt,
})

/** One ticket as the view sums it: its attempts, and the cost of each session that several of them shared. */
function ticketInput(ticket, delivered, rows) {
  const runs = costMarkRepeats(rows.map(attemptRow))
  const sessions = new Map()
  rows.forEach((row, index) => {
    if (!row.costShared) return
    if (!sessions.has(row.sessionId)) sessions.set(row.sessionId, {costUsd:row.sessionCostUsd, mine:[]})
    sessions.get(row.sessionId).mine.push(runs[index])
  })
  const shared = [...sessions.values()].map(({costUsd, mine}, index) => {
    for (const run of mine) run.sharedSession = index
    const times = mine.map(run => Date.parse(costRunAt(run))).filter(Number.isFinite)
    return {costUsd, lastAt:times.length ? new Date(Math.max(...times)).toISOString() : null,
      stages:[...new Set(mine.map(run => run.stage))].sort(), models:[...new Set(mine.map(costModelName))].sort(), attempts:mine.length}
  })
  return {ticket, delivered, runs, shared}
}

/**
 * `insights` must come from computeInsights with `sharedCost`, which keeps the cost of each shared session. `operator`
 * comes from operatorActivity and stays apart from the tickets and their sums.
 */
export function costReport(insights, operator = null) {
  const rows = new Map()
  for (const row of insights.attempts) {
    if (!rows.has(row.ticket)) rows.set(row.ticket, [])
    rows.get(row.ticket).push(row)
  }
  const report = costView(Object.entries(insights.tickets)
    .map(([ticket, data]) => ticketInput(ticket, data.delivered, rows.get(ticket) ?? [])))
  const {range, leftOutUsd, earlierSharedUsd, laterSharedUsd, ...rest} = report
  return {...rest, tickets:sortCostTickets(report.tickets, 'cost'), ...(operator ? {operator} : {})}
}
