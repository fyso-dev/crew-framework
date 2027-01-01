import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import {runInNewContext} from 'node:vm'

import {samples} from './ticket-samples.mjs'
import {flowReason, flowStates, retryAction, retryBlocker, ticketNotice, ticketStatus} from './ticket-status.mjs'
import {dashboardSource} from './dashboard-source.mjs'

const html = dashboardSource
const section = (start, end) => {
  const from = html.indexOf(start), to = html.indexOf(end)
  assert.ok(from >= 0 && to > from, start + ' … ' + end)
  return html.slice(from, to)
}
const source = [
  readFileSync(new URL('./factory-card.mjs',import.meta.url),'utf8').replace(/^export /gm,''),
  section('function renderFactorySystemActivity', 'function renderNarrative(view)'),
  section('const ticketFeedback', 'let queueSignature;'),
  section('let queueSignature;', 'function renderReviewQueue'),
  section('function completionSummary', 'function flowDiagram'),
  section('const retryingFlows', 'function flowVersionLabel'),
  section('async function retryFlowStep', 'function flowAudit'),
  section('function flowRunRow', 'function flowsView'),
].join('\n') + '\nthis.state = {approvalDrafts, retryingFlows, flowFeedback}'

class FakeNode {
  children = []
  dataset = {}
  style = {}
  hidden = false
  disabled = false
  writes = 0
  constructor(tag, text = '') { this.tag = tag; this.text = text }
  get textContent() { return this.text + this.children.map(child => child.textContent).join('') }
  set textContent(value) { this.children = []; this.text = String(value); this.writes++ }
  get childElementCount() { return this.children.length }
  append(...items) {
    const added = items.map(item => item instanceof FakeNode ? item : new FakeNode('#text', String(item)))
    for (const node of added) node.parent = this
    this.children.push(...added)
  }
  // Layout stands in for the browser: entries are 100px wide, and a width is only known where a test sets one.
  clientWidth = 0
  scrollLeft = 0
  listeners = {}
  addEventListener(type, handler) { (this.listeners[type] ??= []).push(handler) }
  emit(type, event) { for (const handler of this.listeners[type] ?? []) handler({target:this, ...event}) }
  get offsetWidth() { return 100 }
  get offsetLeft() { return (this.parent?.children.indexOf(this) ?? 0) * 100 }
  get lastElementChild() { return this.children.at(-1) }
  get firstElementChild() { return this.children[0] }
  get tagName() { return this.tag.toUpperCase() }
  get parentElement() { return this.parent ?? null }
  replaceChildren(...items) { this.children = []; this.text = ''; this.append(...items) }
  isConnected = true
  setAttribute(name, value) { this[name] = value }
  contains(node) { return this.all().includes(node) }
  focus(options) { FakeNode.active = this; this.focusOptions = options }
  all() { return [this, ...this.children.flatMap(child => child.all())] }
  matches(selector) {
    const [, tag, css, data] = /^([a-z0-9]*)(?:\.([\w-]+))?(?:\[data-([\w-]+)\])?$/.exec(selector)
    return (!tag || this.tag === tag) && (!css || this.className?.split(' ').includes(css)) && (!data || data in this.dataset)
  }
  querySelector(selector) { return this.all().find(item => item.matches(selector)) }
  querySelectorAll(selector) { return this.all().filter(item => item.matches(selector)) }
  /** Text and controls a person can reach: hidden branches are skipped. */
  shown() { return this.hidden ? [] : [this, ...this.children.flatMap(child => child.shown())] }
}

const ticket = 'ETP-123'
const stageSession = '12345678-abcd-4321-abcd-123456789000'
const steps = ['context', 'dev', 'review', 'qa', 'push'].map(status => ({status, agent:status}))
const stageLabels = {context:'Contexto', dev:'En desarrollo', review:'En revisión', qa:'En QA', push:'Publicación'}
const flow = extra => ({task:ticket, flow:'demo', status:'blocked', step:5, steps, reason:'CREW_RESULT: BLOCKED',
  attemptId:'attempt-1', canRetry:true, timeline:[{event:'blocked', step:5, sessionId:stageSession}], ...extra})
const approval = {requestId:'request-1', attemptId:'attempt-1', action:'push', target:'example/demo:feature',
  commit:'0123abc', summary:'Fixture', risk:'External change'}
const message = (sessionId, time) => ({session:ticket, sessionId, time, type:'message', text:'hola'})

function fixture(run = flow(), {view = ''} = {}) {
  const nodes = new Map(['ticket-notice', 'ticket-state', 'ticket-worktree', 'task-gantt', 'task-review-result', 'menu-dagu', 'other-view']
    .map(id => [id, new FakeNode('section')]))
  const calls = {projects:0, requests:[], reloads:0, confirmed:true}
  const ctx = {
    document:{querySelector:selector => nodes.get(selector.slice(1)),
      querySelectorAll:selector => [...nodes.values()].flatMap(root => root.querySelectorAll(selector)),
      get activeElement() { return FakeNode.active }},
    window:{confirm:() => calls.confirmed}, location:{hash:'#ticket=' + ticket}, URLSearchParams, Date, JSON,
    element:(tag, text, className) => Object.assign(new FakeNode(tag, text ?? ''), className && {className}),
    ticketStatus, ticketNotice, retryAction, retryBlocker, flowReason, flowStates, taskKey:key => key, setInterval:() => {},
    taskStatus:() => 'push', taskStatusLabels:{push:'Publicación'}, flowStageName:code => stageLabels[code] ?? code,
    selected:ticket, flows:run ? [run] : [], all:[message(stageSession, '2026-12-22T10:00:00Z')], progressData:[],
    messageBody:text => new FakeNode('div',text), gearMascot:() => new FakeNode('img'), relativeStamp:value => value,
    taskLocks:[], reviewQueue:[], placements:{}, etendo:true, worktreeReady:[ticket],
    flowOpen:new Map(), runSignature:'built', flowReveal:'',
    flowsView:() => view === 'flows', progressView:() => view === 'progress',
    renderProjectFlows:() => calls.projects++,
    sessionRequest:async (path, body) => { calls.requests.push([path, body]) },
    reload:async () => { calls.reloads++ },
    nativeHeading:{focus:() => {}}, threadPane:{scrollIntoView:() => {}},
    flowToggle:() => new FakeNode('button'), flowAgo:() => 'recién', flowDate:() => '22/12/26', flowTones:{}, flowVersions:{},
    flowAfter:{}, completionRoles:[], completionNames:{}, completionStates:{}, flowVersionLabel:() => '', flowDiagram:() => new FakeNode('div'), flowAudit:() => new FakeNode('details'), flowCiNotice:() => '',
    daguRunDetails:() => '', devVersion:undefined, schedulerControl:null,
  }
  runInNewContext(source, ctx)
  const notice = nodes.get('ticket-notice')
  return {
    ctx, calls, notice, pill:nodes.get('ticket-state'), node:id => nodes.get(id),
    render:(visible = true) => ctx.renderTicketNotice(visible),
    buttons:() => notice.shown().filter(node => node.tag === 'button'),
    labels() { return this.buttons().map(button => button.textContent) },
    button(label) { return this.buttons().find(button => button.textContent === label) },
    title:() => notice.all().find(node => node.role === 'status' && node.className === 'notice-title'),
    text:() => notice.shown().map(node => node.text).join('\n'),
  }
}

test('a blocked ticket shows its status, its cause and the next actions', () => {
  const page = fixture()
  page.render()
  assert.equal(page.notice.hidden, false)
  assert.equal(page.notice.dataset.tone, 'down')
  assert.equal(page.pill.hidden, false)
  assert.equal(page.pill.textContent, 'Bloqueado')
  assert.equal(page.pill.className, 'pill down')
  assert.equal(page.title().textContent, 'Bloqueado en Publicación')
  assert.match(page.text(), /El agente se detuvo\. Lee su último mensaje\./)
  assert.deepEqual(page.labels(), ['Relanzar paso 5', 'Ver conversación', 'Ver flujo'])
  assert.deepEqual(page.buttons().map(button => button.className), ['pill soft', 'pill line', 'pill line'])
  assert.deepEqual(page.notice.all().filter(node => node.role === 'status').map(node => node.className), ['notice-title', 'notice-feedback'])
})

test('the history shows the cause of an event as text', () => {
  const ctx = {element:(tag, text, className) => Object.assign(new FakeNode(tag, text ?? ''), className && {className}),
    flowDate:() => '22/12/26', flowReason, completionStates:{}, completionNames:{}, JSON}
  runInNewContext(section('function flowAudit', 'function flowRunRow'), ctx)
  const history = ctx.flowAudit({task:ticket, timeline:[{event:'blocked', step:1, agent:'dev',
    reason:'Could not verify stage or transition', cause:'EMFILE: <b>too many</b> open files'}]})
  const lines = history.all().filter(node => node.tag === 'p').map(node => node.textContent)
  assert.deepEqual(lines, ['No se pudo verificar el paso ni la transición.', 'Causa · EMFILE: <b>too many</b> open files'])
})

