// Invented /events payloads for the dashboard preview. Nothing here comes from a real project.
import { progress } from './progress.mjs'
import { claudeUsage } from './usage.mjs'

const ticket = 'DEMO-1'
// Relative to load time, so running clocks show plausible durations.
const origin = Date.now() - 55 * 60000
const at = minutes => new Date(origin + minutes * 60000).toISOString()
const uuid = n => 'de00000' + n + '-0000-4000-8000-00000000000' + n

const labels = {planned:'Planificada', context:'Contexto', dev:'En desarrollo', review:'En revisión', qa:'En QA',
  push:'Publicación', blocked:'Bloqueada', done:'Finalizada'}
const stages = [
  {status:'context', agent:'context', start:0, end:5, goal:'Relevar el comportamiento actual de la lista de pedidos de ejemplo'},
  {status:'dev', agent:'developer', start:6, end:20, goal:'Agregar el filtro por fecha a la lista de pedidos de ejemplo'},
  {status:'review', agent:'reviewer', start:21, end:27, goal:'Revisar el cambio del filtro por fecha'},
  {status:'qa', agent:'qa', start:28, end:38, goal:'Probar el filtro por fecha en la aplicación de muestra'},
  {status:'push', agent:'shipper', start:39, end:46, goal:'Publicar la rama de ejemplo y seguir los checks'},
]
const steps = stages.map(({status, agent, goal}) => ({status, agent, instruction:goal}))
const jobId = stage => 'ab00000' + stage + '-0000-4000-8000-00000000000' + stage

const assignment = goal => [
  goal + '.',
  'Contexto: la pantalla de ejemplo muestra los pedidos en una sola lista y no permite acotarlos por fecha. Quien la usa termina recorriendo varias páginas para encontrar un pedido de la semana pasada.',
  'Alcance: un rango con fecha desde y fecha hasta, ambos opcionales. Si solo se completa uno, el otro extremo queda abierto. El filtro se conserva al volver desde el detalle y se puede limpiar con un solo botón.',
  'Restricciones: no agregues dependencias, no cambies el formato de la respuesta y mantén los textos en español neutro. Los nombres en el código van en inglés.',
  'Criterios de aceptación: el rango incluye ambos extremos, un rango invertido muestra un aviso y no consulta, la lista vacía explica por qué está vacía y las pruebas existentes siguen pasando.',
  'Entrega un resumen corto con lo que cambiaste, cómo lo verificaste y lo que quedó pendiente. Termina con CREW_RESULT.',
].join('\n\n')

const summary = '## Resumen\n\n- Filtro por fecha desde y hasta, ambos opcionales.\n- Aviso cuando el rango está invertido.\n- Pruebas de la lista: 6 correctas.'
const passed = summary + '\n\nCREW_RESULT: OK'

/** One stage conversation. A running one stops at an unanswered tool call. */
function conversation(number, {agent, start, end, goal}, {running = false, closing = passed} = {}) {
  const sessionId = uuid(number)
  const span = (running ? 50 : end) - start
  const common = fraction => ({time:at(start + span * fraction), session:ticket, sessionId})
  const say = (fraction, text, from = agent) => ({...common(fraction), agent:from, type:'message', text,
    ...(from === agent ? {model:'claude-sample'} : {})})
  const tool = (fraction, index, action, status, title, input, output) => ({...common(fraction), agent, type:'tool',
    callId:'call-' + number + '-' + index, action, status, title, input:JSON.stringify(input, null, 2), output,
    ...(status === 'pending' ? {} : {durationMs:800 + index * 1300, outputBytes:Buffer.byteLength(output)})})
  return [
    {...common(0), agent, type:'activity', action:'Sesión', marker:true, text:'Conversación local'},
    say(.01, assignment(goal), 'Usuario'),
    say(.08, 'Voy a empezar por leer cómo está armada la lista de pedidos.'),
    say(.12, 'Ya ubiqué el componente y sus pruebas. Antes de tocar nada reviso dónde se arma la consulta.'),
    tool(.2, 1, 'Read', 'ok', 'src/orders/order-list.js', {file_path:'src/orders/order-list.js'}, 'export function orderList(filters) { … }'),
    tool(.28, 2, 'Grep', 'ok', 'dateFrom', {pattern:'dateFrom', path:'src'}, 'No files found'),
    tool(.36, 3, 'Bash', 'error', 'Correr las pruebas de la lista', {command:'node --test test/orders.test.js'}, 'not ok 1 - filters by date range\nExpected 2 orders, got 5'),
    say(.45, 'La prueba falla porque el rango todavía no se aplica. Es el comportamiento que hay que cambiar.'),
    tool(.6, 4, 'Edit', 'ok', 'src/orders/order-list.js', {file_path:'src/orders/order-list.js'}, 'Updated 1 file'),
    ...running ? [tool(.8, 5, 'Bash', 'pending', 'Seguir los checks de la rama', {command:'npm run checks'}, null)] : [
      tool(.75, 5, 'Bash', 'ok', 'Correr las pruebas de la lista', {command:'node --test test/orders.test.js'}, 'ok 1 - filters by date range\n# pass 6'),
      say(.95, closing),
    ],
  ]
}

