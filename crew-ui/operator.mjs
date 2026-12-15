// Operator chat: runs the native Claude CLI from a validated ticket worktree with only the Crew MCP.
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ticketPattern = /^ETP-[0-9]+$/
// A page selection: Etendo tickets are ETP-n, other projects use any session name the page lists.
export const identityPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const maxText = 4000
const baseTools = ['mcp__crew__crew_status', 'mcp__crew__ui_snapshot', 'mcp__crew__ui_select_ticket', 'mcp__crew__ui_select_session', 'mcp__crew__ui_set_live']
const taskTools = ['mcp__crew__crew_start_session', 'mcp__crew__crew_continue_session', 'mcp__crew__crew_create_worktree', 'mcp__crew__crew_relocate_session']
/** Tools the operator may call: ticket development tools exist only in Etendo projects. */
export const crewToolList = etendo => etendo ? [...baseTools, ...taskTools] : baseTools
export const crewTools = crewToolList(true)
export const modelPattern = /^(?:opus|sonnet|haiku|fable|claude-[a-z0-9][a-z0-9.-]{0,60})$/
export const uiFreshMs = 20000
export const maxUiActions = 8
export const mcpScript = fileURLToPath(new URL('./mcp-crew.mjs', import.meta.url))

const inside = (root, path) => {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}
const fail = (message, status) => Object.assign(Error(message), {status})

/** Stable public id of a workspace (its realpath): stamps UI state and actions so they cannot cross projects. */
export const workspaceId = real => createHash('sha256').update(real).digest('hex').slice(0, 16)

/** Realpath of the ticket worktree, which must stay under <workspace>/worktrees. Core-only tickets have no schema-forge directory. */
export async function ticketWorktree(workspace, ticket) {
  if (!ticketPattern.test(ticket ?? '')) throw fail('Invalid ticket', 400)
  const root = await realpath(workspace)
  const base = join(root, 'worktrees')
  const path = join(base, ticket)
  const metadata = await lstat(path).catch(() => null)
  if (!metadata?.isDirectory() || metadata.isSymbolicLink()) throw fail('Unknown ticket worktree', 404)
  const real = await realpath(path)
  if (real !== join(await realpath(base), ticket) || !inside(root, real)) throw fail('Worktree outside workspace', 403)
  return real
}

/** Where bin/crew runs the agent: the schema-forge checkout when the ticket has one, else the worktree itself (Core-only). */
export async function ticketCodeDir(workspace, ticket) {
  const worktree = await ticketWorktree(workspace, ticket)
  const path = join(worktree, 'schema-forge')
  const metadata = await lstat(path).catch(() => null)
  if (!metadata) return worktree
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw fail('Unexpected schema-forge entry', 403)
  const real = await realpath(path)
  if (real !== join(worktree, 'schema-forge')) throw fail('Checkout outside worktree', 403)
  return real
}

/** Tickets whose worktree and code directory resolve safely: what the operator chat may use. Read-only; never creates or guesses folders.
 *  `check` is the validation a launch itself would run (placement.launchTarget), so "ready" means "launchable". */
export async function readyTickets(workspace, check = ticketCodeDir) {
  const names = await readdir(join(workspace, 'worktrees')).catch(() => [])
  const ready = []
  for (const name of names.filter(name => ticketPattern.test(name)).sort()) {
    if (await check(workspace, name).then(() => true, () => false)) ready.push(name)
  }
  return ready
}

/** Roles of the workspace (.crew/agents/<role>.md): the only agent names a launch may use. */
export async function agentRoles(workspace) {
  const names = await readdir(join(workspace, '.crew', 'agents')).catch(() => [])
  return names.filter(name => /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\.md$/.test(name)).map(name => name.slice(0, -3)).sort()
}

export const area = state => join(state, 'operator-chat')
const registryPath = state => join(area(state), 'sessions.json')

/** Cross-process mutex (server and MCP both write shared files). A crashed holder expires after 5 seconds. */
export async function withMutex(state, name, work) {
  const dir = join(area(state), name + '.mutex')
  await mkdir(area(state), {recursive:true, mode:0o700})
  let held = false
  for (let attempt = 0; attempt < 150 && !held; attempt++) {
    try { await mkdir(dir, {mode:0o700}); held = true } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const metadata = await lstat(dir).catch(() => null)
      if (metadata && Date.now() - metadata.mtimeMs > 5000) await rm(dir, {recursive:true, force:true})
      else await new Promise(done => setTimeout(done, 20))
    }
  }
  if (!held) throw fail('Operator state is busy', 503)
  try { return await work() } finally { await rm(dir, {recursive:true, force:true}) }
}