test('a ticket whose approved plan changed offers the way to its design', () => {
  const page = fixture(flow({canRestorePlan:true}))
  let shown = 0
  page.ctx.crewDesignShow = () => shown++
  page.render()
  page.button('Ir al diseño').onclick()
  assert.equal(shown, 1)
  const other = fixture()
  other.render()
  assert.equal(other.button('Ir al diseño'), undefined)
})

test('the retry button follows the Flujos condition and wording', () => {
  const without = fixture(flow({canRetry:false}))
  without.render()
  assert.deepEqual(without.labels(), ['Ver conversación', 'Ver flujo'])
  const recover = fixture(flow({recoverExit:true}))
  recover.render()
  assert.equal(recover.labels()[0], 'Revalidar salida')
})

test('a stage named "En …" does not repeat the preposition', () => {
  const page = fixture()
  page.ctx.flowStageName = () => 'En revisión'
  page.render()
  assert.equal(page.title().textContent, 'Bloqueado en revisión')
})

test('without a readable conversation there is no link to one', () => {
  const page = fixture()
  page.ctx.all = [{session:ticket, sessionId:stageSession, type:'activity', action:'Sesión'}, message('other', '2026-12-22T11:00:00Z')]
  page.ctx.all[1].session = 'ETP-999'
  page.render()
  assert.deepEqual(page.labels(), ['Relanzar paso 5', 'Ver flujo'])
})

test('the latest execution is the last flow stage with a conversation, else the newest one of the ticket', () => {
  const page = fixture()
  page.ctx.all = [message(stageSession, '2026-12-22T10:00:00Z'), message('newer', '2026-12-22T11:00:00Z')]
  assert.equal(page.ctx.latestExecution(ticket), stageSession)
  page.ctx.flows = []
  assert.equal(page.ctx.latestExecution(ticket), 'newer')
  page.ctx.all = []
  assert.equal(page.ctx.latestExecution(ticket), '')
})

test('the links open the conversation and the expanded flow run', () => {
  const page = fixture()
  page.render()
  page.button('Ver conversación').onclick()
  assert.equal(page.ctx.location.hash, 'ticket=ETP-123&session=' + stageSession)
  page.button('Ver flujo').onclick()
  assert.equal(page.ctx.location.hash, 'view=flows')
  assert.equal(page.ctx.flowOpen.get('r:' + ticket), true)
  assert.equal(page.ctx.flowReveal, ticket)
  assert.equal(page.ctx.runSignature, undefined)
})

test('a retry in progress marks the button unavailable without removing it, and shows its feedback', () => {
  const page = fixture()
  page.ctx.state.retryingFlows.add(ticket)
  page.ctx.state.flowFeedback.set(ticket, {attemptId:'attempt-1', text:'Encolando…'})
  page.render()
  const retry = page.button('Relanzar paso 5')
  assert.equal(retry['aria-disabled'], 'true')
  assert.equal(retry.disabled, false)
  assert.match(page.text(), /Encolando…/)
  page.ctx.state.retryingFlows.delete(ticket)
  page.render()
  assert.equal(retry['aria-disabled'], 'false')
})

test('the feedback line is always there to announce, and changes only its text', () => {
  const page = fixture()
  page.render()
  const line = page.notice.all().find(node => node.className === 'notice-feedback')
  assert.equal(line.role, 'status')
  assert.equal(line.hidden, false)
  const writes = line.writes
  page.render()
  assert.equal(line.writes, writes)
  page.ctx.state.flowFeedback.set(ticket, {attemptId:'attempt-1', text:'Encolando…'})
  page.render()
  assert.equal(line.textContent, 'Encolando…')
  assert.equal(line.writes, writes + 1)
})

test('retry feedback belongs to the attempt that was retried', async () => {
  const page = fixture()
  const row = () => page.ctx.flowRunRow(page.ctx.flows[0], 0, new Set()).textContent
  page.render()
  page.ctx.sessionRequest = async () => { throw Error('No verified retryable result') }
  await page.button('Relanzar paso 5').onclick()
  const failure = flowReason('No verified retryable result')
  page.render()
  assert.ok(page.text().includes(failure))
  assert.ok(row().includes(failure))
  page.ctx.sessionRequest = async () => {}
  await page.button('Relanzar paso 5').onclick()
  assert.ok(row().includes('Se solicitó un nuevo intento.'))
  page.ctx.flows = [flow({attemptId:'attempt-2'})]
  page.render()
  assert.doesNotMatch(page.text(), /Se solicitó/)
  assert.doesNotMatch(row(), /Se solicitó/)
  assert.ok(page.button('Relanzar paso 5'))
})

test('two clicks during one request send one request', async () => {
  const page = fixture()
  page.render()
  let release
  page.ctx.sessionRequest = (path, body) => { page.calls.requests.push([path, body]); return new Promise(done => { release = done }) }
  const first = page.button('Relanzar paso 5').onclick()
  const second = page.button('Relanzar paso 5').onclick()
  release()
  await Promise.all([first, second])
  assert.equal(page.calls.requests.length, 1)
})

test('a cancelled confirmation sends nothing', async () => {
  const page = fixture()
  page.render()
  page.calls.confirmed = false
  await page.button('Relanzar paso 5').onclick()
  assert.deepEqual(page.calls.requests, [])
  assert.equal(page.button('Relanzar paso 5')['aria-disabled'], 'false')
  assert.doesNotMatch(page.text(), /Encolando/)
})

test('a failed decision re-enables every mounted card of the request and shows why', async () => {
  const run = flow({status:'approval', reason:'', canRetry:false, approval})
  const page = fixture(run)
  // The Flujos card decides; the ticket card is first built while that request is in flight.
  const other = page.ctx.approvalCard(run)
  page.node('other-view').append(other)
  let fail
  page.ctx.sessionRequest = () => new Promise((_, reject) => { fail = reject })
  page.ctx.reload = async () => {}
  const decision = other.querySelectorAll('button')[0].onclick({isTrusted:true})
  page.render()
  const controls = () => [page.notice.querySelector('textarea'), ...page.buttons().slice(0, 2)].map(node => node.disabled)
  assert.deepEqual(controls(), [true, true, true])
  fail(Error('Approval HEAD changed or target ambiguous'))
  await decision
  assert.deepEqual(controls(), [false, false, false])
  const message = flowReason('Approval HEAD changed or target ambiguous')
  assert.ok(page.text().includes(message))
  assert.ok(other.textContent.includes(message))
})

test('retrying sends the Flujos request and refreshes both views at start and end', async () => {
  for (const failure of ['', 'No verified retryable result']) {
    const page = fixture()
    page.render()
    let during
    page.ctx.sessionRequest = async (path, body) => {
      page.calls.requests.push([path, {...body}])
      during = {disabled:page.button('Relanzar paso 5')['aria-disabled'], text:page.text(), projects:page.calls.projects}
      if (failure) throw Error(failure)
    }
    await page.button('Relanzar paso 5').onclick()
    assert.deepEqual(page.calls.requests, [['flow-retry', {task:ticket, attemptId:'attempt-1'}]])
    assert.equal(during.disabled, 'true')
    assert.match(during.text, /Encolando…/)
    assert.equal(during.projects, 1)
    assert.equal(page.calls.projects, 2)
    assert.equal(page.button('Relanzar paso 5')['aria-disabled'], 'false')
    assert.ok(page.text().includes(failure ? flowReason(failure) : 'Se solicitó un nuevo intento.'))
  }
})

test('a blocked flow is discarded from the ticket and from Flujos, only after confirming in the page', async () => {
  for (const draw of ['notice','row']) {
    const page = fixture(flow({canDiscard:true}))
    const asked = []
    let answer = false
    page.ctx.confirmInPage = async question => { asked.push(question); return answer }
    let button
    const render = () => {
      if (draw === 'notice') { page.render(); button = page.button('Descartar flujo') }
      else button = page.ctx.flowRunRow(page.ctx.flows[0],1,new Set()).all().find(node => node.textContent === 'Descartar flujo' && node.tag === 'button')
    }
    render()
    await button.onclick()
    assert.deepEqual(page.calls.requests,[])
    assert.equal(asked[0].accept,'Descartar flujo')
    assert.match(asked[0].text,/archivos de la tarea se quedan/)
    assert.match(asked[0].text,/nombre queda libre/)
    answer = true
    await button.onclick()
    assert.deepEqual(page.calls.requests.map(([path,body]) => [path,{...body}]),
      [['flow-discard',{task:ticket, attemptId:'attempt-1'}]])
    assert.equal(page.calls.reloads,1)
  }
})