function crewLog(number, {agent, start, end}, running) {
  const id = uuid(number)
  const common = {session:ticket, agent, action:'claude-' + id.slice(0, 8), type:'activity', model:null}
  return [
    {...common, time:at(start), text:'START model=claude-sample', boundId:id, conversationId:id},
    ...running ? [] : [{...common, time:at(end), text:'END exit=0 ' + (end - start) * 60000 + 'ms'}],
  ]
}

const others = [
  {session:'DEMO-2', number:6, status:'planned', start:-300, text:'Quedó anotado el pedido de exportar la lista a una hoja de cálculo.'},
  {session:'DEMO-3', number:7, status:'dev', start:-180, text:'Estoy ajustando los textos de la pantalla de ajustes de muestra.'},
  {session:'DEMO-4', number:8, status:'review', start:-90, text:'Hay un cambio de ejemplo listo para revisar.'},
]
const otherEvents = others.flatMap(({session, number, start, text}) => [
  {time:at(start), session, sessionId:uuid(number), agent:'developer', type:'activity', action:'Sesión', marker:true, text:'Conversación local'},
  {time:at(start + 2), session, sessionId:uuid(number), agent:'developer', type:'message', model:'claude-sample', text},
])

const event = (number, kind, minutes) => ({at:at(minutes), step:number, session:ticket, agent:stages[number-1].agent,
  event:kind, status:stages[number-1].status, attemptId:jobId(number), jobId:jobId(number), sessionId:uuid(number)})
const finished = number => {
  const {start, end} = stages[number-1]
  return [event(number, 'queued', start - .5), event(number, 'running', start), event(number, 'succeeded', end)]
}
// `last` is the events of the stage the flow is currently on.
const timeline = (step, last) => [
  ...stages.slice(0, step - 1).flatMap((_, index) => finished(index + 1)),
  event(step, 'queued', stages[step-1].start - .5), event(step, 'running', stages[step-1].start),
  ...last.map(([kind, minutes]) => event(step, kind, minutes)),
]

function flow(status, step, last, extra = {}) {
  return {task:ticket, flow:'demo', status, step, steps, session:ticket, sessionId:uuid(step), reason:'',
    createdAt:at(-1), updatedAt:at(last.at(-1)?.[1] ?? stages[step-1].start), returnLimitReached:false, canAuthorizeRetry:false,
    after:[], completionJobs:[], version:'demo-version-1', timeline:timeline(step, last), canRetry:false,
    retryReason:status === 'blocked' ? '' : 'Flow is not blocked', attemptId:jobId(step), ...extra}
}