export async function writeJson(path, value) {
  await mkdir(dirname(path), {recursive:true, mode:0o700})
  const temporary = path + '.' + process.pid + '.' + randomUUID().slice(0, 8)
  await writeFile(temporary, JSON.stringify(value), {mode:0o600})
  await rename(temporary, path)
}

export async function readRegistry(state) {
  try { return JSON.parse(await readFile(registryPath(state), 'utf8')) } catch { return {} }
}

export async function recordSession(state, ticket, kind, id) {
  await withMutex(state, 'registry', async () => {
    const registry = await readRegistry(state)
    const entry = registry[ticket] ??= {chat:[], dev:[]}
    if (!entry[kind].includes(id)) entry[kind] = [...entry[kind], id].slice(-50)
    await writeJson(registryPath(state), registry)
  })
}

/** Durable link from a mislocated session to the session that continued it in the right worktree. */
export async function linkRelocation(state, ticket, from, to, recoveryId) {
  await withMutex(state, 'registry', async () => {
    const registry = await readRegistry(state)
    const entry = registry[ticket] ??= {chat:[], dev:[]}
    entry.moved = {...entry.moved, [from]:{to, recoveryId, at:new Date().toISOString()}}
    await writeJson(registryPath(state), registry)
  })
}

/** Launch records: the exact process (pid + start time) and directory behind each session Crew started. */
const launchPath = (state, ticket, id) => join(area(state), 'launches', `${ticket}-${id}.json`)
export const writeLaunchRecord = (state, record) => writeJson(launchPath(state, record.ticket, record.sessionId), record)
export async function readLaunchRecord(state, ticket, id) {
  if (!ticketPattern.test(ticket ?? '') || !uuidPattern.test(id ?? '')) return null
  try { return JSON.parse(await readFile(launchPath(state, ticket, id), 'utf8')) } catch { return null }
}

export async function knownSession(state, ticket, kind, id) {
  return uuidPattern.test(id ?? '') && Boolean((await readRegistry(state))[ticket]?.[kind]?.includes(id))
}

// One operator thread per project, whatever ticket the page shows. The file records the workspace it belongs to;
// a copy found under another workspace is ignored, so a session can only be resumed where it was created.
const projectChatPath = state => join(area(state), 'project-chat.json')

export async function readProjectChat(state, workspace) {
  try {
    const value = JSON.parse(await readFile(projectChatPath(state), 'utf8'))
    const real = await realpath(workspace)
    if (value?.workspace !== real || !Array.isArray(value.sessions)) return {sessions:[], current:''}
    const sessions = value.sessions.filter(id => uuidPattern.test(id))
    return {sessions, current:sessions.includes(value.current) ? value.current : ''}
  } catch { return {sessions:[], current:''} }
}

export async function recordProjectChat(state, workspace, id) {
  const real = await realpath(workspace)
  await withMutex(state, 'project-chat', async () => {
    const stored = await readProjectChat(state, workspace)
    await writeJson(projectChatPath(state), {workspace:real, sessions:[...new Set([...stored.sessions, id])].slice(-50), current:id})
  })
}

/** Ids of every operator conversation of this project (project thread and any earlier per-ticket ones). */
export async function chatSessions(state, workspace, ticket = '') {
  return [...new Set([...(await readProjectChat(state, workspace)).sessions, ...((await readRegistry(state))[ticket]?.chat ?? [])])]
}

export const alive = pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' } }

/** One running task per ticket. Returns a release function, or null if a live task holds the lock. */
export async function acquireLock(state, ticket, pid = process.pid, name = ticket) {
  const path = join(area(state), name + '.lock')
  await mkdir(dirname(path), {recursive:true, mode:0o700})
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      await file.writeFile(String(pid)); await file.close()
      return {path, set: async next => writeFile(path, String(next)), release: () => rm(path, {force:true})}
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const owner = Number(await readFile(path, 'utf8').catch(() => 0))
      if (owner > 0 && alive(owner)) return null
      await rm(path, {force:true})
    }
  }
  return null
}

export async function runningTask(state, ticket) {
  const owner = Number(await readFile(join(area(state), ticket + '.lock'), 'utf8').catch(() => 0))
  return owner > 0 && alive(owner) ? owner : null
}

// --- Browser <-> MCP bridge -------------------------------------------------------------------------------------
// The open page publishes its sidebar state; the MCP queues structured actions; the page consumes and validates them.
// State and actions are per project (one file each under the project's own .crew), stamped with the workspace id.

const clip = (value, size) => typeof value === 'string' ? value.slice(0, size) : ''