test('discarding a flow stopped in its design stage says that its plan files are archived', async () => {
  for (const interactive of [true,false]) {
    const stopped = flow({status:'stopped',canDiscard:true,step:1,steps:[{status:'design',agent:'developer',...(interactive ? {interactive:true} : {})}]})
    const page = fixture(stopped)
    let asked
    page.ctx.confirmInPage = async question => { asked = question.text; return false }
    await page.ctx.discardBlockedFlow(page.ctx.flows[0])
    if (interactive) {
      assert.match(asked,/plan y lo que lo acompaña se archivan/)
      assert.doesNotMatch(asked,/archivos de la tarea se quedan/)
    } else assert.match(asked,/archivos de la tarea se quedan/)
  }
})

test('discarding is offered without a retry, and never without the flag', () => {
  const stuck = fixture(flow({canDiscard:true, canRetry:false}))
  stuck.render()
  assert.deepEqual(stuck.labels(),['Descartar flujo','Ver conversación','Ver flujo'])
  const running = fixture(flow({status:'running', canDiscard:false, reason:''}))
  running.render()
  assert.equal(running.button('Descartar flujo'),undefined)
})

test('an approval keeps the whole card inside the notice, with the only primary button', () => {
  const page = fixture(flow({status:'approval', reason:'', canRetry:false, approval}))
  page.ctx.state.approvalDrafts.set('request-1', 'Borrador')
  page.render()
  assert.equal(page.notice.dataset.tone, 'warn')
  assert.equal(page.title().textContent, 'Esperando tu autorización en Publicación')
  for (const value of ['example/demo:feature', '0123abc', 'External change']) assert.ok(page.text().includes(value), value)
  assert.equal(page.notice.querySelector('textarea').value, 'Borrador')
  assert.equal(page.notice.querySelector('textarea').dataset.approval, 'request-1')
  assert.deepEqual(page.labels(), ['Autorizar', 'Rechazar', 'Ver conversación', 'Ver flujo'])
  assert.deepEqual(page.buttons().filter(button => button.className === 'pill soft').map(button => button.textContent), ['Autorizar'])
  // The secondary "Ver flujo" replaces the card's own link and heading.
  assert.equal(page.notice.querySelector('a'), undefined)
  assert.equal(page.notice.querySelector('h4'), undefined)
})

test('a refresh with the same data rebuilds and announces nothing', () => {
  const run = () => flow({status:'approval', reason:'', canRetry:false, approval:{...approval}})
  const page = fixture(run())
  page.render()
  const before = page.notice.all()
  const writes = page.title().writes
  page.ctx.flows = [run()]
  page.render()
  assert.ok(page.notice.all().every((node, index) => node === before[index]))
  assert.equal(page.notice.all().length, before.length)
  assert.equal(page.title().writes, writes)
  // A new request replaces the card.
  page.ctx.flows = [flow({status:'approval', reason:'', canRetry:false, approval:{...approval, requestId:'request-2'}})]
  page.render()
  assert.equal(page.notice.querySelector('textarea').dataset.approval, 'request-2')
})

test('a changed notice keeps the same buttons, so their focus survives', () => {
  const page = fixture()
  page.render()
  const before = page.buttons()
  page.ctx.flows = [flow({reason:'Return limit reached'})]
  page.render()
  assert.ok(page.buttons().every((button, index) => button === before[index]))
  assert.match(page.text(), /Se alcanzó el límite de retornos\./)
})

test('a completed flow hides the notice and keeps the status', () => {
  const page = fixture()
  page.render()
  page.ctx.flows = [flow({status:'completed', reason:'', canRetry:false})]
  page.render()
  assert.equal(page.notice.hidden, true)
  assert.equal(page.pill.textContent, 'Completado')
  assert.equal(page.pill.className, 'pill ok')
  assert.equal(page.notice.querySelector('textarea'), undefined)
})

test('a quiet notice is one line without actions', () => {
  const page = fixture(flow({status:'waiting-ci', reason:'', canRetry:false, ciWait:{check:'build'}}))
  page.render()
  assert.equal(page.notice.dataset.tone, 'quiet')
  assert.deepEqual(page.labels(), [])
  assert.match(page.text(), /CI en espera · build · Reanudación automática/)
})

test('the header does not repeat the queue note that the notice shows', () => {
  const entry = {ticket, status:'waiting', note:'Falta revisar. Hay detalles.'}
  const page = fixture()
  page.ctx.reviewQueue = [entry]
  page.ctx.renderReviewResult(entry)
  const result = page.node('task-review-result')
  const excerpt = () => result.querySelector('.review-brief')
  page.render()
  assert.equal(excerpt().hidden, true)
  assert.deepEqual(result.shown().filter(node => ['strong', 'summary'].includes(node.tag)).map(node => node.textContent),
    ['Revisión local · Requiere intervención', 'Ver conclusión completa'])
  page.render(false)
  assert.equal(excerpt().hidden, false)
  page.ctx.reviewQueue = [{...entry, status:'done'}]
  page.render()
  assert.equal(excerpt().hidden, false)
})

