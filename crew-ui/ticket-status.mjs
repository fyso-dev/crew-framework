// One status per ticket, so the views that show it cannot disagree. Never read it from message text.
// server.mjs inlines this module next to conversations.mjs and drops the import line: the page shares one script scope.
import { isConversationActivity } from './conversations.mjs'

export const flowStates = {starting:'Iniciando',advancing:'Avanzando',approval:'Por aprobar','waiting-human':'Espera tu respuesta',
  paused:'En pausa: espera que la reanudes',
  queued:'En cola',running:'En curso','waiting-ci':'Esperando CI',blocked:'Bloqueado',completed:'Completado',
  stopping:'Deteniendo',stopped:'Detenida'}
export const flowTones = {approval:'warn',paused:'warn','waiting-human':'warn','waiting-ci':'warn',blocked:'down',running:'live',completed:'ok',
  stopping:'warn',stopped:'warn'}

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
export function ticketStatus({flow, locks = [], queue, taskStatus, taskLabel, steps = [], autopilot, chainPosition}) {
  // A person stopped it: that comes first, whatever the autopilot had listed.
  if (['stopping','stopped'].includes(flow?.status)) return namedStatus(flow.status,true)
  // What the autopilot will take, at its position. A stopped flow it resumes by itself does not need a person.
  const position = autopilot?.position && (!flow || ['blocked','completed','discarded'].includes(flow.status)) ? autopilot.position : 0
  if (['approval','paused','waiting-human'].includes(flow?.status) || flow?.status === 'blocked' && !position) return namedStatus(flow.status,true)
  // Merged by someone while the flow was unfinished: it ends by itself, and says so as soon as it is known.
  if (flow?.mergedOutside && ['starting','queued','running','advancing','waiting-ci','completed'].includes(flow.status)) return statusOf('merged','Mergeada','ok')
  if (locks.some(lock => lock.state === 'unknown')) return statusOf('uncertain','Estado incierto','warn',true)
  if (queue?.status === 'waiting') return statusOf('queue-waiting','Requiere intervención','warn',true)
  const queuedAt = flow ? position : chainPosition || position
  if (queuedAt) return statusOf('queued',flowStates.queued + ' · ' + queuedAt)
  if (autopilot?.merged && (!flow || flow.status === 'completed')) return statusOf('merged','Mergeada','ok')
  if (flow) return namedStatus(flow.status)
  if (taskStatus === 'blocked' || taskStatus === 'approval') return namedStatus(taskStatus,true)
  const runs = steps.filter(step => isConversationActivity(step.action))
  if (runs.some(step => step.live)) return namedStatus('running')
  const last = runs.filter(step => step.end).sort((a,b) => a.end - b.end).at(-1)
  if (last?.exit === '143') return statusOf('interrupted','Interrumpido','warn')
  if (last) return last.failed ? statusOf('failed','La ejecución falló','down') : statusOf('finished','Terminó')
  return statusOf('task',taskLabel ?? '')
}

/** Newest start first, so rows do not jump. A task in `queued` that has not started goes first, in the order it will be taken. */
export function orderTickets(keys, started, queued = []) {
  const place = key => !started.has(key) && queued.includes(key) ? queued.indexOf(key) : queued.length
  return [...keys].sort((a,b) => place(a) - place(b) || (started.get(b) ?? -Infinity) - (started.get(a) ?? -Infinity) ||
    String(a).localeCompare(String(b)))
}

/** The sidebar's two lists, in the order of `keys`. Attention ignores the filter, which cannot hide a blocker. */
export function groupTickets(keys, visible, ticketStatusOf, selected) {
  const attention = keys.filter(key => ticketStatusOf(key).attention)
  const listed = new Set(attention)
  const shown = new Set(visible).add(selected)
  return {attention, rest:keys.filter(key => shown.has(key) && !listed.has(key))}
}

