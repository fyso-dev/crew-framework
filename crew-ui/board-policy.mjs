import {identityPattern} from './operator.mjs'

const day = 24 * 60 * 60 * 1000
const repoPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const loginPattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,98}[A-Za-z0-9])?$/
const itemPattern = /^[A-Za-z0-9_:=+\/-]{1,200}$/
const ticketPattern = /^[A-Z][A-Z0-9]{0,19}-[1-9]\d{0,14}$/
const asObject = value => value && typeof value === 'object' && !Array.isArray(value)
const count = value => Number.isSafeInteger(value) && value >= 0
const issueNumber = value => count(value) && value > 0 ? value : null
const ordered = array => [...new Set(array)].sort()
const list = value => Array.isArray(value) ? value : []
const named = (value, length = 200) => typeof value === 'string' && value.trim() && value.length <= length && !/[\u0000-\u001f\u007f]/.test(value)
const cleaned = (value, length = 500) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, length) : ''
export const validId = id => typeof id === 'string' && itemPattern.test(id)
export const statusError = (message, status) => Object.assign(Error(message), {status, statusCode:status})

function validUrl(value) {
  if (typeof value !== 'string' || value.length > 2000) return null
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href
  } catch { /* Invalid inputs are omitted from the report. */ }
  return null
}

