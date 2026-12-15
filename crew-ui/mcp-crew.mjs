// Stdio MCP server for the operator chat. Bounded Crew status, Claude development sessions and the Crew UI sidebar.
// Mode "readonly" (given to development sessions) exposes crew_status only, so a launched session cannot launch more.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { mkdir, open } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  acquireLock, agentRoles, claudeBinary, harnessEnv, knownSession, maxText, modelPattern, queueUiAction, readRegistry, readUiState,
  readonlyMcpConfig, recordSession, runningTask, ticketCodeDir, ticketPattern, uiThreads, uuidPattern,
} from './operator.mjs'

const object = (properties, required = []) => ({type:'object', properties, required, additionalProperties:false})
const statusTool = {name:'crew_status', description:'Bounded Crew status of the chat ticket and the Claude sessions it can continue.', inputSchema:object({})}
const operatorTools = roles => [
  statusTool,
  {name:'crew_start_session', description:'Start a new Claude development session for the chat ticket through bin/crew run. Roles: ' + (roles.join(', ') || 'none') + '.',
    inputSchema:object({agent:{type:'string', enum:roles}, model:{type:'string', description:'opus, sonnet, haiku or a claude-* model id'}, prompt:{type:'string', maxLength:maxText}}, ['agent', 'model', 'prompt'])},
  {name:'crew_continue_session', description:'Continue a Claude session of this ticket (from crew_status resumable or ui_snapshot threads).',
    inputSchema:object({agent:{type:'string', enum:roles}, model:{type:'string'}, session_id:{type:'string'}, prompt:{type:'string', maxLength:maxText}}, ['agent', 'model', 'session_id', 'prompt'])},
  {name:'ui_snapshot', description:'What the open Crew page shows for this ticket: selected conversation, live toggle, and Claude sessions you may continue (the operator itself is excluded).', inputSchema:object({})},
  {name:'ui_select_session', description:'Ask the open Crew page to show a Claude session of this ticket (or "none" to close the conversation pane).',
    inputSchema:object({session_id:{type:'string'}}, ['session_id'])},
  {name:'ui_set_live', description:'Ask the open Crew page to turn its live follow toggle on or off.', inputSchema:object({enabled:{type:'boolean'}}, ['enabled'])},
]

const bounded = (value, size = 4000) => String(value).slice(0, size)

function adapterStatus(workspace, ticket, cwd, env) {
  return new Promise(resolveRun => {
    // Argument vector only: the ticket is validated and no shell is involved. Run where bin/crew expects the code checkout.
    const child = spawn(join(workspace, 'bin', 'crew'), [ticket, 'status'], {cwd, env:harnessEnv(env), stdio:['ignore', 'pipe', 'pipe']})
    let out = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000)
    child.stdout.on('data', chunk => { if (out.length < 8000) out += chunk })
    child.stderr.on('data', chunk => { if (out.length < 8000) out += chunk })
    child.on('error', () => { clearTimeout(timer); resolveRun('Crew adapter unavailable') })
    child.on('close', code => { clearTimeout(timer); resolveRun(bounded(out || `exit ${code}`, 8000)) })
  })
}

/** Development launch. Always through "bin/crew <ticket> run" so it is logged; stdin carries the prompt; the executable is fixed. */
async function launch({workspace, state, ticket, prompt, agent, model, sessionId, resume, env, chatSession}) {
  if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > maxText) throw Error('Invalid prompt')
  if (!(await agentRoles(workspace)).includes(agent)) throw Error('Unknown agent role')
  if (typeof model !== 'string' || !modelPattern.test(model)) throw Error('Invalid model')
  if (resume) {
    const feed = (await uiThreads(state, ticket, await readUiState(state, ticket), chatSession)).some(item => item.sessionId === sessionId)
    const chat = (await readRegistry(state))[ticket]?.chat ?? []
    if (!uuidPattern.test(sessionId ?? '') || chat.includes(sessionId) || sessionId === chatSession ||
        !(feed || await knownSession(state, ticket, 'dev', sessionId))) throw Error('Unknown Claude session for this ticket')
  }
  const cwd = await ticketCodeDir(workspace, ticket)
  const lock = await acquireLock(state, ticket)
  if (!lock) throw Error('A task is already running for this ticket')
  const id = resume ? sessionId : randomUUID()
  try {
    await mkdir(join(state, 'operator-chat'), {recursive:true, mode:0o700})
    const config = await readonlyMcpConfig({workspace, state, ticket, env})
    const log = await open(join(state, 'operator-chat', `${ticket}-${id}.log`), 'a', 0o600)
    const label = 'claude-' + id.slice(0, 8)
    const claude = ['-p', '--model', model, '--permission-mode', 'acceptEdits', '--mcp-config', config,
      '--allowedTools', 'mcp__crew__crew_status', ...(resume ? ['--resume', id] : ['--session-id', id])]
    const child = spawn(join(workspace, 'bin', 'crew'), [ticket, 'run', '--', label, claudeBinary(env), ...claude],
      {cwd, env:harnessEnv(env, {CREW_AGENT:agent, CREW_MODEL:model}), detached:true, stdio:['pipe', log.fd, log.fd]})
    await log.close()
    child.on('error', () => lock.release())
    child.on('close', () => lock.release())
    child.stdin.on('error', () => {})
    child.stdin.end(prompt)
    child.unref()
    await lock.set(child.pid)
    await recordSession(state, ticket, 'dev', id)
    return {sessionId:id, pid:child.pid, started:true, agent, model, label}
  } catch (error) { await lock.release(); throw error }
}

