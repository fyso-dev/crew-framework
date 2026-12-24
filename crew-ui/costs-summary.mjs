// Sums of the cost view. The server builds its report with them and the page runs them again over the tickets of a
// period, so the numbers on screen always agree. This file is inlined into the page: no imports.
// A cost that is unknown stays null. It never becomes zero.
export const costRound = value => Math.round(value * 1e6) / 1e6
const costSum = list => costRound(list.reduce((total, value) => total + value, 0))
/** The sum of the known values, or null when none is known. */
const costKnown = list => {
  const known = list.filter(value => value !== null)
  return known.length ? costSum(known) : null
}
/** Without retries their cost is zero; retries of which none reports a cost have an unknown one. */
const costOfRetries = parts => costKnown(parts.map(part => part.retries ? part.retryCostUsd : null)) ??
  (parts.some(part => part.retries) ? null : 0)

const costStage = () => ({attempts:0, costUsd:null, retries:0, retryCostUsd:0, sharedAttempts:0, missingAttempts:0})

/** Per stage totals of attempt rows. A shared session cost belongs to no stage. */
export function costStageTotals(rows) {
  const stages = new Map()
  for (const row of rows) {
    if (!stages.has(row.stage)) stages.set(row.stage, [])
    stages.get(row.stage).push(row)
  }
  return Object.fromEntries([...stages].map(([name, mine]) => {
    const retries = mine.filter(row => row.tryIndex > 0)
    return [name, {attempts:mine.length, costUsd:costKnown(mine.map(row => row.costUsd)), retries:retries.length,
      retryCostUsd:retries.length ? costKnown(retries.map(row => row.costUsd)) : 0,
      sharedAttempts:mine.filter(row => row.costShared).length,
      missingAttempts:mine.filter(row => row.costUsd === null && !row.costShared).length}]
  }))
}

/** Totals and stages of a list of report tickets. */
export function summarizeCosts(tickets) {
  const parts = new Map()
  for (const ticket of tickets) for (const [name, stage] of Object.entries(ticket.stages)) {
    if (!parts.has(name)) parts.set(name, [])
    parts.get(name).push(stage)
  }
  const stages = Object.fromEntries([...parts].sort(([a], [b]) => a < b ? -1 : 1).map(([name, mine]) => {
    const total = costStage()
    for (const key of ['attempts', 'retries', 'sharedAttempts', 'missingAttempts']) total[key] = mine.reduce((sum, part) => sum + part[key], 0)
    total.costUsd = costKnown(mine.map(part => part.costUsd))
    total.retryCostUsd = costOfRetries(mine)
    return [name, total]
  }))
  const costed = tickets.filter(ticket => ticket.costUsd !== null)
  const delivered = costed.filter(ticket => ticket.delivered).map(ticket => ticket.costUsd).sort((a, b) => a - b)
  return {
    totals:{
      costUsd:costKnown(tickets.map(ticket => ticket.costUsd)),
      tickets:tickets.length, ticketsWithCost:costed.length,
      delivered:tickets.filter(ticket => ticket.delivered).length, deliveredWithCost:delivered.length,
      meanDeliveredUsd:delivered.length ? costRound(costSum(delivered) / delivered.length) : null,
      // Nearest rank, as the percentiles of the insights.
      medianDeliveredUsd:delivered.length ? delivered[Math.ceil(delivered.length / 2) - 1] : null,
      retryCostUsd:costOfRetries(Object.values(stages)),
      attributedCostUsd:costKnown(Object.values(stages).map(stage => stage.costUsd)),
      unattributedCostUsd:costKnown(tickets.map(ticket => ticket.unattributedCostUsd)),
      sharedAttempts:Object.values(stages).reduce((sum, stage) => sum + stage.sharedAttempts, 0),
      missingAttempts:Object.values(stages).reduce((sum, stage) => sum + stage.missingAttempts, 0),
    },
    stages,
  }
}

/** Tickets whose last activity is within the given days; 0 days means all of them. */
export function costTicketsSince(tickets, days, now) {
  if (!days) return tickets
  const from = now - days * 86400000
  return tickets.filter(ticket => Date.parse(ticket.lastAt) >= from)
}

/** 'recent' is by last activity; anything else is the most expensive first, unknown costs last. */
export function sortCostTickets(tickets, order) {
  const at = ticket => Date.parse(ticket.lastAt) || 0
  const byName = (a, b) => a.ticket < b.ticket ? -1 : a.ticket > b.ticket ? 1 : 0
  return [...tickets].sort(order === 'recent' ? (a, b) => at(b) - at(a) || byName(a, b)
    : (a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1) || byName(a, b))
}
