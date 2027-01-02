import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

import { executionState } from './conversations.mjs'
import { template } from './server.mjs'
import { flowReason, flowReasons, flowStates, groupTickets, retryAction, stageResult, stageResults, ticketNotice, ticketStatus } from './ticket-status.mjs'

const ev = (event, sessionId = 's1') => ({event, sessionId})
test('the latest decisive event of the same session is the stage result', () => {
  assert.equal(stageResult([ev('running'), ev('blocked')], 's1'), 'blocked')
  assert.equal(stageResult([ev('rejected'), ev('returned')], 's1'), 'rejected')
  assert.equal(stageResult([ev('blocked'), ev('succeeded')], 's1'), '')
  assert.equal(stageResult([ev('blocked', 's2')], 's1'), '')
  assert.equal(stageResult([{event:'blocked'}], undefined), '')
  assert.equal(stageResult(undefined, 's1'), '')
  assert.deepEqual([...stageResults([ev('blocked'), ev('rejected', 's2'), ev('succeeded')])], [['s1', ''], ['s2', 'rejected']])
})
test('a finished process does not claim success', () => {
  assert.deepEqual(executionState({end:1}), ['Terminó', ''])
  assert.deepEqual(executionState({end:1}, 'blocked'), ['Terminó · Etapa bloqueada', 'down'])
  assert.deepEqual(executionState({end:1}, 'rejected'), ['Terminó · Etapa rechazada', 'down'])
  assert.deepEqual(executionState({end:1, failed:true}, 'blocked'), ['La ejecución falló', 'down'])
  assert.deepEqual(executionState({}), ['Estado sin confirmar', ''])
  assert.deepEqual(executionState({live:true}), ['En curso', 'live'])
})
test('what needs the person wins', () => {
  const lock = {state:'unknown'}, queue = {status:'waiting'}, live = [{live:true}]
  const code = input => ticketStatus(input).code
  assert.equal(code({flow:{status:'blocked'}, locks:[lock], queue, steps:live}), 'blocked')
  assert.equal(code({flow:{status:'approval'}, locks:[lock]}), 'approval')
  assert.equal(code({flow:{status:'running'}, locks:[lock], queue}), 'uncertain')
  assert.equal(code({flow:{status:'running'}, queue}), 'queue-waiting')
  assert.equal(code({flow:{status:'running'}, taskStatus:'blocked'}), 'running')
  assert.equal(code({taskStatus:'blocked', steps:live}), 'blocked')
  assert.equal(code({taskStatus:'qa', taskLabel:'En QA', steps:live}), 'running')
  assert.equal(code({flow:{status:'running'}, locks:[{state:'stale'}, {state:'alive'}], queue:{status:'queued'}}), 'running')
})
test('labels, tones and attention', () => {
  const of = status => ticketStatus({flow:{status}})
  assert.deepEqual(of('blocked'), {code:'blocked', label:'Bloqueado', tone:'down', attention:true})
  assert.deepEqual(of('approval'), {code:'approval', label:'Por aprobar', tone:'warn', attention:true})
  assert.deepEqual(of('waiting-ci'), {code:'waiting-ci', label:'Esperando CI', tone:'warn', attention:false})
  assert.deepEqual(of('running'), {code:'running', label:'En curso', tone:'live', attention:false})
  assert.deepEqual(of('completed'), {code:'completed', label:'Completado', tone:'ok', attention:false})
  assert.deepEqual(of('later'), {code:'later', label:'later', tone:'', attention:false})
  for (const [status, label] of [['starting','Iniciando'], ['advancing','Avanzando'], ['queued','En cola']]) {
    assert.deepEqual(of(status), {code:status, label, tone:'', attention:false})
  }
  assert.deepEqual(ticketStatus({locks:[{state:'unknown'}]}), {code:'uncertain', label:'Estado incierto', tone:'warn', attention:true})
  assert.deepEqual(ticketStatus({queue:{status:'waiting'}}), {code:'queue-waiting', label:'Requiere intervención', tone:'warn', attention:true})
  assert.deepEqual(ticketStatus({taskStatus:'qa', taskLabel:'En QA'}), {code:'task', label:'En QA', tone:'', attention:false})
  assert.deepEqual(ticketStatus({taskStatus:'unset'}), {code:'task', label:'', tone:'', attention:false})
})
test('attention ignores the filter and keeps the order', () => {
  const status = {a:{attention:false}, b:{attention:true}, c:{attention:false}, d:{attention:true}}
  const group = (visible, selected = '') => groupTickets(['a','b','c','d'], visible, key => status[key], selected)
  assert.deepEqual(group(['a','c']), {attention:['b','d'], rest:['a','c']})
  assert.deepEqual(group(['a','b']), {attention:['b','d'], rest:['a']})
  assert.deepEqual(group(['a'], 'c'), {attention:['b','d'], rest:['a','c']})
  assert.deepEqual(group([], 'b'), {attention:['b','d'], rest:[]})
})
test('without a flow the last finished step decides, ignoring maintenance actions', () => {
  const done = {end:2}, failed = {end:3, failed:true}, unconfirmed = {start:4}
  assert.deepEqual(ticketStatus({steps:[failed, done, unconfirmed]}), {code:'failed', label:'La ejecución falló', tone:'down', attention:false})
  assert.deepEqual(ticketStatus({steps:[done, unconfirmed]}), {code:'finished', label:'Terminó', tone:'', attention:false})
  assert.deepEqual(ticketStatus({steps:[{end:5, failed:true, exit:'143'}]}), {code:'interrupted', label:'Interrumpido', tone:'warn', attention:false})
  assert.equal(ticketStatus({steps:[{live:true, action:'listen'}], taskLabel:'En QA'}).code, 'task')
  assert.equal(ticketStatus({steps:[done, {...failed, action:'report'}]}).code, 'finished')
})
const blocked = extra => ({status:'blocked', step:5, steps:Array(5).fill({}), reason:'', attemptId:'a', canRetry:true, ...extra})
const notice = flow => ticketNotice({flow, stageName:'Publicación'})
test('retry follows the Flujos condition', () => {
  assert.deepEqual(retryAction(blocked()), {label:'Relanzar paso 5'})
  assert.deepEqual(retryAction(blocked({recoverExit:true})), {label:'Revalidar salida'})
  for (const flow of [undefined, blocked({canRetry:false}), blocked({attemptId:null}), blocked({status:'approval'}), blocked({status:'waiting-ci'})])
    assert.equal(retryAction(flow), null)
})
test('unknown reasons are shown as recorded', () => {
  assert.equal(flowReason('CREW_RESULT: REJECTED'), 'El agente rechazó el paso.')
  assert.equal(flowReason('toString'), 'toString')
  assert.match(flowReasons['Dagu is unavailable. Workflow reconciliation will retry.'], /programador/)
})
test('a blocked ticket explains its cause', () => {
  assert.equal(notice(blocked()).title, 'Bloqueado en Publicación')
  assert.equal(notice(blocked()).body, 'No hay una causa registrada.')
  assert.equal(notice(blocked({reason:'CREW_RESULT: BLOCKED'})).body, 'El agente se detuvo. Lee su último mensaje.')
  assert.equal(notice(blocked({reason:'Return limit reached'})).body, 'Se alcanzó el límite de retornos.')
  const exhausted = extra => notice(blocked({reason:'Return limit reached', returnLimitReached:true, ...extra}))
  assert.equal(exhausted({canRetry:false}).body, 'Se alcanzó el límite de devoluciones. Hace falta la autorización de un supervisor.')
  assert.equal(exhausted({canRetry:false}).retry, null)
  // Once a supervisor authorizes, returnLimitReached stays set and the retry is enabled.
  assert.equal(exhausted({canRetry:true}).body, 'Se alcanzó el límite de retornos.')
  assert.deepEqual(exhausted({canRetry:true}).retry, {label:'Relanzar paso 5'})
  assert.equal(notice(blocked({reason:'<b>raro</b>'})).body, '<b>raro</b>')
  assert.equal(notice(blocked()).tone, 'down')
  assert.deepEqual(notice(blocked()).retry, {label:'Relanzar paso 5'})
  assert.deepEqual(notice(blocked()).details, [])
})
test('quiet and combined notices', () => {
  assert.equal(notice({status:'running', reason:''}), null)
  assert.equal(notice({status:'completed', reason:''}), null)
  const dagu = notice({status:'running', reason:'Dagu API connection is unavailable'})
  assert.deepEqual([dagu.tone, dagu.title, dagu.body], ['quiet', 'En curso',
    'Dagu no está disponible. Verifica que el programador esté activo y que Dagu esté instalado.'])
  for (const ciWait of [{check:'build', deadlineMs:0}, {check:'build'}]) {
    const waiting = notice({status:'waiting-ci', ciWait})
    assert.deepEqual([waiting.tone, waiting.title, waiting.body], ['quiet', 'Esperando CI', 'CI en espera · build · Reanudación automática'])
  }
  const deadlineMs = Date.UTC(2026, 11, 22, 15, 30)
  const date = new Intl.DateTimeFormat('es', {dateStyle:'short', timeStyle:'medium'}).format(deadlineMs)
  assert.equal(notice({status:'waiting-ci', ciWait:{check:'build', deadlineMs}}).body,
    'CI en espera · build · Límite ' + date + ' · Reanudación automática')
  assert.equal(notice({status:'approval'}).title, 'Esperando tu autorización en Publicación')
  assert.equal(notice({status:'approval'}).body, '')
  assert.equal(notice({status:'approval', reason:'Approval rejected'}).body, 'Solicitud rechazada por el usuario.')
  const both = ticketNotice({flow:blocked(), locks:[{state:'unknown', cause:'command_mismatch'}], queue:{status:'waiting'}, stageName:'Publicación'})
  assert.equal(both.title, 'Bloqueado en Publicación')
  assert.deepEqual(both.details.map(item => item.title), ['Estado incierto', 'Requiere intervención'])
})
test('a paused flow asks to be resumed', () => {
  const flow = {status:'paused', reason:'El control 1 falló.', canRetry:false}
  assert.deepEqual(ticketStatus({flow}), {code:'paused', label:'En pausa: espera que la reanudes', tone:'warn', attention:true})
  const shown = notice(flow)
  assert.deepEqual([shown.tone, shown.title, shown.body, shown.retry],
    ['warn', 'En pausa en Publicación', 'El control 1 falló. Pulsa «Reanudar» para continuar.', null])
  assert.deepEqual(shown.details, [])
})
test('notices without a blocked flow', () => {
  const uncertain = ticketNotice({locks:[{state:'unknown', cause:'command_mismatch'}]})
  assert.equal(uncertain.body, 'No podemos comprobar si una tarea sigue en ejecución. Crew no la libera sola. (command_mismatch)')
  assert.equal(uncertain.tone, 'warn')
  assert.equal(uncertain.retry, null)
  assert.match(ticketNotice({locks:[{state:'unknown'}]}).body, /no la libera sola\.$/)
  assert.equal(ticketNotice({queue:{status:'waiting', note:'Falta revisar'}}).body, 'Falta revisar')
  assert.equal(ticketNotice({taskStatus:'blocked'}).title, 'Bloqueado')
  assert.equal(ticketNotice({taskStatus:'blocked'}).body, 'No hay una causa registrada.')
  assert.equal(ticketNotice({taskStatus:'approval', stageName:'QA'}).title, 'Esperando tu autorización en QA')
  assert.equal(ticketNotice({taskStatus:'approval'}).body, '')
  assert.equal(ticketNotice({flow:{status:'running', reason:''}, taskStatus:'blocked'}), null)
  assert.equal(ticketNotice({}), null)
})
test('the page script resolves the inlined status module', () => {
  const start = template.indexOf('const flowStates =')
  const end = template.indexOf("const etendo = document.documentElement.dataset.ui")
  assert.ok(start > 0 && end > start)
  assert.doesNotMatch(template.slice(0, end), /^import |__TICKET_STATUS__/m)
  const inlined = template.slice(template.lastIndexOf('<script>', start) + '<script>'.length, end)
  const code = runInNewContext(inlined + "\nticketStatus({steps:[{live:true}]}).code")
  assert.equal(code, 'running')
})
test('the page translates reasons only through the shared rules', () => {
  assert.doesNotMatch(template, /\bdaguReason\b/)
})
test('the page uses the same execution wording everywhere', () => {
  assert.doesNotMatch(template, /'Ejecución finalizada'|'Ejecución fallida'|'Finalizó'/)
})
test('the Flows list colors each status like the ticket', () => {
  const row = template.indexOf('function flowRunRow(')
  const block = template.slice(template.indexOf('const tone =', row), template.indexOf('const when =', row))
  const inlined = template.slice(template.indexOf('const flowStates ='), template.indexOf('const statusOf ='))
  for (const status of Object.keys(flowStates)) {
    const pill = runInNewContext(inlined + block + 'status', {item:{status}, element:(tag, text, className) => className})
    const {tone} = ticketStatus({flow:{status}})
    // A pill spells purple "soft"; the ticket pill spells it "live".
    const expected = tone === 'live' ? 'soft' : tone
    assert.equal(pill, expected ? 'pill ' + expected : 'pill', status)
  }
})