export function createHandler({workspace, state, ticket, env = process.env, mode = 'operator', chatSession = ''}) {
  if (!ticketPattern.test(ticket ?? '')) throw Error('Invalid ticket')
  const readonly = mode === 'readonly'
  return async function handle(request) {
    const {id, method, params} = request
    const reply = result => ({jsonrpc:'2.0', id, result})
    if (method === 'initialize') return reply({protocolVersion:params?.protocolVersion ?? '2024-11-05', capabilities:{tools:{}}, serverInfo:{name:'crew', version:'2'}})
    if (method === 'ping') return reply({})
    if (method === 'tools/list') return reply({tools:readonly ? [statusTool] : operatorTools(await agentRoles(workspace))})
    if (method === 'tools/call') {
      const text = value => reply({content:[{type:'text', text:typeof value === 'string' ? value : JSON.stringify(value)}]})
      const fail = message => reply({isError:true, content:[{type:'text', text:message}]})
      const args = params?.arguments ?? {}
      const name = params?.name
      try {
        if (name === 'crew_status') {
          const registry = (await readRegistry(state))[ticket] ?? {chat:[], dev:[]}
          const feed = (await uiThreads(state, ticket, await readUiState(state, ticket), chatSession)).map(item => item.sessionId)
          return text({ticket, running:Boolean(await runningTask(state, ticket)), resumable:[...new Set([...registry.dev, ...feed])],
            adapter:await adapterStatus(workspace, ticket, await ticketCodeDir(workspace, ticket), env)})
        }
        if (readonly) return fail('Not available in read-only mode')
        if (name === 'crew_start_session') return text(await launch({workspace, state, ticket, prompt:args.prompt, agent:args.agent, model:args.model, env, chatSession}))
        if (name === 'crew_continue_session') return text(await launch({workspace, state, ticket, prompt:args.prompt, agent:args.agent, model:args.model, sessionId:args.session_id, resume:true, env, chatSession}))
        if (name === 'ui_snapshot') {
          const ui = await readUiState(state, ticket)
          const threads = await uiThreads(state, ticket, ui, chatSession)
          return text({ticket, connected:Boolean(ui?.fresh), ageMs:ui ? Date.now() - ui.at : null,
            selectedSession:threads.some(item => item.sessionId === ui?.session) ? ui.session : '', live:ui?.live ?? null,
            threads, recentActions:ui?.acks ?? [], ...(ui?.fresh ? {} : {hint:'The Crew page is not open on this ticket'})})
        }
        if (name === 'ui_select_session' || name === 'ui_set_live') {
          const ui = await readUiState(state, ticket)
          if (!ui?.fresh) throw Error('The Crew page is not open on this ticket')
          if (name === 'ui_set_live') {
            if (typeof args.enabled !== 'boolean') throw Error('enabled must be true or false')
            return text({queued:await queueUiAction(state, ticket, {type:'set_live', enabled:args.enabled}), note:'Check recentActions in ui_snapshot to see if the page applied it'})
          }
          const wanted = args.session_id
          if (wanted !== 'none' && !(await uiThreads(state, ticket, ui, chatSession)).some(item => item.sessionId === wanted)) throw Error('Not an available Claude session of this ticket')
          return text({queued:await queueUiAction(state, ticket, {type:'select_session', sessionId:wanted === 'none' ? '' : wanted}), note:'Check recentActions in ui_snapshot to see if the page applied it'})
        }
        return fail('Unknown tool')
      } catch (error) { return fail(bounded(error.message, 300)) }
    }
    if (id === undefined) return null
    return {jsonrpc:'2.0', id, error:{code:-32601, message:'Method not found'}}
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const handle = createHandler({workspace:process.env.CREW_MCP_WORKSPACE, state:process.env.CREW_MCP_STATE, ticket:process.env.CREW_MCP_TICKET,
    mode:process.env.CREW_MCP_MODE === 'readonly' ? 'readonly' : 'operator', chatSession:process.env.CREW_MCP_CHAT_SESSION ?? ''})
  for await (const line of createInterface({input:process.stdin})) {
    let request
    try { request = JSON.parse(line) } catch { continue }
    const response = await handle(request)
    if (response) process.stdout.write(JSON.stringify(response) + '\n')
  }
}
