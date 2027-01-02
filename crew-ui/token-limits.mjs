// Context cap per session and token budget per ticket. Limits are checked between agents: a flow over one
// pauses before its next agent starts. A running session is never interrupted; at launch, the cap also sets
// when Claude Code compacts it.
import {readFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {dirname, join} from 'node:path'
import {buildAttempts, enrichAttempts, indexTranscripts, loadRules, median, readFlowInputs} from './insights.mjs'

export const sessionCapReason = 'Session input cap exceeded'
export const ticketBudgetReason = 'Ticket token budget exceeded'
export const limitReasons = [sessionCapReason, ticketBudgetReason]

// minFreeGb is the free disk space a start needs: it limits no tokens and changes nothing in a launch.
const keys = ['sessionInputTokens', 'ticketTokens', 'ticketMedianRatio', 'commandOutputChars', 'minFreeGb']
const decimals = ['ticketMedianRatio', 'minFreeGb']
// What Claude Code accepts for bashOutputMaxChars.
const outputChars = [4000, 128000]
// Claude Code raises a smaller window to the minimum. The maximum is its own default on 1M models.
const compactWindows = [100000, 400000]
const minDelivered = 5
const proposalDays = 14

/** The `limits` object of workflow.json. Every key is optional and off when absent. */
export function parseLimits(limits) {
  if (limits === undefined) return null
  if (!limits || typeof limits !== 'object' || Array.isArray(limits) || Object.entries(limits).some(([key, value]) =>
    !keys.includes(key) || !(decimals.includes(key) ?Number.isFinite(value) : Number.isSafeInteger(value)) || value <= 0))
    throw Error('Invalid workflow limits')
  const {commandOutputChars: chars} = limits
  if (chars !== undefined && (chars < outputChars[0] || chars > outputChars[1])) throw Error('Invalid workflow limits')
  return Object.keys(limits).length ? {...limits} : null
}

/** What the limits change in a Claude Code launch: its compaction window and its settings. */
export function launchLimits({sessionInputTokens: cap, commandOutputChars: chars} = {}) {
  const [min, max] = compactWindows
  return {
    compactWindow: cap ? Math.max(min, Math.min(max, Math.floor(0.9 * cap))) : null,
    settings: chars ? {bashOutputMaxChars: chars} : null,
  }
}

// The autopilot names later rounds of a ticket `<key>-r2`, `<key>-r3`. They are all the same ticket.
const ticketKey = task => task.replace(/-r\d{1,3}$/, '')

// Read from the stored insights: transcripts of other tickets are never recomputed at launch. The report lists
// each round apart, so they are added up here to compare a whole ticket with whole tickets.
function deliveredMedian(state) {
  try {
    const {tickets} = JSON.parse(readFileSync(join(state, 'optimization', 'insights.json'), 'utf8'))
    const whole = new Map()
    for (const [name, round] of Object.entries(tickets)) {
      const ticket = whole.get(ticketKey(name)) ?? {delivered: false, attempts: 0, total: 0}
      ticket.delivered ||= round.delivered === true
      ticket.attempts += round.tokens?.attempts ?? 0
      ticket.total += round.tokens?.total ?? 0
      whole.set(ticketKey(name), ticket)
    }
    const totals = [...whole.values()].filter(ticket => ticket.delivered && ticket.attempts > 0).map(ticket => ticket.total)
    const middle = totals.length >= minDelivered ? median(totals) : null
    return middle > 0 ? middle : null
  } catch { return null }
}

/** The tokens one ticket may use, or null. With both settings, the lower budget applies. */
export function ticketBudget(state, limits) {
  const median = limits.ticketMedianRatio ? deliveredMedian(state) : null
  const budgets = [limits.ticketTokens, median && Math.floor(limits.ticketMedianRatio * median)].filter(Boolean)
  return budgets.length ? Math.min(...budgets) : null
}

/** The flows of one ticket and their attempts, every round, archived and discarded run included, oldest attempt first. */
function ticketHistory(state, task, home) {
  const rules = loadRules()
  const key = ticketKey(task)
  // A discarded run spent its tokens too: without it, discarding and starting again would reset the budget.
  const flows = readFlowInputs(state,{discarded:true}).flatMap(file => {
    try {
      const doc = JSON.parse(file.raw.toString('utf8'))
      return typeof doc?.session === 'string' && ticketKey(doc.session) === key && Array.isArray(doc.timeline)
        ? [{file: file.path, doc}] : []
    } catch { return [] }
  })
  const {attempts} = buildAttempts(flows, {since: null, until: null}, rules)
  enrichAttempts(attempts, indexTranscripts(home), {maxBytes: rules.limits.maxTranscriptBytes})
  attempts.sort((a, b) => (Date.parse(a.runningAt) || 0) - (Date.parse(b.runningAt) || 0))
  return {docs: flows.map(flow => flow.doc), attempts}
}

/**
 * The limit the next agent of this run would start over, or null. A missing or oversized transcript counts as
 * unknown, never as zero, and never blocks by itself.
 */
export function limitBreach(state, run, limits, {home = homedir()} = {}) {
  // An answer to a design is never held back: the person's text would be lost.
  if (!limits || run.humanResume) return null
  const budget = ticketBudget(state, limits)
  if (!limits.sessionInputTokens && !budget) return null
  const {docs, attempts} = ticketHistory(state, run.task, home)
  // What a person accepted in an earlier round still holds in the next one.
  const accepted = [...docs, run].map(doc => doc.limitAccepted ?? {})
  const unknown = attempts.filter(row => row.attemptId !== run.jobId && row.runningAt && !row.tokens).length
  const previous = attempts.filter(row => row.attemptId !== run.jobId && Number.isFinite(row.peakInput)).at(-1)
  if (limits.sessionInputTokens && previous?.peakInput > limits.sessionInputTokens && !accepted.some(item => item.session === previous.attemptId))
    return {kind: 'session', used: previous.peakInput, cap: limits.sessionInputTokens, attemptId: previous.attemptId, unknown}
  if (!budget) return null
  const used = attempts.reduce((total, row) => total + (row.tokens?.total ?? 0), 0)
  // A person who continued the ticket gave it one more budget from what it had used.
  const cap = Math.max(budget, ...accepted.map(item => item.ticket ?? 0))
  return used > cap ? {kind: 'ticket', used, cap, budget, unknown} : null
}

/** A person's retry accepts the overrun: that attempt's context, or one more ticket budget. */
export function acceptLimit(run) {
  const {limit} = run
  if (!limit) return ''
  run.limitAccepted = {...run.limitAccepted,
    ...(limit.kind === 'session' ? {session: limit.attemptId} : {ticket: limit.used + limit.budget})}
  return limit.kind + ' used=' + limit.used + ' cap=' + limit.cap
}

/** Asks the owner to split a ticket over budget. One open proposal per ticket, whatever its round. */
export async function proposeSplit(state, run) {
  const {listHumanActions, proposeHumanAction} = await import('./human-actions.mjs')
  const workspace = dirname(state)
  const key = ticketKey(run.task)
  const title = 'Dividir ' + key + ' en tickets más chicos'
  const open = await listHumanActions({workspace, state})
  if (open.some(item => item.status === 'proposed' && item.title === title)) return
  const {used, cap} = run.limit
  await proposeHumanAction({workspace, state, createdBy: {session: 'crew-limits', role: 'crew'}, args: {
    task: run.task, title, kind: 'manual',
    why: 'El ticket usó ' + used + ' tokens y tiene permitidos ' + cap + '. El flujo quedó en pausa antes del paso siguiente.',
    payload: {instructions: 'Revisa lo que falta de la tarea ' + key + ' y divídelo en tickets más chicos, cada uno con su ' +
      'resultado verificable. No borres ni cierres el trabajo ya hecho.'},
    expectedProof: 'Los tickets nuevos, enlazados desde el original.',
    expiresAt: new Date(Date.now() + proposalDays * 86400000).toISOString(),
  }})
}