/** Rebuilds the browser's state field by field, so nothing unexpected reaches the file or the model. `ticket` is the fallback selection. */
export function sanitizeUiState(body, ticket = '') {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail('Invalid state', 400)
  if (body.session !== '' && !uuidPattern.test(body.session ?? '')) throw fail('Invalid session', 400)
  if (typeof body.live !== 'boolean') throw fail('Invalid live flag', 400)
  const selected = body.ticket === undefined ? ticket : body.ticket
  if (selected !== '' && !(typeof selected === 'string' && identityPattern.test(selected))) throw fail('Invalid ticket', 400)
  const tickets = [...new Set((Array.isArray(body.tickets) ? body.tickets : []).filter(item => typeof item === 'string' && identityPattern.test(item)))].slice(0, 60)
  const threads = (Array.isArray(body.threads) ? body.threads : []).slice(0, 40).filter(item => item && uuidPattern.test(item.sessionId ?? ''))
    .map(item => ({sessionId:item.sessionId, agent:clip(item.agent, 60), run:clip(String(item.run ?? ''), 20), time:clip(item.time, 40), provider:clip(item.provider, 20)}))
  const acks = (Array.isArray(body.acks) ? body.acks : []).slice(-10).filter(item => item && uuidPattern.test(item.id ?? ''))
    .map(item => ({id:item.id, ok:item.ok === true, reason:clip(item.reason, 60)}))
  return {ticket:selected, tickets, at:Date.now(), session:body.session, live:body.live, threads, acks}
}

const uiStatePath = state => join(area(state), 'ui.json')
const uiActionsPath = state => join(area(state), 'ui-actions.json')

/** `project` is the workspace id; a state stamped for another workspace is refused when read. */
export const writeUiState = (state, project, value) => writeJson(uiStatePath(state), {...value, project})

export async function readUiState(state, project) {
  try {
    const value = JSON.parse(await readFile(uiStatePath(state), 'utf8'))
    return value?.project === project ? {...value, fresh:Date.now() - value.at < uiFreshMs} : null
  } catch { return null }
}

/** Claude threads of the ticket the page is showing, minus the operator's own conversations. Another ticket has none. */
export async function uiThreads(state, ticket, ui, chatIds = []) {
  if (!ui || !ticket || ui.ticket !== ticket) return []
  const chat = new Set([...((await readRegistry(state))[ticket]?.chat ?? []), ...chatIds].filter(Boolean))
  return ui.threads.filter(item => item.provider.toLowerCase() === 'claude' && !chat.has(item.sessionId))
}

export async function queueUiAction(state, project, action) {
  return withMutex(state, 'ui-actions', async () => {
    const now = Date.now()
    const pending = (await readFile(uiActionsPath(state), 'utf8').then(JSON.parse).catch(() => [])).filter(item => now - item.at < 60000 && item.project === project)
    if (pending.length >= maxUiActions) throw fail('Too many pending UI actions', 429)
    const queued = {id:randomUUID(), at:now, project, ...action}
    await writeJson(uiActionsPath(state), [...pending, queued])
    return queued
  })
}

export async function consumeUiActions(state, project) {
  return withMutex(state, 'ui-actions', async () => {
    const now = Date.now()
    const all = await readFile(uiActionsPath(state), 'utf8').then(JSON.parse).catch(() => [])
    const pending = all.filter(item => now - item.at < 60000 && item.project === project)
    if (all.length) await writeJson(uiActionsPath(state), [])
    return pending
  })
}

/** The CLI uses its own configured login: API credentials from the server environment are never forwarded. */
export function harnessEnv(env = process.env, extra = {}) {
  const clean = {...env, ...extra}
  for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']) delete clean[name]
  return clean
}

export const claudeBinary = (env = process.env) => env.CREW_CLAUDE_BIN || 'claude'

/** Static MCP config for the project operator (or, in "readonly" mode, for one ticket's development session). Identifiers only, never credentials. */
export function mcpServerConfig({workspace, state, ticket = '', mode = 'operator', chatSession, etendo = false, env = process.env}) {
  return {mcpServers:{crew:{command:process.execPath, args:[mcpScript], env:{
    CREW_MCP_WORKSPACE: workspace, CREW_MCP_STATE: state, CREW_MCP_MODE: mode,
    ...(ticket ? {CREW_MCP_TICKET: ticket} : {}),
    ...(etendo ? {CREW_MCP_ETENDO: '1'} : {}),
    ...(chatSession ? {CREW_MCP_CHAT_SESSION: chatSession} : {}),
    ...(env.CREW_CLAUDE_BIN ? {CREW_CLAUDE_BIN: env.CREW_CLAUDE_BIN} : {}),
  }}}}
}

