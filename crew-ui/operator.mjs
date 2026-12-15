// Operator chat: runs the native Claude CLI from a validated ticket worktree with only the Crew MCP.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ticketPattern = /^ETP-[0-9]+$/
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const maxText = 4000
export const crewTools = ['mcp__crew__crew_status', 'mcp__crew__crew_start_session', 'mcp__crew__crew_continue_session',
  'mcp__crew__ui_snapshot', 'mcp__crew__ui_select_session', 'mcp__crew__ui_set_live']
export const modelPattern = /^(?:opus|sonnet|haiku|fable|claude-[a-z0-9][a-z0-9.-]{0,60})$/
export const uiFreshMs = 20000
export const maxUiActions = 8
export const mcpScript = fileURLToPath(new URL('./mcp-crew.mjs', import.meta.url))

const inside = (root, path) => {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}
const fail = (message, status) => Object.assign(Error(message), {status})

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

/** Tickets whose worktree and code directory resolve safely: what the operator chat may use. Read-only; never creates or guesses folders. */
export async function readyTickets(workspace) {
  const names = await readdir(join(workspace, 'worktrees')).catch(() => [])
  const ready = []
  for (const name of names.filter(name => ticketPattern.test(name)).sort()) {
    if (await ticketCodeDir(workspace, name).then(() => true, () => false)) ready.push(name)
  }
  return ready
}

/** Roles of the workspace (.crew/agents/<role>.md): the only agent names a launch may use. */
export async function agentRoles(workspace) {
  const names = await readdir(join(workspace, '.crew', 'agents')).catch(() => [])
  return names.filter(name => /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\.md$/.test(name)).map(name => name.slice(0, -3)).sort()
}

const area = state => join(state, 'operator-chat')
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

async function writeJson(path, value) {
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

export async function knownSession(state, ticket, kind, id) {
  return uuidPattern.test(id ?? '') && Boolean((await readRegistry(state))[ticket]?.[kind]?.includes(id))
}

const alive = pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' } }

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

const clip = (value, size) => typeof value === 'string' ? value.slice(0, size) : ''

/** Rebuilds the browser's state field by field, so nothing unexpected reaches the file or the model. */
export function sanitizeUiState(body, ticket) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail('Invalid state', 400)
  if (body.session !== '' && !uuidPattern.test(body.session ?? '')) throw fail('Invalid session', 400)
  if (typeof body.live !== 'boolean') throw fail('Invalid live flag', 400)
  const threads = (Array.isArray(body.threads) ? body.threads : []).slice(0, 40).filter(item => item && uuidPattern.test(item.sessionId ?? ''))
    .map(item => ({sessionId:item.sessionId, agent:clip(item.agent, 60), run:clip(String(item.run ?? ''), 20), time:clip(item.time, 40), provider:clip(item.provider, 20)}))
  const acks = (Array.isArray(body.acks) ? body.acks : []).slice(-10).filter(item => item && uuidPattern.test(item.id ?? ''))
    .map(item => ({id:item.id, ok:item.ok === true, reason:clip(item.reason, 60)}))
  return {ticket, at:Date.now(), session:body.session, live:body.live, threads, acks}
}

const uiStatePath = (state, ticket) => join(area(state), `ui-${ticket}.json`)
const uiActionsPath = (state, ticket) => join(area(state), `ui-actions-${ticket}.json`)

export const writeUiState = (state, ticket, value) => writeJson(uiStatePath(state, ticket), value)

export async function readUiState(state, ticket) {
  try {
    const value = JSON.parse(await readFile(uiStatePath(state, ticket), 'utf8'))
    return value?.ticket === ticket ? {...value, fresh:Date.now() - value.at < uiFreshMs} : null
  } catch { return null }
}

/** Claude threads of this ticket that the page shows, minus the operator's own conversations. */
export async function uiThreads(state, ticket, ui, chatSession = '') {
  if (!ui) return []
  const chat = new Set([...((await readRegistry(state))[ticket]?.chat ?? []), chatSession].filter(Boolean))
  return ui.threads.filter(item => item.provider.toLowerCase() === 'claude' && !chat.has(item.sessionId))
}