function payload({reached, running = false, status, run = null, closing, taskLocks = [], queue = [], queueControl = null, taskHistory = {}}) {
  const conversations = stages.slice(0, reached).map((stage, index) => {
    const current = index === reached - 1
    return {number:index + 1, stage, running:current && running, closing:current ? closing : undefined}
  })
  const log = conversations.flatMap(({number, stage, running}) => crewLog(number, stage, running))
  const events = [...otherEvents, ...log, ...conversations.flatMap(({number, stage, running, closing}) =>
    conversation(number, stage, {running, closing}))].sort((a, b) => a.time.localeCompare(b.time))
  const liveLog = log.map(entry => running && entry.conversationId === uuid(reached) ? {...entry, live:true, lastActivity:Date.parse(at(54))} : entry)
  const codes = Object.keys(labels)
  // Round trip: a sample is exactly what travels, with no undefined fields.
  return JSON.parse(JSON.stringify({
    flowTemplates:{demo:steps}, flowNames:['demo'], flowVersions:{demo:'demo-version-1'}, flowAfter:{demo:[]}, completionRoles:[],
    flows:run ? [run] : [], flowOwned:run ? {[ticket]:true} : {}, flowPolicy:{},
    events:events.map(({boundId, conversationId, ...item}) => item),
    progress:progress(liveLog, {etendo:false}),
    taskStatuses:{[ticket]:status, ...Object.fromEntries(others.map(other => [other.session, other.status]))},
    taskStatusLabels:labels, taskTransitions:Object.fromEntries(codes.map(code => [code, codes])),
    taskKeys:{}, sessionGroups:{}, taskRoles:{}, taskHistory, taskRequireEvidence:[], taskRetry:null, taskWorkflowError:null,
    instructions:Object.fromEntries(conversations.map(({number, stage}) =>
      [uuid(number), {recorded:{time:at(stage.start), text:assignment(stage.goal)}, role:stage.agent}])),
    usage:Object.fromEntries(conversations.map(({number}) => [uuid(number), {
      ...claudeUsage({input:1200 * number, cacheRead:48000 * number, cacheWrite:9000, output:3100 * number, thinking:400, counted:6, inherited:0},
        {counted:0, inherited:0}), firstObservedInput:11000, peakObservedInput:58000 * number}])),
    files:{purpose:null, roles:{}}, optimization:{reports:[]}, limits:[], changes:[], archived:[], queue, queueControl,
    schedulerControl:null, schedulePreview:[], boardMonitor:{enabled:false}, worktreeReady:[], placements:{}, taskLocks,
    runnerVersion:{server:{}, runner:{}, different:[], unknown:[]},
  }))
}

const approval = {requestId:'cd000005-0000-4000-8000-000000000005', attemptId:jobId(5), action:'Publicar la rama de ejemplo',
  target:'demo-org/demo-app · demo/filtro-fecha', commit:'0123456789abcdef0123456789abcdef01234567',
  summary:'Filtro por fecha en la lista de pedidos, con sus pruebas.', risk:'Bajo: el cambio se limita a la lista de ejemplo.'}
const ciWait = {repo:'demo-org/demo-app', pr:42, sha:approval.commit, check:'pruebas-de-muestra',
  deadlineMs:origin + 180 * 60000, nextCheckMs:origin + 58 * 60000}
const redCheck = {closing:'## No pude cerrar la etapa\n\nEl check `pruebas-de-muestra` del PR de ejemplo quedó en rojo: una prueba de la exportación falla y está fuera del alcance de este cambio. No toqué ese módulo ni reintenté.\n\nCREW_RESULT: BLOCKED'}
const uncertainLock = {ticket, state:'unknown', cause:'command_mismatch', kind:'session', sessionId:uuid(5)}
const waitingReview = {ticket, status:'waiting', verdict:'unreviewed', note:'El PR de ejemplo necesita que alguien revise el check en rojo.'}
const pendingCheck = {closing:summary + '\n\nLa rama ya está publicada y el check `pruebas-de-muestra` sigue corriendo.\n\nCREW_RESULT: WAIT_CI'}

const repository = 'https://github.com/demo-org/demo-app'
const review = {ticket, status:'paused', verdict:'changes-requested', pullRequests:[repository + '/pull/42', repository + '/pull/43'],
  githubIssues:[repository + '/issues/7'],
  note:'El filtro funciona, pero el aviso del rango invertido no se anuncia a lectores de pantalla. Falta además una prueba del extremo abierto y revisar el texto de la lista vacía.'}
const delivery = (minutes, status, role, summary) => ({at:at(minutes), status, role, session:uuid(3), summary,
  evidence:'Pruebas de la lista: 6 correctas.', next:'Corregir el aviso y volver a revisar.'})
