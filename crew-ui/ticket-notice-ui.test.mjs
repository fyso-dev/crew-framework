import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'
import {runInNewContext} from 'node:vm'

import {samples} from './ticket-samples.mjs'
import {flowReason, flowStates, retryAction, retryBlocker, ticketNotice, ticketStatus} from './ticket-status.mjs'

const html = await readFile(new URL('./index.html', import.meta.url), 'utf8')
const section = (start, end) => {
  const from = html.indexOf(start), to = html.indexOf(end)
  assert.ok(from >= 0 && to > from, start + ' … ' + end)
  return html.slice(from, to)
}
const source = [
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
  get offsetWidth() { return 100 }
  get offsetLeft() { return (this.parent?.children.indexOf(this) ?? 0) * 100 }
  get lastElementChild() { return this.children.at(-1) }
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
  const nodes = new Map(['ticket-notice', 'ticket-state', 'ticket-worktree', 'task-gantt', 'task-review-result', 'other-view']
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
    taskLocks:[], reviewQueue:[], placements:{}, etendo:true, worktreeReady:[ticket],
    flowOpen:new Map(), runSignature:'built', flowReveal:'',
    flowsView:() => view === 'flows', progressView:() => view === 'progress',
    renderProjectFlows:() => calls.projects++,
    sessionRequest:async (path, body) => { calls.requests.push([path, body]) },
    reload:async () => { calls.reloads++ },
    threadBack:{focus:() => {}}, threadPane:{scrollIntoView:() => {}},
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
  assert.match(page.text(), /El agente se detuvo\. Leé su último mensaje\./)
  assert.deepEqual(page.labels(), ['Relanzar paso 5', 'Ver conversación', 'Ver flujo'])
  assert.deepEqual(page.buttons().map(button => button.className), ['pill soft', 'pill line', 'pill line'])
  assert.deepEqual(page.notice.all().filter(node => node.role === 'status').map(node => node.className), ['notice-title', 'notice-feedback'])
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
  assert.doesNotMatch(html, /'Estado incierto', 'placement-flag'|Flujo bloqueado\. Revisá/)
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
  page.ctx.threadBack = {focus:() => { moved++ }}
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

test('the line does not move for a person who scrolled it or has focus in it', () => {
  const scrolled = narrowLine()
  scrolled.line().scrollLeft = 10
  assert.equal(scrolled.at(4), 10)
  assert.equal(scrolled.at(3), 10)
  const focused = narrowLine()
  focused.steps()[0].focus()
  assert.equal(focused.at(2), 350)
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
