// How the agent conversation presents its messages.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {runInNewContext} from 'node:vm'

import {excerpt, isAutopilot, isSupervisor, presentMessages} from './conversations.mjs'
import {parseMarkdown} from './markdown.mjs'
import {dashboardSource} from './dashboard-source.mjs'
import {factoryCard, factoryCheckOutput} from './factory-card.mjs'

const msg = (agent, text = 'x') => ({type:'message', agent, text}), tools = {type:'tool-batch', calls:[]}
const flags = list => presentMessages(list).map(r => [!!r.assignment, !!r.continued])

test('marks the author only when it changes', () => {
  assert.deepEqual(flags([msg('qa'), tools, msg('qa'), msg('Usuario'), msg('qa')]),
    [[false,false],[false,false],[false,true],[false,false],[false,false]])
})

test('any record other than a tool batch brings the author back', () => {
  assert.deepEqual(flags([msg('qa'), {type:'activity', agent:'qa', text:'x'}, msg('qa')]),
    [[false,false],[false,false],[false,false]])
})

test('only a long opening request is an assignment', () => {
  assert.deepEqual(flags([msg('Usuario', 'x'.repeat(401))]), [[true,false]])
  assert.deepEqual(flags([msg('Usuario', 'a\n'.repeat(7))]), [[true,false]])
  assert.deepEqual(flags([msg('Usuario', 'corto')]), [[false,false]])
  assert.deepEqual(flags([msg('qa'), msg('Usuario', 'x'.repeat(401))]), [[false,false],[false,false]])
})

test('leaves the source records untouched', () => {
  const list = [msg('qa'), msg('qa')]; presentMessages(list)
  assert.equal('continued' in list[1], false)
})

const html = dashboardSource
const section = (start, end) => {
  const from = html.indexOf(start), to = html.indexOf(end, from)
  assert.ok(from >= 0 && to > from, start)
  return html.slice(from, to)
}

class FakeNode {
  children = []
  dataset = {}
  constructor(tag, text = '') { this.tag = tag; this.text = text }
  get textContent() { return this.text + this.children.map(child => child.textContent).join('') }
  set textContent(value) { this.text = value; this.children = [] }
  append(...items) { this.children.push(...items.map(item => item instanceof FakeNode ? item : new FakeNode('#text', String(item)))) }
  replaceChildren(...items) { this.children = []; this.text = ''; this.append(...items) }
  setAttribute(name, value) { this[name] = value }
  all() { return [this, ...this.children.flatMap(child => child.all())] }
  find(tag) { return this.all().find(node => node.tag === tag) }
  named(className) { return this.all().find(node => node.className?.split(' ').includes(className)) }
}

function page() {
  const context = {
    document:{createElement:tag => new FakeNode(tag), createTextNode:text => new FakeNode('#text', text)},
    element:(tag, text, className) => Object.assign(new FakeNode(tag, text), className && {className}),
    excerpt, isAutopilot, isSupervisor, parseMarkdown,
    formatTime:() => '10:00', roleLabel:name => name, sharedTask:() => false, selected:'DEMO-1',
    mascot:() => new FakeNode('svg'), threadBack:{}, renderTool:() => {}, renderLogEvidence:() => {},
  }
  runInNewContext([
    section('function recordKey(', 'function renderTaskPullRequests'),
    section('// Plain one-line text for list rows', 'let feedScroll'),
    section('function buildMarkdown(', 'const statusLabels'),
    section('function messageBody(', 'threadBack.onclick'),
  ].join('\n'), context)
  return context.renderEvent
}

const request = {type:'message', agent:'Usuario', session:'DEMO-1', sessionId:'s1', time:'2026-01-01T10:00:00Z',
  text:'## Encargo\n\n' + 'Agregá el filtro por fecha a la lista de pedidos. '.repeat(12) + '\n\nÚltimo criterio.'}