const history = {[ticket]:[delivery(20, 'dev', 'developer', 'Filtro por fecha implementado.'),
  delivery(27, 'review', 'reviewer', 'Revisión con cambios pedidos.')]}
const staleLock = {ticket, state:'stale', cause:'pid_not_found', kind:'session', sessionId:uuid(4), pid:4242}
const daguRun = {runId:'ef000005-0000-4000-8000-000000000005', status:'waiting', stepId:'stage_5', iteration:1}

// More tickets stopped than the sidebar lists at once: flows with no events at all, beside some that are moving.
function manyStopped() {
  const base = payload({reached:5, running:true, status:'push', run:flow('running', 5, []),
    queueControl:{paused:false}, queue:[
      {ticket:'DEMO-4', status:'waiting', verdict:'unreviewed', note:'Falta que alguien confirme el texto de la lista vacía.'},
      {ticket:'DEMO-2', status:'paused', verdict:'changes-requested'},
    ], taskLocks:[{ticket:'DEMO-3', state:'unknown', cause:'command_mismatch', kind:'session', sessionId:uuid(7)}]})
  const runs = [['blocked', 4], ['approval', 5], ['blocked', 2], ['blocked', 3], ['approval', 5], ['blocked', 1], ['blocked', 5],
    ['waiting-ci', 5], ['running', 2], ['completed', 5]].map(([status, step], index) => {
    const task = 'DEMO-' + (index + 5)
    return {task, flow:'demo', status, step, steps, session:task, reason:status === 'blocked' ? 'CREW_RESULT: BLOCKED' : '',
      createdAt:at(-600 - index * 30), updatedAt:at(-500 - index * 30), returnLimitReached:false, canAuthorizeRetry:false,
      after:[], completionJobs:[], version:'demo-version-1', timeline:[], canRetry:false,
      retryReason:status === 'blocked' ? '' : 'Flow is not blocked',
      ...status === 'approval' ? {approval:{...approval, requestId:jobId(step).replace('ab', 'c' + index), attemptId:jobId(step)}} : {},
      ...status === 'waiting-ci' ? {ciWait} : {}}
  })
  return {...base, flows:[...base.flows, ...runs],
    flowOwned:{...base.flowOwned, ...Object.fromEntries(runs.map(run => [run.task, true]))},
    taskStatuses:{...base.taskStatuses, ...Object.fromEntries(runs.map(run => [run.task, run.steps[run.step - 1].status]))}}
}

export const samples = {
  running:payload({reached:5, running:true, status:'push', run:flow('running', 5, [], {dagu:daguRun})}),
  blocked:payload({reached:5, status:'push', ...redCheck,
    run:flow('blocked', 5, [['blocked', 46]], {reason:'CREW_RESULT: BLOCKED', canRetry:true})}),
  'blocked-no-reason':payload({reached:4, status:'qa', ...redCheck,
    run:flow('blocked', 4, [['blocked', 38]], {retryReason:'No verified retryable result'})}),
  combined:payload({reached:5, status:'push', ...redCheck, taskLocks:[uncertainLock], queue:[waitingReview],
    run:flow('blocked', 5, [['blocked', 46]], {reason:'CREW_RESULT: BLOCKED', canRetry:true})}),
  approval:payload({reached:5, status:'push', run:flow('approval', 5, [['approval-requested', 46]], {approval})}),
  'waiting-ci':payload({reached:5, status:'push', ...pendingCheck, run:flow('waiting-ci', 5, [['waiting-ci', 46]], {ciWait})}),
  completed:payload({reached:5, status:'push', run:flow('completed', 5, [['succeeded', 46], ['completed', 46]])}),
  'no-flow':payload({reached:4, status:'qa'}),
  review:payload({reached:4, status:'qa', queue:[review], queueControl:{paused:false}, taskHistory:history, taskLocks:[staleLock]}),
  attention:manyStopped(),
}

