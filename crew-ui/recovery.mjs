// Explicit, recoverable relocation of a ticket session that ran outside its worktree.
//
// Guarantees:
// - Only a session that is known for the ticket AND provably outside its worktree (recorded directory evidence) is touched.
// - Stopping is scoped to the exact process Crew launched (pid + start time + session id); anything else is refused, never killed.
// - The source checkout is only read. It is never reset, cleaned or modified, dirty or not.
// - Everything the session left behind is preserved in a hashed artifact under <state>/recovery/<ticket>/<recovery id>,
//   and only changes the session provably made (its own Edit/Write tool calls) are carried into the worktree, never over
//   existing target changes. Anything else stays where it is and is reported.
// - Provider cross-directory resume is not available (Claude resumes only from the directory a session was created in), so
//   the continuation is a NEW session in the worktree that starts from a verified context handoff (HANDOFF.md + manifest).
// - Every step is journaled; re-running resumes after an interruption and a finished relocation is returned as is.
import { matchesRunLabel } from './run-label.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, copyFile, lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import {
  acquireLock, developmentRoles, area, knownSession, linkRelocation, modelPattern, readLaunchRecord, ticketPattern, uuidPattern, withMutex, writeJson,
} from './operator.mjs'
import { launch } from './launch.mjs'
import { git, launchTarget, nativeClaudeCwd, nativeTranscript, readRunCwds, sessionPlacement, within, claudeProjectsRoot } from './placement.mjs'
import { processesForSession, processIdentity, recordedProcessState, stopRecordedProcess } from './processes.mjs'
import { ticketRepoDirs } from './ticket-settings.mjs'
import { bounded, redact } from './redact.mjs'
import {fallback, logOnce} from './log-once.mjs'

const steps = ['planned', 'stopped', 'archived', 'applied', 'started', 'verified']
const limits = {files:400, fileBytes:8 * 1024 * 1024, totalBytes:64 * 1024 * 1024, transcriptBytes:64 * 1024 * 1024, attributed:2000}
const fail = (message, code, status = 409) => Object.assign(Error(message), {code, status})
const sha = data => createHash('sha256').update(data).digest('hex')
const journalPath = (state, ticket, id) => join(area(state), 'relocations', `${ticket}-${id}.json`)
const artifactRoot = (state, ticket) => join(state, 'recovery', ticket)
const posix = path => path.split(sep).join('/')

export const continuation = {
  mode:'context-handoff',
  providerResume:'unavailable',
  reason:'Claude resumes a session only from the directory it was created in, so the original session cannot continue in the worktree. A new session starts there from a verified handoff of the original context and changes.',
}

async function readJournal(state, ticket, id) {
  try { return JSON.parse(await readFile(journalPath(state, ticket, id), 'utf8')) } catch (error) { logOnce('recovery journal', error); return null }
}

// --- Source inspection (read only) ----------------------------------------------------------------------------------

async function inspectSource(cwd) {
  const info = await lstat(cwd).catch(fallback('recovery source check', null))
  if (!info?.isDirectory()) throw fail(`The original directory ${cwd} no longer exists; nothing can be read from it`, 'source_missing')
  let top
  try { top = await realpath((await git(cwd, ['rev-parse', '--show-toplevel'])).trim()) } catch {
    throw fail(`The original directory ${cwd} is not a git checkout; changes cannot be captured safely`, 'source_not_git')
  }
  const head = await git(top, ['rev-parse', '--verify', 'HEAD']).then(text => text.trim()).catch(() => null /* No commits yet: reported below. */)
  if (!head) throw fail('The original checkout has no commits; changes cannot be captured safely', 'source_no_head')
  const branch = await git(top, ['symbolic-ref', '--short', '-q', 'HEAD']).then(text => text.trim()).catch(() => null /* A detached HEAD has no branch name. */)
  const names = text => text.split('\0').filter(Boolean)
  const tracked = names(await git(top, ['diff', '--name-only', '-z', 'HEAD']))
  const untracked = names(await git(top, ['ls-files', '--others', '--exclude-standard', '-z']))
  const common = await git(top, ['rev-parse', '--git-common-dir']).then(text => realpath(resolve(top, text.trim()))).catch(fallback('recovery git directory', null))
  return {cwd, top, head, branch, tracked, untracked, common}
}