test('the assignment starts collapsed, expands on request and stays expanded', () => {
  const renderEvent = page()
  const [record] = presentMessages([request])
  const node = renderEvent(record)
  const toggle = node.find('button')
  const body = () => node.named('bubble').children[1]
  assert.equal(toggle.textContent, 'Ver encargo completo')
  assert.equal(toggle['aria-expanded'], 'false')
  assert.equal(toggle.type, 'button')
  assert.match(toggle.className, /\bpill sm ghost\b/)
  assert.ok(body().textContent.length <= 321)
  assert.match(body().textContent, /^Encargo Agregá .*…$/)

  toggle.onclick()
  assert.equal(toggle.textContent, 'Ver menos')
  assert.equal(toggle['aria-expanded'], 'true')
  assert.match(body().textContent, /Último criterio\./)
  assert.ok(body().find('h4') || body().find('h2') || body().find('h3'))

  const again = renderEvent(presentMessages([request])[0])
  assert.equal(again.find('button').textContent, 'Ver menos')
  assert.equal(again.find('button')['aria-expanded'], 'true')
  assert.match(again.textContent, /Último criterio\./)

  toggle.onclick()
  assert.equal(toggle.textContent, 'Ver encargo completo')
  assert.doesNotMatch(body().textContent, /Último criterio\./)
  assert.equal(renderEvent(record).find('button')['aria-expanded'], 'false')
})

test('a continued message keeps its time and drops the author', () => {
  const renderEvent = page()
  const [first, second] = presentMessages([{...request, agent:'qa', text:'Primero'}, {...request, agent:'qa', text:'Segundo'}])
  assert.equal(renderEvent(first).find('svg').tag, 'svg')
  assert.equal(renderEvent(first).find('strong').textContent, 'qa')
  const node = renderEvent(second)
  assert.match(node.className, /\bcontinued\b/)
  assert.equal(node.find('svg'), undefined)
  assert.equal(node.find('strong'), undefined)
  assert.equal(node.find('small').textContent, '10:00')
  assert.match(node.textContent, /Segundo/)
  assert.equal(node.find('button'), undefined)
})

const collapsed = text => {
  const node = page()(presentMessages([{...request, text}])[0])
  return {button:node.find('button'), body:node.named('bubble').children[1]}
}

test('a request that is only a code block keeps its content in the summary', () => {
  const {button, body} = collapsed('```\n' + 'const pedido = 1\n'.repeat(40) + '```')
  assert.equal(button.textContent, 'Ver encargo completo')
  assert.match(body.textContent, /const pedido = 1 .*…$/)
})

test('a dropped code block is announced in the summary', () => {
  const {button, body} = collapsed('Arreglá esto:\n```\n' + 'const pedido = 1\n'.repeat(40) + '```')
  assert.equal(button.textContent, 'Ver encargo completo')
  assert.equal(body.textContent, 'Arreglá esto:…')
})

test('trailing blank lines do not make an assignment', () => {
  assert.deepEqual(flags([msg('Usuario', 'corto' + '\n'.repeat(400))]), [[false,false]])
})

test('a request whose summary would lose no words is shown whole', () => {
  for (const text of ['a\n'.repeat(7), '```\n' + 'a\n'.repeat(7) + '```']) {
    const {button, body} = collapsed(text)
    assert.equal(button, undefined)
    assert.match(body.textContent, /a\na\na/)
  }
})

// Runs renderNative over a fake page and returns the records it hands to sync.
function drawn(chosenSession, threads, supervisorMessages, factoryRecord = null) {
  let records
  const context = {
    URLSearchParams, chosenSession, supervisorMessages, presentMessages, followThread:false, visibleThreads:[], renderedSession:'',
    nativeMascotName:undefined, feedScroll:0, feedWasPinned:true, feedHeight:0, listKept:false, selected:'DEMO-1', etendo:false, hasLoaded:true,
    usage:{}, placements:{}, cache:{native:new Map()}, live:{checked:false}, activity:{checked:false},
    document:{querySelector:() => Object.assign(new FakeNode('div'), {classList:{toggle() {}}, dataset:{}})},
    element:(tag, text, className) => Object.assign(new FakeNode(tag, text), className && {className}),
    threadPane:{}, openSupervisor:{}, switchSupervisor:{}, threadBack:{}, feed:{}, nativeFeed:{}, nativeTimeline:{},
    sync:(container, events) => { records = events },
    selectedFactoryRecord:() => factoryRecord,
    taskKey:session => session, formatTime:() => '10:00', roleLabel:name => name, mascot:() => new FakeNode('svg'),
    followListPlace() {}, operatorSelectionChanged() {}, rememberThread() {}, renderThreadList() {}, renderUsage() {}, renderInstructions() {},
    renderQuestions() {}, refreshQuestions() {}, updateNativeJump() {}, scrollToEnd() {}, renderNativeRecord() {},
    activityStamp:() => '', stageOf:() => '', recordKey:event => event.time, executionState:() => ['', ''], statusLabel() {},
  }
  runInNewContext([
    section('function bundleTools(', 'const toolBatches'),
    section('function renderNative(threads', '// Floating jump'),
    'renderNative(' + JSON.stringify(threads) + ')',
  ].join('\n'), context)
  return JSON.parse(JSON.stringify(records))
}