// The operator panel of the preview: a ticket chat, a long global channel and threads without a ticket.
const thread = number => String(number).padStart(8, '0') + '-0000-4000-8000-' + String(number).padStart(12, '0')
let jobs = 0
/** One operator conversation of `turns` messages, oldest first, ending `ago` minutes before the sample started. */
function operatorThread(number, turns, ago, {scope, task, text, answer, status = 'done', title} = {}) {
  let parentId
  return Array.from({length:turns}, (_, index) => {
    const id = thread(100000 + ++jobs), last = index === turns - 1
    const job = {id, threadId:thread(number), ...parentId && {parentId}, ...scope && {scope}, ...task && {task},
      text:index ? 'Y después, ' + text.charAt(0).toLowerCase() + text.slice(1) : text,
      status:last ? status : 'done', at:origin - (ago + turns - index) * 60000,
      ...(!last || status === 'done') && {answer:answer ?? 'Listo: revisé el pedido de ejemplo y quedó anotado. Vuelta ' + (index + 1) + '.'},
      ...last && status === 'failed' && {error:'No se pudo terminar el encargo de ejemplo.'},
      ...last && title && {summary:{title, summary:'Resumen de muestra de la conversación, con los puntos que quedaron abiertos.'}}}
    parentId = id
    return job
  })
}
const topics = ['Resume el avance de los tickets de ejemplo y dime cuál está bloqueado',
  'Revisa por qué el check pruebas-de-muestra quedó en rojo en el último intento de publicación',
  'Arma la lista de pull requests de ejemplo que esperan revisión desde hace más de dos días',
  'Explícame qué cambió en la lista de pedidos de ejemplo desde la semana pasada',
  'Anota que la exportación a una hoja de cálculo queda para después del filtro por fecha']
const longTopic = 'Antes de cerrar el día, repasa una por una las conversaciones abiertas del proyecto de ejemplo, separa las que esperan una decisión mía de las que solo están corriendo, y déjame un resumen corto con el próximo paso de cada una y quién lo tiene que dar.'

/** What the first read of operator-updates answers. */
export const operatorSample = {reset:true, cursor:'demo-1',
  thread:{session:'', messages:[], details:{name:'demo-app', cwd:'/demo/demo-app', sessions:12}},
  jobs:[
    ...operatorThread(1, 2, 8, {scope:'thread', task:ticket, text:'Cuéntame en qué quedó el filtro por fecha',
      answer:'El filtro por fecha está implementado y sus pruebas pasan. Falta publicar la rama de ejemplo.'}),
    ...operatorThread(2, 1, 40, {scope:'thread', task:'DEMO-3', text:'Revisa los textos de la pantalla de ajustes'}),
    ...Array.from({length:38}, (_, index) => operatorThread(10 + index, 1 + index % 4, 3000 - index * 70, {scope:'global',
      text:topics[index % topics.length], ...index % 3 === 0 && {title:topics[(index + 2) % topics.length]},
      ...index === 33 && {status:'failed'}})).flat(),
    ...operatorThread(60, 64, 90, {scope:'global', text:longTopic, title:'Repaso de todas las conversaciones abiertas del proyecto de ejemplo antes de cerrar el día'}),
    ...operatorThread(61, 1, 20, {scope:'global', text:longTopic}),
    ...operatorThread(70, 2, 200, {text:'¿Qué puertos usa el entorno de ejemplo?', answer:'El entorno de muestra usa el 55190.'}),
    ...operatorThread(71, 1, 120, {text:'Prueba de nuevo la exportación de ejemplo, sin ticket', status:'failed'}),
  ],
}

// The design page: the feed of a flow with its design stage, and what GET /flow-design answers for it.
const designSteps = [{status:'design', agent:'designer', instruction:'Acordar el plan', interactive:true}, ...steps.slice(1, 3)]
const planText = ['---', 'title: Filtro por fecha en la lista de pedidos', 'type: Story', 'labels: [CelulaDemo, Pedidos]',
  'parent: DEMO-100', '---', '## Objetivo', '', 'Acotar la lista de pedidos de ejemplo por un rango de fechas.', '',
  '## Alcance', '', '- Fecha desde y fecha hasta, ambas **opcionales**.', '- El filtro se conserva al volver desde el detalle.', '',
  '## Criterios de aceptación', '', '1. El rango incluye ambos extremos.', '2. Un rango invertido muestra un aviso y no consulta.', ''].join('\n')