/** Repo-relative files the session itself edited through Claude's file tools. Bash side effects are not provable. */
async function touchedFiles(transcript, top) {
  const touched = new Set()
  if (!transcript) return touched
  const text = await readFile(transcript, 'utf8').catch(fallback('recovery transcript read', ''))
  for (const line of text.split('\n')) {
    if (!/"tool_use"/.test(line)) continue
    let row
    try { row = JSON.parse(line) } catch { continue /* A partial transcript line. */ }
    for (const part of Array.isArray(row?.message?.content) ? row.message.content : []) {
      if (part?.type !== 'tool_use' || !/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(part.name)) continue
      const file = part.input?.file_path ?? part.input?.notebook_path
      if (typeof file !== 'string' || !isAbsolute(file)) continue
      const real = await realpath(dirname(file)).then(dir => join(dir, file.slice(dirname(file).length + 1))).catch(() => file)
      for (const candidate of [file, real]) if (within(top, candidate) && candidate !== top) touched.add(posix(relative(top, candidate)))
    }
  }
  return touched
}

/**
 * Fails closed unless `path` is a plain relative path whose every EXISTING ancestor inside the checkout is a real directory
 * (never a symlink) under `realRoot`. Nothing is created or written. Returns the segments to create or write.
 */
async function checkTargetPath(realRoot, path) {
  if (typeof path !== 'string' || !path || path.includes('\0') || isAbsolute(path)) throw fail(`${path} is not a safe relative path`, 'apply_conflict')
  const parts = path.split('/')
  if (parts.some(part => !part || part === '.' || part === '..' || part === '.git')) throw fail(`${path} is not a safe relative path`, 'apply_conflict')
  let current = realRoot
  for (const part of parts.slice(0, -1)) {
    current = join(current, part)
    const info = await lstat(current).catch(fallback('recovery path check', null))
    if (!info) break    // the rest does not exist yet; each directory is checked again right before it is created
    if (info.isSymbolicLink() || !info.isDirectory()) throw fail(`${path} would be written through ${relative(realRoot, current)}, which is a symlink or not a directory in the worktree`, 'apply_conflict')
    if (!within(realRoot, await realpath(current))) throw fail(`${path} resolves outside the worktree`, 'apply_conflict')
  }
  return parts
}

/** Creates the missing directories one by one, re-checking each, then returns the destination. Never follows a symlink. */
async function prepareTargetPath(realRoot, path) {
  const parts = await checkTargetPath(realRoot, path)
  let current = realRoot
  for (const part of parts.slice(0, -1)) {
    current = join(current, part)
    let info = await lstat(current).catch(fallback('recovery path check', null))
    if (!info) { await mkdir(current).catch(error => { if (error.code !== 'EEXIST') throw error }); info = await lstat(current) }
    if (info.isSymbolicLink() || !info.isDirectory() || !within(realRoot, await realpath(current))) throw fail(`${path} would be written outside the worktree`, 'apply_conflict')
  }
  return join(current, parts.at(-1))
}

async function targetConflicts(target, tracked, untracked, source) {
  const conflicts = []
  const realRoot = await realpath(target).catch(fallback('recovery target check', null))
  if (tracked.length) {
    const dirty = (await git(target, ['status', '--porcelain=v1', '-z', '--', ...tracked.map(path => ':(literal)' + path)])).split('\0').filter(Boolean)
    for (const entry of dirty) conflicts.push({path:entry.slice(3), reason:'has uncommitted changes in the worktree'})
  }
  for (const path of untracked) {
    try { await checkTargetPath(realRoot, path) } catch (error) { conflicts.push({path, reason:error.message}); continue }
    const existing = await lstat(join(target, path)).catch(fallback('recovery target check', null))
    if (!existing) continue
    const same = existing.isFile() && sha(await readFile(join(target, path))).slice(0, 16) === sha(await readFile(join(source, path)).catch(fallback('recovery source read', ''))).slice(0, 16)
    if (!same) conflicts.push({path, reason:'already exists in the worktree'})
  }
  return conflicts
}