test('in Seguimiento a quiet notice keeps its title, since no pill names the state', () => {
  const run = flow({status:'waiting-ci', reason:'', canRetry:false, ciWait:{check:'build'}})
  for (const [view, pill] of [['', 'true'], ['progress', 'false']]) {
    const page = fixture(run, {view})
    page.render()
    assert.equal(page.notice.dataset.pill, pill)
  }
  assert.match(html, /#ticket-notice\[data-tone=quiet\]\[data-pill=true\] \.notice-title \{ position:absolute/)
})

test('other causes are listed below the first one', () => {
  const page = fixture()
  page.ctx.taskLocks = [{ticket, state:'unknown', cause:'command_mismatch'}]
  page.ctx.reviewQueue = [{ticket, status:'waiting', note:'Falta revisar'}]
  page.render()
  const items = page.notice.shown().filter(node => node.tag === 'li').map(node => node.textContent)
  assert.equal(items.length, 2)
  assert.match(items[0], /Estado incierto.*command_mismatch/)
  assert.match(items[1], /Requiere intervención.*Falta revisar/)
})

test('an untrusted reason stays text', () => {
  const reason = '<img src=x onerror=alert(1)>'
  const page = fixture(flow({reason}))
  page.render()
  assert.ok(page.text().includes(reason))
  assert.equal(page.notice.querySelector('img'), undefined)
})

test('the notice follows the view: none in other screens, no pill without the ticket title', () => {
  const page = fixture()
  page.render(false)
  assert.equal(page.notice.hidden, true)
  assert.equal(page.pill.hidden, true)
  const progress = fixture(flow(), {view:'progress'})
  progress.render()
  assert.equal(progress.notice.hidden, false)
  assert.equal(progress.pill.hidden, true)
  page.ctx.selected = ''
  page.render()
  assert.equal(page.notice.hidden, true)
  assert.equal(page.pill.hidden, true)
})

test('the stage timeline and the worktree panel no longer repeat what the notice says', () => {
  const page = fixture(flow({status:'approval', approval, reason:'Dagu API connection is unavailable'}))
  page.ctx.taskLocks = [{ticket, state:'unknown', cause:'command_mismatch'}]
  page.ctx.renderTaskGantt(true)
  page.node('task-gantt').querySelector('button').onclick()
  page.ctx.renderTicketPlacement()
  const timeline = page.node('task-gantt').textContent
  assert.match(timeline, /demo · Paso 5 de 5/)
  assert.doesNotMatch(timeline, /Dagu no está|Autorizar/)
  assert.equal(page.node('ticket-worktree').hidden, true)
  assert.doesNotMatch(html, /'Estado incierto', 'placement-flag'|Flujo bloqueado\. Revis/)
})

test('a Factory plan stays alongside its Gantt and can be reopened from Planificación', () => {
  const run = flow({task:ticket,status:'running',step:1,steps:[{status:'dev',agent:'developer',engine:'factory'}],timeline:[],
    factory:{id:'request',status:'active',stage:'executing',plan:'# Alcance',blocks:[],decisions:[],usage:[]}})
  const page = fixture(run)
  const draw = () => page.ctx.renderTaskGantt(true)
  const panel = page.node('task-gantt')
  draw()

  const work = panel.querySelector('.stage-work')
  const plan = work.querySelector('details')
  assert.equal(work.hidden,false)
  assert.equal(plan.open,true)
  assert.match(plan.textContent,/# Alcance/)
  assert.ok(work.querySelector('.gantt'))

  plan.open = false
  plan.emit('toggle')
  run.factory = {...run.factory,plan:'# Alcance actualizado'}
  draw()
  const updated = work.querySelector('details')
  assert.equal(updated.open,false)
  assert.ok(work.querySelector('.gantt'))
  work.querySelector('.gantt-plan-link').onclick()
  assert.equal(updated.open,true)
  assert.equal(FakeNode.active,updated.querySelector('summary'))
})

test('compression is a folded system record outside the Factory agent sessions', () => {
  const planned = flow({factory:{id:'request',usage:[],evidence:[
    {kind:'system',label:'Compresión de contexto',status:'compressed',inputBytes:6800,outputBytes:1800,time:'2026-12-22T10:00:00Z'},
  ]}})
  const page = fixture(planned)
  assert.equal(page.ctx.factoryConversationSessions(planned).length,0)
  const system = page.ctx.factorySystemActivity(planned)
  assert.equal(system.length,1)
  const record = page.ctx.renderFactorySystemActivity(system[0])
  assert.equal(record.tag,'details')
  assert.ok(!record.open)
  assert.match(record.querySelector('summary').textContent,/Sistema · Compresión de contexto/)
  assert.equal(record.querySelector('code').textContent,'Entrada: 6800 bytes\nSalida: 1800 bytes')
})

test('Factory conversation shows the configured check currently running', () => {
  const command = "node -e require('node:child_process').execFileSync('npm',['run','test:all','--workspace','@schema-forge/app-shell'])"
  const current = flow({factory:{id:'request',usage:[],live:true,status:'active',stage:'verifying',attempt:1,evidence:[
    {kind:'check',checkStatus:'passed',command:'npm ci --no-audit --no-fund',attempt:1,time:'2026-12-22T10:00:00Z'},
    {kind:'check',checkStatus:'running',command,attempt:1,time:'2026-12-22T10:00:30Z'},
    {kind:'check',checkStatus:'running',command,attempt:1,time:'2026-12-22T10:01:00Z'},
  ]}})
  const page = fixture(current)
  const [checks] = page.ctx.factoryConversationSessions(current)
  assert.equal(checks.status,'en curso')
  assert.equal(checks.activeCheck.name,'npm run test:all --workspace @schema-forge/app-shell')
  assert.equal(checks.activeCheck.command,command)
  assert.equal(checks.checks[0].status,'passed')
  assert.equal(checks.checks[1].status,'unconfirmed')
  assert.equal(checks.checks[2].status,'running')
  current.factory.live = false
  const [archived] = page.ctx.factoryConversationSessions(current)
  assert.equal(archived.activeCheck,undefined)
  assert.equal(archived.checks[2].status,'unconfirmed')
})

/** A preview sample open on its ticket, with the stage panel rendered. */
function stagePage(name, {view = '', edit} = {}) {
  const sample = structuredClone(samples[name])
  edit?.(sample)
  const page = fixture(null, {view})
  Object.assign(page.ctx, {selected:'DEMO-1', flows:sample.flows, all:sample.events, progressData:sample.progress,
    taskKey:key => key.replace(/-doc$/, '')})
  const panel = page.node('task-gantt')
  const find = css => panel.all().find(node => node.className?.split(' ').includes(css))
  const draw = () => page.ctx.renderTaskGantt(true)
  draw()
  return {...page, sample, panel, find, draw,
    line:() => find('stage-line'),
    count:() => find('stage-count'),
    stages:() => find('stage-line').children,
    steps:() => find('stage-line').children.map(item => item.children[0]),
    toggle:() => find('stage-toggle'),
    visible:() => panel.shown().map(node => node.text).join('\n'),
  }
}
/** What a screen reader gets: decorative marks are left out. */
const spoken = node => node['aria-hidden'] === 'true' ? '' : node.text + node.children.map(spoken).join('')
const mark = node => node.children.find(child => child.className === 'stage-mark')
const sessionOf = number => 'de00000' + number + '-0000-4000-8000-00000000000' + number

test('a flow ticket shows its five stages in one ordered line, in template order', () => {
  const page = stagePage('blocked')
  assert.equal(page.panel.hidden, false)
  assert.equal(page.line().tag, 'ol')
  assert.deepEqual(page.steps().map(step => step.children.find(child => child.className === 'stage-name').textContent),
    ['Contexto', 'En desarrollo', 'En revisión', 'En QA', 'Publicación'])
  assert.equal(page.toggle().textContent, 'Ver cronología')
  assert.equal(page.toggle()['aria-expanded'], 'false')
  // Collapsed, only the line and its toggle can be reached.
  assert.doesNotMatch(page.visible(), /Estado · tiempo|demo · Paso/)
})

test('the line can say where the ticket is in a few characters, for a screen with room for one stage', () => {
  const page = stagePage('blocked')
  const count = page.count()
  assert.equal(count.textContent, '5/5')
  assert.equal(count['aria-hidden'], 'true', 'the list label already says it')
})

test('each stage is read with its state, and its mark is decoration', () => {
  const page = stagePage('blocked')
  assert.deepEqual(page.steps().map(spoken), ['Contexto, Completado', 'En desarrollo, Completado',
    'En revisión, Completado', 'En QA, Completado', 'Publicación, Bloqueado, etapa actual'])
  assert.deepEqual(page.steps().map(step => mark(step).textContent), ['✓', '✓', '✓', '✓', '!'])
  assert.ok(page.steps().every(step => mark(step)['aria-hidden'] === 'true'))
  assert.deepEqual(page.stages().map(item => item.dataset.status), ['succeeded', 'succeeded', 'succeeded', 'succeeded', 'blocked'])
  assert.deepEqual(page.stages().map(item => item.dataset.current), [undefined, undefined, undefined, undefined, 'true'])
})

test('a running stage, a pending one and repeated attempts have their own marks and text', () => {
  const page = stagePage('running', {edit:sample => {
    const [run] = sample.flows
    run.step = 4
    run.timeline = run.timeline.filter(event => event.step < 5)
    const at = minute => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString()
    run.timeline.push({step:4, event:'running', at:at(1)}, {step:4, event:'blocked', at:at(2)},
      {step:4, event:'running', at:at(3), sessionId:sessionOf(4)})
  }})
  const [, , , current, pending] = page.steps()
  assert.equal(mark(current).textContent, '●')
  assert.equal(spoken(current), 'En QA, En curso, 3 intentos, etapa actual')
  assert.equal(current.children.find(child => child.className === 'stage-attempts').textContent, '×3')
  assert.equal(mark(pending).textContent, '○')
  assert.equal(spoken(pending), 'Publicación, Pendiente')
})

test('a stage names the route pinned for it, and a run without routes names none', () => {
  const page = stagePage('blocked', {edit:sample => {
    sample.flows[0].routes = [{provider:'claude',model:'opus',effort:'high'},null,{provider:'claude',model:'sonnet'}]
  }})
  const titles = page.steps().map(step => step.title)
  assert.match(titles[0], / · claude · opus · high$/)
  assert.doesNotMatch(titles[1], /claude/)
  assert.match(titles[2], / · claude · sonnet$/)
  assert.ok(stagePage('blocked').steps().every(step => !step.title.includes('claude')))
})

test('a stage with a readable conversation links to it, and one without is plain text', () => {
  const page = stagePage('blocked', {edit:sample => { sample.events = sample.events.filter(event => event.sessionId !== sessionOf(1)) }})
  const [unlinked, ...linked] = page.steps()
  assert.equal(unlinked.tag, 'span')
  assert.equal(unlinked.href, undefined)
  assert.deepEqual(linked.map(step => [step.tag, step.href]),
    [2, 3, 4, 5].map(number => ['a', '#ticket=DEMO-1&session=' + sessionOf(number)]))
})

test('the toggle opens the full timeline, which stays open after rendering again', () => {
  const page = stagePage('blocked', {edit:sample => {
    sample.progress.push({session:'DEMO-1-doc', blocked:[], steps:[{agent:'writer', action:'claude-doc', start:1, end:2, exit:'0'}]})
    sample.flows[0].board = {status:'synced', ref:'demo-org/demo-app#42'}
  }})
  assert.doesNotMatch(page.visible(), /GitHub Projects/)
  page.toggle().onclick()
  const open = () => {
    assert.equal(page.toggle()['aria-expanded'], 'true')
    // The full chart: legend, roles, queue time, runs outside the template and board sync.
    for (const text of ['demo · Paso 5 de 5', 'Estado · tiempo', 'Cola', 'Éxito', 'shipper', 'Fuera del flujo', 'GitHub Projects'])
      assert.ok(page.visible().includes(text), text)
  }
  open()
  // Runs outside the template are part of the timeline, not of the line.
  assert.equal(page.stages().length, 5)
  page.draw()
  open()
  page.sample.flows[0].updatedAt = new Date().toISOString()
  page.draw()
  open()
  page.toggle().onclick()
  assert.equal(page.toggle()['aria-expanded'], 'false')
  assert.doesNotMatch(page.visible(), /Estado · tiempo|GitHub Projects/)
})

test('a refresh keeps an unchanged line, and a changed one keeps the focused stage and the scroll', () => {
  const page = stagePage('blocked')
  const line = page.line(), before = page.steps(), toggle = page.toggle()
  page.draw()
  assert.ok(page.steps().every((step, index) => step === before[index]))
  line.scrollLeft = 40
  before[1].focus()
  page.sample.flows[0].status = 'running'
  page.draw()
  assert.equal(page.line(), line)
  assert.equal(page.toggle(), toggle)
  assert.equal(line.scrollLeft, 40)
  assert.notEqual(page.steps()[1], before[1])
  assert.equal(page.ctx.document.activeElement, page.steps()[1])
})

test('a board sync error stays in view while the timeline is collapsed', () => {
  const page = stagePage('blocked', {edit:sample => {
    sample.flows[0].board = {status:'blocked', ref:'demo-org/demo-app#42', reason:'Falta permiso en el proyecto'}
  }})
  assert.match(page.visible(), /Sincronización bloqueada[\s\S]*Falta permiso en el proyecto/)
  assert.doesNotMatch(page.visible(), /Estado · tiempo/)
})

test('a board reason recorded in English is translated, and an unknown one stays as text', () => {
  for (const [reason, shown] of [['Stage was not synchronized', 'El paso no se sincronizó con el tablero.'],
    ['<b>spawn gh ENOENT</b>', '<b>spawn gh ENOENT</b>']]) {
    const page = stagePage('blocked', {edit:sample => {
      sample.flows[0].board = {status:'blocked', ref:'demo-org/demo-app#42', reason}
    }})
    assert.equal(page.panel.all().find(node => node.className === 'board-reason').textContent, shown)
  }
})

test('a ticket without a flow has no stage line', () => {
  const page = stagePage('no-flow')
  assert.equal(page.panel.hidden, true)
  assert.equal(page.panel.children.length, 0)
})

test('Seguimiento keeps its compact timeline, without the line or the legend', () => {
  const page = stagePage('blocked', {view:'progress'})
  assert.match(page.visible(), /demo · Paso 5 de 5/)
  assert.match(page.visible(), /Estado · tiempo/)
  assert.doesNotMatch(page.visible(), /Ver cronología|Éxito|shipper/)
})

test('the line scrolls inside itself instead of widening the page', () => {
  assert.match(html, /\.stage-line \{[^}]*min-width:0;[^}]*overflow-x:auto/)
})

const note = page => page.notice.shown().find(node => node.className === 'notice-note')?.textContent ?? ''

test('a blocked flow that cannot be retried says why, with the Flujos wording', () => {
  const page = fixture(flow({canRetry:false, retryReason:'No verified retryable result'}))
  page.render()
  const why = 'No hay un resultado verificado que permita relanzar.'
  assert.equal(note(page), why)
  assert.ok(page.ctx.flowRunRow(page.ctx.flows[0], 0, new Set()).textContent.includes(why))
  assert.deepEqual(page.labels(), ['Ver conversación', 'Ver flujo'])
})

test('no second line when a retry is possible, no reason is given or the notice already says it', () => {
  for (const run of [
    flow({retryReason:''}),
    flow({retryReason:'No verified retryable result'}),
    flow({canRetry:false, retryReason:''}),
    flow({canRetry:false, reason:'Dagu workflow state conflicts with Crew.', retryReason:'Dagu workflow state conflicts with Crew.'}),
    flow({canRetry:false, returnLimitReached:true, retryReason:'Supervisor authorization required for the exhausted return limit'}),
    flow({status:'running', reason:'', canRetry:false, retryReason:'Flow is not blocked'}),
  ]) {
    const page = fixture(run)
    page.render()
    assert.equal(note(page), '', JSON.stringify([run.status, run.reason, run.retryReason]))
  }
  // It leaves with the reason that caused it.
  const page = fixture(flow({canRetry:false, retryReason:'Task status changed'}))
  page.render()
  assert.equal(note(page), 'Cambió el estado de la tarea.')
  page.ctx.flows = [flow()]
  page.render()
  assert.equal(note(page), '')
})

test('a kept focus does not move the page', () => {
  const page = stagePage('blocked', {edit:sample => { sample.flows[0].board = {status:'blocked', url:'https://github.com/demo-org/demo-app/issues/1', ref:'demo-org/demo-app#1'} }})
  page.toggle().onclick()
  for (const box of ['stage-line', 'stage-timeline', 'stage-board']) {
    const link = () => page.find(box).all().find(node => node.tag === 'a')
    const before = link()
    before.focus()
    page.sample.flows[0].status = page.sample.flows[0].status === 'blocked' ? 'running' : 'blocked'
    page.sample.flows[0].updatedAt = box
    page.draw()
    assert.notEqual(link(), before, box)
    assert.equal(page.ctx.document.activeElement, link(), box)
    assert.deepEqual({...link().focusOptions}, {preventScroll:true}, box)
  }
})

test('a plain click on the stage already open goes to the conversation; other clicks keep the link', () => {
  const page = stagePage('blocked')
  const [first, second] = page.steps()
  let moved = 0, prevented = 0
  page.ctx.nativeHeading = {focus:() => { moved++ }}
  const click = (step, extra) => step.onclick({button:0, preventDefault:() => { prevented++ }, ...extra})
  page.ctx.location.hash = first.href
  click(first)
  assert.deepEqual([moved, prevented], [1, 1])
  assert.equal(page.ctx.location.hash, first.href)
  for (const extra of [{metaKey:true}, {ctrlKey:true}, {shiftKey:true}, {altKey:true}, {button:1}]) click(first, extra)
  // Another stage changes the address by itself.
  click(second)
  assert.deepEqual([moved, prevented], [1, 1])
  assert.equal(first.tag, 'a')
})

/** A line 150px wide, so it scrolls, with the run moved to another step on demand. */
function narrowLine() {
  const page = stagePage('blocked')
  page.line().clientWidth = 150
  page.draw()
  return {...page, at(step) { page.sample.flows[0].step = step; page.draw(); return page.line().scrollLeft }}
}

test('the line follows the current stage when it changes', () => {
  const page = narrowLine()
  assert.equal(page.line().scrollLeft, 350)
  assert.equal(page.at(4), 250)
  assert.equal(page.at(2), 50)
})

test('the line follows the current stage when only its status changes', () => {
  const page = narrowLine()
  // A longer label leaves the end of the current stage out of view.
  const restate = status => {
    page.line().scrollLeft = 320
    page.sample.flows[0].status = status
    page.draw()
    return page.line().scrollLeft
  }
  restate('queued')
  assert.equal(restate('running'), 350)
  // Nothing changed: the line is left alone.
  assert.equal(restate('running'), 320)
  page.steps()[0].focus()
  assert.equal(restate('queued'), 320)
  FakeNode.active = undefined
  page.line().emit('touchmove')
  assert.equal(restate('running'), 320)
})

/** The scroll inputs of a person, as the line hears them. */
const scrollBy = {
  'a sideways wheel':line => line.emit('wheel', {deltaX:-40, deltaY:0}),
  'a shifted wheel':line => line.emit('wheel', {deltaX:0, deltaY:-40, shiftKey:true}),
  'a finger':line => line.emit('touchmove'),
  'the scrollbar':line => line.emit('pointerdown', {target:line}),
}

test('the line does not move for a person who scrolled it or has focus in it', () => {
  for (const [name, act] of Object.entries(scrollBy)) {
    const scrolled = narrowLine()
    act(scrolled.line())
    scrolled.line().scrollLeft = 10
    assert.equal(scrolled.at(4), 10, name)
    assert.equal(scrolled.at(3), 10, name)
  }
  const focused = narrowLine()
  focused.steps()[0].focus()
  assert.equal(focused.at(2), 350)
})

test('a scroll the person did not make does not stop the line from following', () => {
  const page = narrowLine()
  // A window wide enough for the whole line resets its scroll; a click on a stage or a page scroll over it is no sideways scroll.
  page.line().emit('pointerdown', {target:page.steps()[1]})
  page.line().emit('wheel', {deltaX:0, deltaY:120})
  page.line().scrollLeft = 0
  assert.equal(page.at(4), 250)
  // The same width again brings the current stage back into view without waiting for the stage to change.
  page.line().clientWidth = 600
  page.line().scrollLeft = 0
  page.draw()
  page.line().clientWidth = 150
  page.draw()
  assert.equal(page.line().scrollLeft, 250)
})

test('the current stage names its state when the dot alone would not tell it apart', () => {
  const said = step => step.children.find(child => child.className === 'stage-state')
  for (const [status, label] of [['running', 'En curso'], ['approval', 'Por aprobar'], ['waiting-ci', 'Esperando CI'], ['queued', 'En cola']]) {
    const page = stagePage('running', {edit:sample => { sample.flows[0].status = status }})
    const current = page.steps()[4]
    assert.equal(said(current)?.textContent, label, status)
    assert.equal(said(current)['aria-hidden'], 'true')
    assert.equal(spoken(current), 'Publicación, ' + label + ', etapa actual')
    assert.ok(page.steps().slice(0, 4).every(step => !said(step)))
  }
  for (const name of ['blocked', 'completed']) assert.ok(stagePage(name).steps().every(step => !said(step)), name)
  // On a narrow panel the header pill is enough.
  assert.match(html, /@container stages \(max-width:759px\) \{\s*\.stage-state \{ display:none; \}/)
})

test('a board state that is unconfirmed stays in view while the timeline is collapsed', () => {
  const page = stagePage('blocked', {edit:sample => { sample.flows[0].board = {status:'unknown', ref:'demo-org/demo-app#42'} }})
  assert.match(page.visible(), /Sin confirmar/)
  assert.doesNotMatch(page.visible(), /Estado · tiempo/)
})

test('a follow-up action shows its reason translated', () => {
  const page = fixture()
  const box = page.ctx.completionSummary([{agent:'token-saver', status:'failed', reason:'Could not prepare job'}], new Set())
  assert.match(box.textContent, /No se pudo preparar la ejecución\./)
})

// The ticket menu.

const menuSource = () => section('// ticket-menu:start', '// ticket-menu:end')

/** The menu code over a button at a given place of a viewport of the given size. */
function menuPage({width = 1600, height = 1000, button = {top:80, bottom:112, right:1570}, content = 500, extra = '', globals = {}} = {}) {
  const listeners = {}, timers = [], nodes = new Map()
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, new FakeNode('div'))
    return nodes.get(id)
  }
  const menu = node('ticket-menu'), summary = node('ticket-menu-button'), panel = node('ticket-menu-panel'), body = new FakeNode('body')
  menu.open = false
  panel.append(node('inside'))
  menu.append(summary, panel)
  summary.getBoundingClientRect = () => button
  Object.defineProperty(panel, 'offsetWidth', {get:() => Math.min(360, width - 32)})
  panel.scrollHeight = content
  FakeNode.active = body
  const ctx = {
    document:{querySelector:selector => node(selector.slice(1)), documentElement:{clientWidth:width}, body,
      get activeElement() { return FakeNode.active }},
    innerHeight:height, setTimeout:run => timers.push(run), pageZoom:() => 1,
    addEventListener:(type, handler, capture) => { (listeners[type] ??= []).push({handler, capture}) },
    ...globals,
  }
  runInNewContext(menuSource() + extra, ctx)
  const emit = (type, event = {}) => {
    const seen = {prevented:false, stopped:false}
    for (const {handler} of listeners[type] ?? [])
      handler({preventDefault:() => { seen.prevented = true }, stopPropagation:() => { seen.stopped = true }, ...event})
    timers.splice(0).forEach(run => run())
    return seen
  }
  return {ctx, menu, summary, panel, body, node, emit, listeners,
    open() { menu.open = true; menu.ontoggle?.() }}
}

