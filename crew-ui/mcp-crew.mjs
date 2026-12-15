// Stdio MCP server for the operator chat. Bounded Crew status, Claude development sessions and the Crew UI sidebar.
// Mode "readonly" (given to development sessions) exposes crew_status only, so a launched session cannot launch more.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { mkdir, open, realpath, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  acquireLock, agentRoles, chatSessions, claudeBinary, harnessEnv, identityPattern, knownSession, maxText, modelPattern, queueUiAction, readRegistry, readUiState,
  readyTickets, readonlyMcpConfig, recordSession, runningTask, ticketCodeDir, ticketPattern, uiThreads, uuidPattern, workspaceId,
} from './operator.mjs'

const object = (properties, required = []) => ({type:'object', properties, required, additionalProperties:false})
const ticketProperty = {type:'string', description:'Explicit Etendo ticket id, ETP-n. Never defaulted from the page selection.'}
const projectTools = [
  {name:'crew_status', description:'Status of this project (no arguments). In Etendo projects, pass ticket (ETP-n) for that ticket: its running task, resumable sessions and bin/crew status.', inputSchema:object({ticket:ticketProperty})},
  {name:'ui_snapshot', description:'What the open Crew page shows for this project: selected ticket (empty on the overview), selected conversation, live toggle, known tickets, and the Claude sessions of the selected ticket you may continue (the operator itself is excluded).', inputSchema:object({})},
  {name:'ui_select_ticket', description:'Ask the open Crew page to show a ticket of this project, or "none" for the project overview.',
    inputSchema:object({ticket:{type:'string', description:'A ticket from ui_snapshot.tickets, or "none"'}}, ['ticket'])},
  {name:'ui_select_session', description:'Ask the open Crew page to show a Claude session of the ticket it has selected (or "none" to close the conversation pane).',
    inputSchema:object({session_id:{type:'string'}}, ['session_id'])},
  {name:'ui_set_live', description:'Ask the open Crew page to turn its live follow toggle on or off.', inputSchema:object({enabled:{type:'boolean'}}, ['enabled'])},
]
const taskTools = roles => [
  {name:'crew_start_session', description:'Etendo only. Start a new Claude development session for an explicit ticket through bin/crew run. Roles: ' + (roles.join(', ') || 'none') + '.',
    inputSchema:object({ticket:ticketProperty, agent:{type:'string', enum:roles}, model:{type:'string', description:'opus, sonnet, haiku or a claude-* model id'}, prompt:{type:'string', maxLength:maxText}}, ['ticket', 'agent', 'model', 'prompt'])},
  {name:'crew_continue_session', description:'Etendo only. Continue a Claude session of an explicit ticket (from crew_status resumable, or ui_snapshot threads while the page shows that ticket).',
    inputSchema:object({ticket:ticketProperty, agent:{type:'string', enum:roles}, model:{type:'string'}, session_id:{type:'string'}, prompt:{type:'string', maxLength:maxText}}, ['ticket', 'agent', 'model', 'session_id', 'prompt'])},
]
const readonlyTools = [{name:'crew_status', description:'Bounded Crew status of the ticket this session belongs to.', inputSchema:object({})}]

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
async function launch({workspace, state, project, ticket, prompt, agent, model, sessionId, resume, env, chatIds}) {
  if (!ticketPattern.test(ticket ?? '')) throw Error('An explicit ticket (ETP-n) is required')
  if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > maxText) throw Error('Invalid prompt')
  if (!(await agentRoles(workspace)).includes(agent)) throw Error('Unknown agent role')
  if (typeof model !== 'string' || !modelPattern.test(model)) throw Error('Invalid model')
  if (resume) {
    const feed = (await uiThreads(state, ticket, await readUiState(state, project), chatIds)).some(item => item.sessionId === sessionId)
    if (!uuidPattern.test(sessionId ?? '') || chatIds.includes(sessionId) ||
        !(feed || await knownSession(state, ticket, 'dev', sessionId))) throw Error('Unknown Claude session for this ticket')
  }
  const cwd = await ticketCodeDir(workspace, ticket)
  if (!(await stat(join(workspace, 'bin', 'crew')).catch(() => null))?.isFile()) throw Error('This project has no bin/crew adapter')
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