const asked = 'Antes de armar el plan necesito una decisión:\n\n- ¿El rango usa la fecha de **creación** o la de entrega del pedido?\n- ¿Qué pasa si solo se completa un extremo?\n\nHoy la consulta está en `src/orders/order-list.js`.'
const offered = 'El plan está completo. Quedó en `.crew/design/DEMO-1/plan.md`; revísalo y apruébalo, o indica qué cambiar.'
const turns = [
  {round:1, by:'agent', text:asked, at:at(3)},
  {round:1, by:'owner', text:'Usa la fecha de creación.\nSi falta un extremo, queda abierto.', at:at(9)},
  {round:2, by:'agent', text:offered, at:at(14)},
]
const issue = {key:ticket, url:'https://jira.example.test/browse/' + ticket}
const requirement = {text:'Quiero filtrar la lista de pedidos por fecha, sin perder el filtro al volver del detalle.', at:at(0),
  source:'page'}
// Several rounds, with tables, and a last message longer than a screen.
const options = ['| Opción | Qué filtra | Costo | Riesgo |', '| --- | --- | --- | --- |',
  '| A | Fecha de creación del pedido | Bajo: el índice ya existe | Un pedido viejo entregado hoy no aparece |',
  '| B | Fecha de entrega | Medio: falta un índice | Los pedidos sin entrega quedan fuera |',
  '| C | Ambas, con un selector | Alto | Más estados que probar |'].join('\n')
const cases = ['| Caso | Desde | Hasta | Resultado |', '| --- | --- | --- | --- |', '| Rango completo | 01/03 | 31/03 | Pedidos de marzo |',
  '| Solo desde | 01/03 | — | Desde marzo en adelante |', '| Invertido | 31/03 | 01/03 | Aviso, sin consulta |'].join('\n')
const longTurns = [
  {round:1, by:'agent', text:asked, at:at(3)},
  {round:1, by:'owner', text:'Todavía no lo sé. ¿Qué opciones hay y cuánto cuesta cada una?', at:at(5)},
  {round:2, by:'agent', text:'Hay tres caminos. Recomiendo **A**: resuelve el pedido y no toca la base.\n\n' + options +
    '\n\n¿Con cuál seguimos?', at:at(6)},
  {round:2, by:'owner', text:'La A.\nSi falta un extremo, queda abierto.', at:at(9)},
  {round:3, by:'agent', text:'Anotado. Así quedan los casos:\n\n' + cases + '\n\n¿El rango incluye ambos extremos?', at:at(10)},
  {round:3, by:'owner', text:'Sí, ambos incluidos.', at:at(12)},
  {round:4, by:'agent', text:['El plan está completo. Antes de aprobarlo, revisa lo que incluye.', '', '### Cambios', '',
    '- Dos campos de fecha encima de la lista, con sus etiquetas.', '- El filtro viaja en la dirección de la página, así se conserva al volver.',
    '- Un botón para limpiarlo.', '- Un aviso cuando el rango está invertido.', '', '### Casos', '', cases, '', '### Alternativas que dejo fuera',
    '', options, '', '### Qué no cambia', '', 'El orden de la lista, la paginación y el formato de la respuesta quedan como están. ' +
    'No se agregan dependencias ni se cambia el esquema de la base.', '', offered].join('\n'), at:at(14)},
]
// Round trip, as payload(): a sample is exactly what travels.
const design = extra => JSON.parse(JSON.stringify({attemptId:jobId(1), round:2, message:offered, planReady:true,
  summary:'Filtro por fecha', plan:{text:planText, sha256:'a'.repeat(64)}, changes:[], missing:[], approved:false,
  conversation:turns, issue, issueDigest:'b'.repeat(64), requirement, ...extra}))