test('Escape closes the menu, goes back to its button and reaches nothing else', () => {
  const page = menuPage()
  page.open()
  const seen = page.emit('keydown', {key:'Escape'})
  assert.equal(page.menu.open, false)
  assert.equal(FakeNode.active, page.summary)
  assert.deepEqual(seen, {prevented:true, stopped:true})
  assert.equal(page.listeners.keydown[0].capture, true)
  // Closed, or with another key or while composing, Escape is left to whoever has it.
  assert.deepEqual(page.emit('keydown', {key:'Escape'}), {prevented:false, stopped:false})
  page.open()
  assert.deepEqual(page.emit('keydown', {key:'Enter'}), {prevented:false, stopped:false})
  assert.deepEqual(page.emit('keydown', {key:'Escape', isComposing:true}), {prevented:false, stopped:false})
  assert.equal(page.menu.open, true)
})

test('an outside press closes the menu and sends the focus back only when it went nowhere', () => {
  const page = menuPage()
  page.open()
  page.emit('pointerdown', {target:page.node('inside')})
  assert.equal(page.menu.open, true)
  page.emit('pointerdown', {target:page.body})
  assert.equal(page.menu.open, false)
  assert.equal(FakeNode.active, page.summary)
  assert.deepEqual({...page.summary.focusOptions}, {preventScroll:true})
  // A press on another control keeps the focus there.
  const other = page.node('elsewhere')
  page.open()
  FakeNode.active = other
  page.emit('pointerdown', {target:other})
  assert.equal(page.menu.open, false)
  assert.equal(FakeNode.active, other)
})