/** Everything that decides what a relocation would do. Pure inspection: no signal, no write, no checkout change. */
export async function gatherPlan({workspace, state, ticket, sessionId, claudeRoot = claudeProjectsRoot(), env = process.env, feedIds = [],
  identity = processIdentity, sessionProcesses = processesForSession}) {
  if (!ticketPattern.test(ticket ?? '')) throw fail('An explicit ticket (ETP-n) is required', 'invalid_ticket', 400)
  if (!uuidPattern.test(sessionId ?? '')) throw fail('Invalid session id', 'invalid_session', 400)
  const target = await launchTarget(workspace, ticket)
  const launchRecord = await readLaunchRecord(state, ticket, sessionId)
  if (!(feedIds.includes(sessionId) || launchRecord || await knownSession(state, ticket, 'dev', sessionId))) throw fail('Unknown Claude session for this ticket', 'unknown_session', 404)
  const placement = await sessionPlacement({workspace, state, ticket, sessionId, worktree:target.worktree, claudeRoot, runs:await readRunCwds(state)})
  const blockers = []
  if (placement.state !== 'outside') {
    blockers.push({code:'not_provably_outside', message:placement.state === 'inside'
      ? 'The session ran inside the ticket worktree: there is nothing to relocate.'
      : 'There is no recorded evidence of where this session ran, so it is not provably mislocated. Nothing was stopped or moved.'})
    return {ticket, sessionId, target, placement, blockers, continuation}
  }
  const outsidePath = placement.path
  const source = await inspectSource(outsidePath).catch(error => { blockers.push({code:error.code ?? 'source_unreadable', message:error.message}); return null })
  if (source && within(target.worktree, source.top)) blockers.push({code:'source_inside_target', message:'The original checkout is inside the ticket worktree.'})
  if (source && within(source.top, target.worktree) && source.top !== target.worktree) blockers.push({code:'source_contains_target', message:'The original checkout contains the ticket worktree; refusing to treat it as a separate source.'})
  const transcript = await nativeTranscript(claudeRoot, sessionId)
  let attributed = {tracked:[], untracked:[]}, unattributed = []
  if (source) {
    const touched = await touchedFiles(transcript, source.top)
    attributed = {tracked:source.tracked.filter(path => touched.has(path)), untracked:source.untracked.filter(path => touched.has(path))}
    unattributed = [...source.tracked, ...source.untracked].filter(path => !touched.has(path))
    if (attributed.tracked.length + attributed.untracked.length > limits.attributed) blockers.push({code:'too_many_changes', message:'Too many attributed changes to carry safely; they stay in the original checkout and the artifact.'})
  }
  // The live process: only the exact process Crew launched may be stopped.
  const recorded = launchRecord?.pid ? await recordedProcessState(launchRecord, {identity}) : 'gone'
  let process_ = {state:'not_running'}
  if (recorded === 'live') process_ = {state:'owned_live', pid:launchRecord.pid, started:launchRecord.started}
  else {
    const others = recorded === 'unverified' ? null : await sessionProcesses(sessionId)
    if (!others) {
      process_ = {state:'unverified'}
      blockers.push({code:'process_unverified', message:'Crew could not check whether a process of this session is still running. Nothing was stopped or moved. Try again.'})
    } else if (others.length) {
      process_ = {state:'unowned_live', processes:others}
      blockers.push({code:'unowned_live_process', message:`A live process mentions this session (pid ${others.map(item => item.pid).join(', ')}) but Crew did not launch it, so it will not be stopped. Stop it yourself and run this again.`})
    }
  }
  // Target: can the attributed changes be carried without touching anything that exists there?
  let carry = {mode:'nothing', files:[]}
  const carried = [...attributed.tracked, ...attributed.untracked]
  if (source && carried.length) {
    // The session ran in one repository: its changes are carried into the ticket repository (root, schema-forge, ...) of the same Git repository.
    const commonOf = dir => git(dir, ['rev-parse', '--git-common-dir']).then(text => realpath(resolve(dir, text.trim()))).catch(fallback('recovery git directory', null))
    let targetCommon = null
    for (const repo of (await ticketRepoDirs(target.worktree).catch(fallback('recovery repository list', {repos:[]}))).repos) {
      const common = await commonOf(repo.path)
      if (common && common === source.common) { target.carryDir = repo.path; targetCommon = common; break }
    }
    if (!targetCommon) targetCommon = await commonOf(target.cwd)
    if (!source.common || source.common !== targetCommon) carry = {mode:'artifact_only', files:carried, reason:'The original checkout belongs to a different repository than the worktree checkout.'}
    else {
      const conflicts = await targetConflicts(target.carryDir ?? target.cwd, attributed.tracked, attributed.untracked, source.top)
      carry = conflicts.length ? {mode:'blocked', files:carried, conflicts, reason:'Carrying the changes would overwrite existing changes in the worktree.'} : {mode:'apply', files:carried}
    }
  }
  return {ticket, sessionId, target, placement, source, transcript, launchRecord, process:process_, attributed, unattributed, carry, blockers, continuation}
}

