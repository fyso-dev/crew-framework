// Private project-local storage of human actions: .crew/human-actions/<uuid>/{proposal,decision,running,final}.json.
// Every file is created exactly once with O_EXCL, mode 0600, so one process wins each transition and nothing can be replayed.
// Status is derived from which files exist. Unsafe, corrupt, foreign, linked or oversized entries fail closed.
import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join, sep } from 'node:path'
import { assertHumanActionStep } from './human-action-guard.mjs'
import { redact } from './redact.mjs'
import { closedObject, digestOf, invalid, isoTime, parseTime, proposalFields, statuses, text, validCreatedBy, validSessionTarget, validateProposal, validateStoredProposal } from './human-action-schema.mjs'

export const maxRecords = 1000
export const maxActive = 50
const maxFileBytes = 131072
const maxTail = 4000
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const uid = process.getuid?.()
const system = Object.freeze({user: 'crew', uid: null})
const fileMode = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW

export const isActionId = value => typeof value === 'string' && idPattern.test(value)
export const currentActor = () => ({user: userInfo().username.slice(0, 64), uid: uid ?? null})

function privateDirectory(path) {
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.isSymbolicLink() || (uid !== undefined && stat.uid !== uid) || (stat.mode & 0o077)) invalid(`Unsafe human action directory: ${path}`)
}

/** Validates the pair of paths the caller received and returns the private store directory (not created). */
export function storeRoot(workspace, state) {
  if (typeof workspace !== 'string' || typeof state !== 'string' || state !== join(workspace, '.crew')) invalid('Expected the project root and its .crew directory')
  if (realpathSync(workspace) !== workspace) invalid('The project root must be canonical')
  if (!lstatSync(state).isDirectory()) invalid('Unsafe project state directory')
  return join(state, 'human-actions')
}

function openRoot(root, create) {
  try { privateDirectory(root) } catch (error) {
    if (error.code !== 'ENOENT') throw error
    if (!create) return false
    // A concurrent first proposer may create it between the check and here; either way it must then be a safe private directory.
    try { mkdirSync(root, {mode: 0o700}) } catch (made) { if (made.code !== 'EEXIST') throw made }
    privateDirectory(root)
  }
  return true
}

function readPrivate(path) {
  let fd
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) } catch (error) {
    if (error.code === 'ENOENT') return null
    if (error.code === 'ELOOP') invalid(`Unsafe human action file: ${path}`)
    throw error
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || (uid !== undefined && stat.uid !== uid) || (stat.mode & 0o077) || stat.size > maxFileBytes) invalid(`Unsafe human action file: ${path}`)
    return readFileSync(fd, 'utf8')
  } finally { closeSync(fd) }
}

/** Creates a file exactly once. Returns false when it already exists, so the caller lost the race. */
function createOnce(path, value) {
  let fd
  try { fd = openSync(path, fileMode, 0o600) } catch (error) {
    if (error.code === 'EEXIST') return false
    throw error
  }
  try {
    const body = JSON.stringify(value) + '\n'
    if (Buffer.byteLength(body) > maxFileBytes) invalid('Human action record is too large')
    writeSync(fd, body)
    fsyncSync(fd)
  } finally { closeSync(fd) }
  return true
}

function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }

function withLock(root, work) {
  const lock = join(root, '.lock')
  let held = false
  for (let attempt = 0; attempt < 200 && !held; attempt++) {
    try { mkdirSync(lock, {mode: 0o700}); held = true } catch (error) {
      if (error.code !== 'EEXIST') throw error
      try { if (Date.now() - lstatSync(lock).mtimeMs > 10000) rmSync(lock, {recursive: true, force: true}) } catch { /* Released meanwhile. */ }
      if (!held) sleep(25)
    }
  }
  if (!held) invalid('The human action queue is busy')
  try { return work() } finally { rmSync(lock, {recursive: true, force: true}) }
}

const actorShape = value => {
  closedObject(value, 'actor', ['user', 'uid'])
  if (!(value.uid === null || (Number.isSafeInteger(value.uid) && value.uid >= 0))) invalid('actor.uid is invalid')
  // Hosted decisions store the identity of the login proxy, which is longer than a system user name.
  return {user: text(value.user, 'actor.user', {max: 254}), uid: value.uid}
}

/** Redacts, makes control characters visible and keeps the end of the text. Used for everything that reaches the audit. */
export function auditText(value, max = maxTail) {
  const clean = redact(String(value ?? '')).replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, char =>
    char === '\n' || char === '\t' ? char : `\\u{${char.codePointAt(0).toString(16)}}`)
  const points = [...clean]
  return points.length > max ? points.slice(-max).join('') : clean
}

