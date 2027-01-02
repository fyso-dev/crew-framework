// What the design and new-task engine says, worded for the page. The engine writes English for agents and logs. Anything
// not listed here gets the caller's generic text, so no internal detail ever reaches a person's screen.
import {flowReasons} from './ticket-status.mjs'

const late = 'El diseño ya cambió. Revisa la versión vigente.'
const unsafePlan = 'La ruta del plan no es segura: hay un enlace o un archivo que no corresponde.'
const unverified = 'No se pudo verificar la aprobación del plan.'

const messages = {
  // Answer, approve, publish, restore and discard.
  'Invalid or stale answer':'La respuesta llegó tarde: el diseño ya cambió. Revisa la pregunta vigente.',
  'Invalid or stale approval':late, 'Invalid or stale Factory decision':late, 'Invalid or stale publication':late, 'Invalid or stale restore':late,
  // A person's stop and relaunch, worded once in ticket-status.mjs.
  ...Object.fromEntries([
    'Invalid or stale stop', 'Invalid or stale relaunch', 'Only an unfinished flow can be stopped',
    'Only a stopped flow can be relaunched', 'Only a Dagu flow can be relaunched',
    'A relaunch starts from a stage the flow had reached', 'The project does not allow the task to move to that stage',
    'A flow linked to GitHub Projects is relaunched only from the stage where it stopped, once its item is synchronized',
    'The instructions do not fit beside the request of this task. Shorten them.', 'Write the instructions for the relaunch',
    'The instructions hold control characters', 'The instructions are longer than 1500 bytes',
    'This flow was already relaunched with these instructions from another stage',
    'The unblock job of the autopilot is still working on this task. Try again when it ends.',
    'Every linked stage must have a configured board status',
  ].map(message => [message,flowReasons[message]])),
  'Invalid or stale discard':late, 'Invalid or stale flow discard':'El flujo ya cambió. Revisa la versión vigente.',
  'Only a blocked flow can be discarded.':'Solo se puede descartar un flujo bloqueado.',
  'Unknown design':'No hay un diseño para esta tarea.',
  'Unknown plan':'Esta tarea no tiene un plan.',
  'Flow history limit reached':'Se alcanzó el límite del historial del flujo.',
  'Task status changed':'Cambió el estado de la tarea.',
  'The reviewed flow version changed':'El flujo cambió después de revisarlo. Revísalo de nuevo.',
  'This server does not hold the external Dagu settings. Use the Crew server that has them.':
    'Este servidor no tiene los datos del Dagu externo. Usa el servidor de Crew que los tiene.',
  'Task ownership busy':'La tarea se está procesando. Vuelve a intentar en un momento.',
  'The designer has not offered a plan for approval.':'El diseñador todavía no ofreció un plan para aprobar.',
  'The plan changed. Review the new version before approving it.':'El plan cambió. Revisa la versión nueva antes de aprobarla.',
  'Review the plan and the issue before approving.':'Revisa el plan y el ticket antes de aprobar.',
  'There is no approved plan to publish.':'No hay un plan aprobado para publicar.',
  'The issue changed. Approve the plan again.':'El ticket cambió. Vuelve a aprobar el plan.',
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
    'El proyecto ya no declara su origen de tickets. Agrega «issues» a .crew/config.json.',
  'Crew could not read the plan':'No se pudo leer el plan.',
  'Crew could not read the issue':'No se pudo leer el ticket.',
  'Crew could not read the issue configuration':'No se pudo leer la configuración «issues» de .crew/config.json.',
  'Crew could not publish the plan':'No se pudo publicar el plan.',
  // The plan file and its approval records.
  'Unsafe plan path':unsafePlan,
  'Invalid plan file':'El archivo del plan no es válido: debe ser texto UTF-8 de un tamaño admitido.',
  'Plan changed':'El plan cambió. Revisa la versión nueva antes de aprobarla.',
  'Approved plan copy changed':unverified, 'Unverified plan approval':unverified, 'Invalid approval history':unverified,
  'Invalid approval directory':unverified, 'Invalid plan approval':unverified,
  'Restored plan could not be verified':'No se pudo verificar el plan restaurado.',
  // The issue tracker.
  'The Jira issue or project was not found':'No se encontró el ticket o el proyecto en Jira.',
  'The GitHub issue or repository was not found':'No se encontró el ticket o el repositorio en GitHub.',
  'Not a GitHub issue of this project':'No es un ticket de GitHub de este proyecto.',
  'That number is a pull request, not an issue':'Ese número es de un pull request, no de un ticket.',
  'JIRA_API_TOKEN is not set for Crew':'Crew no tiene definido JIRA_API_TOKEN.',
  'The jira CLI configuration cannot be read; run jira init':'No se puede leer la configuración de la CLI jira. Ejecuta jira init.',
  'The jira CLI configuration needs an https server':'La configuración de la CLI jira necesita un servidor https.',
  'Crew supports the basic and bearer logins of the jira CLI':'Crew admite los accesos basic y bearer de la CLI jira.',
  'Jira refused the login (HTTP 401)':'Jira rechazó el acceso (HTTP 401).',
  'Jira did not answer':'Jira no respondió.',
  'Jira did not confirm the change; check the project before trying again':
    'Jira no confirmó el cambio. Revisa el proyecto antes de volver a intentar.',
  'Jira returned an unreadable issue':'Jira devolvió un ticket ilegible.',
  'Jira did not return the new issue key':'Jira no devolvió la clave del ticket nuevo.',
  'The gh CLI is not installed':'La CLI gh no está instalada.',
  'GitHub refused the gh login; run gh auth login':'GitHub rechazó el acceso de gh. Ejecuta gh auth login.',
  'GitHub did not confirm the change; check the repository before trying again':
    'GitHub no confirmó el cambio. Revisa el repositorio antes de volver a intentar.',
  'GitHub did not answer':'GitHub no respondió.',
  'GitHub returned an unreadable answer':'GitHub devolvió una respuesta ilegible.',
  'GitHub did not return the new issue number':'GitHub no devolvió el número del ticket nuevo.',
  'The marked plan section of the issue is damaged':
    'La sección marcada del plan en el ticket está dañada. Corrige sus marcadores y vuelve a intentar.',
  // A new task.
  'No design can start here: this Crew server does not accept decisions from the browser, and a design is decided only there. Whoever runs the server can allow them with CREW_UI_APPROVALS=1':
    'Las decisiones desde el navegador están desactivadas en este servidor y un diseño solo se decide desde la página, ' +
    'así que no se puede empezar uno. Quien administra el servidor puede habilitarlas con CREW_UI_APPROVALS=1.',
  'Invalid request id':'El identificador del pedido no es válido.',
  'The issue must be a key or a number of the project tracker':'El ticket debe ser una clave o un número del proyecto.',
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
    'El proyecto no declara un origen de tickets. Agrega «issues» a .crew/config.json.',
  'Unknown template':'No existe esa plantilla de flujo. Elige otra o agrégala en .crew/flows.json.',
  'Task or session already reserved by a flow':'La tarea ya está reservada por un flujo.',
  'The completed flow still has follow-up jobs to schedule. Try again in a moment.':
    'El flujo completado todavía tiene tareas de cierre por programar. Vuelve a intentar en un momento.',
  'Invalid flow name':'El nombre del flujo no es válido.',
  'Invalid model':'El modelo no es válido.',
  '"continue" uses the saved requirement, flow and model of the request: do not send any of them with it':
    'Para continuar un pedido no se envían requerimiento, flujo ni modelo.',
  '"confirmedIssue" is true or false, and only goes with "continue"':'Pedido inválido.',
  'Crew could not check the issue tracker':
    'No se pudo consultar el gestor de tickets. Revisa «issues» en .crew/config.json y vuelve a intentar.',
  'Crew could not create the issue':'No se pudo crear el ticket. Revisa «issues» en .crew/config.json y vuelve a intentar.',
  'The plan section markers were lost from the issue, so publishing again could copy the plan twice':
    'El ticket perdió los marcadores del plan y publicar de nuevo podría copiarlo dos veces. Revisa su descripción.',
  'The description already contains the plan without its section markers, so publishing would copy it twice':
    'La descripción del ticket ya contiene el plan sin sus marcadores. Revisa la descripción antes de publicar.',
  'The description of the issue changed since it was read and has no plan section, so nothing was written':
    'La descripción del ticket cambió y no tiene la sección del plan, así que no se escribió nada. Vuelve a intentar.',
  'Crew has no record of the description before its first write, so it cannot tell whether an earlier publication reached the issue':
    'Crew no puede saber si una publicación anterior llegó al ticket. Revisa su descripción.',
  // Flow definitions and the project workflow.
  'Invalid flow file':'Un archivo de flujos en .crew (flows.json o flows/) no es válido. Revísalo y vuelve a intentar.',
  'Invalid flow data':'Un archivo de flujos en .crew (flows.json o flows/) no es válido. Revísalo y vuelve a intentar.',
  'Invalid flow options':'Una plantilla de .crew/flows.json tiene opciones desconocidas: solo admite «steps» y «after».',
  'Invalid flow completion roles':'Revisa .crew/flows.json: «after» solo admite mejora-continua y token-saver, sin repetir.',
  'Invalid flow definition':'La plantilla del flujo no es válida. Revisa su entrada en .crew/flows.json.',
  'Invalid flow definition: only one plan stage is allowed':
    'La plantilla del flujo no es válida: solo puede tener una etapa de plan.',
  'Invalid flow definition: the plan stage cannot be interactive or use an engine':
    'La plantilla del flujo no es válida: la etapa de plan no puede ser interactiva ni usar un engine.',
  'Invalid flow definition: the plan stage must come before dev and any Factory stage':
    'La plantilla del flujo no es válida: la etapa de plan tiene que ir antes de dev y de cualquier etapa de Factory.',
  'Invalid flow definition: only one interactive stage is allowed':
    'El flujo solo admite una etapa de diseño. Revisa .crew/flows.json.',
  'Invalid flow definition: the interactive stage must come before dev':
    'La etapa de diseño debe ir antes de dev. Revisa .crew/flows.json.',
  'Unknown or mismatched flow role or status':
    'Un rol o un estado del flujo no existe o no corresponde. Revisa .crew/flows.json, .crew/agents/ y .crew/workflow.json.',
  'Rejection must follow the project return path':
    'El rechazo del flujo no respeta el retorno del proyecto. Revisa «onRejected» en .crew/flows.json y .crew/workflow.json.',
  'Transition not allowed':'El proyecto no permite esa transición. Revisa .crew/workflow.json.',
  'Stage sequence not permitted by this project':
    'El proyecto no permite esa secuencia de etapas. Revisa «allowedPaths» en .crew/workflow.json.',
  'Management roles cannot execute strict stages':'Un rol de gestión no puede ejecutar esta etapa. Asigna otro en .crew/flows.json.',
  'Invalid flow policy':'La política de flujos del proyecto no es válida. Revisa .crew/workflow.json.',
  'Flow policy changed':'Cambió la política de flujos del proyecto. Actualiza y vuelve a intentar.',
  'Flow prompt too large':'La instrucción de la etapa supera el máximo. Acorta las instrucciones en .crew/flows.json.',
  'This project requires a verified board item':'El proyecto exige un ítem del tablero verificado y esta tarea no lo tiene.',
  'Board item already linked to another flow':'El ítem del tablero ya está vinculado a otro flujo.',
  'Choose the repository for the Etendo Factory flow':'Elige el repositorio para iniciar el flujo de Factory en Etendo.',
  'A Factory repository requires an Etendo Factory flow':'Para elegir un repositorio, selecciona un flujo de Etendo con una etapa de Factory.',
  // The run of the flow.
  'Invalid flow launch':'No se puede iniciar la etapa con esos datos. Actualiza y vuelve a intentar.',
  'Invalid flow issue':'El ticket del flujo no es válido.',
  'Invalid pull request number':'El número del pull request no es válido.',
  'Invalid flow owner':'El flujo de esta tarea no es válido. Actualiza y vuelve a intentar.',
  'Ambiguous flow session':'Dos flujos reclaman la misma sesión. Revisa .crew/flows/.',
  'Invalid flow task':'El estado del flujo no es válido. Revisa .crew/flows/.',
  'Flow task changed':'El flujo cambió mientras se procesaba. Actualiza y vuelve a intentar.',
  'Invalid flow reservation':'La reserva del flujo no es válida. Actualiza y vuelve a intentar.',
  'Flow reservation changed':'La reserva del flujo cambió. Actualiza y vuelve a intentar.',
  'Invalid flow job':'El trabajo programado del flujo no es válido. Actualiza y vuelve a intentar.',
  'Invalid answer resume reservation':'La respuesta no corresponde a la sesión reservada. Actualiza y vuelve a intentar.',
  'Invalid review resume reservation':'La nueva ronda de revisión no corresponde a la sesión reservada. Actualiza y vuelve a intentar.',
  'Task status changed before launch':'El estado de la tarea cambió antes de iniciar la etapa. Vuelve a intentar.',
  'Reserved flow adapter changed':'Cambió el adaptador de lanzamiento de la tarea. Revisa CREW_LAUNCH_ADAPTERS.',
  'Invalid conversation record':'El registro de la conversación está dañado. Revisa .crew/flows/.',
  // The task status file and the project workflow, some of them already in Spanish.
  'Invalid workflow labels':'Revisa «labels» en .crew/workflow.json.',
  'Invalid workflow transitions':'Revisa «transitions» en .crew/workflow.json.',
  'Invalid workflow evidence requirements':'Revisa «requireEvidence» en .crew/workflow.json.',
  'Invalid workflow roles':'Revisa «roles» en .crew/workflow.json.',
  'Invalid workflow retry policy':'Revisa «retry» en .crew/workflow.json.',
  'Invalid workflow localStages':'Revisa «localStages» en .crew/workflow.json.',
  'Invalid workflow file':'El archivo .crew/workflow.json no es válido.',
  'Invalid workflow limits':'Revisa «limits» en .crew/workflow.json.',
  'Invalid task status file':'El archivo de estados de las tareas en .crew no es válido. Revísalo.',
  'Invalid task history':'El historial de la tarea en .crew no es válido. Revísalo.',
  // Launch adapters and the ticket worktree.
  'The Crew CLI is not available next to the UI':'Falta la CLI de Crew junto a la interfaz. Reinstala Crew.',
  'This project has no bin/crew adapter':'Falta bin/crew en el proyecto. Instálalo y vuelve a intentar.',
  'An explicit ticket (ETP-n) is required':'Falta un ticket ETP-n.',
  'This project has no executable bin/worktree':
    'El proyecto no tiene un bin/worktree ejecutable. Agrégalo o dale permiso con chmod +x bin/worktree.',
  'bin/worktree resolves outside the workspace':'bin/worktree apunta fuera del proyecto. Cámbialo por un archivo del proyecto.',
  'Duplicate launch adapter id':'Hay dos adaptadores con el mismo identificador. Revisa CREW_LAUNCH_ADAPTERS.',
  'A launch adapter needs an id':'Un adaptador no tiene identificador. Revisa CREW_LAUNCH_ADAPTERS.',
  // Dagu.
  'Dagu API connection is unavailable':'Dagu no está disponible. Comprueba que esté en ejecución y vuelve a intentar.',
  'Dagu project connection is unavailable':'Dagu no está disponible. Comprueba que esté en ejecución y vuelve a intentar.',
  'Dagu API is temporarily unavailable':'Dagu no está disponible por ahora. Vuelve a intentar en un momento.',
  'Dagu API response could not be read completely':'Dagu no está disponible: su respuesta llegó incompleta. Vuelve a intentar.',
  'Dagu has not reached the next checkpoint yet':'Dagu todavía no avanzó. Vuelve a intentar en un momento.',
  'Dagu has not ended the run yet':'Dagu todavía no cerró la ejecución. Vuelve a intentar en un momento.',
  'Dagu refused the workflow request':'Dagu rechazó el pedido del flujo. Revisa la ejecución en Dagu.',
  'Dagu no longer has the run':'Dagu ya no tiene la ejecución del flujo. Revísala en Dagu.',
  'Unsafe Dagu project directory':'La carpeta de Dagu en .crew/scheduler no es segura. Revisa sus permisos.',
  'Unsafe Dagu connection file':'El archivo de conexión de Dagu en .crew/scheduler no es seguro. Revisa sus permisos.',
  'Invalid Dagu connection file':'El archivo de conexión de Dagu en .crew/scheduler no es válido. Revísalo.',
}