const view = plan => ({
  ticket:plan.ticket, sessionId:plan.sessionId, placement:{state:plan.placement.state, path:plan.placement.path, source:plan.placement.source},
  target:{worktree:plan.target.worktree, cwd:plan.target.cwd, ...(plan.target.carryDir ? {carryDir:plan.target.carryDir} : {})},
  ...(plan.source ? {source:{cwd:plan.source.cwd, checkout:plan.source.top, head:plan.source.head, branch:plan.source.branch,
    changedFiles:plan.source.tracked.length + plan.source.untracked.length}} : {}),
  ...(plan.process ? {process:plan.process} : {}),
  ...(plan.carry ? {changes:{carry:plan.carry.mode, files:plan.carry.files.slice(0, 50), conflicts:plan.carry.conflicts?.slice(0, 50), reason:plan.carry.reason,
    unattributed:plan.unattributed.slice(0, 50), unattributedCount:plan.unattributed.length}} : {}),
  blockers:plan.blockers, continuation:plan.continuation,
})

// --- Artifact -------------------------------------------------------------------------------------------------------

async function copyUntracked(top, paths, dir) {
  const copied = [], skipped = []
  let total = 0
  for (const path of paths) {
    const from = join(top, path)
    const info = await lstat(from).catch(fallback('recovery file check', null))
    if (!info) skipped.push({path, reason:'vanished'})
    else if (!info.isFile()) skipped.push({path, reason:info.isSymbolicLink() ? 'symlink (not followed)' : 'not a regular file'})
    else if (copied.length >= limits.files) skipped.push({path, reason:'file count limit'})
    else if (info.size > limits.fileBytes || total + info.size > limits.totalBytes) skipped.push({path, reason:'size limit'})
    else {
      const to = join(dir, 'untracked', path)
      await mkdir(dirname(to), {recursive:true, mode:0o700})
      await copyFile(from, to, constants.COPYFILE_EXCL)
      await chmod(to, 0o600)
      total += info.size
      copied.push({path, bytes:info.size, sha256:sha(await readFile(to))})
    }
  }
  return {copied, skipped}
}

async function transcriptDigest(transcript, id) {
  const turns = []
  const text = await readFile(transcript, 'utf8').catch(fallback('recovery transcript read', ''))
  for (const line of text.split('\n')) {
    let row
    try { row = JSON.parse(line) } catch { continue /* A partial transcript line. */ }
    if (row?.sessionId !== id || row.isSidechain || row.isMeta) continue
    const content = row.message?.content
    const parts = typeof content === 'string' ? [content] : Array.isArray(content) ? content.filter(part => part?.type === 'text').map(part => part.text) : []
    const body = parts.join('\n').trim()
    if (!body || (row.type === 'user' && body.startsWith('<')) || row.toolUseResult) continue
    if (row.type === 'user' || row.type === 'assistant') turns.push({role:row.type === 'user' ? 'User' : 'Assistant', text:body})
  }
  return turns
}

async function writeHandoff({dir, ticket, sessionId, plan, recoveryId, files, transcript}) {
  const turns = transcript ? await transcriptDigest(transcript, sessionId) : []
  const first = turns.find(turn => turn.role === 'User')
  const recent = turns.slice(-8)
  const section = turn => `### ${turn.role}\n\n${bounded(turn.text, 1800)}\n`
  const lines = [
    `# Handoff for ${ticket}`, '',
    `Recovery ${recoveryId}. The previous Claude session ${sessionId} ran in ${plan.source.cwd}, outside the ${ticket} worktree, and was stopped by Crew.`,
    `Continue in ${plan.target.cwd}. Do not edit files in ${plan.source.cwd}; it was left untouched.`, '',
    '## Original checkout', `- checkout: ${plan.source.top}`, `- branch: ${plan.source.branch ?? '(detached)'}`, `- HEAD: ${plan.source.head}`,
    `- tracked files changed: ${plan.source.tracked.length}`, `- untracked files: ${plan.source.untracked.length}`, '',
    '## Changes', ...(files.length ? files.map(file => `- ${file}`) : ['- none attributed to the session']),
    ...(plan.unattributed.length ? ['', 'Changes in the original checkout that the session did not provably make (left there, also in the artifact):', ...plan.unattributed.slice(0, 50).map(file => `- ${file}`)] : []), '',
    '## First request of the previous session', '', first ? bounded(first.text, 3000) : '(not available)', '',
    '## Last messages of the previous session', '', ...(recent.length ? recent.map(section) : ['(not available)']),
  ]
  const text = redact(lines.join('\n'))
  await writeFile(join(dir, 'HANDOFF.md'), text, {mode:0o600})
  return text
}