test('the panel stays inside the viewport: under its button, or above it without room below', () => {
  const px = value => Number.parseFloat(value)
  const wide = menuPage()
  wide.open()
  assert.deepEqual([px(wide.panel.style.left), px(wide.panel.style.top), px(wide.panel.style.maxHeight)], [1210, 116, 868])
  // A phone: the button can be anywhere, even past the left edge once the panel is 358 px wide.
  const phone = menuPage({width:390, height:844, button:{top:400, bottom:444, right:80}})
  phone.open()
  assert.deepEqual([px(phone.panel.style.left), px(phone.panel.style.top), px(phone.panel.style.maxHeight)], [16, 448, 380])
  const low = menuPage({width:390, height:844, button:{top:760, bottom:804, right:374}})
  low.open()
  const top = px(low.panel.style.top), height = px(low.panel.style.maxHeight)
  assert.ok(top >= 16 && top + Math.min(500 + 2, height) <= 760, String(top))
  assert.ok(top + height <= 844 - 16)
  // Under a zoom the button and the window are measured in screen pixels and the panel is placed in page pixels.
  const zoomedIn = menuPage({width:2000, height:1250, button:{top:100, bottom:140, right:1962.5}, globals:{pageZoom:() => 1.25}})
  zoomedIn.open()
  assert.deepEqual([px(zoomedIn.panel.style.left), px(zoomedIn.panel.style.top), px(zoomedIn.panel.style.maxHeight)], [1210, 116, 868])
  // It follows its button when the page scrolls or the window changes, not when the panel itself scrolls.
  wide.summary.getBoundingClientRect = () => ({top:40, bottom:72, right:1570})
  wide.emit('scroll', {target:wide.panel})
  assert.equal(px(wide.panel.style.top), 116)
  wide.emit('scroll', {target:wide.body})
  assert.equal(px(wide.panel.style.top), 76)
  wide.summary.getBoundingClientRect = () => ({top:80, bottom:112, right:1570})
  wide.emit('resize')
  assert.equal(px(wide.panel.style.top), 116)
})

test('rebuilding a part of the menu keeps what was open in it and the focus', () => {
  const page = menuPage()
  const box = new FakeNode('div')
  const build = () => {
    const details = new FakeNode('details'), summary = new FakeNode('summary')
    details.open = false
    details.dataset.section = 'tokens'
    details.append(summary)
    box.replaceChildren(details)
  }
  box.querySelectorAll = selector => box.all().filter(node => selector.split(',').includes(node.tag))
  build()
  box.children[0].open = true
  const before = box.children[0].children[0]
  before.focus()
  page.ctx.rebuildMenuBox(box, build)
  assert.equal(box.children[0].open, true)
  assert.notEqual(box.children[0].children[0], before)
  assert.equal(FakeNode.active, box.children[0].children[0])
})

const headerSource = () => section('function labelQueueArchive', 'function renderReviewQueue') +
  section('function renderSessionControls', 'const startDialog')

/** The header controls of one ticket, rendered by the page's own function. */
function controlsPage({owned = false, strict = false, workflowError = null, ticketKey = 'ETP-123'} = {}) {
  const globals = {
    renderHandoff:() => {}, isFlowOwned:() => owned, standaloneDenied:() => strict, taskWorkflowError:workflowError,
    selected:ticketKey, chosenSession:'', uuidName:/^[0-9a-f-]{36}$/, uuidCount:0, archived:[], archivedSignature:'[]',
    etendo:true, sharedTask:() => false, eligibleMerge:() => null, verifyMerge:new FakeNode('button'), taskFilter:{hidden:false},
    setArchived:() => {}, progressView:() => false, projectStatusView:() => false, element:(tag, text) => new FakeNode(tag, text),
  }
  const page = menuPage({extra:headerSource(), globals})
  page.ctx.document.documentElement.dataset = {operator:'1'}
  page.render = (visible = true) => page.ctx.renderSessionControls(visible, [])
  return page
}