// The engine already writes these in Spanish.
const spanish = new Set(['Esta etapa requiere evidencia mediante el operador.', 'Estado inválido.', 'Datos de entrega inválidos.',
  'Sesión o estado inválido.', 'La finalización requiere verificación remota.', 'Transición no permitida por el proyecto.',
  'GitHub no confirmó el merge del PR y la revisión del flujo completado.', 'El estado de esta tarea lo administra el flujo.',
  'El flujo cambió durante la verificación del merge.', 'El intento no corresponde al paso reservado.',
  'Solo se admite un supervisor iniciado explícitamente desde la interfaz.', 'La tarea requiere una ejecución de flujo.'])

const issueFields = {title:'título', type:'tipo', labels:'etiquetas', parent:'padre', body:'descripción'}
// Why issue-origin.mjs refused the «issues» block. A reason not listed here is left out, never shown as it is.
const configReasons = {
  'config.json is not valid JSON':'el archivo no es un JSON válido',
  '"issues" must be an object':'«issues» debe ser un objeto',
  'provider must be "jira" or "github"':'provider debe ser «jira» o «github»',
  'defaults accepts type, parent and a list of labels':'defaults admite type, parent y una lista de labels',
  'unknown required field':'required nombra un campo desconocido',
  'language must be a text':'language debe ser un texto',
  'tokenRoles must be a list of role names':'tokenRoles debe ser una lista de nombres de rol',
}
function configReason(reason) {
  if (Object.hasOwn(configReasons, reason)) return configReasons[reason]
  const unknown = /^unknown key (\w+)$/.exec(reason)
  if (unknown) return 'clave desconocida «' + unknown[1] + '»'
  const role = /^tokenRoles names an unknown role: ([\w.-]+)$/.exec(reason)
  if (role) return 'tokenRoles nombra un rol que no existe: ' + role[1]
  const malformed = /^(project|repo) is missing or malformed$/.exec(reason)
  if (malformed) return 'falta «' + malformed[1] + '» o está mal escrito'
}

