// Sums of the cost view. The server builds its report with them and the page runs them again over the attempts of a
// period and a stage, so the numbers on screen always agree. This file is inlined into the page: no imports.
// A cost that is unknown stays null. It never becomes zero.
//
// A ticket comes with its attempts (`runs`) and the sessions several of them shared (`shared`). The cost of a shared
// session cannot be split between its attempts. It belongs to a stage, or to a model, only when all of them agree.
//
// Two figures say where money may be going without a result: attempts that did not succeed (blocked or failed), and
// attempts of a stage that had already passed. An attempt can be both, so they are never added. Rejections are kept
// apart: a review or QA that asks for changes did its job. An attempt that never ran costs nothing and is not missing
// data.
export const costRound = value => Math.round(value * 1e6) / 1e6
const costSum = list => costRound(list.reduce((total, value) => total + value, 0))
/** The sum of the known values, or null when none is known. */
const costKnown = list => {
  const known = list.filter(value => value !== null)
  return known.length ? costSum(known) : null
}
const costKinds = ['failed', 'rejected', 'repeated']
/** The sum over parts of one kind: zero without such attempts, unknown when none of them reports a cost. */
const costOfKind = (parts, kind) => costKnown(parts.map(part => part[kind + 'Attempts'] ? part[kind + 'CostUsd'] : null)) ??
  (parts.some(part => part[kind + 'Attempts']) ? null : 0)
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
/** When an attempt started, or was queued when it never did. */
export const costRunStart = run => run.runningAt ?? run.queuedAt ?? run.endedAt
const passed = run => run.outcome === 'succeeded' || run.outcome === 'completed'
export const costKindOf = {
  failed:run => !run.notRun && (run.outcome === 'blocked' || run.outcome === 'failed'),
  rejected:run => !run.notRun && run.outcome === 'rejected',
  repeated:run => !run.notRun && run.repeated === true,
}
/**
 * Marks the attempts of a stage that an earlier attempt of the ticket had already passed. It takes the whole history,
 * so it must run before any filter.
 */
export function costMarkRepeats(runs) {
  const done = new Set()
  const at = run => Date.parse(run.queuedAt ?? costRunStart(run)) || 0
  for (const run of [...runs].sort((a, b) => at(a) - at(b))) {
    run.repeated = done.has(run.stage)
    if (passed(run)) done.add(run.stage)
  }
  return runs
}
/** The models of one attempt as one name, so an attempt that used two of them is counted once. '' is unknown. */
export const costModelName = run => run.models.join(' + ')

/** Local midnight of a calendar date; a day past the end of its month rolls over. A day of 23 or 25 hours is one day. */
function costMidnight(year, month, day) {
  const date = new Date(0)
  date.setFullYear(year, month, day)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}
const costDayFrom = (time, add = 0) => {
  const date = new Date(time)
  return costMidnight(date.getFullYear(), date.getMonth(), date.getDate() + add)
}
/** The value of a date input, or null when it is empty. */
const costDate = text => {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text ?? '')
  return parts ? costMidnight(Number(parts[1]), parts[2] - 1, Number(parts[3])) : null
}

/**
 * The days a period covers in local time, as [from, to); null is no limit. `period` is '1' (today), 'ayer', '7' or
 * '30' (today and the days before it), '0' (all) or 'range', which takes `since` and `until`, both days included.
 */
export function costRange({period = '0', since = '', until = '', now = 0} = {}) {
  if (period === 'range') {
    const from = costDate(since), last = costDate(until)
    return {from, to:last === null ? null : costDayFrom(last, 1), invalid:from !== null && last !== null && from > last}
  }
  if (period === 'ayer') return {from:costDayFrom(now, -1), to:costDayFrom(now), invalid:false}
  const days = Number(period)
  return days ? {from:costDayFrom(now, 1 - days), to:costDayFrom(now, 1), invalid:false} : {from:null, to:null, invalid:false}
}