test('a flow-owned ticket hides the stage selector and the menu says why it is locked', () => {
  const page = controlsPage({owned:true})
  page.render()
  assert.equal(page.node('task-editor').hidden, true)
  assert.equal(page.node('flow-lock').hidden, false)
  assert.equal(page.node('flow-lock').textContent, 'El flujo controla esta tarea. No se permiten cambios manuales de etapa.')
  assert.equal(page.menu.hidden, false)
  assert.equal(page.node('open-start-session').hidden, true)
})

test('an unlocked ticket keeps the stage selector in view, and a strict or broken project locks it', () => {
  const free = controlsPage()
  free.render()
  assert.equal(free.node('task-editor').hidden, false)
  assert.equal(free.node('flow-lock').hidden, true)
  assert.equal(free.node('open-start-session').hidden, false)
  assert.equal(free.node('open-start-session').textContent, 'Iniciar')
  const strict = controlsPage({strict:true})
  strict.render()
  assert.equal(strict.node('task-editor').hidden, true)
  assert.equal(strict.node('flow-lock').textContent, 'El proyecto requiere un flujo para iniciar tareas.')
  assert.equal(strict.node('open-start-session').textContent, 'Iniciar supervisor')
  const broken = controlsPage({workflowError:'No se pudo leer el flujo de tareas.'})
  broken.render()
  assert.equal(broken.node('task-editor').hidden, true)
  assert.equal(broken.node('flow-lock').textContent, 'No se pudo leer el flujo de tareas.')
  // Without a ticket the menu has nothing of its own, unless it has to explain a lock.
  const none = controlsPage({ticketKey:''})
  none.render()
  assert.equal(none.menu.hidden, true)
  const noneStrict = controlsPage({ticketKey:'', strict:true})
  noneStrict.render()
  assert.equal(noneStrict.menu.hidden, false)
})

test('a refresh leaves the menu open; another ticket or another view closes it', () => {
  const page = controlsPage()
  page.render()
  page.open()
  page.render()
  assert.equal(page.menu.open, true)
  page.ctx.selected = 'ETP-456'
  page.render()
  assert.equal(page.menu.open, false)
  page.open()
  page.render(false)
  assert.equal(page.menu.hidden, true)
  assert.equal(page.menu.open, false)
})

/** The personal note code over a browser storage that can be told to fail. */
function notePage() {
  const nodes = new Map()
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, new FakeNode('div'))
    return nodes.get(id)
  }
  const note = node('personal-note'), parts = {textarea:new FakeNode('textarea'), '[role=status]':new FakeNode('span'), summary:new FakeNode('summary')}
  parts.textarea.value = ''
  note.querySelector = selector => parts[selector]
  const storage = {failing:false, broken:false}
  const menu = node('ticket-menu')
  menu.open = false
  let placed = 0
  const ctx = {
    document:{querySelector:selector => node(selector.slice(1)), documentElement:{dataset:{project:'demo'}}},
    window:{addEventListener:() => {}}, location:{pathname:'/'}, selected:'ETP-123', hasLoaded:true, taskKey:key => key,
    ticketMenu:menu, placeTicketMenu:() => { placed++ },
    localStorage:{
      getItem:() => { if (storage.broken) throw Error('blocked'); return null },
      setItem:() => { if (storage.failing) throw Error('full') },
      removeItem:() => {},
    },
  }
  runInNewContext(section('const personalNote = ', 'function normalizeSelection'), ctx)
  return {ctx, node, menu, note, storage, input:parts.textarea, warning:node('note-warning'), placed:() => placed,
    render:(visible = true) => ctx.renderNote(visible),
    type(text) { parts.textarea.value = text; parts.textarea.oninput() }}
}

test('a note that failed to save says so outside the menu, and leads back to it', () => {
  const page = notePage()
  page.render()
  assert.equal(page.warning.hidden, true)
  page.storage.failing = true
  page.type('recordar')
  assert.equal(page.warning.hidden, false)
  assert.equal(page.warning.textContent, 'Nota sin guardar')
  page.render()
  assert.equal(page.warning.hidden, false)
  page.render(false)
  assert.equal(page.warning.hidden, true)
  page.render()
  assert.equal(page.warning.hidden, false)
  page.warning.onclick()
  assert.deepEqual([page.menu.open, page.note.open, page.placed()], [true, true, 1])
  assert.equal(FakeNode.active, page.input)
  page.storage.failing = false
  page.type('recordar esto')
  assert.equal(page.warning.hidden, true)
})

test('notes the browser cannot read are named as unavailable, not as unsaved', () => {
  const page = notePage()
  page.storage.broken = true
  page.render()
  assert.equal(page.warning.hidden, false)
  assert.equal(page.warning.textContent, 'Nota no disponible')
  page.warning.onclick()
  assert.equal(FakeNode.active, page.node('note-retry'))
})

test('the Dagu details of a ticket are in the menu, and stay in the Seguimiento timeline', () => {
  const edit = sample => { sample.flows[0].dagu = {status:'waiting'} }
  const ticketView = stagePage('blocked', {edit})
  ticketView.ctx.daguRunDetails = () => 'Dagu · Esperando resultado'
  ticketView.sample.flows[0].updatedAt = 'again'
  ticketView.draw()
  ticketView.toggle().onclick()
  assert.equal(ticketView.node('menu-dagu').hidden, false)
  assert.equal(ticketView.node('menu-dagu').textContent, 'Dagu · Esperando resultado')
  assert.doesNotMatch(ticketView.visible(), /Dagu ·/)
  const tracking = stagePage('blocked', {edit, view:'progress'})
  tracking.ctx.daguRunDetails = () => 'Dagu · Esperando resultado'
  tracking.sample.flows[0].updatedAt = 'again'
  tracking.draw()
  assert.match(tracking.visible(), /Dagu · Esperando resultado/)
  assert.equal(tracking.node('menu-dagu').hidden, true)
  const without = stagePage('no-flow')
  assert.equal(without.node('menu-dagu').hidden, true)
})

test('the title adds the board item title only when the page already has the board report', () => {
  const items = []
  const ctx = {flows:[{task:'ETP-1', board:{itemId:'PVTI_1'}}], boardItems:() => items}
  runInNewContext(section('function boardItemTitle', 'function boardLink'), ctx)
  assert.equal(ctx.boardItemTitle('ETP-1'), '')
  items.push({id:'PVTI_2', title:'Otro'}, {id:'PVTI_1', title:'Filtro por fecha'})
  assert.equal(ctx.boardItemTitle('ETP-1'), 'Filtro por fecha')
  assert.equal(ctx.boardItemTitle('ETP-9'), '')
  // The generic text under the title is only for the page without a ticket.
  assert.doesNotMatch(html, /Conversaciones y actividad de la tarea/)
})

test('a conversation opened without a ticket brings its tokens and instructions within reach', () => {
  const globals = {selected:'', chosenSession:'', visibleThreads:[], renderNative:() => {},
    isFlowOwned:() => false, standaloneDenied:() => false, taskWorkflowError:null}
  const page = menuPage({extra:section('function showThread', 'function renderNative'), globals})
  page.menu.hidden = true
  // Only the conversation pane is rendered again here: the menu they moved to has to follow.
  page.ctx.chosenSession = 'de000001'; page.ctx.showThread()
  assert.equal(page.menu.hidden, false)
  page.ctx.chosenSession = ''; page.ctx.showThread()
  assert.equal(page.menu.hidden, true)
  // It follows the header's own condition: a lock to explain keeps it, whichever the lock.
  page.ctx.taskWorkflowError = 'No se pudo leer el flujo de tareas.'; page.ctx.showThread()
  assert.equal(page.menu.hidden, false)
  // With a ticket the header render decides, and the menu is left as it is.
  page.ctx.taskWorkflowError = null; page.ctx.selected = 'ETP-1'; page.menu.hidden = true
  page.ctx.chosenSession = 'de000001'; page.ctx.showThread()
  assert.equal(page.menu.hidden, true)
})