async function hashTree(dir) {
  const entries = []
  const walk = async current => {
    for (const entry of await readdir(current, {withFileTypes:true})) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile() && entry.name !== 'manifest.json') entries.push({path:posix(relative(dir, path)), sha256:sha(await readFile(path))})
    }
  }
  await walk(dir)
  return entries.sort((a, b) => a.path.localeCompare(b.path))
}

/** A complete artifact has a manifest whose hashes still match its files. */
export async function verifyArtifact(dir) {
  try {
    const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'))
    if (!manifest?.complete) return null
    const now = await hashTree(dir)
    return JSON.stringify(now) === JSON.stringify(manifest.files) ? manifest : null
  } catch (error) { logOnce('recovery artifact check', error); return null }
}

async function buildArtifact({state, ticket, recoveryId, plan}) {
  const final = join(artifactRoot(state, ticket), recoveryId)
  const existing = await verifyArtifact(final)
  if (existing) return {dir:final, manifest:existing}
  await rm(final, {recursive:true, force:true})   // an unverified directory of this recovery is our own incomplete output
  const partial = `${final}.partial-${process.pid}`
  await rm(partial, {recursive:true, force:true})
  await mkdir(partial, {recursive:true, mode:0o700})
  const {source} = plan
  await writeFile(join(partial, 'source.patch'), await git(source.top, ['diff', '--binary', 'HEAD']), {mode:0o600})
  const {copied, skipped} = await copyUntracked(source.top, source.untracked, partial)
  await writeFile(join(partial, 'untracked.json'), JSON.stringify({copied, skipped}, null, 2), {mode:0o600})
  const attributed = [...plan.attributed.tracked, ...plan.attributed.untracked]
  await writeFile(join(partial, 'attributed.patch'), plan.attributed.tracked.length
    ? await git(source.top, ['diff', '--binary', 'HEAD', '--', ...plan.attributed.tracked.map(path => ':(literal)' + path)]) : '', {mode:0o600})
  await writeFile(join(partial, 'status.txt'), await git(source.top, ['status', '--porcelain=v1', '--untracked-files=all']), {mode:0o600})
  await writeFile(join(partial, 'source.json'), JSON.stringify({cwd:source.cwd, checkout:source.top, head:source.head, branch:source.branch,
    ticket, sessionId:plan.sessionId, attributed, unattributed:plan.unattributed}, null, 2), {mode:0o600})
  if (plan.transcript) {
    const info = await lstat(plan.transcript)
    if (info.size <= limits.transcriptBytes) await copyFile(plan.transcript, join(partial, 'transcript.jsonl'), constants.COPYFILE_EXCL).then(() => chmod(join(partial, 'transcript.jsonl'), 0o600))
  }
  await writeHandoff({dir:partial, ticket, sessionId:plan.sessionId, plan, recoveryId, files:attributed, transcript:plan.transcript})
  const files = await hashTree(partial)
  await writeFile(join(partial, 'manifest.json'), JSON.stringify({complete:true, version:1, ticket, sessionId:plan.sessionId, recoveryId, createdAt:new Date().toISOString(), files}, null, 2), {mode:0o600})
  await rename(partial, final)
  return {dir:final, manifest:await verifyArtifact(final)}
}

// --- Carrying the changes -------------------------------------------------------------------------------------------