const daguUnavailable = 'Dagu no está disponible. Verifica que el programador esté activo y que Dagu esté instalado.';
const daguReasons = {
  'Dagu is unavailable. Workflow reconciliation will retry.':daguUnavailable + ' Crew volverá a intentar la transición.',
  'Dagu project connection is unavailable':daguUnavailable,
  'Dagu API connection is unavailable':daguUnavailable,
  'Dagu API is temporarily unavailable':'La API de Dagu no está disponible por el momento.',
  'Dagu API response could not be read completely':'Se interrumpió la respuesta de Dagu. Crew volverá a consultar la ejecución.',
  'Dagu is reaching the next checkpoint.':'Dagu está procesando la transición. Crew volverá a comprobarla.',
  'Dagu has not reached the next checkpoint yet':'Dagu todavía está procesando la transición.',
  'Dagu workflow state conflicts with Crew.':'El estado de Dagu no coincide con el flujo de Crew.',
  'Dagu is waiting at a different checkpoint':'Dagu está esperando el resultado de otra etapa.',
  'Dagu no longer has the run':'Dagu ya no tiene la ejecución.',
  'Dagu run is no longer actionable':'La ejecución de Dagu ya no admite cambios.',
  'Dagu returned an unexpected checkpoint':'Dagu devolvió una etapa inesperada.',
  'Dagu returned out-of-order checkpoints':'Dagu devolvió etapas fuera de orden.',
  'Dagu returned out-of-order checkpoint iterations':'Dagu devolvió vueltas de etapa fuera de orden.',
  'Dagu returned checkpoints from different iterations':'Dagu devolvió etapas de vueltas distintas.',
  'Dagu run status does not match its checkpoints':'El estado de la ejecución de Dagu no coincide con sus etapas.',
  'Dagu advanced outside the pending workflow intent':'Dagu avanzó por fuera de la transición pendiente.',
  'Dagu resume does not match the pending workflow intent':'La reanudación de Dagu no coincide con la transición pendiente.',
  'Dagu refused the workflow request':'Dagu rechazó la solicitud.',
  'GitHub could not be read. Workflow reconciliation will retry.':'No se pudo leer GitHub. Crew volverá a intentar la transición.',
  'Scheduler queue is full. Workflow reconciliation will retry.':'La cola del programador está llena. Crew volverá a intentar la transición.',
  'Waiting for the agent slot. Workflow reconciliation will retry.':'Otro flujo tiene el turno del agente. Este continúa en cuanto le toque.',
  'Missing stage handoff evidence':'Falta la evidencia de entrega obligatoria para avanzar a la próxima etapa.',
  'Flow prompt too large':'Las instrucciones y la entrega superan el tamaño permitido para la próxima etapa.',
  'Owner rejection exceeds prompt limit. No return dispatched.':'El rechazo supera el tamaño permitido para las instrucciones del retorno.',
  'Invalid CI wait request':'La solicitud para esperar el check de CI es inválida.',
  'Another CI wait needs a failed check':'Solo se puede volver a esperar CI cuando el check anterior falló.',
  'Another CI wait must be for the same pull request':'Una nueva espera de CI tiene que ser del mismo PR.',
  'CI was already waited on for this commit':'Ya se esperó el CI de este commit.',
  'CI wait limit reached':'Se alcanzó el límite de esperas de CI de esta conversación.',
  'CI wait stopped because the pull request head changed':'La espera de CI se detuvo porque cambió el commit del PR.',
  'CI wait stopped because the pull request closed':'La espera de CI se detuvo porque el PR se cerró.',
};
// Why a design stopped a flow.
const designReasons = {
  'Invalid human wait request':'La pregunta del diseñador no es válida.',
  'The plan has no valid approval':'El plan no tiene una aprobación válida.',
  'The approved plan changed':'El plan aprobado cambió. Restáuralo para continuar.',
  'issue.md beside the plan cannot be written':'No se puede escribir issue.md junto al plan. Quita el enlace o la carpeta que ocupa ese nombre y relanza el paso.',
}
// What a GitHub Projects sync records in English; its other reasons are already in Spanish.
const boardReasons = {
  'Invalid GitHub Projects flow configuration':'La configuración de GitHub Projects del flujo es inválida.',
  'Flow reservation changed':'Cambió la reserva del flujo antes de iniciar el paso.',
  'Task status changed before launch':'Cambió el estado de la tarea antes de iniciar el paso.',
  'Stage was not synchronized':'El paso no se sincronizó con el tablero.',
  'Board status changed during the stage':'El estado en el tablero cambió durante el paso.',
  'The reported head is not the verified PR revision':'El commit informado no es la revisión verificada del PR.',
}
// Why a plan stage, or a stage after it, stopped.
const planReasons = {
  'The plan stage ended without a plan':'La etapa de plan terminó sin entregar el plan entre las líneas CREW_PLAN_BEGIN y CREW_PLAN_END.',
  'The plan stage did not mark exactly one plan':'La etapa de plan no marcó un único plan: se espera una sola línea CREW_PLAN_BEGIN y después una sola CREW_PLAN_END.',
  'The plan is longer than 32768 bytes':'El plan supera el límite de 32768 bytes.',
  'Could not save the stage plan':'Crew no pudo guardar el plan de la etapa. Revisa la carpeta .crew/flows/plans.',
  'The saved copy of the stage plan is missing or altered':'Falta la copia del plan que guarda Crew, o cambió. Al relanzar el paso, Crew la vuelve a escribir desde el registro del flujo.',
}
export const flowReasons = {
  ...planReasons,
  ...daguReasons,
  ...boardReasons,
  ...designReasons,
  'Crew Factory plan waits for approval':'El plan de Crew Factory espera tu decisión en Flujos.',
  'Crew Factory found nothing to change and waits for a decision':
    'Crew Factory indica que no hace falta ningún cambio. Acepta o devuelve el resultado en Flujos.',
  'Approval rejected':'Solicitud rechazada por el usuario.',
  'Session input cap exceeded':'La sesión anterior superó el límite de contexto del proyecto. Al relanzar el paso aceptas continuar en una conversación nueva.',
  'Ticket token budget exceeded':'El ticket superó su presupuesto de tokens. Al relanzar el paso le das un presupuesto más.',
  'Invalid approval request':'Solicitud de autorización inválida.',
  'Approval HEAD changed or target ambiguous':'El commit cambió o el destino es ambiguo. Revisa el destino y solicita una nueva aprobación.',
  'Missing or invalid structured evidence':'Falta la evidencia obligatoria o su formato es inválido.',
  'Missing structured result: submit data with crew_submit_result':'El agente no envió el resultado estructurado que pide la etapa.',
  'Could not verify remote stage evidence':'No se pudo confirmar la evidencia de la etapa en GitHub.',
  'Missing or invalid base lines':'La etapa no indicó dónde quedó su trabajo para compararlo con la rama base.',
  'Supervisor authorization required for the exhausted return limit':'Se necesita una autorización excepcional del supervisor.',
  'Return limit reached':'Se alcanzó el límite de retornos.',
  'Missing rejection evidence':'Falta evidencia del rechazo.',
  'Invalid return target':'El paso de retorno no es válido.',
  'No verified retryable result':'No hay un resultado verificado que permita relanzar.',
  'Manual retry disabled':'El relanzamiento manual está desactivado.',
  'Pinned template changed':'Cambió la versión guardada de la plantilla.',
  'Stage was not dispatched successfully':'No se pudo iniciar el paso.',
  'Unconfirmed launch identity':'No se pudo confirmar la identidad de la ejecución.',
  'No verified successful stage exit':'No se pudo confirmar que el paso terminó correctamente.',
  'Missing or ambiguous result':'Falta un resultado claro del agente.',
  'The final answer contradicts the submitted result':'La respuesta final contradice el resultado que envió el agente.',
  'Task status changed':'Cambió el estado de la tarea.',
  'CREW_RESULT: BLOCKED':'El agente se detuvo. Lee su último mensaje.',
  'CREW_RESULT: REJECTED':'El agente rechazó el paso.',
  'Flow history limit reached':'Se alcanzó el límite del historial del flujo.',
  'Workflow redirected the stage':'El proyecto llevó la etapa a otro estado.',
  'Could not publish the stage and its status':'No se pudo publicar la etapa con su estado.',
  'Approval prompt too large. No grant issued.':'Las instrucciones con la autorización superan el tamaño permitido. No se autorizó.',
  'Could not read the stage output':'No se pudo leer la salida del paso.',
  'Fresh approval required':'Hace falta una nueva aprobación.',
  'Invalid or stale stop':'El flujo cambió. Actualiza y vuelve a intentar.',
  'Invalid or stale relaunch':'El flujo cambió. Actualiza y vuelve a intentar.',
  'This flow was already relaunched with these instructions from another stage':
    'Este flujo ya se relanzó con esas indicaciones desde otra etapa.',
  'The unblock job of the autopilot is still working on this task. Try again when it ends.':
    'El piloto automático todavía está destrabando esta tarea. Vuelve a intentar cuando termine.',
  'Only an unfinished flow can be stopped':'Solo se puede detener un flujo sin terminar.',
  'Only a stopped flow can be relaunched':'Solo se puede relanzar un flujo detenido.',
  'Only a Dagu flow can be relaunched':'Este flujo no se puede relanzar. Descártalo y vuelve a iniciarlo.',
  'A relaunch starts from a stage the flow had reached':'Elige una etapa a la que el flujo ya haya llegado.',
  'The project does not allow the task to move to that stage':'El proyecto no permite volver la tarea a esa etapa.',
  'The instructions do not fit beside the request of this task. Shorten them.':'Las indicaciones no caben junto al pedido de esta tarea. Acórtalas.',
  'A flow linked to GitHub Projects is relaunched only from the stage where it stopped, once its item is synchronized':
    'Un flujo vinculado a GitHub Projects solo se relanza desde la etapa donde se detuvo, con su tarjeta sincronizada.',
  'Write the instructions for the relaunch':'Escribe las indicaciones para el relanzamiento.',
  'The instructions hold control characters':'Las indicaciones contienen caracteres no permitidos.',
  'The instructions are longer than 1500 bytes':'Las indicaciones superan el límite de 1500 bytes. Acórtalas.',
  'Every linked stage must have a configured board status':
    'Cada etapa de un flujo vinculado a GitHub Projects necesita un estado configurado en el tablero.',
  'Invalid approval grant':'La autorización entregada al paso es inválida.',
  'Could not verify stage or transition':'No se pudo verificar el paso ni la transición.',
  'Dispatch uncertain. Verify manually.':'No se sabe si el paso se inició. Verifícalo a mano.',
  'Mismatched stage execution':'La ejecución no corresponde a este paso.',
  'Role not configured':'El rol no está configurado.',
  'Queue full':'La cola está llena.',
  'Could not prepare job':'No se pudo preparar la ejecución.',
  'Dispatch uncertain':'No se sabe si la ejecución se inició.',
  'Dispatch did not succeed':'No se pudo iniciar la ejecución.',
}
// Why a stop is not proven yet. Several can apply at once, so each is replaced where it appears.
const stopProblems = [
  [/Processes remain in process group (\d+) and Crew cannot prove they belong to this flow\. None was signalled\./,
    'Quedan procesos en el grupo $1 y Crew no puede comprobar que sean de este flujo. No se envió ninguna señal.'],
  [/Crew could not signal process group (\d+)/, 'Crew no pudo enviar la señal al grupo de procesos $1.'],
  [/Process group (\d+) is still running after SIGKILL/, 'El grupo de procesos $1 sigue en ejecución aun después de forzar su cierre.'],
  [/The session lock of the agent is still held/, 'El bloqueo de la sesión del agente sigue tomado.'],
  [/Another process still uses the agent conversation \(pid ([\d, ]+)\) and Crew cannot prove it belongs to this flow/,
    'Otro proceso sigue usando la conversación del agente (pid $1) y Crew no puede comprobar que sea de este flujo.'],
  [/Crew could not check process (\d+) of process group (\d+)\. The stop completes once it can be checked\./,
    'Crew no pudo comprobar el proceso $1 del grupo $2. La detención se completa cuando pueda comprobarlo.'],
  [/Crew could not check whether another process still uses the agent conversation\. The stop completes once it can be checked\./,
    'Crew no pudo comprobar si otro proceso sigue usando la conversación del agente. La detención se completa cuando pueda comprobarlo.'],
  [/Crew could not cancel the pending job/, 'Crew no pudo cancelar el trabajo pendiente.'],
  [/The unblock job of the autopilot is still unfinished/,
    'El trabajo del piloto automático que destraba la tarea no terminó.'],
  [/The agent ended but processes it started are still running: (.+?)\. Crew cannot prove they belong to this flow and signalled none of them\. End them and the stop completes\./,
    'El agente terminó, pero siguen en ejecución procesos que dejó: $1. Crew no puede comprobar que sean de este flujo y no les envió ninguna señal. Termínalos y la detención se completa sola.'],
  [/Crew could not end the Dagu run/, 'Crew no pudo terminar la ejecución de Dagu.'],
  [/Dagu is unavailable\. Crew ends the run when it answers\./, 'Dagu no responde. Crew termina la ejecución cuando responda.'],
]
// Reasons are untrusted text: an unknown one is returned as recorded, for the caller to render as text.
export function flowReason(reason) {
  if (Object.hasOwn(flowReasons,reason)) return flowReasons[reason]
  const invalid = /^Invalid structured result: (.+)$/.exec(reason)
  if (invalid) return 'El resultado estructurado no es válido: ' + invalid[1]
  const altered = /^The stored result of an earlier stage is missing or altered: (.+)$/.exec(reason)
  if (altered) return 'El resultado guardado de la etapa ' + altered[1] + ' falta o cambió. Relanza el flujo desde esa etapa.'
  const stopping = stopProblems.reduce((text,[pattern,worded]) => text.replace(pattern,worded), String(reason))
  if (stopping !== String(reason)) return stopping
  // The one reason that names a file.
  const lost = /^The saved copy of the published issue is missing or damaged\. Restore ([^\n]+)$/.exec(reason)
  return lost ? 'Falta la copia del ticket publicado que guarda Crew, o está dañada, y issue.md ya no conserva ese texto. Restaura ' +
    lost[1] + ' con el texto publicado y relanza el paso.' : reason
}