/** Seguimiento or Sesiones over the page's own last delivery renderer. */
function deliveryPage({ticketKey = 'ETP-123', entries = [{summary:'Filtro listo.', role:'developer'}], owned = true} = {}) {
  const globals = {
    selected:ticketKey, chosenSession:'', isFlowOwned:key => owned && !!key, standaloneDenied:() => false,
    taskWorkflowError:null, uuidName:/^[0-9a-f-]{36}$/, uuidCount:0, archived:[], archivedSignature:'[]', etendo:true,
    sharedTask:() => false, eligibleMerge:() => null, verifyMerge:new FakeNode('button'), taskFilter:{hidden:false},
    setArchived:() => {}, taskKey:key => key, taskHistory:entries.length ? {[ticketKey]:entries} : {}, taskRoles:{},
    taskStatus:() => 'dev', taskStatusLabels:{dev:'En desarrollo'}, flowDate:at => at,
    element:(tag, text, className) => Object.assign(new FakeNode(tag), text !== undefined && {text:String(text)}, className && {className}),
    messageBody:text => new FakeNode('div', text),
  }
  const views = {factoryConfigurationView:false, projectStatusView:false, boardView:false, humanActionView:false, flowsView:false, improvementView:false, optimizationView:false,
    costsView:false, catalogView:false, progressView:false}
  for (const name of Object.keys(views)) globals[name] = () => views[name]
  const page = menuPage({extra:section('function renderHandoff', 'function renderSessionControls') + headerSource(), globals})
  page.ctx.document.documentElement.dataset = {operator:'1'}
  page.node('task-handoff').append(new FakeNode('summary'), new FakeNode('div'))
  page.render = view => {
    views.progressView = view === 'progress'
    views.flowsView = view === 'flows'
    page.ctx.renderSessionControls(view === 'sessions', [])
  }
  return page
}

test('Seguimiento keeps the last delivery of the selected ticket in the menu, and nothing else', () => {
  const page = deliveryPage()
  page.render('progress')
  assert.equal(page.menu.hidden, false)
  assert.equal(page.node('task-handoff').hidden, false)
  assert.match(page.node('task-handoff').textContent, /Filtro listo\./)
  // What the header hid there before stays hidden.
  for (const id of ['flow-lock', 'info', 'archive-session', 'task-editor', 'session-controls'])
    assert.equal(page.node(id).hidden, true, id)
  page.open()
  page.render('progress')
  assert.equal(page.menu.open, true)
  // Sesiones brings the rest back.
  page.render('sessions')
  for (const id of ['flow-lock', 'info', 'session-controls']) assert.equal(page.node(id).hidden, false, id)
  // Other views have no menu, and neither has Seguimiento without a ticket or without anything delivered.
  page.render('flows')
  assert.equal(page.menu.hidden, true)
  for (const none of [deliveryPage({ticketKey:''}), deliveryPage({entries:[]})]) {
    none.render('progress')
    assert.equal(none.menu.hidden, true)
  }
})

test('an open menu is placed again after a render and when a section of it opens, without moving its scroll', async () => {
  const px = value => Number.parseFloat(value)
  const page = controlsPage()
  page.render()
  page.open()
  assert.equal(px(page.panel.style.top), 116)
  page.panel.scrollTop = 40
  const held = page.node('inside')
  held.focus()
  // The header changed under it: the button is lower after this render.
  page.summary.getBoundingClientRect = () => ({top:120, bottom:152, right:1570})
  page.render()
  await null
  assert.equal(px(page.panel.style.top), 156)
  assert.equal(page.panel.scrollTop, 40)
  assert.equal(FakeNode.active, held)
  // A phone, low on the screen: a section that opens makes the panel need the room above.
  const low = menuPage({width:390, height:844, button:{top:600, bottom:644, right:374}, content:100})
  low.open()
  assert.equal(px(low.panel.style.top), 648)
  low.panel.scrollHeight = 500
  low.panel.scrollTop = 25
  low.panel.emit('toggle')
  assert.equal(px(low.panel.style.top), 94)
  assert.equal(low.panel.scrollTop, 25)
  // A section is not the menu: the placement has to listen on the way down, toggle does not bubble.
  assert.match(menuSource(), /addEventListener\('toggle',placeTicketMenu,true\)/)
})

test('a section that appears above an open one does not take its place', () => {
  const page = menuPage({globals:{
    limits:[], selected:'DEMO-1', number:{format:String}, clock:{format:() => '10:00'}, tokens:String, scopeSum:() => '1',
    columns:[['input','Entrada']], element:(tag, text) => new FakeNode(tag, text), table:() => new FakeNode('table'),
  }, extra:section('function buildUsage', 'let instructionsSignature')})
  const box = new FakeNode('div')
  box.querySelectorAll = selector => box.all().filter(node => selector.split(',').includes(node.tag))
  const current = {provider:'Codex', total:10, input:1}
  const draw = () => page.ctx.rebuildMenuBox(box, () => page.ctx.buildUsage(box, current, [current]))
  draw()
  const [tokens] = box.querySelectorAll('details')
  tokens.open = true
  tokens.children[0].focus()
  page.ctx.limits.push({bucket:'codex', time:0, windows:[]})
  draw()
  const [quota, again] = box.querySelectorAll('details')
  assert.match(quota.textContent, /Cuota Codex/)
  assert.ok(!quota.open)
  assert.equal(again.open, true)
  assert.equal(FakeNode.active, again.children[0])
})

test('the hint about tokens and instructions goes by whether a conversation is shown, not by what is listed', () => {
  const page = menuPage({globals:{instructions:{}, files:{roles:{}}, buildInstructions:() => {}},
    extra:section('let instructionsSignature', 'function buildInstructions')})
  const box = page.node('instructions')
  box.querySelectorAll = () => []
  const hint = page.node('info-hint')
  page.ctx.renderInstructions(undefined)
  assert.equal(hint.hidden, false)
  page.ctx.renderInstructions({id:'de000001'})
  assert.equal(hint.hidden, true)
  // Also on a render that has nothing new to draw.
  hint.hidden = false
  page.ctx.renderInstructions({id:'de000001'})
  assert.equal(hint.hidden, true)
  // The account quota is listed without any conversation: it must not take the hint away.
  assert.doesNotMatch(html, /#info:has\(details\) ~/)
  assert.match(html, /#info\[hidden\] ~ #info-hint \{ display:none; \}/)
})

test('two archive buttons in the menu say which one takes the ticket out of the queue', () => {
  const both = controlsPage({ticketKey:'DEMO-1'}), queued = new FakeNode('button', 'Archivar')
  both.node('task-queue-archive').append(queued)
  both.render()
  assert.equal(queued.textContent, 'Archivar de la cola')
  assert.equal(both.node('archive-session').textContent, 'Archivar')
  // Already restorable as a session, the queue one still says where it archives from.
  both.ctx.archived.push({session:'DEMO-1'})
  both.render()
  assert.equal(both.node('archive-session').textContent, 'Restaurar')
  assert.equal(queued.textContent, 'Archivar de la cola')
  // An Etendo ticket has only the queue one.
  const single = controlsPage(), alone = new FakeNode('button', 'Archivar')
  single.node('task-queue-archive').append(alone)
  single.render()
  assert.equal(single.node('archive-session').hidden, true)
  assert.equal(alone.textContent, 'Archivar')
})

test('worktree panel actions ask for a new read, and a read that fails keeps their result', async () => {
  const session = 'abcdef12-abcd-4321-abcd-123456789000'
  const actions = [
    ['Crear worktree', {status:'created', cwd:'/w/ETP-123'}, /Worktree creado: \/w\/ETP-123/],
    ['Liberar', {status:'released'}, /Bloqueo liberado\./],
    ['Trasladar al worktree', {status:'done', newSession:{sessionId:session, cwd:'/w/ETP-123'}}, /Traslado completo/],
  ]
  for (const fails of [false, true]) for (const [label, result, said] of actions) {
    const page = fixture()
    Object.assign(page.ctx, {worktreeReady:[], confirm:() => true, Option:class {},
      taskLocks:[{ticket, state:'stale', cause:'pid_not_found', pid:7, kind:'session'}],
      placements:{[session]:{ticket, state:'outside', path:'/elsewhere'}},
      fetch:async () => ({ok:true, json:async () => result})})
    if (fails) page.ctx.reload = async () => { page.calls.reloads++; throw Error('offline') }
    page.ctx.renderTicketPlacement()
    const panel = page.node('ticket-worktree')
    await panel.all().find(node => node.tag === 'button' && node.textContent === label).onclick()
    assert.equal(page.calls.reloads, 1, label)
    assert.match(panel.textContent, said, label)
    assert.doesNotMatch(panel.textContent, /offline|refresh/, label)
  }
})

test('the timeline button says what it does next', () => {
  const page = stagePage('blocked')
  page.toggle().onclick()
  assert.equal(page.toggle().textContent, 'Ocultar cronología')
  assert.equal(page.toggle()['aria-expanded'], 'true')
  page.toggle().onclick()
  assert.equal(page.toggle().textContent, 'Ver cronología')
  assert.equal(page.toggle()['aria-expanded'], 'false')
})