export function buildResult({exitCode = null, stdout = '', reason, sessionId, note, actor = currentActor(), at = new Date().toISOString()}) {
  return {
    exitCode, stdoutTail: auditText(stdout), at, actor,
    ...(reason ? {reason: auditText(reason, 500)} : {}),
    ...(sessionId ? {sessionId: String(sessionId).slice(0, 128)} : {}),
    ...(note ? {note: auditText(note, 500)} : {}),
  }
}

function resultShape(value) {
  closedObject(value, 'result', ['exitCode', 'stdoutTail', 'at', 'actor', 'reason', 'sessionId', 'note'], ['exitCode', 'stdoutTail', 'at', 'actor'])
  if (!(value.exitCode === null || (Number.isInteger(value.exitCode) && value.exitCode >= 0 && value.exitCode <= 255))) invalid('result.exitCode is invalid')
  const clean = {exitCode: value.exitCode, stdoutTail: text(value.stdoutTail, 'result.stdoutTail', {max: maxTail * 4, multiline: true, trim: false, empty: true}),
    at: isoTime(value.at, 'result.at'), actor: actorShape(value.actor)}
  if (value.reason !== undefined) clean.reason = text(value.reason, 'result.reason', {max: 2000, multiline: true, trim: false})
  if (value.sessionId !== undefined) {
    if (typeof value.sessionId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(value.sessionId)) invalid('result.sessionId is invalid')
    clean.sessionId = value.sessionId
  }
  if (value.note !== undefined) clean.note = text(value.note, 'result.note', {max: 2000, multiline: true, trim: false})
  return clean
}

const digestShape = (value, expected) => { if (value !== expected) invalid('Human action files do not belong together'); return value }
const pidShape = value => { if (!Number.isSafeInteger(value) || value < 1) invalid('pid is invalid'); return value }

// A file another process is creating right now (O_EXCL create, then write) reads as empty or partial for an instant. Reading one
// entry by id retries that briefly (settled); scans do not, so a malformed entry costs them nothing. It fails closed if it persists.
const transient = path => Object.assign(Error(`Corrupt human action file: ${path}`), {code: 'invalid-human-action', transient: true})

function parse(path, body) {
  try { return JSON.parse(body) } catch { throw transient(path) }
}

function settled(read) {
  for (let attempt = 0; ; attempt++) {
    try { return read() } catch (error) {
      if (!error.transient || attempt >= 6) throw error
      sleep(10)
    }
  }
}

function loadProposal(dir, id) {
  const path = join(dir, 'proposal.json')
  const body = readPrivate(path)
  if (body === null) return null
  const stored = parse(path, body)
  closedObject(stored, 'proposal', ['version', 'id', 'createdAt', 'createdBy', ...proposalFields, 'sessionTarget', 'digest'], ['version', 'id', 'createdAt', 'createdBy', ...proposalFields, 'digest'])
  if (stored.version !== 1 || stored.id !== id) invalid('Unexpected human action identity')
  const head = {id, createdAt: isoTime(stored.createdAt, 'createdAt'), createdBy: validCreatedBy(stored.createdBy)}
  const body2 = validateStoredProposal(Object.fromEntries(proposalFields.map(key => [key, stored[key]])))
  // Only a crew-session carries a target. Structure only: the directory may be gone by the time anyone reads it.
  if (stored.sessionTarget !== undefined && body2.kind !== 'crew-session') invalid('Only a crew-session has a session target')
  const fields = {...head, ...body2, ...(stored.sessionTarget === undefined ? {} : {sessionTarget: validSessionTarget(stored.sessionTarget)})}
  const digest = digestOf(fields)
  if (stored.digest !== digest) invalid('Human action proposal was modified')
  return {...fields, digest}
}

function loadStep(dir, file, shape) {
  const path = join(dir, file)
  const body = readPrivate(path)
  return body === null ? null : shape(parse(path, body))
}

function decisionShape(digest) {
  return value => {
    closedObject(value, 'decision', ['version', 'decision', 'at', 'actor', 'digest', 'pid', 'reason'], ['version', 'decision', 'at', 'actor', 'digest'])
    if (value.version !== 1 || !['approved', 'rejected'].includes(value.decision)) invalid('decision is invalid')
    const clean = {version: 1, decision: value.decision, at: isoTime(value.at, 'at'), actor: actorShape(value.actor), digest: digestShape(value.digest, digest)}
    if (value.decision === 'approved') clean.pid = pidShape(value.pid)
    else if (value.pid !== undefined) invalid('A rejection has no process')
    if (value.reason !== undefined) clean.reason = text(value.reason, 'reason', {max: 2000, multiline: true, trim: false})
    return clean
  }
}