/** Read-only Crew status for development sessions: it cannot start or continue anything, so there is no recursion. */
export async function readonlyMcpConfig({workspace, state, ticket, env = process.env}) {
  const path = join(area(state), `mcp-readonly-${ticket}.json`)
  await writeJson(path, mcpServerConfig({workspace, state, ticket, mode:'readonly', etendo:true, env}))
  return path
}

const instructions = (project, ticket, etendo) => `You are the Crew operator assistant for the project "${project}", started in the project directory. ` +
  'Answer briefly in the user\'s language. Use only the Crew tools; you have no shell or file tools, so do not claim to run anything else. ' +
  'ui_snapshot shows what the open Crew page shows: the selected ticket (if any), the live toggle and the Claude sessions of that ticket you may continue. ' +
  'ui_select_ticket, ui_select_session and ui_set_live ask the open page to change that view; a ticket change shows up in ui_snapshot a moment later. ' +
  'crew_status without a ticket reports the project. ' +
  (ticket ? `The page currently shows ticket ${ticket}; treat it as context, not as a default for actions. ` : 'No ticket is selected: this is the project overview. ') +
  (etendo ? 'crew_status, crew_start_session and crew_continue_session act on a ticket only when you pass its explicit id (ETP-n); they fail if that ticket has no worktree, so say so instead of guessing another checkout. ' +
    'crew_create_worktree creates the ticket worktree through the workspace bin/worktree (existing worktrees are kept). crew_relocate_session moves a session that ran outside its ticket worktree; call it with apply=false first to show the plan and only apply when the user confirms.'
    : 'This project has no Etendo ticket tools.')

/** Operator turn. Runs the native Claude CLI from the project root (never a ticket checkout) with only the Crew MCP, and keeps one thread per project. */
export async function runOperatorChat({workspace, state, ticket = '', text, sessionId, etendo = false, env = process.env, timeoutMs = 120000}) {
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > maxText) throw fail('Invalid message', 400)
  if (ticket && !identityPattern.test(ticket)) throw fail('Invalid ticket', 400)
  if (sessionId && !uuidPattern.test(sessionId)) throw fail('Invalid conversation', 400)
  const real = await realpath(workspace)
  const realState = await realpath(state)
  // Earlier per-ticket conversations keep running from their own worktree, as before.
  const legacy = Boolean(sessionId && ticketPattern.test(ticket) && (await readRegistry(state))[ticket]?.chat?.includes(sessionId))
  const project = await readProjectChat(state, workspace)
  if (sessionId && !legacy && !project.sessions.includes(sessionId)) throw fail('Unknown conversation for this project', 404)
  const cwd = legacy ? await ticketWorktree(workspace, ticket) : real
  const resume = sessionId || project.current
  const lock = await acquireLock(state, 'project', process.pid, legacy ? 'chat-' + ticket : 'chat-project')
  if (!lock) throw fail('A chat is already running for this ' + (legacy ? 'ticket' : 'project'), 409)
  const config = join(area(state), `mcp-${process.pid}-${randomUUID()}.json`)
  try {
    const id = resume || randomUUID()
    await writeJson(config, mcpServerConfig({workspace:real, state:realState, chatSession:id, etendo, env}))
    const args = ['-p', '--output-format', 'json', '--mcp-config', config, '--strict-mcp-config', '--tools', '',
      '--allowedTools', crewToolList(etendo).join(','), '--append-system-prompt', instructions(basename(real), ticket, etendo),
      ...(resume ? ['--resume', id] : ['--session-id', id])]
    const output = await new Promise((resolveRun, reject) => {
      const child = spawn(claudeBinary(env), args, {cwd, env:harnessEnv(env), stdio:['pipe', 'pipe', 'pipe']})
      lock.set(child.pid).catch(() => {})
      let out = '', failure = ''
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(fail('Claude timed out', 504)) }, timeoutMs)
      child.stdout.on('data', chunk => { if (out.length < 200000) out += chunk })
      child.stderr.on('data', chunk => { if (failure.length < 2000) failure += chunk })
      child.on('error', error => { clearTimeout(timer); reject(fail('Claude CLI unavailable: ' + error.code, 503)) })
      child.on('close', code => { clearTimeout(timer); code === 0 ? resolveRun(out) : reject(fail('Claude failed', 502)) })
      child.stdin.end(text)
    })
    let reply = output.trim()
    try { const parsed = JSON.parse(reply); reply = typeof parsed.result === 'string' ? parsed.result : reply } catch { /* plain text */ }
    if (legacy) await recordSession(state, ticket, 'chat', id)
    else await recordProjectChat(state, workspace, id)
    return {reply: reply.slice(0, 20000), sessionId: id}
  } finally {
    await rm(config, {force:true}); await lock.release()
  }
}
