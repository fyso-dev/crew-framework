import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { bounded } from './redact.mjs'
import { digestOf } from './human-action-schema.mjs'

// What the dashboard may learn about the human action queue. The records come from the private
// store; this keeps only the known fields, so the page never receives an unexpected property.

export const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const statuses = new Set(['proposed', 'approved', 'running', 'done', 'failed', 'rejected', 'expired'])
const openStatuses = new Set(['proposed', 'approved', 'running'])
/** Finished and refused actions shown after the open ones. Open actions are never dropped. */
export const historyLimit = 100

/** Why an accepted manual action ended, as recorded. The page tells an agent's work and a step for a person apart by these. */
export const applyReasons = {done:'Un agente aplicó la solución', needsPerson:'El agente necesita que hagas un paso antes de continuar',
  failed:'El agente no pudo aplicar la solución', unconfirmed:'El agente terminó sin confirmar el resultado',
  cancelled:'Se canceló el trabajo del agente', jobFailed:'El trabajo del agente falló: '}

/** 'applied' or 'needs-person' for a manual action that an agent finished that way; nothing for every other record. */
export const applyState = record => record.kind !== 'manual' ? undefined :
  record.status === 'done' && record.result?.reason === applyReasons.done ? 'applied' :
  record.status === 'failed' && record.result?.reason === applyReasons.needsPerson ? 'needs-person' : undefined

const text = (value, max) => typeof value === 'string' ? value.slice(0, max) : ''

/** A proposal is actionable only while proposed and before its expiry; a missing or invalid expiry never is. */
export function actionable(action, now = Date.now()) {
  const expiry = Date.parse(action?.expiresAt)
  return action?.status === 'proposed' && Number.isFinite(expiry) && expiry > now
}

/** The store records who decided as {user, uid}; the page shows exactly that and nothing else. */
function publicActor(actor) {
  if (typeof actor === 'string') return {user: actor.slice(0, 254), uid: null}
  if (!actor || typeof actor !== 'object') return null
  return {user: text(actor.user, 254),uid: Number.isSafeInteger(actor.uid) && actor.uid >= 0 ? actor.uid : null}
}

/** Known result fields only, each checked for type and masked again whatever the store kept. */
function publicResult(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null
  const clean = {
    exitCode: Number.isInteger(result.exitCode) && result.exitCode >= 0 && result.exitCode <= 255 ? result.exitCode : null,
    stdoutTail: typeof result.stdoutTail === 'string' ? bounded(result.stdoutTail, 8000) : '',
    at: text(result.at, 40), actor: publicActor(result.actor),
  }
  for (const key of ['reason', 'note']) if (typeof result[key] === 'string') clean[key] = bounded(result[key], 2000)
  if (typeof result.sessionId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(result.sessionId)) clean.sessionId = result.sessionId
  return clean
}

const plain = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value))

/**
 * The adapter and directory a crew-session was pinned to when it was proposed. It is read only from the stored record's own
 * top-level field (never from the agent's payload) and only for a crew-session; anything malformed is simply absent.
 */
function publicTarget(record) {
  const target = record.kind === 'crew-session' ? record.sessionTarget : undefined
  if (!target || typeof target !== 'object' || typeof target.adapter !== 'string' || typeof target.cwd !== 'string') return undefined
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(target.adapter) || target.cwd.length > 4096 || !isAbsolute(target.cwd)) return undefined
  return {adapter: target.adapter, cwd: target.cwd}
}

export function publicCreatedBy(createdBy) {
  const {sessionId,threadId} = createdBy ?? {}
  return {session:text(createdBy?.session,120),role:text(createdBy?.role,80),
    ...(typeof sessionId === 'string' && idPattern.test(sessionId) ? {sessionId} : {}),
    ...(typeof threadId === 'string' && idPattern.test(threadId) ? {threadId} : {})}
}

export function publicAction(record) {
  if (!record || typeof record !== 'object' || !idPattern.test(record.id) || !statuses.has(record.status)) return null
  const sessionTarget = publicTarget(record)
  const applied = applyState(record)
  return {
    ...(applied ? {applied} : {}),
    ...(sessionTarget ? {sessionTarget} : {}),
    id: record.id, status: record.status, createdAt: text(record.createdAt, 40),
    createdBy:publicCreatedBy(record.createdBy),
    task: text(record.task, 120), title: text(record.title, 500), why: text(record.why, 8000), kind: text(record.kind, 40),
    payload: plain(record.payload) ?? null, preconditions: Array.isArray(record.preconditions) ? plain(record.preconditions) : [],
    expectedProof: text(record.expectedProof, 4000), expiresAt: text(record.expiresAt, 40), result: publicResult(record.result),
  }
}

/**
 * Newest first, as stored; invalid records are skipped. Every proposed, approved or running action is kept,
 * however many finished ones exist; only the newest finished ones fill the history.
 */
export function publicQueue(records) {
  if (!Array.isArray(records)) throw new TypeError('Expected a list of human actions')
  const digests = new Map()
  const valid = records.flatMap(record => {
    const action = publicAction(record)
    if (!action) return []
    const {status,result,...proposal} = record
    digests.set(action.id,digestOf(proposal))
    return [action]
  })
  let finished = 0
  const actions = valid.filter(action => openStatuses.has(action.status) || ++finished <= historyLimit)
  const revision = digestOf(valid.map(({id,status,result}) => [id,status,result?.at,result?.actor,result?.note,result?.reason,digests.get(id)]))
  return {actions,omitted:valid.length - actions.length,digests,revision}
}

/** Counts and a revision, with no proposal content: the page polls this and loads the list only when it changes. */
export function summarize({actions,omitted,revision:recordsRevision}, now = Date.now()) {
  const pending = actions.filter(action => actionable(action, now)).length
  const revision = createHash('sha256').update(JSON.stringify([pending,omitted,recordsRevision]))
    .digest('base64url').slice(0, 22)
  return {pending, total: actions.length, revision}
}
