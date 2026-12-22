// What the design and new-task engine says, worded for the page. The engine writes English for agents and logs. Anything
// not listed here gets the caller's generic text, so no internal detail ever reaches a person's screen.
import {flowReasons} from './ticket-status.mjs'

const late = 'El diseño ya cambió. Revisa la versión vigente.'
const unsafePlan = 'La ruta del plan no es segura: hay un enlace o un archivo que no corresponde.'
const unverified = 'No se pudo verificar la aprobación del plan.'

const messages = {
  // Answer, approve, publish, restore and discard.
  'Invalid or stale answer':'La respuesta llegó tarde: el diseño ya cambió. Revisa la pregunta vigente.',
  'Invalid or stale approval':late, 'Invalid or stale publication':late, 'Invalid or stale restore':late,
  'Invalid or stale discard':late,
  'Unknown design':'No hay un diseño para esta tarea.',
  'Flow history limit reached':'Se alcanzó el límite del historial del flujo.',
  'Task status changed':'Cambió el estado de la tarea.',
  'Task ownership busy':'La tarea se está procesando. Vuelve a intentar en un momento.',
  'The designer has not offered a plan for approval.':'El diseñador todavía no ofreció un plan para aprobar.',
  'The plan changed. Review the new version before approving it.':'El plan cambió. Revisa la versión nueva antes de aprobarla.',
  'Review the plan and the issue before approving.':'Revisa el plan y el issue antes de aprobar.',
  'There is no approved plan to publish.':'No hay un plan aprobado para publicar.',
  'The issue changed. Approve the plan again.':'El issue cambió. Vuelve a aprobar el plan.',
  'The plan changed since it was approved. Restore it or approve the new version.':
    'El plan cambió después de aprobarlo. Restáuralo o aprueba la versión nueva.',
  'The plan changed since it was approved':'El plan cambió después de aprobarlo.',
  'There is no approved plan to restore.':'No hay un plan aprobado para restaurar.',
  'The stage is being dispatched. Try again.':'La etapa se está iniciando. Vuelve a intentar.',
  'Only a design that is waiting or stopped can be discarded.':'Solo se puede descartar un diseño en espera o detenido.',
  'The plan title must have at most 120 characters.':'El título del plan admite hasta 120 caracteres.',
  'The plan is approved but the design has not moved on. Retry to continue.':
    'El plan está aprobado, pero el diseño todavía no avanzó. Reintenta para continuar.',
  'This project no longer declares an issue origin in .crew/config.json':
    'El proyecto ya no declara un origen de issues en .crew/config.json.',
  'Crew could not read the plan':'No se pudo leer el plan.',
  'Crew could not read the issue':'No se pudo leer el issue.',
  'Crew could not read the issue configuration':'No se pudo leer la configuración de issues.',
  'Crew could not publish the plan':'No se pudo publicar el plan.',
  // The plan file and its approval records.
  'Unsafe plan path':unsafePlan,
  'Invalid plan file':'El archivo del plan no es válido: debe ser texto UTF-8 de un tamaño admitido.',
  'Plan changed':'El plan cambió. Revisa la versión nueva antes de aprobarla.',
  'Approved plan copy changed':unverified, 'Unverified plan approval':unverified, 'Invalid approval history':unverified,
  'Invalid approval directory':unverified, 'Invalid plan approval':unverified,
  'Restored plan could not be verified':'No se pudo verificar el plan restaurado.',
  // The issue tracker.
  'The Jira issue or project was not found':'No se encontró el issue o el proyecto en Jira.',
  'The GitHub issue or repository was not found':'No se encontró el issue o el repositorio en GitHub.',
  'Not a GitHub issue of this project':'No es un issue de GitHub de este proyecto.',
  'That number is a pull request, not an issue':'Ese número es de un pull request, no de un issue.',
  'JIRA_API_TOKEN is not set for Crew':'Crew no tiene definido JIRA_API_TOKEN.',
  'The jira CLI configuration cannot be read; run jira init':'No se puede leer la configuración de la CLI jira. Ejecuta jira init.',
  'The jira CLI configuration needs an https server':'La configuración de la CLI jira necesita un servidor https.',
  'Crew supports the basic and bearer logins of the jira CLI':'Crew admite los accesos basic y bearer de la CLI jira.',
  'Jira refused the login (HTTP 401)':'Jira rechazó el acceso (HTTP 401).',
  'Jira did not answer':'Jira no respondió.',
  'Jira did not confirm the change; check the project before trying again':
    'Jira no confirmó el cambio. Revisa el proyecto antes de volver a intentar.',
  'Jira returned an unreadable issue':'Jira devolvió un issue ilegible.',
  'Jira did not return the new issue key':'Jira no devolvió la clave del ticket nuevo.',
  'The gh CLI is not installed':'La CLI gh no está instalada.',
  'GitHub refused the gh login; run gh auth login':'GitHub rechazó el acceso de gh. Ejecuta gh auth login.',
  'GitHub did not confirm the change; check the repository before trying again':
    'GitHub no confirmó el cambio. Revisa el repositorio antes de volver a intentar.',
  'GitHub did not answer':'GitHub no respondió.',
  'GitHub returned an unreadable answer':'GitHub devolvió una respuesta ilegible.',
  'GitHub did not return the new issue number':'GitHub no devolvió el número del issue nuevo.',
  'The marked plan section of the issue is damaged':
    'La sección marcada del plan en el issue está dañada. Corrige sus marcadores y vuelve a intentar.',
  // A new task.
  'Invalid request id':'El identificador del pedido no es válido.',
  'The issue must be a key or a number of the project tracker':'El issue debe ser una clave o un número del proyecto.',
  'The requirement has no text':'El requerimiento no tiene texto.',
  'This request is already being processed. Try again in a moment':'El pedido se está procesando. Vuelve a intentar en un momento.',
  'Another new task is being recorded. Try again in a moment':'Se está registrando otra tarea nueva. Vuelve a intentar en un momento.',
  'This task is already being started. Try again in a moment':'La tarea ya se está iniciando. Vuelve a intentar en un momento.',
  'No new task request has this id':'No hay un pedido con ese identificador.',
  'This request id was already used for a different requirement or issue':
    'Este formulario ya se envió con otro texto. Ciérralo y ábrelo de nuevo.',
  'Only a request whose issue is unconfirmed can be dismissed':'Solo se puede descartar un pedido sin ticket confirmado.',
  'Only an unfinished request can be abandoned, naming its issue':'El pedido cambió. Revisa su estado antes de abandonarlo.',
  'This request already has a flow and cannot be abandoned':'El pedido ya tiene un flujo y no se puede abandonar.',
  'This project declares no issue origin. Add "issues" to .crew/config.json':
    'El proyecto no declara un origen de issues. Agrega «issues» a .crew/config.json.',
  'Unknown template':'No existe esa plantilla de flujo.',
  'Task or session already reserved by a flow':'La tarea ya está reservada por un flujo.',
  'Invalid flow name':'El nombre del flujo no es válido.',
  'Invalid model':'El modelo no es válido.',
  '"continue" uses the saved requirement, flow and model of the request: do not send any of them with it':
    'Para continuar un pedido no se envían requerimiento, flujo ni modelo.',
  '"confirmedIssue" is true or false, and only goes with "continue"':'Pedido inválido.',
}