export function retryAction(flow) {
  if (!(flow?.canRetry || flow?.canRelaunch) || !flow.attemptId ||
      ['approval','paused','waiting-ci','waiting-human'].includes(flow.status)) return null
  return {label:flow.recoverExit ? 'Revalidar salida' :
    flow.definitionChanged ? 'Relanzar con la plantilla actual' : 'Relanzar paso ' + flow.step}
}

/** Why a blocked flow offers no retry, or '' when there is nothing to say. */
export const retryBlocker = flow => flow?.status === 'blocked' && !retryAction(flow) && flow.retryReason ? flowReason(flow.retryReason) : ''
// The limit cause of the notice already asks for the supervisor.
const limitRetryReasons = ['Supervisor authorization required for the exhausted return limit','Return limit reached']

const clock = new Intl.DateTimeFormat('es', {dateStyle:'short', timeStyle:'medium'})
export function flowDate(value) {
  const date = new Date(value)
  return value && Number.isFinite(date.getTime()) ? clock.format(date) : 'Fecha no registrada'
}
export const ciWaitText = (check, deadline) => 'CI en espera · ' + check + (deadline ? ' · Límite ' + deadline : '') + ' · Reanudación automática'

const noReason = 'No hay una causa registrada.'
function flowCause({status,returnLimitReached,canRetry,reason,limit}) {
  if (returnLimitReached && !canRetry) return 'Se alcanzó el límite de devoluciones. Hace falta la autorización de un supervisor.'
  if (limit) return flowReason(reason) + ' Tokens usados: ' + limit.used.toLocaleString('es-AR') +
    '. Permitidos: ' + limit.cap.toLocaleString('es-AR') + '.'
  if (reason) return flowReason(reason)
  return status === 'blocked' ? noReason : ''
}

