import {identityPattern, uuidPattern} from './operator.mjs'
import {statusError, validId} from './board-policy.mjs'
import {redact} from './redact.mjs'

const revisionPattern = /^[a-f0-9]{64}$/
const reviewCategories = new Set(['OWNER', 'PIPELINE'])
const privateParam = /(?:pass(?:word|wd)?|secret|token|api[-_]?key|authorization|cookie|credential|signature)/i
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
const text = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max
const revision = value => typeof value === 'string' && revisionPattern.test(value)
const uuid = value => typeof value === 'string' && uuidPattern.test(value)
const visible = (value, max) => redact(value).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, max)

function reasonRows(rows) {
  if (!Array.isArray(rows) || rows.length > 100) throw statusError('Board review must contain bounded item lists', 400)
  const seen = new Set()
  return Array.from(rows, row => {
    if (!exact(row, ['id', 'reason']) || !validId(row.id) || !text(row.reason, 300) || seen.has(row.id))
      throw statusError('Board review entries need a unique item ID and reason', 400)
    seen.add(row.id)
    return {id:row.id, reason:row.reason}
  })
}

export function validateBoardReview(context, args) {
  if (!context || !uuid(context.sessionId) || !uuid(context.jobId) || !text(context.agent, 80) ||
      !identityPattern.test(context.agent) || !revision(context.revision) ||
      (context.sinceRevision != null && !revision(context.sinceRevision)))
    throw statusError('Board review requires a verified PM launch', 403)
  if (!exact(args, ['revision', 'summary', 'changes', 'decisions', 'unverified']) || !revision(args.revision) ||
      !text(args.summary, 1000) || !Array.isArray(args.unverified) || args.unverified.length > 20 ||
      !Array.from(args.unverified).every(value => text(value, 300)))
    throw statusError('Invalid board review payload', 400)
  if (args.revision !== context.revision) throw statusError('The board review is for a different evidence revision', 409)
  const changes = reasonRows(args.changes)
  const decisions = reasonRows(args.decisions)
  if (Buffer.byteLength(JSON.stringify(args)) > 64 * 1024) throw statusError('Board review payload is too large', 400)
  return {revision:args.revision, summary:args.summary, changes, decisions, unverified:[...args.unverified]}
}

function publicLink(url) {
  if (!url || redact(url) !== url) return null
  const target = new URL(url)
  return [...target.searchParams.keys()].some(key => privateParam.test(key)) ? null : url
}

function itemIdentity(id, item) {
  return {id, number:item?.number ?? null, repo:item?.repo ?? null, url:publicLink(item?.url),
    title:item ? visible(item.title, 500) : null}
}

function evidenceRow({kind, label, url, at, expiresAt, head, base, baseOid, baseVerified, checks, linkVerified}) {
  return {kind, label:visible(label, 300), url:publicLink(url), at, expiresAt:expiresAt ?? null,
    ...(kind === 'pr' ? {head, base, baseOid, baseVerified, checks, linkVerified} : {})}
}

export function assembleBoardReview({report, context, payload, submittedAt}) {
  const all = new Map(report.items.map(item => [item.id, item]))
  const changed = new Map(['added', 'changed', 'removed'].flatMap(kind => report.changes[kind].map(id => [id, kind])))
  const pending = new Set(report.pending)
  const changes = payload.changes.map(({id, reason}) => {
    const item = all.get(id)
    if (!changed.has(id) || (item && !reviewCategories.has(item.recommendation.category)))
      throw statusError('Board review change requires an ambiguous or removed item in this evidence comparison', 400)
    const change = report.comparison === 'baseline-unavailable' ? 'inventory' : changed.get(id)
    return {...itemIdentity(id, item), change, reason:visible(reason, 300)}
  })
  const decisions = payload.decisions.map(({id, reason}) => {
    const item = all.get(id)
    if (!changed.has(id) || !pending.has(id) || !reviewCategories.has(item?.recommendation.category))
      throw statusError('Board review proposal requires a changed, eligible item awaiting owner or pipeline review', 400)
    return {...itemIdentity(id, item), category:item.recommendation.category, reason:visible(reason, 300),
      next:item.recommendation.action, owner:item.recommendation.owner, evidence:item.evidence.map(evidenceRow)}
  })
  const expiresAt = decisions.flatMap(entry => entry.evidence.map(row => row.expiresAt).filter(Boolean)).sort()[0] ?? null
  if (expiresAt && expiresAt <= submittedAt) throw statusError('Board review contains expired evidence; refresh the report', 409)
  return {schemaVersion:1, sessionId:context.sessionId, jobId:context.jobId, agent:context.agent,
    revision:report.revision, sinceRevision:report.sinceRevision,
    comparison:report.sinceRevision === null ? 'initial-inventory' : report.comparison,
    checkedAt:report.checkedAt, submittedAt, expiresAt, counts:report.counts,
    summary:visible(payload.summary, 1000), changes, decisions, unverified:payload.unverified.map(value => visible(value, 300))}
}