const worktrees = {in_progress:'hay otra creación en curso', incomplete:'quedó incompleto', failed:'falló la creación',
  dry_run:'solo se hizo una vista previa'}

const patterns = [
  // Already written for the person, with the amounts and the command that frees space.
  [/^No (?:hay espacio libre suficiente|se pudo medir el espacio libre)[^]*$/, message => message],
  [/^Invalid flow file: (.+) is not valid JSON$/, (_, path) => 'El archivo ' + path + ' no es un JSON válido. Corrígelo.'],
  [/^Revisa \.crew\/workflow\.json\./, () => 'El archivo .crew/workflow.json no es válido. Corrígelo y vuelve a intentar.'],
  [/^Rejection transition not allowed: (.+)$/,
    (_, step) => 'El proyecto no permite volver por rechazo (' + step + '). Revisa las transiciones en .crew/workflow.json.'],
  [/^Crew writes the evidence of the (\S+) stage:/,
    (_, stage) => 'Crew escribe la evidencia de la etapa ' + stage + '. Revisa «requiredEvidence» en .crew/workflow.json.'],
  [/^A design of this project is published to its issue/,
    () => 'Los diseños de este proyecto se publican en su ticket: empieza con «Nueva tarea».'],
  [/^Invalid new task record: (.+)$/, (_, path) => 'El registro del pedido está dañado: ' + path + '. Revísalo.'],
  [/^The worktree of (\S+) is not ready \((\w+)\)\./, (_, task, status) => 'El worktree de ' + task + ' no está listo (' +
    (worktrees[status] ?? 'no se pudo crear') + '). Revisa worktrees/' + task + ' y la salida de bin/worktree ' + task + '.'],
  [/^Ticket (\S+) worktree entry is a symlink/,
    (_, task) => 'worktrees/' + task + ' es un enlace o no es una carpeta. Corrígelo y vuelve a intentar.'],
  [/^The selected Factory repository is a sparse checkout/, () =>
    'El repositorio elegido es un checkout parcial (sparse) y le faltan archivos. Usa un checkout completo.'],
  [/^Ticket (\S+) has no worktree/, (_, task) => 'Falta el worktree de ' + task + '. Créalo con bin/worktree ' + task + '.'],
  [/^Ticket (\S+) (?:worktree is not usable|directory)/,
    (_, task) => 'El worktree de ' + task + ' no se puede usar. Revisa worktrees/' + task + '.'],
  [/^Launch root (?:must be|is not|resolves)/, () => 'La carpeta de trabajo del adaptador no es válida. Revisa el proyecto.'],
  [/^An explicit session name is required/, () => 'Falta el nombre de la sesión.'],
  [/^Launch adapter path must be absolute/, () => 'CREW_LAUNCH_ADAPTERS necesita rutas absolutas.'],
  [/^Launch adapter "(.+?)" /, (_, id) => 'El adaptador «' + id + '» rechazó la tarea. Revisa su configuración.'],
  [/^Adapter (?:id )?"(.+?)" /, (_, id) => 'El adaptador «' + id + '» no es válido. Revisa CREW_LAUNCH_ADAPTERS.'],
  [/^\S+ is claimed by several launch adapters/, () => 'Varios adaptadores reclaman la tarea. Revisa CREW_LAUNCH_ADAPTERS.'],
  [/^Too many pending scheduled tasks/,
    () => 'Hay demasiadas tareas programadas pendientes. Espera a que terminen y vuelve a intentar.'],
  [/^This run belongs to (?:the private Dagu service|an external Dagu), but /,
    () => 'Esta ejecución pertenece a otro servicio de Dagu, así que no puede continuar en el que usa el proyecto.'],
  [/^(?:Invalid |The )?Dagu |^Crew does not have a valid Dagu checkpoint/,
    () => 'La ejecución en Dagu no coincide con el flujo. Revísala en Dagu y vuelve a intentar.'],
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
  [/^Not an issue of (?:project )?(\S+)$/, (_, project) => 'El ticket no pertenece a ' + project + '.'],
  [/^The Jira account has no permission to \w+ issues of (\S+) \(HTTP 403\)$/,
    (_, project) => 'La cuenta de Jira no tiene permiso en ' + project + ' (HTTP 403).'],
  [/^Jira rejected the request \(HTTP (\d+)\)(?:: (.*))?$/,
    (_, status, fields) => 'Jira rechazó el pedido (HTTP ' + status + ')' + (fields ? ': ' + fields : '') + '.'],
  [/^GitHub request failed \(HTTP (\d+)\)$/, (_, status) => 'GitHub rechazó el pedido (HTTP ' + status + ').'],
  [/^Issues are disabled in (.+)$/, (_, repo) => 'Los tickets están deshabilitados en ' + repo + '.'],
  [/^GitHub does not support the required fields: (.+)$/, (_, fields) => 'GitHub no admite estos campos obligatorios: ' + fields + '. Quítalos de «issues.required» en .crew/config.json.'],
  [/\. Put (.+?) and (.+?) on their own lines in the description, around any earlier copy of the plan, then retry$/,
    (_, start, end) => 'La descripción del ticket perdió los marcadores del plan. Pon ' + start + ' y ' + end +
      ' en líneas propias, alrededor de la copia anterior del plan, y vuelve a intentar.'],
  [/^The (\w+) of the issue changed after it was shown$/, (_, field) => 'El campo ' + (issueFields[field] ?? field) + ' del ticket cambió después de mostrarse.'],
  [/^The tracker did not keep the published (\w+)$/, (_, field) => 'El ticket no conservó el campo publicado: ' + (issueFields[field] ?? field) + '.'],
  [/^Invalid issues config: (.+)$/, (_, reason) => {
    const why = configReason(reason)
    return 'La configuración «issues» de .crew/config.json no es válida' + (why ? ': ' + why : '') + '.'
  }],
  [/^Invalid flow extension: /, () => 'La extensión de la plantilla en .crew/flows.json no es válida.'],
  [/^No flow template of this project has an interactive stage/, () => 'Ninguna plantilla del proyecto tiene una etapa de diseño.'],
  [/^Several flow templates have an interactive stage; name one: (.+)$/, (_, names) => 'Elige el flujo: ' + names + '.'],
  [/^The flow template has no interactive stage: (.+)$/, (_, name) => 'El flujo ' + name + ' no tiene una etapa de diseño.'],
  [/^The project has no role "(.+?)" for the stage (\S+)\./,
    (_, role, stage) => 'Falta el rol «' + role + '» para la etapa ' + stage + '. Agrega .crew/agents/' + role + '.md.'],
  [/^The local stage (\S+) has no command: /,
    (_, stage) => 'La etapa local ' + stage + ' no tiene comando. Agrega localStages.' + stage + ' a .crew/workflow.json.'],
  [/^The project workflow has no stage "(.+)"$/,(_, stage) => 'El flujo de trabajo del proyecto no tiene la etapa «' + stage + '».'],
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
  [/^Transition not allowed: (.+)$/, (_, step) => 'El proyecto no permite la transición ' + step + '. Revisa .crew/workflow.json.'],
  [/^Transición no permitida por el proyecto[^]*$/, message => message],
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
  if (spanish.has(text)) return text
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