/** Why the ticket is stopped or waiting, in the order of ticketStatus: the first cause heads the notice. */
export function ticketNotice({flow, locks = [], queue, taskStatus, stageName}) {
  const notices = []
  const add = (tone, title, body, retry = null, note = '') => notices.push({tone, title, body, retry, ...note && {note}})
  const stopped = (status, body, retry, note) => {
    const title = status === 'blocked' ? 'Bloqueado' : 'Esperando tu autorización'
    add(status === 'blocked' ? 'down' : 'warn', stageName ? title + ' en ' + stageName : title, body, retry, note)
  }
  const needsPerson = status => status === 'blocked' || status === 'approval'
  if (flow?.status === 'paused') add('warn', stageName ? 'En pausa en ' + stageName : 'En pausa',
    flowCause(flow) + ' Pulsa «Reanudar» para continuar.')
  if (needsPerson(flow?.status)) {
    const body = flowCause(flow), blocker = retryBlocker(flow)
    const repeated = blocker === body || (flow.returnLimitReached && !flow.canRetry && limitRetryReasons.includes(flow.retryReason))
    stopped(flow.status, body, retryAction(flow), repeated ? '' : blocker)
  }
  const uncertain = locks.filter(lock => lock.state === 'unknown')
  if (uncertain.length) {
    const causes = [...new Set(uncertain.map(lock => lock.cause).filter(Boolean))].join(', ')
    add('warn', 'Estado incierto', 'No podemos comprobar si una tarea sigue en ejecución. Crew no la libera sola.' +
      (causes ? ' (' + causes + ')' : ''))
  }
  if (queue?.status === 'waiting') add('warn', 'Requiere intervención', queue.note || noReason)
  if (!flow && needsPerson(taskStatus)) stopped(taskStatus, flowCause({status:taskStatus}))
  const halted = flow?.status === 'stopping' || flow?.status === 'stopped'
  if (halted) add('warn', flowStates[flow.status], flow.status === 'stopped'
    ? 'Los archivos de la tarea se quedan como están. Puedes relanzarla con indicaciones o descartarla.'
    : flow.reason ? flowReason(flow.reason) : 'Crew está comprobando que el agente terminó.')
  // A waiting design has its own panel with the question.
  if (flow && !halted && !needsPerson(flow.status) && !['paused','waiting-human'].includes(flow.status)) {
    const title = Object.hasOwn(flowStates,flow.status) ? flowStates[flow.status] : flow.status
    if (flow.reason) add('quiet', title, flowReason(flow.reason))
    else if (flow.status === 'waiting-ci') add('quiet', title,
      flow.ciWait ? ciWaitText(flow.ciWait.check, flow.ciWait.deadlineMs ? flowDate(flow.ciWait.deadlineMs) : '') : 'Reanudación automática')
  }
  if (!notices.length) return null
  const [head, ...rest] = notices
  return {...head, details:rest.map(({title,body}) => ({title,body}))}
}
