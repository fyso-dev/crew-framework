// One status per ticket, so the views that show it cannot disagree. Never read it from message text.
// server.mjs inlines this module next to conversations.mjs and drops the import line: the page shares one script scope.
import { isConversationActivity } from './conversations.mjs'

export const flowStates = {starting:'Iniciando',advancing:'Avanzando',approval:'Por aprobar',queued:'En cola',
  running:'En curso','waiting-ci':'Esperando CI',blocked:'Bloqueado',completed:'Completado'}
const flowTones = {approval:'warn','waiting-ci':'warn',blocked:'down',running:'live',completed:'ok'}

const statusOf = (code, label, tone = '', attention = false) => ({code, label, tone, attention})
const namedStatus = (code, attention = false) => statusOf(code,
  Object.hasOwn(flowStates,code) ? flowStates[code] : code, Object.hasOwn(flowTones,code) ? flowTones[code] : '', attention)

/** How the flow closed each stage run, by session: 'blocked', 'rejected', or '' when it passed. The latest event decides. */
export function stageResults(timeline = []) {
  const results = new Map()
  for (const {event,sessionId} of timeline) {
    if (sessionId && ['succeeded','blocked','rejected'].includes(event)) results.set(sessionId, event === 'succeeded' ? '' : event)
  }
  return results
}
export const stageResult = (timeline, sessionId) => stageResults(timeline).get(sessionId) ?? ''

/** What needs the person wins over the flow, and the flow over the local task and its processes. */
export function ticketStatus({flow, locks = [], queue, taskStatus, taskLabel, steps = []}) {
  if (flow?.status === 'blocked' || flow?.status === 'approval') return namedStatus(flow.status,true)
  if (locks.some(lock => lock.state === 'unknown')) return statusOf('uncertain','Estado incierto','warn',true)
  if (queue?.status === 'waiting') return statusOf('queue-waiting','Requiere intervención','warn',true)
  if (flow) return namedStatus(flow.status)
  if (taskStatus === 'blocked' || taskStatus === 'approval') return namedStatus(taskStatus,true)
  const runs = steps.filter(step => isConversationActivity(step.action))
  if (runs.some(step => step.live)) return namedStatus('running')
  const last = runs.filter(step => step.end).sort((a,b) => a.end - b.end).at(-1)
  if (last?.exit === '143') return statusOf('interrupted','Interrumpido','warn')
  if (last) return last.failed ? statusOf('failed','La ejecución falló','down') : statusOf('finished','Terminó')
  return statusOf('task',taskLabel ?? '')
}