/** A ticket in its design stage. `run` changes the flow the feed lists; `talked` adds agent conversations of the ticket. */
function designFeed({run = {}, round = 2, planReady = true, newTasks, talked} = {}) {
  const base = payload({reached:0, status:'design'})
  const runs = talked ? [[8, {agent:'context', start:-8, end:-3, goal:'Relevar la lista de pedidos de ejemplo'}],
    [9, {agent:'designer', start:2, end:14, goal:'Acordar el plan del filtro por fecha'}]] : []
  const events = runs.flatMap(([number, stage]) => [...crewLog(number, stage, false), ...conversation(number, stage)])
    .map(({boundId, conversationId, ...item}) => item)
  return JSON.parse(JSON.stringify({...base,
    events:[...base.events, ...events].sort((a, b) => a.time.localeCompare(b.time)),
    flowTemplates:{diseno:designSteps}, flowNames:['diseno'], flowVersions:{diseno:'demo-version-1'}, flowAfter:{diseno:[]},
    taskStatusLabels:{...base.taskStatusLabels, design:'Diseño'},
    flowOwned:{[ticket]:true},
    flows:[{task:ticket, flow:'diseno', status:'waiting-human', step:1, steps:designSteps, session:ticket, reason:'',
      createdAt:at(-1), updatedAt:at(14), timeline:[{at:at(14), event:'waiting-human', session:ticket, step:1, agent:'designer'}],
      canRetry:false, retryReason:'', attemptId:jobId(1), humanWait:{attemptId:jobId(1), round, planReady, at:at(14)},
      issue:{...issue, created:true}, ...run}],
    ...(newTasks ? {newTasks} : {})}))
}

const stopped = reason => ({status:'blocked', reason, humanWait:undefined, retryReason:'No verified retryable result'})
const answered = longTurns.slice(0, -1)

export const designSamples = {
  'design-question':{feed:designFeed({round:1, planReady:false}),
    design:design({round:1, planReady:false, summary:undefined, plan:null, issueDigest:undefined, message:asked,
      conversation:turns.slice(0, 1)})},
  'design-plan':{feed:designFeed(), design:design()},
  'design-missing':{feed:designFeed(), design:design({missing:['type', 'parent', 'labels:Celula*']})},
  'design-changes':{feed:designFeed(), design:design({changes:[
    {field:'title', from:'Filtrar pedidos', to:'Filtro por fecha en la lista de pedidos'},
    {field:'type', from:'Task', to:'Story'}, {field:'labels', from:[], to:['CelulaDemo', 'Pedidos']},
    {field:'parent', from:null, to:'DEMO-100'}]})},
  'design-publish-error':{feed:designFeed(), design:design({approved:true,
    publishError:{message:'Jira no respondió.', canRetry:true}})},
  'design-edited':{feed:designFeed({run:{...stopped('The approved plan changed'), step:2, canRestorePlan:true}}),
    design:design({planReady:false, issueDigest:undefined})},
  'design-blocked':{feed:designFeed({run:stopped('CREW_RESULT: BLOCKED'), planReady:false}),
    design:design({planReady:false, plan:null, issueDigest:undefined, conversation:turns.slice(0, 2)})},
  'design-long':{feed:designFeed({round:4, talked:true}), design:design({round:4, conversation:longTurns})},
  'design-working':{feed:designFeed({run:{status:'running', humanWait:undefined}, talked:true}),
    design:design({round:3, planReady:false, plan:null, issueDigest:undefined, conversation:answered})},
  // The preview never answers what is sent from it, so the answer stays on its way.
  'design-sending':{feed:designFeed({round:3, planReady:false, talked:true}),
    design:design({round:3, planReady:false, plan:null, issueDigest:undefined, conversation:longTurns.slice(0, 5)})},
  'design-requests':{feed:designFeed({newTasks:{tracker:{provider:'jira', project:'DEMO'}, requests:[
    {requestId:'demo-request-0001', source:'page', title:'Exportar la lista de pedidos a una hoja de cálculo', step:'unknown', at:at(1)},
    {requestId:'demo-request-0002', source:'operator', title:'Avisar cuando un pedido queda sin fecha de entrega', step:'created',
      key:'DEMO-12', at:at(2)},
    {requestId:'demo-request-0003', source:'page', title:'Recordar el último filtro usado', step:'creating', at:at(3),
      running:true}]}}), design:design()},
}