test('every reason the flow records for a person has a translation', async () => {
  const source = await readFile(new URL('./flows.mjs', import.meta.url), 'utf8')
  const literals = (pattern, text = source) => [...text.matchAll(pattern)].map(match => match[1])
  const retry = source.slice(source.indexOf('function retryProblem'), source.indexOf('const daguKinds'))
  const reasons = [
    ...literals(/stop\(state,\s*run,\s*'([^']+)'/g),
    ...literals(/deferDagu\(state,run,'([^']+)'/g),
    ...literals(/\{error:'([^']+)'\}/g),
    ...literals(/noteCompletion\(run,item,'[a-z]+','([^']+)'\)/g),
    // A flow that is not blocked shows no reason for the missing retry.
    ...literals(/return '([^']+)'/g, retry).filter(reason => reason !== 'Flow is not blocked'),
  ]
  assert.ok(reasons.length > 30, String(reasons.length))
  assert.deepEqual([...new Set(reasons.filter(reason => !Object.hasOwn(flowReasons, reason)))], [])
  assert.equal(flowReason('Flow history limit reached'), 'Se alcanzó el límite del historial del flujo.')
})

test('every reason a board sync records in English has a translation', async () => {
  const [board, flows] = await Promise.all(['./flow-board.mjs', './flows.mjs']
    .map(name => readFile(new URL(name, import.meta.url), 'utf8')))
  const part = (source, from, to) => {
    const start = source.indexOf(from), end = to ? source.indexOf(to, start) : source.length
    assert.ok(start >= 0 && end > start, from)
    return source.slice(start, end)
  }
  // What ends up in board.reason: the exit check, the sync, what both call and the sync's save callback.
  const recorded = [part(board, 'const invalid =', 'const reserved'), part(board, 'async function inspect(', 'export async function bindBoard'),
    part(board, 'async function pinned(', '// Local closure'), part(board, 'export async function verifyBoardExit', 'export async function verifyBoardCiWait'),
    part(board, 'export async function syncBoard', "if (b.status !== 'synced')"), part(flows, 'await syncBoard(state,run', 'await verifyFlowCheckpoint')].join('\n')
  const sentences = [...recorded.matchAll(/'([A-Z][^'\n]* [^'\n]*)'/g)].map(match => match[1])
  // The rest are already recorded in Spanish.
  const english = sentences.filter(reason => !/[áéíóúñ]|\b(el|la|no)\b/i.test(reason))
  assert.ok(english.length >= 6, english.join())
  assert.deepEqual([...new Set(english.filter(reason => flowReason(reason) === reason))], [])
})
