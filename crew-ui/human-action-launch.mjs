// Downstream launchers of the human-action queue (kinds "crew-session" and "crew-flow").
// A proposal grants nothing. The core CLI calls launchHumanAction only after the owner confirmed one reviewed item in an
// interactive terminal. This module still refuses to run anywhere else, through the same shared guard as the CLI, and then
// reuses the launch paths of the MCP tools (launchProjectSession and startFlow) with their own adapters, validators and state
// scopes. The proposal schema (human-action-schema.mjs) owns payload validation; only the exact shape is checked again here, so
// that nothing outside the stored payload can reach a launcher. Nothing is exported that an agent, the UI or the scheduler
// could use to dispatch a queued request.
import { realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

import * as guard from './human-action-guard.mjs'
import { launchProjectSession, reservedAdapters } from './launch.mjs'
import { chatSessions, identityPattern, workspaceId } from './operator.mjs'

const shapes = {
  'crew-session': {allowed:['session', 'agent', 'model', 'prompt'], required:['session', 'agent', 'model', 'prompt']},
  'crew-flow': {allowed:['flow', 'task', 'prompt', 'model', 'board'], required:['flow', 'task', 'prompt']},
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function exactShape(kind, payload) {
  const shape = Object.hasOwn(shapes, kind) ? shapes[kind] : null
  if (!shape) throw Error('Only crew-session and crew-flow actions launch Crew work')
  if (!isObject(payload) || Object.keys(payload).some(key => !shape.allowed.includes(key)) || shape.required.some(key => !Object.hasOwn(payload, key)))
    throw Error(`A ${kind} payload has exactly ${shape.allowed.join(', ')}`)
}

/** Whether the project is an installed Etendo workspace, by the same layout rule the Etendo entry point uses. */
async function isEtendo(root) {
  try {
    const {etendoWorkspace} = await import('./entry.mjs')
    return await realpath(etendoWorkspace(import.meta.url)) === root
  } catch { return false }
}

/** The reviewed destination of a crew-session, exactly as stored: the owning adapter id and the absolute directory. */
function exactTarget(value) {
  const keys = isObject(value) ? Object.keys(value).sort().join() : ''
  if (keys !== 'adapter,cwd' || typeof value.adapter !== 'string' || !identityPattern.test(value.adapter) || typeof value.cwd !== 'string' || !isAbsolute(value.cwd))
    throw Error('A crew-session needs its stored launch target (adapter and cwd)')
  return {adapter:value.adapter, cwd:value.cwd}
}

/**
 * Launches one confirmed crew-session or crew-flow action and returns the normal launcher result.
 * Takes exactly {workspace, state, kind, payload}, plus the stored sessionTarget for a crew-session (never for a flow). It does not check approval itself: the core CLI must call it only after the
 * owner confirmed this exact item. The human-terminal check runs here as well, as the last step before anything starts.
 */
export async function launchHumanAction(input) {
  const session = isObject(input) && input.kind === 'crew-session'
  if (!isObject(input) || Object.keys(input).sort().join() !== (session ? 'kind,payload,sessionTarget,state,workspace' : 'kind,payload,state,workspace'))
    throw Error(session ? 'Expected exactly workspace, state, kind, payload and sessionTarget' : 'Expected exactly workspace, state, kind and payload')
  const {workspace, state, kind, payload} = input
  if (typeof workspace !== 'string' || typeof state !== 'string') throw Error('Expected a project workspace and its state')
  const root = await realpath(workspace)
  if (await realpath(state) !== join(root, '.crew')) throw Error('This state does not belong to the project workspace')
  exactShape(kind, payload)
  const expectedTarget = session ? exactTarget(input.sessionTarget) : undefined
  // Fails closed while the shared guard is unavailable. The guard is never given an environment or arguments by the caller.
  if (typeof guard.assertHumanTerminal !== 'function') throw Error('The human terminal check is unavailable')
  await guard.assertHumanTerminal(state)
  const env = process.env
  const etendo = await isEtendo(root)
  if (kind === 'crew-session') {
    const {session: name, agent, model, prompt} = payload
    // The owner's terminal must resolve the very adapter and directory that were reviewed; the real launch compares them itself.
    return launchProjectSession({adapters:await reservedAdapters({etendo, env}), workspace:root, state, project:workspaceId(root), session:name, prompt, agent, model, resume:false, env,
      expectedTarget, chatIds:await chatSessions(state, root, name)})
  }
  const {startFlow} = await import('./flows.mjs')
  const {flow, task, prompt, model, board} = payload
  return startFlow({workspace:root, state, etendo, flow, task, prompt, ...(model !== undefined ? {model} : {}), ...(board !== undefined ? {board} : {})})
}