test('a Factory record uses the focused conversation viewer with only its own evidence', () => {
  const records = drawn('factory:review', [], [{type:'message',text:'Other conversation'}], {
    agent:'Revisor',label:'Revisión',attempt:2,lines:['**Cambios solicitados**'],technical:['Control aprobado'],
  })
  assert.deepEqual(records, [
    {type:'factory-evidence',key:'text',text:'**Cambios solicitados**'},
    {type:'factory-evidence',key:'technical',technical:['Control aprobado']},
  ])
})

test('the agent thread presents its messages', () => {
  const event = {type:'message', agent:'qa', session:'DEMO-1', sessionId:'s1', time:request.time, text:'x'}
  const records = drawn('s1', [{session:'DEMO-1', sessionId:'s1', agent:'qa', events:[event, event]}], [])
  assert.deepEqual(records.map(record => !!record.continued), [false, true])
})

test('the supervisor chat keeps author and time on every message', () => {
  const message = {...request, agent:'supervisor'}
  const records = drawn('supervisor', [], [message, message])
  assert.deepEqual(records, [message, message])
  const renderEvent = page()
  for (const record of records) {
    const node = renderEvent(record)
    assert.equal(node.find('strong').textContent, 'supervisor')
    assert.equal(node.find('small').textContent, '10:00')
    assert.equal(node.find('button'), undefined)
  }
})

test('a failed Factory check shows the failing test and the end of its output as text', () => {
  const context = {
    element:(tag,text,className) => Object.assign(new FakeNode(tag,text), className && {className}),
    gearMascot:() => new FakeNode('svg'),formatTime:() => '10:00',factoryCheckOutput,
  }
  runInNewContext(section('function renderFactoryCheck(', 'function renderLogEvidence('),context)
  const card = context.renderFactoryCheck({status:'failed',name:'npm test',command:'npm test',exitCode:1,
    failures:['not ok 1 - keeps <b>the total</b>'],outputTail:'expected 2'})
  assert.match(card.textContent,/Tests que fallaronnot ok 1 - keeps <b>the total<\/b>/)
  assert.equal(card.find('b'),undefined)
  const tail = card.named('check-tail')
  assert.deepEqual([tail.open,tail.find('summary').textContent,tail.find('pre').textContent],[false,'Final de la salida','expected 2'])
  const request = factoryCard({factory:{id:'flow-1',status:'paused',reason:'Check 1 failed',usage:[],decisions:[],
    checkFailure:{failures:['✖ <img> renders']}}},{element:context.element})
  assert.match(request.textContent,/Check 1 failedTests que fallaron✖ <img> renders/)
  assert.equal(request.find('img'),undefined)
})

test('a live Factory check explains who runs it and keeps the configured command folded', () => {
  const context = {
    element:(tag,text) => new FakeNode(tag,text),
    gearMascot:() => new FakeNode('svg'),formatTime:() => '10:00',
  }
  runInNewContext(section('function renderFactoryCheck(', 'function renderLogEvidence('),context)
  const record = {status:'running',name:'npm run test:all',command:'node -e configured-wrapper',time:'2026-01-01T10:00:00Z'}
  const card = context.renderFactoryCheck(record)
  assert.equal(card.dataset.status,'running')
  assert.match(card.find('header').textContent,/En ejecución.*npm run test:all/)
  assert.match(card.find('small').textContent,/Ejecuta Crew Factory.*Configurado por el proyecto en \.crew\/factory\.json/)
  const details = card.find('details')
  assert.equal(details.open,false)
  assert.equal(details.find('pre').textContent,record.command)
})
