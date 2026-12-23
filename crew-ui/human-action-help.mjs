import { getHumanAction } from './human-actions.mjs'
import { clean } from './human-action-mcp.mjs'

const argumentsOf = argv => ({argv:argv.slice(0, 12).map(arg => clean(arg, 150)), argumentCount:argv.length})

/** The model sees bounded descriptions from one verified proposal as data. */
export async function actionHelpContext({workspace, state, actionId}) {
  let action
  try { action = await getHumanAction({workspace, state, id:actionId}) } catch {
    throw Object.assign(Error('No se pudo leer esta acción en el proyecto.'), {status:404})
  }
  const {task, kind, payload, status, preconditions, result} = action
  const destination = kind === 'command' ? {...argumentsOf(payload.argv), cwd:clean(payload.cwd, 150)}
    : kind === 'crew-session' ? {session:payload.session, agent:payload.agent, model:payload.model}
    : kind === 'crew-flow' ? {flow:payload.flow, task:payload.task, model:payload.model}
    : {instructions:clean(payload.instructions, 500)}
  return {kind, task, status, title:clean(action.title, 120), why:clean(action.why, 500),
    expectedProof:clean(action.expectedProof, 250), expiresAt:action.expiresAt, destination,
    preconditions:preconditions.slice(0, 4).map(check => ({kind:check.kind, cwd:clean(check.cwd, 150),
      ...(check.kind === 'git-head' ? {sha:check.sha} : {...argumentsOf(check.argv), expectedStdout:clean(check.expectedStdout, 150)})})),
    preconditionCount:preconditions.length,
    ...(result?.note ? {ownerNote:clean(result.note, 250)} : {})}
}