const patterns = [
  [/^An answer of 1 to (\d+) bytes is required$/, (_, max) => 'Escribe una respuesta de hasta ' + max + ' bytes.'],
  [/^A requirement of 1 to (\d+) characters is required$/, (_, max) => 'Escribe un requerimiento de hasta ' + max + ' caracteres.'],
  [/^The plan is missing required fields: (.+)\.$/, (_, fields) => 'Faltan campos obligatorios en el plan: ' + fields + '.'],
  [/^Invalid plan header: labels must be a \[a, b\] list$/, () => 'El encabezado del plan no es válido: labels debe ser una lista [a, b].'],
  [/^Invalid plan header: (.+)$/, (_, key) => 'El encabezado del plan no es válido: ' + key + '.'],
  [/^Remove (.+) and restore the plan again\.$/, (_, path) => 'Quita ' + path + ' y vuelve a restaurar el plan.'],
  [/^An agent process of this task may still be running \(process group (\d+)\)\./,
    (_, pid) => 'Puede quedar un proceso del agente en ejecución (grupo ' + pid + '). Detenlo antes de descartar.'],
  [/^Crew could not end the Dagu run: /, () => 'No se pudo cerrar la ejecución en Dagu. Vuelve a intentar.'],
  [/^Task session busy: (.+)$/, (_, session) => 'La sesión ' + session + ' está ocupada. Vuelve a intentar cuando termine.'],
  [/^Not an issue of (?:project )?(\S+)$/, (_, project) => 'El issue no pertenece a ' + project + '.'],
  [/^The Jira account has no permission to \w+ issues of (\S+) \(HTTP 403\)$/,
    (_, project) => 'La cuenta de Jira no tiene permiso en ' + project + ' (HTTP 403).'],
  [/^Jira rejected the request \(HTTP (\d+)\)(?:: (.*))?$/,
    (_, status, fields) => 'Jira rechazó el pedido (HTTP ' + status + ')' + (fields ? ': ' + fields : '') + '.'],
  [/^GitHub request failed \(HTTP (\d+)\)$/, (_, status) => 'GitHub rechazó el pedido (HTTP ' + status + ').'],
  [/^Issues are disabled in (.+)$/, (_, repo) => 'Los issues están deshabilitados en ' + repo + '.'],
  [/^GitHub does not support the required fields: (.+)$/, (_, fields) => 'GitHub no admite estos campos obligatorios: ' + fields + '.'],
  [/\. Put (.+?) and (.+?) on their own lines in the description, around any earlier copy of the plan, then retry$/,
    (_, start, end) => 'La descripción del issue perdió los marcadores del plan. Pon ' + start + ' y ' + end +
      ' en líneas propias, alrededor de la copia anterior del plan, y vuelve a intentar.'],
  [/^The (\w+) of the issue changed after it was shown$/, (_, field) => 'El campo ' + field + ' del issue cambió después de mostrarse.'],
  [/^The tracker did not keep the published (\w+)$/, (_, field) => 'El issue no conservó el campo publicado: ' + field + '.'],
  [/^Invalid issues config: /, () => 'La configuración «issues» de .crew/config.json no es válida.'],
  [/^Invalid flow extension: /, () => 'La extensión de la plantilla en .crew/flows.json no es válida.'],
  [/^No flow template of this project has an interactive stage/, () => 'Ninguna plantilla del proyecto tiene una etapa de diseño.'],
  [/^Several flow templates have an interactive stage; name one: (.+)$/, (_, names) => 'Elige el flujo: ' + names + '.'],
  [/^The flow template has no interactive stage: (.+)$/, (_, name) => 'El flujo ' + name + ' no tiene una etapa de diseño.'],
  [/^The project has no role "(.+?)" for the stage (\S+)\./,
    (_, role, stage) => 'Falta el rol «' + role + '» para la etapa ' + stage + '. Agrega .crew/agents/' + role + '.md.'],
  [/^The project workflow has no stage "(.+)"$/, (_, stage) => 'El flujo de trabajo del proyecto no tiene la etapa «' + stage + '».'],
  [/^Etendo tasks are ETP-n issues: /, () => 'En Etendo las tareas son tickets ETP-n: .crew/config.json necesita provider «jira» y project «ETP».'],
  [/^This project sets requireBoard/, () => 'El proyecto exige el tablero (requireBoard) y una tarea nueva todavía no está en él.'],
  [/^The plan path of the flow is a file Crew writes beside the plan: (.+)$/,
    (_, path) => 'La ruta del plan del flujo es un archivo que escribe Crew: ' + path + '.'],
  [/^Crew cannot write beside the plan of this flow \((.+)\)/,
    (_, path) => 'No se puede escribir junto al plan (' + path + '): hay un enlace o un archivo en el camino.'],
  [/^The task (\S+) already has a flow;/, (_, task) => 'La tarea ' + task + ' ya tiene un flujo.'],
  [/^This request already has the issue (\S+);/, (_, key) => 'El pedido ya tiene el ticket ' + key + ' y no puede continuar con otro.'],
  [/^This request was dismissed/, () => 'El pedido se descartó y no se vuelve a ejecutar.'],
  [/^This request was abandoned/, () => 'El pedido se abandonó y no se vuelve a ejecutar.'],
  [/^Issue (\S+) does not look like the one this request created/,
    (_, key) => 'El ticket ' + key + ' no parece ser el de este pedido: ni su texto ni su título coinciden.'],
  [/^The task (\S+) already has a flow, and issue/, (_, task) => 'La tarea ' + task + ' ya tiene un flujo y el pedido sigue sin terminar.'],
  [/^Transition not allowed: (.+)$/, (_, step) => 'El proyecto no permite la transición ' + step + '.'],
  [/^Transición no permitida por el proyecto/, message => message],
  [/^Crew could not confirm whether the issue was created/,
    () => 'No se pudo confirmar si se creó el ticket, y Crew no lo volverá a crear. Revisa el pedido sin terminar.'],
  [/^An earlier new task is not finished/,
    () => 'Hay un pedido anterior sin terminar, así que no se creó otro ticket. Complétalo o ciérralo primero.'],
]