export async function queueUiAction(state, ticket, action) {
  return withMutex(state, 'ui-actions-' + ticket, async () => {
    const now = Date.now()
    const pending = (await readFile(uiActionsPath(state, ticket), 'utf8').then(JSON.parse).catch(() => [])).filter(item => now - item.at < 60000)
    if (pending.length >= maxUiActions) throw fail('Too many pending UI actions', 429)
    const queued = {id:randomUUID(), at:now, ...action}
    await writeJson(uiActionsPath(state, ticket), [...pending, queued])
    return queued
  })
}

export async function consumeUiActions(state, ticket) {
  return withMutex(state, 'ui-actions-' + ticket, async () => {
    const now = Date.now()
    const pending = (await readFile(uiActionsPath(state, ticket), 'utf8').then(JSON.parse).catch(() => [])).filter(item => now - item.at < 60000)
    if (pending.length) await writeJson(uiActionsPath(state, ticket), [])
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

/** Static MCP config for one ticket. Server entries carry only identifiers and the mode, never credentials. */
export function mcpServerConfig({workspace, state, ticket, mode = 'operator', chatSession, env = process.env}) {
  return {mcpServers:{crew:{command:process.execPath, args:[mcpScript], env:{
    CREW_MCP_WORKSPACE: workspace, CREW_MCP_STATE: state, CREW_MCP_TICKET: ticket, CREW_MCP_MODE: mode,
    ...(chatSession ? {CREW_MCP_CHAT_SESSION: chatSession} : {}),
    ...(env.CREW_CLAUDE_BIN ? {CREW_CLAUDE_BIN: env.CREW_CLAUDE_BIN} : {}),
  }}}}
}

/** Read-only Crew status for development sessions: it cannot start or continue anything, so there is no recursion. */
export async function readonlyMcpConfig({workspace, state, ticket, env = process.env}) {
  const path = join(area(state), `mcp-readonly-${ticket}.json`)
  await writeJson(path, mcpServerConfig({workspace, state, ticket, mode:'readonly', env}))
  return path
}

const instructions = ticket => `You are the Crew operator assistant for ticket ${ticket}. Answer briefly in the user's language. ` +
  'Use only the Crew tools. crew_status inspects the ticket. crew_start_session starts a Claude development session (it needs an agent role and a model) ' +
  'and crew_continue_session continues a known one. ui_snapshot shows the Crew UI sidebar: the selected conversation, the live toggle and the ' +
  'Claude sessions of this ticket you may continue. ui_select_session and ui_set_live ask the open page to change that view. ' +
  'You have no shell or file tools; do not claim to run anything else.'

export async function runOperatorChat({workspace, state, ticket, text, sessionId, env = process.env, timeoutMs = 120000}) {
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > maxText) throw fail('Invalid message', 400)
  if (sessionId && !(await knownSession(state, ticket, 'chat', sessionId))) throw fail('Unknown conversation for this ticket', 404)
  const cwd = await ticketWorktree(workspace, ticket)
  const lock = await acquireLock(state, ticket, process.pid, 'chat-' + ticket)
  if (!lock) throw fail('A chat is already running for this ticket', 409)
  const config = join(area(state), `mcp-${process.pid}-${randomUUID()}.json`)
  const real = await realpath(workspace)
  try {
    const id = sessionId || randomUUID()
    await writeJson(config, mcpServerConfig({workspace:real, state:await realpath(state), ticket, chatSession:id, env}))
    const args = ['-p', '--output-format', 'json', '--mcp-config', config, '--strict-mcp-config', '--tools', '',
      '--allowedTools', crewTools.join(','), '--append-system-prompt', instructions(ticket),
      ...(sessionId ? ['--resume', id] : ['--session-id', id])]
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
    await recordSession(state, ticket, 'chat', id)
    return {reply: reply.slice(0, 20000), sessionId: id}
  } finally {
    await rm(config, {force:true}); await lock.release()
  }
}