export function createHandler({workspace, state, ticket = '', env = process.env, mode = 'operator', chatSession = '', etendo = false}) {
  const readonly = mode === 'readonly'
  if (readonly && !ticketPattern.test(ticket)) throw Error('Invalid ticket')
  if (ticket && !identityPattern.test(ticket)) throw Error('Invalid ticket')
  const project = workspaceId(realpathSync(workspace))
  return async function handle(request) {
    const {id, method, params} = request
    const reply = result => ({jsonrpc:'2.0', id, result})
    if (method === 'initialize') return reply({protocolVersion:params?.protocolVersion ?? '2024-11-05', capabilities:{tools:{}}, serverInfo:{name:'crew', version:'3'}})
    if (method === 'ping') return reply({})
    if (method === 'tools/list') return reply({tools:readonly ? readonlyTools : [...projectTools, ...(etendo ? taskTools(await agentRoles(workspace)) : [])]})
    if (method === 'tools/call') {
      const text = value => reply({content:[{type:'text', text:typeof value === 'string' ? value : JSON.stringify(value)}]})
      const fail = message => reply({isError:true, content:[{type:'text', text:message}]})
      const args = params?.arguments ?? {}
      const name = params?.name
      try {
        // The operator's own conversations (this one and the project's earlier ones) are never offered back as sessions to continue.
        const chatIds = async at => [...new Set([...(await chatSessions(state, workspace, at)), chatSession].filter(Boolean))]
        // Etendo ticket actions: the ticket is always explicit and its worktree is re-checked now, in this workspace.
        const explicitTicket = async value => {
          if (!etendo && !readonly) throw Error('Ticket tools are only available in Etendo projects')
          if (!ticketPattern.test(value ?? '')) throw Error('An explicit ticket (ETP-n) is required')
          await ticketCodeDir(workspace, value).catch(() => { throw Error('Ticket ' + value + ' has no usable worktree in this project') })
          return value
        }
        if (name === 'crew_status') {
          if (readonly || args.ticket) {
            const at = await explicitTicket(readonly ? ticket : args.ticket)
            const registry = (await readRegistry(state))[at] ?? {chat:[], dev:[]}
            const feed = (await uiThreads(state, at, await readUiState(state, project), await chatIds(at))).map(item => item.sessionId)
            return text({ticket:at, running:Boolean(await runningTask(state, at)), resumable:[...new Set([...registry.dev, ...feed])],
              adapter:await adapterStatus(workspace, at, await ticketCodeDir(workspace, at), env)})
          }
          const ui = await readUiState(state, project)
          return text({project:basename(workspace), workspace, etendo, ...(etendo ? {readyTickets:await readyTickets(workspace)} : {}),
            page:{connected:Boolean(ui?.fresh), selectedTicket:ui?.fresh ? ui.ticket : null, tickets:ui?.fresh ? ui.tickets : []}})
        }
        if (readonly) return fail('Not available in read-only mode')
        if (name === 'crew_start_session' || name === 'crew_continue_session') {
          if (!etendo) throw Error('Ticket tools are only available in Etendo projects')
          const at = await explicitTicket(args.ticket)
          const resume = name === 'crew_continue_session'
          return text(await launch({workspace, state, project, ticket:at, prompt:args.prompt, agent:args.agent, model:args.model, sessionId:args.session_id, resume, env, chatIds:await chatIds(at)}))
        }
        if (name === 'ui_snapshot') {
          const ui = await readUiState(state, project)
          const at = ui?.ticket ?? ''
          const threads = await uiThreads(state, at, ui, await chatIds(at))
          return text({project:basename(workspace), connected:Boolean(ui?.fresh), ageMs:ui ? Date.now() - ui.at : null, selectedTicket:ui?.ticket ?? '', tickets:ui?.tickets ?? [],
            selectedSession:threads.some(item => item.sessionId === ui?.session) ? ui.session : '', live:ui?.live ?? null,
            threads, recentActions:ui?.acks ?? [], ...(ui?.fresh ? {} : {hint:'The Crew page is not open on this project'})})
        }
        if (name === 'ui_select_ticket' || name === 'ui_select_session' || name === 'ui_set_live') {
          const ui = await readUiState(state, project)
          if (!ui?.fresh) throw Error('The Crew page is not open on this project')
          if (name === 'ui_set_live') {
            if (typeof args.enabled !== 'boolean') throw Error('enabled must be true or false')
            return text({queued:await queueUiAction(state, project, {type:'set_live', enabled:args.enabled}), note:'Check recentActions in ui_snapshot to see if the page applied it'})
          }
          if (name === 'ui_select_ticket') {
            const wanted = args.ticket === 'none' ? '' : args.ticket
            if (wanted !== '' && (!identityPattern.test(wanted ?? '') || !ui.tickets.includes(wanted) && !(etendo && (await readyTickets(workspace)).includes(wanted))))
              throw Error('Not a ticket of this project; use one from ui_snapshot.tickets')
            return text({queued:await queueUiAction(state, project, {type:'select_ticket', ticket:wanted}), note:'Check recentActions in ui_snapshot to see if the page applied it'})
          }
          const wanted = args.session_id
          if (wanted !== 'none' && !(await uiThreads(state, ui.ticket, ui, await chatIds(ui.ticket))).some(item => item.sessionId === wanted))
            throw Error('Not an available Claude session of the ticket the page shows (' + (ui.ticket || 'none selected') + '); select its ticket first')
          return text({queued:await queueUiAction(state, project, {type:'select_session', ticket:ui.ticket, sessionId:wanted === 'none' ? '' : wanted}), note:'Check recentActions in ui_snapshot to see if the page applied it'})
        }
        return fail('Unknown tool')
      } catch (error) { return fail(bounded(error.message, 300)) }
    }
    if (id === undefined) return null
    return {jsonrpc:'2.0', id, error:{code:-32601, message:'Method not found'}}
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const workspace = await realpath(process.env.CREW_MCP_WORKSPACE)
  const handle = createHandler({workspace, state:process.env.CREW_MCP_STATE, ticket:process.env.CREW_MCP_TICKET ?? '',
    mode:process.env.CREW_MCP_MODE === 'readonly' ? 'readonly' : 'operator', etendo:process.env.CREW_MCP_ETENDO === '1', chatSession:process.env.CREW_MCP_CHAT_SESSION ?? ''})
  for await (const line of createInterface({input:process.stdin})) {
    let request
    try { request = JSON.parse(line) } catch { continue }
    const response = await handle(request)
    if (response) process.stdout.write(JSON.stringify(response) + '\n')
  }
}