const costPad = value => String(value).padStart(2, '0')
export function costDayText(time) {
  const date = new Date(time)
  return costPad(date.getDate()) + '/' + costPad(date.getMonth() + 1) + '/' + date.getFullYear()
}
export function costTimeText(time) {
  const date = new Date(time)
  return costDayText(time) + ' ' + costPad(date.getHours()) + ':' + costPad(date.getMinutes())
}
/** First and last activity in words; the second day is left out when it is the first. */
export function costSpanText(first, last) {
  if (!first || !last) return ''
  const from = costTimeText(first), to = costTimeText(last)
  if (from === to) return from
  return from + ' a ' + (costDayText(first) === costDayText(last) ? to.slice(-5) : to)
}
/** The dates in effect. With no limits they are those of the activity in the data. */
export function costRangeText({from, to, invalid}, tickets = []) {
  if (invalid) return ''
  const days = (first, last) => costDayText(first) === costDayText(last) ? costDayText(first)
    : costDayText(first) + ' al ' + costDayText(last)
  if (from !== null && to !== null) return days(from, costDayFrom(to, -1))
  if (from !== null) return 'desde ' + costDayText(from)
  if (to !== null) return 'hasta ' + costDayText(costDayFrom(to, -1))
  const times = key => tickets.map(ticket => Date.parse(ticket[key])).filter(Number.isFinite)
  const first = times('firstAt'), last = times('lastAt')
  return first.length && last.length ? days(Math.min(...first), Math.max(...last)) : ''
}

/** Whether a time is in a range; without limits every one is, even an unknown one. */
function costWithin({from, to}) {
  return at => {
    if (from === null && to === null) return true
    const time = Date.parse(at)
    return (from === null || time >= from) && (to === null || time < to)
  }
}

/** Per stage totals of the attempts and shared sessions of one ticket. */
function costStages(runs, sessions) {
  const names = [...new Set(runs.map(run => run.stage))]
  return Object.fromEntries(names.map(name => {
    const mine = runs.filter(run => run.stage === name)
    const own = sessions.filter(session => session.stages.length === 1 && session.stages[0] === name)
    const ran = mine.filter(run => !run.notRun)
    const kinds = costKinds.flatMap(kind => {
      const some = mine.filter(costKindOf[kind])
      // A shared session cannot be split, so its attempts are counted apart and add nothing here.
      return [[kind + 'CostUsd', some.length ? costKnown(some.map(run => run.costUsd)) : 0], [kind + 'Attempts', some.length],
        [kind + 'Unpriced', costCount(some, run => run.costUsd === null)]]
    })
    return [name, {
      attempts:mine.length,
      costUsd:costKnown([...mine.map(run => run.costUsd), ...own.map(session => session.costUsd)]),
      attributedCostUsd:costKnown(mine.map(run => run.costUsd)),
      sharedCostUsd:costKnown(own.map(session => session.costUsd)),
      ...Object.fromEntries(kinds),
      notRunAttempts:mine.length - ran.length,
      sharedAttempts:costCount(mine, run => run.costShared),
      missingAttempts:costCount(ran, run => run.costUsd === null && !run.costShared),
      runMin:costMinutes(mine.map(run => run.runMin)),
      tokens:costTokens(mine.map(run => run.tokens)),
      models:[...new Set(ran.map(costModelName))].sort(),
    }]
  }))
}

/** The figures of a list of stages. */
const costFigures = parts => Object.fromEntries(costKinds.flatMap(kind => [[kind + 'CostUsd', costOfKind(parts, kind)],
  [kind + 'Attempts', costTotalOf(parts, kind + 'Attempts')], [kind + 'Unpriced', costTotalOf(parts, kind + 'Unpriced')]]))

/** One ticket over the attempts and shared sessions that are in view. */
function costTicket(ticket, runs, sessions, returns) {
  const stages = costStages(runs, sessions)
  const costUsd = costKnown([...runs.map(run => run.costUsd), ...sessions.map(session => session.costUsd)])
  const times = list => list.map(Date.parse).filter(Number.isFinite)
  const starts = times(runs.map(costRunStart)), ends = times(runs.map(costRunAt))
  return {
    ticket:ticket.ticket, delivered:ticket.delivered, costUsd,
    tokens:costTokens(runs.map(run => run.tokens)),
    attempts:runs.length, returns,
    ...costFigures(Object.values(stages)),
    // What no stage carries: sessions shared by attempts of several stages.
    unattributedCostUsd:costUsd === null ? null : costSum(sessions.filter(session => session.stages.length > 1).map(session => session.costUsd)),
    sharedAttempts:costCount(runs, run => run.costShared),
    missing:costCount(runs, run => run.costUsd === null && !run.costShared && !run.notRun),
    models:[...new Set(runs.flatMap(run => run.models))].sort(),
    firstAt:starts.length ? new Date(Math.min(...starts)).toISOString() : null,
    lastAt:ends.length ? new Date(Math.max(...ends)).toISOString() : null,
    stages, runs, shared:sessions,
  }
}