// What flows.mjs says after the reason that stopped a wait.
const outcomes = {
  'The answer was not sent.':'La respuesta no se envió.',
  'The plan was not approved.':'El plan no se aprobó.',
  'The plan was not published.':'El plan no se publicó.',
  'The answer was saved but not delivered.':'La respuesta se guardó, pero no se entregó.',
  'The answer was saved and retrying the stage delivers it.':'La respuesta se guardó: al relanzar la etapa se entrega.',
}
const reasons = {
  'The plan file is missing':'Falta el archivo del plan.',
  'Could not read the board item':'No se pudo leer el ítem del tablero.',
  'The board item could not be confirmed in this stage':'No se pudo confirmar el ítem del tablero en esta etapa.',
}

const known = text => {
  if (Object.hasOwn(messages, text)) return messages[text]
  for (const [pattern, word] of patterns) {
    const found = pattern.exec(text)
    if (found) return word(...found)
  }
}

export function designMessage(message, fallback = 'No se pudo completar la acción. Actualiza el diseño y vuelve a intentar.') {
  const text = String(message ?? '')
  // new-task.mjs adds how to finish a request that already has its issue.
  const existing = /^([^]*?)\s*The issue (\S+) already exists for this request: to finish it, [^]*$/.exec(text)
  if (existing) return designMessage(existing[1], fallback) + ' El ticket ' + existing[2] +
    ' ya existe para este pedido: usa «Continuar».'
  const outcome = Object.keys(outcomes).find(end => text.endsWith(' ' + end))
  if (outcome) {
    const reason = text.slice(0, -outcome.length).trim().replace(/\.$/, '')
    const why = known(reason) ?? (Object.hasOwn(reasons, reason) ? reasons[reason] :
      Object.hasOwn(flowReasons, reason) ? flowReasons[reason] : 'Crew no pudo continuar la etapa.')
    return why + ' ' + outcomes[outcome]
  }
  return known(text) ?? known(text.replace(/\.$/, '')) ?? fallback
}