const runningShape = digest => value => {
  closedObject(value, 'running', ['version', 'at', 'actor', 'digest', 'pid'])
  if (value.version !== 1) invalid('version is invalid')
  return {version: 1, at: isoTime(value.at, 'at'), actor: actorShape(value.actor), digest: digestShape(value.digest, digest), pid: pidShape(value.pid)}
}

const finalShape = digest => value => {
  closedObject(value, 'final', ['version', 'status', 'at', 'actor', 'digest', 'result'])
  if (value.version !== 1 || !['done', 'failed', 'expired'].includes(value.status)) invalid('status is invalid')
  return {version: 1, status: value.status, at: isoTime(value.at, 'at'), actor: actorShape(value.actor), digest: digestShape(value.digest, digest), result: resultShape(value.result)}
}

function alive(pid) {
  try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}

function derive(proposal, steps, now) {
  const {decision, running, final} = steps
  if (decision?.decision === 'rejected' && (running || final)) invalid('A rejected action cannot run')
  if (running && decision?.decision !== 'approved') invalid('A running action must be approved')
  if (final?.status === 'done' && !running) invalid('A done action must have run')
  if (final && decision?.decision !== 'approved') invalid('A final result needs an approved decision')
  const interrupted = pid => ({status: 'failed', result: buildResult({reason: 'Interrupted: the process that ran this action ended without recording an outcome', actor: system, at: (running ?? decision).at}), pid})
  if (decision?.decision === 'rejected') {
    return {status: 'rejected', result: buildResult({reason: decision.reason ?? 'Rejected by the owner', actor: decision.actor, at: decision.at})}
  }
  if (final) return {status: final.status, result: final.result}
  if (running) return alive(running.pid) ? {status: 'running', result: null} : interrupted(running.pid)
  if (decision) return alive(decision.pid) ? {status: 'approved', result: null} : interrupted(decision.pid)
  if (now >= parseTime(proposal.expiresAt, 'expiresAt')) {
    return {status: 'expired', result: buildResult({reason: 'Expired before the owner decided', actor: system, at: new Date(parseTime(proposal.expiresAt)).toISOString()})}
  }
  return {status: 'proposed', result: null}
}

function load(root, id, now) {
  const dir = join(root, id)
  privateDirectory(dir)
  const proposal = loadProposal(dir, id)
  if (!proposal) return null
  const steps = {
    decision: loadStep(dir, 'decision.json', decisionShape(proposal.digest)),
    running: loadStep(dir, 'running.json', runningShape(proposal.digest)),
    final: loadStep(dir, 'final.json', finalShape(proposal.digest)),
  }
  const {status, result} = derive(proposal, steps, now)
  const {digest, ...fields} = proposal
  return {record: {...fields, status, result}, digest, steps}
}

function entries(root, now) {
  const found = {entries: [], problems: []}
  if (!openRoot(root, false)) return found
  const names = readdirSync(root).filter(name => !name.startsWith('.'))
  if (names.length > maxRecords * 2) invalid('The human action queue is too large')
  for (const id of names) {
    if (!isActionId(id)) { found.problems.push({id, reason: 'Unexpected entry'}); continue }
    try {
      const entry = load(root, id, now)
      if (entry) found.entries.push(entry)
    } catch (error) { found.problems.push({id, reason: String(error.message).slice(0, 200)}) }
  }
  found.entries.sort((a, b) => b.record.createdAt.localeCompare(a.record.createdAt) || b.record.id.localeCompare(a.record.id))
  return found
}

export const readEntries = ({workspace, state, now = Date.now()}) => entries(storeRoot(workspace, state), now)

export function readEntry({workspace, state, id, now}) {
  const root = storeRoot(workspace, state)
  if (!isActionId(id) || !openRoot(root, false)) invalid('Unknown human action')
  let entry
  // The clock is read again on each retry unless the caller supplied one.
  try { entry = settled(() => load(root, id, now ?? Date.now())) } catch (error) {
    if (error.code === 'ENOENT') invalid('Unknown human action')
    throw error
  }
  if (!entry) invalid('Unknown human action')
  return entry
}

const content = record => JSON.stringify({task: record.task, kind: record.kind, payload: record.payload, preconditions: record.preconditions, expiresAt: record.expiresAt, sessionTarget: record.sessionTarget})