const costMerge = parts => ({
  ...Object.fromEntries(['attempts', 'notRunAttempts', 'sharedAttempts', 'missingAttempts'].map(key => [key, costTotalOf(parts, key)])),
  costUsd:costKnown(parts.map(part => part.costUsd)),
  attributedCostUsd:costKnown(parts.map(part => part.attributedCostUsd)),
  sharedCostUsd:costKnown(parts.map(part => part.sharedCostUsd)),
  ...costFigures(parts),
})

/** Attempts and cost per model. A shared session of several models belongs to none of them. */
function costModels(tickets) {
  const models = new Map(), mixed = []
  const model = name => {
    if (!models.has(name)) models.set(name, {runs:[], sessions:[]})
    return models.get(name)
  }
  for (const ticket of tickets) {
    for (const run of ticket.runs) if (!run.notRun) model(costModelName(run)).runs.push(run)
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
  const undelivered = tickets.filter(ticket => !ticket.delivered)
  return {
    totals:{
      costUsd:costKnown(tickets.map(ticket => ticket.costUsd)),
      tickets:tickets.length, ticketsWithCost:costed.length, meanUsd, medianUsd,
      delivered:costCount(tickets, ticket => ticket.delivered), deliveredWithCost:delivered.length, meanDeliveredUsd, medianDeliveredUsd,
      ...costFigures(Object.values(stages)),
      // Delivered or not is what the ticket is now, not what it was in the period.
      undelivered:undelivered.length, undeliveredUsd:undelivered.length ? costKnown(undelivered.map(ticket => ticket.costUsd)) : 0,
      // The cost of single attempts: the base of the shares of the two figures.
      attributedCostUsd:all.attributedCostUsd,
      unattributedCostUsd:costKnown(tickets.map(ticket => ticket.unattributedCostUsd)),
      sharedAttempts:all.sharedAttempts, missingAttempts:all.missingAttempts, notRunAttempts:all.notRunAttempts,
    },
    stages,
    ...costModels(tickets),
  }
}

/**
 * What a period and a stage leave of the report. A shared session counts whole at its last activity: `earlierSharedUsd`
 * is what of those began before the period, and `laterSharedUsd` is that of the sessions of attempts in view that went
 * on after it. With a stage, a session shared across stages is left out, in `leftOutUsd`.
 */
export function costView(tickets, {period = '0', since = '', until = '', stage = '', now = 0} = {}) {
  const range = costRange({period, since, until, now})
  const {from} = range
  const inPeriod = costWithin(range)
  const before = run => from !== null && Date.parse(costRunAt(run)) < from
  const leftOut = [], earlier = [], later = []
  const shown = range.invalid ? [] : tickets.flatMap(ticket => {
    const dated = ticket.runs.filter(run => inPeriod(costRunAt(run)))
    const runs = stage ? dated.filter(run => run.stage === stage) : dated
    const sessions = []
    ticket.shared.forEach((session, index) => {
      const seen = costCount(runs, run => run.sharedSession === index)
      if (!inPeriod(session.lastAt)) return seen && later.push(session.costUsd)
      if (stage && !session.stages.includes(stage)) return
      if (stage && session.stages.length > 1) return leftOut.push(session.costUsd)
      sessions.push(session)
      if (seen < session.attempts) earlier.push(session.costUsd)
    })
    if (!runs.length) return []
    // Returns of the period: those the ticket reached in it, less the ones it already had.
    const reached = list => Math.max(0, ...list.map(run => run.returnIndex))
    const returns = stage ? null : Math.max(0, reached(dated) - reached(ticket.runs.filter(before)))
    return [costTicket(ticket, runs, sessions, returns)]
  })
  return {...summarizeCosts(shown), tickets:shown, range, leftOutUsd:costKnown(leftOut),
    earlierSharedUsd:costKnown(earlier), laterSharedUsd:costKnown(later)}
}

/** The cost per model over several parts of a session or of the operator. */
function costSpent(parts) {
  const models = new Map()
  for (const part of parts) for (const [name, usd] of Object.entries(part.models)) models.set(name, costRound((models.get(name) ?? 0) + usd))
  return Object.fromEntries([...models].sort(([, a], [, b]) => b - a))
}

/**
 * What a range leaves of the operator's sessions, the most expensive first. Each run of a session counts when it
 * ended, as an attempt does. The operator has no stages. Unknown cost stays null.
 */
export function costOperator(operator, range) {
  const inPeriod = costWithin(range)
  const sessions = range.invalid ? [] : operator.sessions.flatMap(session => {
    const steps = session.steps.filter(step => inPeriod(step.at))
    if (!steps.length) return []
    const costUsd = costKnown(steps.map(step => step.costUsd))
    const times = steps.map(step => Date.parse(step.at)).filter(Number.isFinite)
    const models = costSpent(steps)
    return [{
      task:session.task, whole:session.whole, costUsd,
      partial:costUsd !== null && steps.some(step => step.costUsd === null),
      turns:costTotalOf(steps, 'turns'), tokens:costKnown(steps.map(step => step.tokens)), models,
      // Without a cost there is no spend per model: the models of the replies still say which did the work.
      used:Object.keys(models).length ? Object.keys(models) : [...new Set(steps.flatMap(step => step.used))].sort(),
      firstAt:times.length ? new Date(Math.min(...times)).toISOString() : null,
      lastAt:times.length ? new Date(Math.max(...times)).toISOString() : null,
    }]
  }).sort((a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1) || (Date.parse(b.lastAt) || 0) - (Date.parse(a.lastAt) || 0))
  const byTask = new Map()
  for (const session of sessions) if (session.task)
    byTask.set(session.task, costKnown([byTask.get(session.task) ?? null, session.costUsd]))
  return {
    sessions, byTask,
    costUsd:costKnown(sessions.map(session => session.costUsd)),
    withoutCost:costCount(sessions, session => session.costUsd === null),
    partial:costCount(sessions, session => session.partial),
    // Counted whole at their last activity, which only matters under a date filter.
    whole:range.from === null && range.to === null ? 0 : costCount(sessions, session => session.whole && session.costUsd !== null),
    models:costSpent(sessions),
  }
}

/** 'yes' keeps the delivered tickets and 'no' the others; anything else keeps them all. */
export const costByDelivery = (tickets, delivery) =>
  delivery ? tickets.filter(ticket => ticket.delivered === (delivery === 'yes')) : tickets

/**
 * The tickets that cost more than twice the median delivered one. It takes the report without filters, so the mark
 * stays put when they change. Under five delivered tickets with a cost there is no median worth comparing with.
 */
export function costExpensive(tickets) {
  const costs = tickets.filter(ticket => ticket.delivered && ticket.costUsd !== null).map(ticket => ticket.costUsd)
    .sort((a, b) => a - b)
  if (costs.length < 5) return null
  const medianUsd = costs[Math.ceil(costs.length / 2) - 1], thresholdUsd = costRound(2 * medianUsd)
  return {medianUsd, thresholdUsd,
    costs:new Map(tickets.filter(ticket => ticket.costUsd > thresholdUsd).map(ticket => [ticket.ticket, ticket.costUsd]))}
}

/** 'recent' is by last activity; anything else is the most expensive first, unknown costs last. */
export function sortCostTickets(tickets, order) {
  const at = ticket => Date.parse(ticket.lastAt) || 0
  const byName = (a, b) => a.ticket < b.ticket ? -1 : a.ticket > b.ticket ? 1 : 0
  return [...tickets].sort(order === 'recent' ? (a, b) => at(b) - at(a) || byName(a, b)
    : (a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1) || byName(a, b))
}
