// Sums of the cost view. The server builds its report with them and the page runs them again over the attempts of a
// period and a stage, so the numbers on screen always agree. This file is inlined into the page: no imports.
// A cost that is unknown stays null. It never becomes zero.
//
// A ticket comes with its attempts (`runs`) and the sessions several of them shared (`shared`). The cost of a shared
// session cannot be split between its attempts. It belongs to a stage, or to a model, only when all of them agree.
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
const costCount = (list, test) => list.filter(test).length
const costTotalOf = (list, key) => list.reduce((total, item) => total + item[key], 0)
const costMinutes = list => {
  const known = list.filter(value => value !== null)
  return known.length ? costRound(known.reduce((total, value) => total + value, 0)) : null
}
const tokenKinds = ['total', 'input', 'cacheRead', 'cacheWrite', 'output']
const costTokens = list => {
  const known = list.filter(value => value !== null)
  return known.length ? Object.fromEntries(tokenKinds.map(key => [key, costTotalOf(known, key)])) : null
}

/** When an attempt counts: at its end, else at its start, else when it was queued. */
export const costRunAt = run => run.endedAt ?? run.runningAt ?? run.queuedAt
/** The models of one attempt as one name, so an attempt that used two of them is counted once. '' is unknown. */
export const costModelName = run => run.models.join(' + ')

/** Start of a period in local time: 1 is today, 7 today and the six days before; 0 is no limit. */
export function costPeriodStart(days, now) {
  if (!days) return null
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  start.setDate(start.getDate() - (days - 1))
  return start.getTime()
}

/** Per stage totals of the attempts and shared sessions of one ticket. */
function costStages(runs, sessions) {
  const names = [...new Set(runs.map(run => run.stage))]
  return Object.fromEntries(names.map(name => {
    const mine = runs.filter(run => run.stage === name)
    const own = sessions.filter(session => session.stages.length === 1 && session.stages[0] === name)
    const retries = mine.filter(run => run.tryIndex > 0)
    return [name, {
      attempts:mine.length,
      costUsd:costKnown([...mine.map(run => run.costUsd), ...own.map(session => session.costUsd)]),
      attributedCostUsd:costKnown(mine.map(run => run.costUsd)),
      sharedCostUsd:costKnown(own.map(session => session.costUsd)),
      retries:retries.length,
      // A shared session is not counted as retry spend: how much of it the retries used is not known.
      retryCostUsd:retries.length ? costKnown(retries.map(run => run.costUsd)) : 0,
      sharedAttempts:costCount(mine, run => run.costShared),
      missingAttempts:costCount(mine, run => run.costUsd === null && !run.costShared),
      runMin:costMinutes(mine.map(run => run.runMin)),
      tokens:costTokens(mine.map(run => run.tokens)),
      models:[...new Set(mine.map(costModelName))].sort(),
    }]
  }))
}

/** One ticket over the attempts and shared sessions that are in view. */
function costTicket(ticket, runs, sessions, returns) {
  const stages = costStages(runs, sessions)
  const costUsd = costKnown([...runs.map(run => run.costUsd), ...sessions.map(session => session.costUsd)])
  const times = runs.map(run => Date.parse(costRunAt(run))).filter(Number.isFinite)
  return {
    ticket:ticket.ticket, delivered:ticket.delivered, costUsd,
    tokens:costTokens(runs.map(run => run.tokens)),
    attempts:runs.length, returns,
    retries:costCount(runs, run => run.tryIndex > 0),
    retryCostUsd:costOfRetries(Object.values(stages)),
    // What no stage carries: sessions shared by attempts of several stages.
    unattributedCostUsd:costUsd === null ? null : costSum(sessions.filter(session => session.stages.length > 1).map(session => session.costUsd)),
    sharedAttempts:costCount(runs, run => run.costShared),
    missing:costCount(runs, run => run.costUsd === null && !run.costShared),
    models:[...new Set(runs.flatMap(run => run.models))].sort(),
    lastAt:times.length ? new Date(Math.max(...times)).toISOString() : null,
    stages, runs, shared:sessions,
  }
}

const costMerge = parts => ({
  ...Object.fromEntries(['attempts', 'retries', 'sharedAttempts', 'missingAttempts'].map(key => [key, costTotalOf(parts, key)])),
  costUsd:costKnown(parts.map(part => part.costUsd)),
  attributedCostUsd:costKnown(parts.map(part => part.attributedCostUsd)),
  sharedCostUsd:costKnown(parts.map(part => part.sharedCostUsd)),
  retryCostUsd:costOfRetries(parts),
})

