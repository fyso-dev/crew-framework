// What each task cost, per stage and per attempt, out of the usage insights. Only identifiers and numbers leave:
// no session ids, paths or free text.
import { costRound, costStageTotals, sortCostTickets, summarizeCosts } from './costs-summary.mjs'

const tokensOf = tokens => tokens ? {total:tokens.total, input:tokens.input, cacheRead:tokens.cacheRead,
  cacheWrite:tokens.cacheWrite, output:tokens.output} : null

const attemptRow = row => ({
  stage:row.stage, agent:row.agent, tryIndex:row.tryIndex, outcome:row.outcome,
  model:row.model ?? null, effort:row.effort ?? null, tokens:tokensOf(row.tokens),
  costUsd:row.costUsd ?? null, costShared:row.costShared === true,
  runMin:row.runMin ?? null, queuedAt:row.queuedAt, endedAt:row.endedAt,
})

function lastActivity(rows) {
  const times = rows.flatMap(row => [row.queuedAt, row.runningAt, row.endedAt, row.handedAt])
    .map(value => Date.parse(value)).filter(Number.isFinite)
  return times.length ? new Date(Math.max(...times)).toISOString() : null
}

function ticketReport(ticket, data, rows) {
  const runs = rows.map(attemptRow)
  const stages = costStageTotals(runs)
  const retries = runs.filter(run => run.tryIndex > 0)
  const known = retries.filter(run => run.costUsd !== null)
  const attributed = runs.reduce((total, run) => total + (run.costUsd ?? 0), 0)
  // The ticket counts each session once. What no attempt carries is the cost of sessions that several of them share.
  const rest = data.costUsd === null ? null : costRound(data.costUsd - attributed)
  return {
    ticket, delivered:data.delivered, costUsd:data.costUsd,
    tokens:data.tokens.attempts ? tokensOf(data.tokens) : null,
    attempts:data.attempts, returns:data.returns,
    retryCostUsd:!retries.length ? 0 : known.length ? costRound(known.reduce((total, run) => total + run.costUsd, 0)) : null,
    unattributedCostUsd:rest === null ? null : rest < 0.000005 ? 0 : rest,
    missing:runs.filter(run => run.costUsd === null && !run.costShared).length,
    models:data.models, lastAt:lastActivity(rows), stages, runs,
  }
}

export function costReport(insights) {
  const rows = new Map()
  for (const row of insights.attempts) {
    if (!rows.has(row.ticket)) rows.set(row.ticket, [])
    rows.get(row.ticket).push(row)
  }
  const tickets = sortCostTickets(Object.entries(insights.tickets)
    .map(([ticket, data]) => ticketReport(ticket, data, rows.get(ticket) ?? [])), 'cost')
  return {...summarizeCosts(tickets), tickets}
}