/** Validates and stores one proposal. The proposer chooses neither the status nor the result. */
export async function createEntry({workspace, state, createdBy, args, sessionTarget, now = Date.now()}) {
  const root = storeRoot(workspace, state)
  const author = validCreatedBy(createdBy)
  const clean = await validateProposal(args, {workspace, state, now})
  // The trusted launch destination of a crew-session: given by the server, never by args; direct proposals default to the generic adapter at the project root.
  let target
  if (clean.kind === 'crew-session') {
    target = validSessionTarget(sessionTarget === undefined ? {adapter: 'generic', cwd: workspace} : sessionTarget)
    if (target.cwd !== workspace && !target.cwd.startsWith(workspace + sep)) invalid('sessionTarget.cwd must be inside the project')
  } else if (sessionTarget !== undefined) invalid('Only a crew-session has a session target')
  openRoot(root, true)
  return withLock(root, () => {
    const {entries: found, problems} = entries(root, now)
    if (found.length + problems.length >= maxRecords) invalid('The human action queue is full')
    const open = found.filter(item => ['proposed', 'approved', 'running'].includes(item.record.status))
    if (open.filter(item => item.record.status === 'proposed').length >= maxActive) invalid('Too many proposals await the owner')
    if (open.some(item => content(item.record) === content(clean))) invalid('An identical proposal is already open')
    const head = {id: randomUUID(), createdAt: new Date(now).toISOString(), createdBy: author}
    const dir = join(root, head.id)
    mkdirSync(dir, {mode: 0o700})
    const fields = {...head, ...clean, ...(target ? {sessionTarget: target} : {})}
    if (!createOnce(join(dir, 'proposal.json'), {version: 1, ...fields, digest: digestOf(fields)})) invalid('Duplicate human action id')
    return load(root, head.id, now).record
  })
}

/**
 * Writes one transition file. The terminal guard or a scoped browser authority must grant this exact step. The actor comes
 * from the operating system. The store re-reads the private directory and the reviewed
 * digest, and checks the transition against the derived status before creating the file. The first creator wins; others get false.
 */
async function transition(scope, file, allowed, build, {contested = false, authority} = {}) {
  const {workspace, state, id, digest} = scope
  const granted = await assertHumanActionStep(scope,{'decision.json':'decision','running.json':'start','final.json':'finish'}[file],authority)
  const root = storeRoot(workspace, state)
  const entry = readEntry({workspace, state, id})
  if (entry.digest !== digest) invalid('The action changed after it was reviewed')
  if (!allowed(entry)) {
    // Deciding is a race the owner can lose (another decision, or expiry while the guard ran): report it as lost, not as an error.
    if (contested) return false
    invalid(`The action is ${entry.record.status} and cannot take this step`)
  }
  const actor = granted?.actor ?? currentActor()
  return createOnce(join(root, id, file), {version: 1, ...build(entry, actor), actor, at: new Date().toISOString(), digest})
}

// The outcome cannot carry an actor or a time: the actor is the one of the transition and the time is this process's.
const pick = ({exitCode, stdout, reason, sessionId, note}) => ({exitCode, stdout, reason, sessionId, note})
const mine = entry => entry.steps.decision?.pid === process.pid && (!entry.steps.running || entry.steps.running.pid === process.pid)

/** The owner approves or rejects one reviewed proposal. */
export async function decideAction({workspace, state, id, digest, decision, reason},authority) {
  if (!['approved', 'rejected'].includes(decision)) invalid('decision is invalid')
  return transition({workspace, state, id, digest, decision}, 'decision.json', entry => entry.record.status === 'proposed',
    () => ({decision, ...(decision === 'approved' ? {pid: process.pid} : {}), ...(reason ? {reason: auditText(reason, 500)} : {})}), {contested: true,authority})
}

/** The approving process starts the action. */
export const startAction = ({workspace, state, id, digest},authority) =>
  transition({workspace, state, id, digest}, 'running.json', entry => entry.record.status === 'approved' && mine(entry), () => ({pid: process.pid}), {authority})

/** The running process records the outcome once. 'done' needs a started action; 'failed' and 'expired' may follow approval directly. */
export async function finishAction({workspace, state, id, digest, status, outcome},authority) {
  if (!['done', 'failed', 'expired'].includes(status)) invalid('status is invalid')
  return transition({workspace, state, id, digest}, 'final.json',
    entry => mine(entry) && (entry.record.status === 'running' || (status !== 'done' && entry.record.status === 'approved')),
    (entry, actor) => ({status, result: resultShape(buildResult({...pick(outcome), actor}))}), {authority})
}

/** Chronological audit trail for the owner's `show` view. */
export function auditTrail(entry) {
  const {record, steps} = entry
  const trail = [{event: 'proposed', at: record.createdAt, actor: record.createdBy}]
  if (steps.decision) trail.push({event: steps.decision.decision, at: steps.decision.at, actor: steps.decision.actor})
  if (steps.running) trail.push({event: 'running', at: steps.running.at, actor: steps.running.actor})
  if (steps.final) trail.push({event: steps.final.status, at: steps.final.at, actor: steps.final.actor})
  return trail
}

export const isOpen = status => ['proposed', 'approved', 'running'].includes(status)
export { statuses }