/** Attempts and cost per model. A shared session of several models belongs to none of them. */
function costModels(tickets) {
  const models = new Map(), mixed = []
  const model = name => {
    if (!models.has(name)) models.set(name, {runs:[], sessions:[]})
    return models.get(name)
  }
  for (const ticket of tickets) {
    for (const run of ticket.runs) model(costModelName(run)).runs.push(run)
    for (const session of ticket.shared) {
      if (session.models.length === 1) model(session.models[0]).sessions.push(session.costUsd)
      else mixed.push(session.costUsd)
    }
  }
  return {
    mixedModelsUsd:costKnown(mixed),
    models:Object.fromEntries([...models].sort(([a], [b]) => a < b ? -1 : 1).map(([name, {runs, sessions}]) => [name, {
      attempts:runs.length, costUsd:costKnown([...runs.map(run => run.costUsd), ...sessions]),
      sharedAttempts:costCount(runs, run => run.costShared),
      missingAttempts:costCount(runs, run => run.costUsd === null && !run.costShared),
    }])),
  }
}

/** Totals, stages and models of a list of report tickets. */
export function summarizeCosts(tickets) {
  const parts = new Map()
  for (const ticket of tickets) for (const [name, stage] of Object.entries(ticket.stages)) {
    if (!parts.has(name)) parts.set(name, [])
    parts.get(name).push(stage)
  }
  const stages = Object.fromEntries([...parts].sort(([a], [b]) => a < b ? -1 : 1).map(([name, mine]) => [name, costMerge(mine)]))
  const costed = tickets.filter(ticket => ticket.costUsd !== null)
  const spread = list => {
    const sorted = list.map(ticket => ticket.costUsd).sort((a, b) => a - b)
    // Nearest rank, as the percentiles of the insights.
    return sorted.length ? [costRound(costSum(sorted) / sorted.length), sorted[Math.ceil(sorted.length / 2) - 1]] : [null, null]
  }
  const delivered = costed.filter(ticket => ticket.delivered)
  const [meanUsd, medianUsd] = spread(costed)
  const [meanDeliveredUsd, medianDeliveredUsd] = spread(delivered)
  const all = costMerge(Object.values(stages))
  return {
    totals:{
      costUsd:costKnown(tickets.map(ticket => ticket.costUsd)),
      tickets:tickets.length, ticketsWithCost:costed.length, meanUsd, medianUsd,
      delivered:costCount(tickets, ticket => ticket.delivered), deliveredWithCost:delivered.length, meanDeliveredUsd, medianDeliveredUsd,
      retryCostUsd:all.retryCostUsd,
      // The cost of single attempts: the base of the retry share.
      attributedCostUsd:all.attributedCostUsd,
      unattributedCostUsd:costKnown(tickets.map(ticket => ticket.unattributedCostUsd)),
      sharedAttempts:all.sharedAttempts, missingAttempts:all.missingAttempts,
    },
    stages,
    ...costModels(tickets),
  }
}

/**
 * What a period and a stage leave of the report. A shared session counts whole at its last activity; `earlierSharedUsd`
 * is what of those began before the period. With a stage, a session shared across stages is left out, in `leftOutUsd`.
 */
export function costView(tickets, {days = 0, stage = '', now = 0} = {}) {
  const from = costPeriodStart(days, now)
  const inPeriod = at => from === null || Date.parse(at) >= from
  const leftOut = [], earlier = []
  const shown = tickets.flatMap(ticket => {
    const dated = ticket.runs.filter(run => inPeriod(costRunAt(run)))
    const runs = stage ? dated.filter(run => run.stage === stage) : dated
    const sessions = []
    ticket.shared.forEach((session, index) => {
      if (!inPeriod(session.lastAt) || stage && !session.stages.includes(stage)) return
      if (stage && session.stages.length > 1) return leftOut.push(session.costUsd)
      sessions.push(session)
      if (costCount(runs, run => run.sharedSession === index) < session.attempts) earlier.push(session.costUsd)
    })
    if (!runs.length) return []
    // Returns of the period: those the ticket reached in it, less the ones it already had.
    const reached = list => Math.max(0, ...list.map(run => run.returnIndex))
    const returns = stage ? null : Math.max(0, reached(dated) - reached(ticket.runs.filter(run => !inPeriod(costRunAt(run)))))
    return [costTicket(ticket, runs, sessions, returns)]
  })
  return {...summarizeCosts(shown), tickets:shown, leftOutUsd:costKnown(leftOut), earlierSharedUsd:costKnown(earlier)}
}

/** 'recent' is by last activity; anything else is the most expensive first, unknown costs last. */
export function sortCostTickets(tickets, order) {
  const at = ticket => Date.parse(ticket.lastAt) || 0
  const byName = (a, b) => a.ticket < b.ticket ? -1 : a.ticket > b.ticket ? 1 : 0
  return [...tickets].sort(order === 'recent' ? (a, b) => at(b) - at(a) || byName(a, b)
    : (a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1) || byName(a, b))
}