function instant(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

function required(condition, field) {
  if (!condition) throw statusError(`Invalid board monitor configuration: ${field}`, 400)
}

function names(value, field) {
  if (value === undefined) return []
  required(Array.isArray(value) && value.every(entry => named(entry)), field)
  return ordered(value)
}

export function validateBoardConfig(input) {
  if (input === undefined || input?.enabled === false) return null
  required(asObject(input), 'configuration object')
  const {owner, number, assignee, statusField = 'Status', ticketField, ticketPrefix, prField, ticketBaseUrl,
    goal = {}, rules = {}, reviewAgent = 'board-pm'} = input
  required(input.enabled === undefined || input.enabled === true, 'enabled')
  required(typeof owner === 'string' && loginPattern.test(owner), 'owner')
  required(issueNumber(number) && number <= 2147483647, 'number')
  required(typeof assignee === 'string' && loginPattern.test(assignee), 'assignee')
  required(typeof reviewAgent === 'string' && identityPattern.test(reviewAgent), 'reviewAgent')
  for (const [field, value] of Object.entries({statusField, ticketField, prField})) {
    required(value === undefined || named(value, 100) && value === value.trim(), field)
  }
  required(ticketPrefix === undefined || typeof ticketPrefix === 'string' && /^[A-Za-z][A-Za-z0-9]{0,19}-?$/.test(ticketPrefix), 'ticketPrefix')
  required(ticketBaseUrl === undefined || validUrl(ticketBaseUrl), 'ticketBaseUrl')
  required(asObject(goal), 'goal')
  required(asObject(rules), 'rules')
  const {baseline = null, target = null, dueDate = null} = goal
  required(baseline === null || count(baseline), 'goal.baseline')
  required(target === null || count(target), 'goal.target')
  required(dueDate === null || typeof dueDate === 'string' && /^\d{4}-\d\d-\d\d$/.test(dueDate)
    && instant(dueDate + 'T00:00:00Z')?.slice(0, 10) === dueDate, 'goal.dueDate')
  required(rules.owner === undefined || typeof rules.owner === 'string' && loginPattern.test(rules.owner), 'rules.owner')
  required(rules.boardStateFormat === undefined || ['etendo', 'markdown'].includes(rules.boardStateFormat), 'rules.boardStateFormat')
  required(rules.staleAfterDays === undefined || issueNumber(rules.staleAfterDays), 'rules.staleAfterDays')
  return {
    owner, number, assignee, statusField, ticketField, ticketPrefix, prField, ticketBaseUrl:validUrl(ticketBaseUrl), reviewAgent,
    goal:{baseline, target, dueDate, openStatuses:names(goal.openStatuses, 'goal.openStatuses')},
    rules:{owner:rules.owner ?? assignee, deliveryBranches:names(rules.deliveryBranches, 'rules.deliveryBranches'),
      runStatuses:names(rules.runStatuses, 'rules.runStatuses'), decisionStatuses:names(rules.decisionStatuses, 'rules.decisionStatuses'),
      boardStateFormat:rules.boardStateFormat ?? 'markdown', staleAfterDays:rules.staleAfterDays ?? null},
  }
}

function normalizePull(pr) {
  const baseOid = cleaned(pr?.baseOid, 120) || null
  return {
    repo:repoPattern.test(pr?.repo ?? '') ? pr.repo : null, number:issueNumber(pr?.number), url:validUrl(pr?.url),
    state:cleaned(pr?.state, 40).toUpperCase() || null, head:cleaned(pr?.head, 120) || null,
    base:cleaned(pr?.base, 200) || null, baseOid, baseVerified:pr?.baseVerified === true && /^[a-f0-9]{40}$/i.test(baseOid ?? ''),
    mergeCommit:cleaned(pr?.mergeCommit, 120) || null, checks:cleaned(pr?.checks, 40).toUpperCase() || null,
    mergeable:cleaned(pr?.mergeable, 40).toUpperCase() || null, reviewDecision:cleaned(pr?.reviewDecision, 40).toUpperCase() || null,
    updatedAt:instant(pr?.updatedAt), mergedAt:instant(pr?.mergedAt), headCommittedAt:instant(pr?.headCommittedAt), draft:pr?.draft === true,
    linkVerified:pr?.linkVerified === true,
  }
}

export function normalizeBoardItems(input) {
  if (!Array.isArray(input)) throw statusError('Board provider returned an invalid snapshot', 502)
  const seen = new Set()
  return input.map(item => {
    if (!asObject(item) || !validId(item.id) || seen.has(item.id)) throw statusError('Board provider returned invalid item IDs', 502)
    seen.add(item.id)
    return {
      id:item.id, number:issueNumber(item.number), repo:repoPattern.test(item.repo ?? '') ? item.repo : null, url:validUrl(item.url),
      type:cleaned(item.type, 40) || null, state:cleaned(item.state, 40).toUpperCase() || null,
      title:cleaned(item.title) || item.id, status:cleaned(item.status, 200) || null,
      assignees:ordered(list(item.assignees).filter(login => typeof login === 'string' && loginPattern.test(login))),
      updatedAt:instant(item.updatedAt), lastActivityAt:instant(item.lastActivityAt),
      evidenceDigest:cleaned(item.evidenceDigest, 128) || null,
      ticket:ticketPattern.test(item.ticket ?? '') ? item.ticket : null,
      prs:list(item.prs).map(normalizePull).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    }
  }).sort((a, b) => a.id.localeCompare(b.id))
}

export function boardObservations(input) {
  if (input === undefined) return []
  if (input?.version !== 1 || !Array.isArray(input.observations))
    throw statusError('Invalid board evidence file: expected version 1 and observations', 400)
  return input.observations.map(source => {
    const {kind, itemId, repo, occurrences, outcome} = source ?? {}
    const {at, expiresAt, windowStart, windowEnd} = Object.fromEntries(
      ['at', 'expiresAt', 'windowStart', 'windowEnd'].map(key => [key, instant(source?.[key])]))
    const url = validUrl(source?.url)
    const scope = cleaned(source?.scope, 300)
    const base = {kind, itemId, repo, at, expiresAt, url}
    const common = validId(itemId) && typeof repo === 'string' && repoPattern.test(repo) && url && at && expiresAt && at < expiresAt
    if (kind === 'dagu' && common && ['succeeded', 'failed'].includes(outcome)) return {...base, outcome}
    const completedQuery = (outcome === undefined || outcome === 'succeeded') && count(occurrences)
    const failedQuery = outcome === 'failed' && occurrences == null
    if (kind === 'datadog' && common && scope && (completedQuery || failedQuery) && windowStart && windowEnd && windowStart < windowEnd &&
        windowEnd <= at && Date.parse(expiresAt) - Date.parse(windowEnd) <= day) {
      return {...base, scope, occurrences:completedQuery ? occurrences : null, windowStart, windowEnd}
    }
    throw statusError('Invalid board evidence file: malformed observation', 400)
  })
}

const evidenceRow = (kind, label, at, url, fields = {}) => ({kind, label, at, url, ...fields})
const delivery = (pr, branches) => pr.linkVerified && pr.state === 'MERGED' && pr.mergedAt && pr.head &&
  branches.includes(pr.base) && pr.checks === 'SUCCESS' && pr.mergeable !== 'CONFLICTING' &&
  pr.reviewDecision !== 'CHANGES_REQUESTED' && !pr.draft
const stuck = pr => pr.state !== 'MERGED' || pr.mergeable === 'CONFLICTING' ||
  ['FAILURE', 'ERROR'].includes(pr.checks) || pr.reviewDecision === 'CHANGES_REQUESTED'

export function assessBoardItem(item, config, observations, now, ticketObservedAt = now) {
  const {goal, rules} = config
  const {prs, lastActivityAt, detectedActivityAt, ticket} = item
  const activity = detectedActivityAt && (!lastActivityAt || detectedActivityAt > lastActivityAt) ? detectedActivityAt : lastActivityAt
  const boardOpen = item.state !== 'CLOSED' && item.state !== 'MERGED'
  const open = boardOpen && (!goal.openStatuses.length || goal.openStatuses.includes(item.status))
  const decisionEligible = boardOpen && (!rules.decisionStatuses.length || rules.decisionStatuses.includes(item.status))
  const matched = observations.filter(row => row.itemId === item.id && row.repo === item.repo && row.at <= now)
  const active = matched.filter(row => row.expiresAt > now).sort((a, b) => a.at.localeCompare(b.at) || JSON.stringify(a).localeCompare(JSON.stringify(b)))
  const datadog = matched.filter(row => row.kind === 'datadog').sort((a, b) => b.at.localeCompare(a.at) || b.occurrences - a.occurrences)
  const latest = datadog[0]
  const ambiguous = latest && datadog.some(row => row.at === latest.at && JSON.stringify(row) !== JSON.stringify(latest))
  const earlierRecurrenceInWindow = latest && datadog.some(row => row.scope === latest.scope && row.occurrences > 0 &&
    row.windowStart >= latest.windowStart && row.windowEnd <= latest.windowEnd)
  const provenQuiet = !prs.length && latest && !ambiguous && !earlierRecurrenceInWindow && latest.expiresAt > now && latest.occurrences === 0 &&
    Date.parse(latest.windowEnd) - Date.parse(latest.windowStart) >= 14 * day &&
    (!activity || activity <= latest.windowEnd)
  const contradictsQuiet = latest && (ambiguous || latest.occurrences === null || datadog.some(row => row.occurrences > 0))
  const inactive = !prs.length && !contradictsQuiet && rules.staleAfterDays && activity &&
    Date.parse(now) - Date.parse(activity) > rules.staleAfterDays * day
  const evidence = [
    ...(lastActivityAt ? [evidenceRow('activity', 'Board activity', lastActivityAt, item.url)] : []),
    ...(detectedActivityAt ? [evidenceRow('activity', 'Substantive board edit observed', detectedActivityAt, item.url)] : []),
    ...(ticket ? [evidenceRow('ticket', ticket, ticketObservedAt,
      config.ticketBaseUrl ? new URL(ticket, config.ticketBaseUrl.replace(/\/?$/, '/')).href : null)] : []),
    ...prs.map(pr => evidenceRow('pr', [pr.repo && pr.number ? `${pr.repo}#${pr.number}` : 'Pull request', pr.state, pr.checks,
      !pr.linkVerified && 'relationship unverified'].filter(Boolean).join(' · '),
      pr.mergedAt ?? pr.headCommittedAt ?? pr.updatedAt, pr.url, {head:pr.head, base:pr.base, baseOid:pr.baseOid,
        baseVerified:pr.baseVerified, checks:pr.checks, linkVerified:pr.linkVerified})),
    ...active.map(row => row.kind === 'datadog'
      ? evidenceRow('datadog', `Datadog · ${row.occurrences === null ? 'query failed' : `${row.occurrences} recurrences`} · ${row.scope}`, row.at, row.url,
        {expiresAt:row.expiresAt, occurrences:row.occurrences, scope:row.scope, windowStart:row.windowStart, windowEnd:row.windowEnd})
      : evidenceRow('dagu', `Dagu run · ${row.outcome}`, row.at, row.url, {expiresAt:row.expiresAt, outcome:row.outcome})),
  ]
  const delivered = prs.length > 0 && prs.every(pr => delivery(pr, rules.deliveryBranches))
  const unresolved = open && !delivered
  const unevidenced = open && !ticket && !delivered && !provenQuiet
  const next = (category, action, owner = item.assignees[0] ?? rules.owner) => ({category, action, owner})
  let recommendation
  if (prs.some(stuck)) recommendation = next('PIPELINE', 'Check the linked pull requests, current checks and review state.')
  else if (delivered)
    recommendation = next('DONE', 'Review the merged delivery evidence for this board item.', rules.owner)
  else if (provenQuiet) recommendation = {...next('STALE', 'Review the scoped zero-recurrence evidence and decide this item’s disposition.', rules.owner), reason:'datadog'}
  else if (inactive) recommendation = {...next('STALE', 'Review the period of inactivity and decide this item’s disposition.', rules.owner), reason:'inactivity'}
  else if (rules.runStatuses.includes(item.status) || active.some(row => row.kind === 'dagu'))
    recommendation = next('OWNER', 'Verify delivery for the recorded workflow run.', rules.owner)
  else recommendation = next('OWNER', 'Review the available evidence and identify the item’s next step.', rules.owner)
  return {...item, open, decisionEligible, unresolved, unevidenced, delivered, traceable:Boolean(ticket), evidence, recommendation}
}

export function itemMeaning(item) {
  const {updatedAt, basis, evidence, prs, ...fields} = item
  return {...fields,
    prs:prs.map(({updatedAt, baseOid, baseVerified, ...pr}) =>
      pr.state === 'OPEN' ? {...pr, baseOid, baseVerified} : pr),
    evidence:evidence.map(({at, baseOid, baseVerified, ...row}) => ['pr', 'ticket'].includes(row.kind) ? row : {...row, at}),
  }
}