async function carryChanges({plan, artifact}) {
  const {target, source} = plan
  const done = {tracked:[], untracked:[], mode:plan.carry.mode}
  if (plan.carry.mode !== 'apply') return done
  const patch = await readFile(join(artifact.dir, 'attributed.patch'))
  // Every destination is validated before the first write, so an unsafe path leaves the worktree exactly as it was.
  const carryDir = target.carryDir ?? target.cwd
  const realRoot = await realpath(carryDir)
  for (const path of plan.attributed.untracked) await checkTargetPath(realRoot, path)
  if (patch.length) {
    const applied = await git(carryDir, ['apply', '--check', '--reverse', '-'], {input:patch}).then(() => true, () => false)
    if (!applied) {
      try { await git(carryDir, ['apply', '--check', '-'], {input:patch}) } catch (error) {
        throw fail('The attributed changes do not apply cleanly to the worktree: ' + bounded(error.stderr ?? error.message, 400), 'apply_conflict')
      }
      await git(carryDir, ['apply', '-'], {input:patch})   // all or nothing
    }
    done.tracked = plan.attributed.tracked
  }
  for (const path of plan.attributed.untracked) {
    const from = join(artifact.dir, 'untracked', path)
    const wanted = await readFile(from).catch(fallback('recovery file read', null))
    if (wanted === null) continue    // skipped when archiving (size or symlink): stays in the original checkout
    const to = await prepareTargetPath(realRoot, path)
    const exists = await lstat(to).catch(fallback('recovery file check', null))
    if (exists) {
      if (exists.isFile() && !exists.isSymbolicLink() && sha(await readFile(to)) === sha(wanted)) { done.untracked.push(path); continue }
      throw fail(`${path} already exists in the worktree with different content`, 'apply_conflict')
    }
    await copyFile(from, to, constants.COPYFILE_EXCL)   // EXCL: never writes through an existing entry, symlink included
    done.untracked.push(path)
  }
  return done
}

// --- Orchestration --------------------------------------------------------------------------------------------------

function summary(journal, extra = {}) {
  return {ticket:journal.ticket, sessionId:journal.sessionId, recoveryId:journal.recoveryId, status:journal.status, step:journal.step,
    ...(journal.reason ? {reason:journal.reason} : {}), ...(journal.where ? {where:journal.where} : {}),
    ...(journal.newSessionId ? {newSession:{sessionId:journal.newSessionId, cwd:journal.target?.cwd, verified:Boolean(journal.verified), evidence:journal.verified}} : {}),
    ...(journal.artifact ? {artifact:journal.artifact} : {}), ...(journal.carried ? {changes:journal.carried} : {}),
    continuation, ...extra}
}

/**
 * Observed directory of the new session: the run record of the current CLI, or the directory Claude itself wrote into the
 * session transcript (the only evidence an adapter with an older CLI that never logs run directories can give). The
 * directory Crew asked for at launch is never evidence. The first observation wins; a later contradiction is reported by the caller.
 */
async function waitForNoOwner(sessionId, timeoutMs, sessionProcesses, pollMs = 150) {
  const deadline = Date.now() + timeoutMs
  let others = await sessionProcesses(sessionId)
  while ((!others || others.length) && Date.now() < deadline) { await new Promise(done => setTimeout(done, pollMs)); others = await sessionProcesses(sessionId) }
  return others
}

async function waitForObservedCwd(state, ticket, label, sessionId, claudeRoot, since, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  do {
    const run = (await readRunCwds(state)).findLast(row => row.session === ticket && matchesRunLabel(label,row.label) && Date.parse(row.time) >= since - 2000)
    if (run) return {source:'crew-run', cwd:run.cwd, time:run.time}
    const native = await nativeClaudeCwd(claudeRoot, sessionId)
    if (native) return {source:'claude-transcript', cwd:native.cwd, time:new Date().toISOString()}
    await new Promise(done => setTimeout(done, 150))
  } while (Date.now() < deadline)
  return null
}

/**
 * Relocates one session. apply=false returns the plan and changes nothing.
 * Statuses: plan | done | blocked | interrupted | started_unverified. `blocked` always says where the changes are.
 */
