// The MCP server for agents Crew did not launch, such as another tool's bot: `crew mcp --state-root <path>`.
// Bounded status and starting a saved flow are all it does. It needs no caller ancestry, reads no setting
// from its arguments or environment, and never calls Dagu: the UI server's scheduler starts what it reserves.
import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

import { flowTemplates, flowViews, outsideLimit, outsideSource, startFlow } from './flows.mjs'
import { identityPattern } from './operator.mjs'
import { redact } from './redact.mjs'

const maxFlows = 50
const maxRuns = 30

const object = (properties, required = []) => ({type:'object', properties, required, additionalProperties:false})
const taskKey = {type:'string', description:'A short task key such as app-42.'}
const tools = [
  {name:'crew_flows', description:'Saved flow names with their stages and roles, and the runs with status, stage and reason. ' +
    'Pass task to look at one task. A completed run is not a merge, a release or a closed issue.',
    inputSchema:object({task:taskKey})},
  {name:'crew_start_flow', description:'Start a saved flow for one task, only when a person asks for that work. The Crew server starts it. ' +
    `Each task key runs once, and a project accepts at most ${outsideLimit} unfinished flows from outside agents. ` +
    'Never include credentials or personal data in the prompt.',
    inputSchema:object({flow:{type:'string'}, task:taskKey, prompt:{type:'string', maxLength:1800}, model:{type:'string'}}, ['flow','task','prompt'])},
]

// Refusals that name no path, file content or private text. Anything else gets the fixed answer below.
const refusals = [
  /^Invalid crew_(flows|start_flow) arguments$/,
  /^Invalid flow (launch|definition|options|completion roles)$/,
  /^This project (requires a verified board item|already has \d+ unfinished flows started by outside agents\. .*)$/,
  /^Stage sequence not permitted by this project$/,
  /^Management roles cannot execute strict stages$/,
  /^Task or session already reserved by a flow$/,
  /^Task ownership busy$/,
  /^Task session busy: [\w.-]+$/,
  /^Unknown or mismatched flow role or status$/,
  /^Rejection must follow the project return path$/,
  /^(Rejection transition|Transition) not allowed$/,
  /^Transición no permitida por el proyecto(: [\w-]+ → [\w-]+)?\.$/,
  /^No design can start here: this Crew server does not accept decisions from the browser, and a design is decided only there\. Whoever runs the server can allow them with CREW_UI_APPROVALS=1$/,
  /^Esta etapa requiere evidencia mediante el operador\.$/,
  /^Flow prompt too large$/,
]
const generic = 'Crew could not complete the request. Check the Crew page or ask the project owner.'
// Where the engine names a tool that only the operator has, what an outside agent is told instead.
const reworded = new Map([['A design of this project is published to its issue, so this flow starts from a requirement: ' +
  'use Nueva tarea on the Crew page or crew_new_task',
  'A design of this project is published to its issue, so it starts from a requirement: ' +
  'ask the project owner to use Nueva tarea on the Crew page']])

function argumentsOf(name, value, required) {
  const {properties} = tools.find(tool => tool.name === name).inputSchema
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.entries(value).some(([key,item]) => !Object.hasOwn(properties,key) || typeof item !== 'string') ||
      required.some(key => !Object.hasOwn(value,key))) throw Error(`Invalid ${name} arguments`)
  return value
}

// Only these fields leave: never prompts, handoffs, evidence, approvals, session ids or instructions.
function summary(run) {
  const stage = run.steps[run.step-1]
  return {task:run.task, flow:run.flow, status:run.status, step:run.step, stages:run.steps.length,
    stage:stage.status, role:stage.agent,
    ...(run.reason ? {reason:redact(run.reason).slice(0,300)} : {}),
    ...(run.timeline[0]?.source === outsideSource ? {startedBy:outsideSource} : {}),
    ...(run.updatedAt ? {updatedAt:run.updatedAt} : {})}
}

async function flows(state, {task}) {
  if (task !== undefined && !identityPattern.test(task)) throw Error('Invalid crew_flows arguments')
  const saved = Object.entries(await flowTemplates(state))
  const rank = run => run.status === 'completed' ? 1 : 0
  const found = (await flowViews(state)).filter(run => task === undefined || run.task === task)
    .sort((one,two) => rank(one) - rank(two) || String(two.updatedAt ?? '').localeCompare(String(one.updatedAt ?? '')))
  const omitted = (name, list, max) => list.length > max ? {[name]:list.length - max} : {}
  return {
    flows:saved.slice(0,maxFlows).map(([flow,steps]) => ({flow, stages:steps.map(({status,agent}) => ({stage:status, role:agent}))})),
    runs:found.slice(0,maxRuns).map(summary),
    ...omitted('omittedFlows',saved,maxFlows), ...omitted('omittedRuns',found,maxRuns),
  }
}

// An Etendo workspace carries its own wrapper. Its operator checks the ticket's worktree, so this does too.
function isEtendo(workspace) {
  try { return lstatSync(join(workspace,'bin','crew-ui','entry.mjs')).isFile() }
  catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; return false }
}

async function start(workspace, state, {flow,task,prompt,model}) {
  const run = await startFlow({workspace, state, flow, task, prompt, model, etendo:isEtendo(workspace), outside:true})
  return {...summary(run), note:'Reserved. The Crew server starts it. Follow it with crew_flows.'}
}

export function clientHandler({workspace, state}) {
  return async function handle({id, method, params}) {
    // A notification gets no answer, so it must not start anything either.
    if (id === undefined) return null
    const reply = result => ({jsonrpc:'2.0', id, result})
    const content = (text, isError) => reply({...(isError ? {isError} : {}), content:[{type:'text', text}]})
    if (method === 'initialize') return reply({protocolVersion:params?.protocolVersion ?? '2024-11-05', capabilities:{tools:{}}, serverInfo:{name:'crew', version:'3'}})
    if (method === 'ping') return reply({})
    if (method === 'tools/list') return reply({tools})
    if (method !== 'tools/call') return {jsonrpc:'2.0', id, error:{code:-32601, message:'Method not found'}}
    const name = params?.name
    const args = params?.arguments === undefined ? {} : params.arguments
    try {
      if (name === 'crew_flows') return content(JSON.stringify(await flows(state,argumentsOf(name,args,[]))))
      if (name === 'crew_start_flow')
        return content(JSON.stringify(await start(workspace,state,argumentsOf(name,args,['flow','task','prompt']))))
      return content('Unknown tool. This server only has crew_flows and crew_start_flow.',true)
    } catch (error) {
      const message = String(error.message)
      return content(reworded.get(message) ?? (refusals.some(pattern => pattern.test(message)) ? message : generic),true)
    }
  }
}

export async function serveClient(stateRoot) {
  const workspace = realpathSync(stateRoot)
  const handle = clientHandler({workspace, state:join(workspace,'.crew')})
  for await (const line of createInterface({input:process.stdin})) {
    let request
    try { request = JSON.parse(line) } catch { continue }
    if (!request || typeof request !== 'object') continue
    const response = await handle(request)
    if (response) process.stdout.write(JSON.stringify(response) + '\n')
  }
}
