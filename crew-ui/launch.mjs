// Development launch of a Claude session for a ticket. Always through "bin/crew <ticket> run", so it is logged.
// The target directory is validated first (placement.launchTarget); the session never starts in another checkout:
// crew.mjs additionally refuses to run when the real directory resolves outside the ticket worktree.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, open, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { lstat, realpath } from 'node:fs/promises'

import {
  acquireLock, agentRoles, claudeBinary, harnessEnv, knownSession, maxText, modelPattern, readUiState, readonlyMcpConfig, recordSession,
  ticketPattern, uiThreads, uuidPattern, writeLaunchRecord,
} from './operator.mjs'
import { claudeProjectsRoot, launchTarget, sessionPlacement, within } from './placement.mjs'
import { processIdentity } from './processes.mjs'
import { ensureTicketSettings, legacyClaudeFlags } from './ticket-settings.mjs'

export async function launch({workspace, state, project, ticket, prompt, agent, model, sessionId, resume, env, chatIds, newSessionId, claudeRoot = claudeProjectsRoot(env)}) {
  if (!ticketPattern.test(ticket ?? '')) throw Error('An explicit ticket (ETP-n) is required')
  if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > maxText) throw Error('Invalid prompt')
  if (!(await agentRoles(workspace)).includes(agent)) throw Error('Unknown agent role')
  if (typeof model !== 'string' || !modelPattern.test(model)) throw Error('Invalid model')
  if (newSessionId !== undefined && (resume || !uuidPattern.test(newSessionId))) throw Error('Invalid new session id')
  if (resume) {
    const feed = (await uiThreads(state, ticket, await readUiState(state, project), chatIds)).some(item => item.sessionId === sessionId)
    if (!uuidPattern.test(sessionId ?? '') || chatIds.includes(sessionId) ||
        !(feed || await knownSession(state, ticket, 'dev', sessionId))) throw Error('Unknown Claude session for this ticket')
  }
  // Validated before the lock and before any process: a ticket without a usable worktree fails here, explicitly.
  const {worktree, cwd: root} = await launchTarget(workspace, ticket)
  // Default: the worktree root. The one exception is an older native Claude session that began in a directory inside this
  // worktree (for example schema-forge): Claude resumes only from there, so that exact validated directory is used.
  let cwd = root, exception = null
  if (resume) {
    // Claude resumes a session only from the directory it was created in. A session that ran elsewhere is never resumed
    // here (that would silently continue in the original directory, or fail confusingly): it has to be relocated.
    const placement = await sessionPlacement({workspace, state, ticket, sessionId, worktree, claudeRoot})
    if (placement.state === 'outside') throw Object.assign(Error(`Session ${sessionId} ran outside the ${ticket} worktree (${placement.path}); it cannot be resumed from the worktree. Use crew_relocate_session to move it with its changes and context.`), {code:'session_outside_worktree'})
    if (placement.state === 'inside' && placement.path && placement.path !== root) {
      const info = await lstat(placement.path).catch(() => null)
      if (info?.isDirectory() && !info.isSymbolicLink() && await realpath(placement.path) === placement.path && within(worktree, placement.path)) {
        cwd = placement.path
        exception = {kind:'legacy_resume_cwd', cwd, root, reason:'the session began in this directory and Claude resumes only from there'}
      }
    }
  }
  if (!(await stat(join(workspace, 'bin', 'crew')).catch(() => null))?.isFile()) throw Error('This project has no bin/crew adapter')
  const id = resume ? sessionId : newSessionId ?? randomUUID()
  const lock = await acquireLock(state, ticket, process.pid, ticket, {sessionId:id, agent, model, cwd})
  if (!lock) throw Error('A task is already running for this ticket')
  try {
    await mkdir(join(state, 'operator-chat'), {recursive:true, mode:0o700})
    // One shared permission file for every role; created or merged (never narrowed) at each launch.
    const settings = await ensureTicketSettings(worktree)
    const config = await readonlyMcpConfig({workspace, state, ticket, env})
    const log = await open(join(state, 'operator-chat', `${ticket}-${id}.log`), 'a', 0o600)
    const label = 'claude-' + id.slice(0, 8)
    const claude = ['-p', '--model', model, '--permission-mode', 'acceptEdits', '--mcp-config', config,
      '--allowedTools', 'mcp__crew__crew_status',
      ...(exception ? legacyClaudeFlags(worktree, settings.file) : []), ...(resume ? ['--resume', id] : ['--session-id', id])]
    const child = spawn(join(workspace, 'bin', 'crew'), [ticket, 'run', '--', label, claudeBinary(env), ...claude],
      {cwd, env:harnessEnv(env, {CREW_AGENT:agent, CREW_MODEL:model, CREW_REQUIRE_CWD_WITHIN:worktree}), detached:true, stdio:['pipe', log.fd, log.fd]})
    await log.close()
    child.on('error', () => lock.release())
    child.on('close', () => lock.release())
    child.stdin.on('error', () => {})
    child.stdin.end(prompt)
    child.unref()
    await lock.set(child.pid)
    await recordSession(state, ticket, 'dev', id)
    const identity = await processIdentity(child.pid)
    await writeLaunchRecord(state, {ticket, sessionId:id, pid:child.pid, started:identity?.started ?? null, cwd, worktree, agent, model, label, resume:Boolean(resume), ...(exception ? {exception} : {}), at:new Date().toISOString()})
    return {sessionId:id, pid:child.pid, started:true, agent, model, label, cwd, ...(exception ? {exception} : {})}
  } catch (error) { await lock.release(); throw error }
}