export async function relocateSession({workspace, state, project, ticket, sessionId, agent, model, apply = false, startWithoutChanges = false,
  env = process.env, claudeRoot = claudeProjectsRoot(env), chatIds = [], feedIds = [], graceMs = 10000, verifyMs = 10000,
  identity = processIdentity, sessionProcesses = processesForSession}) {
  const prior = await readJournal(state, ticket, sessionId)
  if (prior?.status === 'done') return summary(prior, {idempotent:true})
  const plan = await gatherPlan({workspace, state, ticket, sessionId, claudeRoot, env, feedIds, identity, sessionProcesses})
  if (!apply) return {status:'plan', ...view(plan), ...(prior ? {previousAttempt:summary(prior)} : {}), next:'Run again with apply=true (and agent and model) to stop the session, preserve its changes and continue in the worktree.'}
  if (!plan.source) throw fail(plan.blockers.map(item => item.message).join(' ') || 'This session cannot be relocated', plan.blockers[0]?.code ?? 'not_relocatable')
  if (plan.blockers.length) throw fail(plan.blockers.map(item => item.message).join(' '), plan.blockers[0].code)
  // The continuation's inputs are checked now, before the lock, the stop or any write: a bad agent or model must never cost a stopped session.
  agent ??= prior?.agent; model ??= prior?.model
  if (typeof agent !== 'string' || typeof model !== 'string') throw fail('agent and model are required to start the continuation session', 'missing_agent_model', 400)
  if (!(await developmentRoles(workspace)).includes(agent)) throw fail('Expected a configured development role', 'invalid_agent', 400)
  if (!modelPattern.test(model)) throw fail('Invalid model', 'invalid_model', 400)
  const lock = await acquireLock(state, ticket, process.pid, 'relocate-' + ticket, {sessionId, agent, model, cwd:plan.source?.cwd})
  if (!lock) throw fail('A relocation is already running for this ticket', 'in_progress')
  const recoveryId = prior?.recoveryId ?? randomUUID()
  const journal = prior ?? {ticket, sessionId, recoveryId, step:'planned', status:'running', startedAt:new Date().toISOString(),
    source:{cwd:plan.source.cwd, checkout:plan.source.top, head:plan.source.head}, target:plan.target, agent, model}
  const save = async patch => { Object.assign(journal, patch, {updatedAt:new Date().toISOString()}); await withMutex(state, 'relocations', () => writeJson(journalPath(state, ticket, sessionId), journal)) }
  const reached = step => steps.indexOf(journal.step) >= steps.indexOf(step)
  try {
    await save({status:'running', agent:agent ?? journal.agent, model:model ?? journal.model, reason:undefined})
    // 1. Stop exactly the recorded process.
    if (!reached('stopped')) {
      let stop = {state:'not_running', signals:[]}
      if (plan.process.state === 'owned_live') {
        await save({stopping:{pid:plan.launchRecord.pid, started:plan.launchRecord.started}})
        stop = await stopRecordedProcess(plan.launchRecord, {graceMs, identity})
        if (stop.state === 'unverified') {
          await save({status:'blocked', reason:'Crew could not check whether the session process exited; it may already have been signalled. Nothing was copied or moved. Run this again.', where:{original:plan.source.cwd}})
          return summary(journal)
        }
        if (stop.state === 'still_running') {
          await save({status:'blocked', reason:'The session process did not exit after SIGTERM and SIGKILL; nothing was moved.', where:{original:plan.source.cwd}})
          return summary(journal)
        }
        // The tracked process is only the wrapper: a child it started (the Claude binary) can outlive it and keep writing.
        const remaining = await waitForNoOwner(sessionId, Math.min(graceMs, 5000), sessionProcesses)
        if (!remaining) {
          await save({status:'blocked', reason:'The wrapper stopped but Crew could not check whether another process still uses this session. Nothing was copied or moved. Run this again.', where:{original:plan.source.cwd}})
          return summary(journal)
        }
        if (remaining.length) {
          await save({status:'blocked', reason:`The wrapper stopped but ${remaining.length === 1 ? 'a process' : 'processes'} still mention this session (pid ${remaining.map(item => item.pid).join(', ')}). Crew did not launch ${remaining.length === 1 ? 'it' : 'them'} directly, so ${remaining.length === 1 ? 'it was' : 'they were'} not signalled and nothing was copied or moved. Stop ${remaining.length === 1 ? 'it' : 'them'} yourself and run this again.`, where:{original:plan.source.cwd}})
          return summary(journal)
        }
      }
      await save({step:'stopped', stop})
    }
    // 2. Preserve everything in a hashed artifact (the original checkout is only read).
    let artifact
    if (!reached('archived')) {
      artifact = await buildArtifact({state, ticket, recoveryId, plan})
      if (!artifact.manifest) throw fail('The recovery artifact could not be verified', 'artifact_failed')
      await save({step:'archived', artifact:{dir:artifact.dir, manifestSha256:sha(await readFile(join(artifact.dir, 'manifest.json'))), handoff:join(artifact.dir, 'HANDOFF.md')}})
    }
    artifact ??= {dir:journal.artifact.dir, manifest:await verifyArtifact(journal.artifact.dir)}
    if (!artifact.manifest) throw fail('The recovery artifact changed or is incomplete; it was kept as is', 'artifact_failed')
    const where = {original:plan.source.cwd, artifact:artifact.dir, worktree:plan.target.cwd}
    // 3. Carry only provable, non-overlapping changes into the worktree.
    if (!reached('applied')) {
      // A retry after an interrupted apply sees its own partial result as overlap: carryChanges re-verifies each file instead.
      if (journal.applying && plan.carry.mode === 'blocked') plan.carry = {...plan.carry, mode:'apply'}
      if (plan.carry.mode === 'blocked' && !startWithoutChanges) {
        await save({status:'blocked', where, reason:`${plan.carry.reason} Nothing was applied; the changes stay in the original checkout and the artifact.`, conflicts:plan.carry.conflicts?.slice(0, 50)})
        return summary(journal, {conflicts:plan.carry.conflicts?.slice(0, 50)})
      }
      if (plan.carry.mode === 'artifact_only' && !startWithoutChanges) {
        await save({status:'blocked', where, reason:`${plan.carry.reason} The changes stay in the original checkout and the artifact; rerun with start_without_changes=true to continue from the handoff.`})
        return summary(journal)
      }
      // start_without_changes is an explicit choice: the changes are not carried even when they would apply cleanly (an apply
      // that was already interrupted is finished instead, so the worktree is never left half carried).
      const skip = startWithoutChanges && plan.carry.mode === 'apply' && !journal.applying
      const carry = skip ? 'skipped' : plan.carry.mode
      let carried
      if (carry === 'apply') await save({applying:true})
      try { carried = carry === 'apply' ? await carryChanges({plan, artifact}) : {tracked:[], untracked:[], mode:carry} } catch (error) {
        if (error.code !== 'apply_conflict') throw error
        await save({status:'blocked', where, reason:error.message + ' The changes stay in the original checkout and the artifact.'})
        return summary(journal)
      }
      await save({step:'applied', carried})
    }
    // 4. Continue in a NEW session started in the worktree. Its id is journaled first so a retry never starts a second one.
    if (!reached('started')) {
      const newSessionId = journal.newSessionId ?? randomUUID()
      await save({newSessionId, startedAt:Date.now()})
      const handedOff = journal.carried?.tracked?.length + journal.carried?.untracked?.length
      const prompt = [`You are continuing ticket ${ticket} in its correct worktree ${plan.target.cwd}.`,
        `The previous Claude session ${sessionId} ran in the wrong directory (${plan.source.cwd}) and was stopped by Crew (recovery ${recoveryId}); that directory was left untouched.`,
        `Read ${join(artifact.dir, 'HANDOFF.md')} first: it holds the previous context and the exact changes. ` +
        (handedOff ? `${handedOff} changed file(s) were carried into this worktree; run git status to confirm them.` : 'No changes were carried into this worktree; the full original changes are in the artifact next to HANDOFF.md.'),
        `Work only inside ${plan.target.cwd} and continue from where the previous session stopped.`].join('\n')
      const already = await readLaunchRecord(state, ticket, newSessionId)
      if (!already) await launch({workspace, state, project, ticket, prompt, agent, model, env, chatIds, newSessionId, claudeRoot})
      await linkRelocation(state, ticket, sessionId, newSessionId, recoveryId)
      await save({step:'started'})
    }
    // 5. Verify the effective directory of the new session from the run evidence.
    const label = 'claude-' + journal.newSessionId.slice(0, 8)
    const run = await waitForObservedCwd(state, ticket, label, journal.newSessionId, claudeRoot, journal.startedAt, verifyMs)
    const expected = await realpath(plan.target.cwd)
    const observed = run && await realpath(run.cwd).catch(() => run.cwd)
    if (run && observed === expected) {
      await save({step:'verified', status:'done', where, verified:{source:run.source, cwd:observed, time:run.time}})
    } else {
      await save({status:'started_unverified', where, reason:run ? `The new session ran in ${observed}, not the worktree ${expected}.` : 'No run-directory or Claude transcript evidence for the new session yet; check crew_status for its placement.'})
    }
    return summary(journal)
  } catch (error) {
    await save({status:'interrupted', reason:bounded(error.message, 300), where:{original:plan.source.cwd, ...(journal.artifact ? {artifact:journal.artifact.dir} : {}), worktree:plan.target.cwd}}).catch(fallback('recovery journal write'))
    throw Object.assign(error, {recovery:summary(journal)})
  } finally { await lock.release() }
}
