// The design panel, the plan dialog and "Nueva tarea". The page code between the design markers runs against a small
// DOM built from the ids of the page and an injected fetch, so no request leaves this file.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {runInNewContext} from 'node:vm'

import {parseMarkdown} from './markdown.mjs'
import {diagramLimits} from './plan-diagrams.mjs'
import {startPreview} from './preview.mjs'
import {designSamples} from './ticket-samples.mjs'
import {flowStates, flowTones, groupTickets, ticketNotice, ticketStatus} from './ticket-status.mjs'
import {dashboardSource} from './dashboard-source.mjs'

const html = dashboardSource
const section = (start, end) => {
  const from = html.indexOf(start), to = html.indexOf(end, from)
  assert.ok(from >= 0 && to > from, start + ' … ' + end)
  return html.slice(from, to)
}
const source = [section('function buildMarkdown', 'const statusLabels'), section('// design-panel:start', '// design-panel:end'),
  section('// stage-plan:start', '// stage-plan:end')].join('\n')

/** The parts of an element the design code uses. */
class Node {
  children = []
  dataset = {}
  listeners = {}
  attributes = {}
  hidden = false
  disabled = false
  readOnly = false
  open = false
  value = ''
  className = ''
  constructor(doc, tag, text = '') { this.doc = doc; this.tag = tag; this.text = text }
  get textContent() { return this.text + this.children.map(child => child.textContent).join('') }
  set textContent(value) { this.children = []; this.text = String(value) }
  set innerHTML(value) { throw Error('innerHTML is never used with design text') }
  append(...items) {
    for (const item of items) {
      const node = item instanceof Node ? item : new Node(this.doc, '#text', String(item))
      node.parent = this
      this.children.push(node)
    }
  }
  replaceChildren(...items) { this.children = []; this.text = ''; this.append(...items) }
  remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null }
  cloneNode() {
    const copy = Object.assign(new Node(this.doc, this.tag, this.text), this, {parent:null, children:[], listeners:{}})
    copy.append(...this.children.map(child => child.cloneNode()))
    return copy
  }
  querySelectorAll(tag) { return this.all().slice(1).filter(item => item.tag === tag) }
  decode() { return Promise.resolve() }
  setAttribute(name, value) { this.attributes[name] = String(value) }
  removeAttribute(name) { delete this.attributes[name] }
  getAttribute(name) { return this.attributes[name] ?? null }
  addEventListener(type, handler) { (this.listeners[type] ??= []).push(handler) }
  emit(type, event = {}) {
    let prevented = false
    const full = {type, target:this, isTrusted:true, preventDefault:() => { prevented = true }, stopPropagation() {}, ...event}
    for (const handler of this.listeners[type] ?? []) handler(full)
    return !prevented
  }
  click() {
    if (this.disabled) return
    this.emit('click')
    if (this.tag === 'button' && this.type === 'submit') for (let node = this.parent; node; node = node.parent)
      if (node.tag === 'form') return node.emit('submit')
  }
  focus() { this.doc.activeElement = this }
  get lastElementChild() { return this.children.at(-1) ?? null }
  // Where an element starts inside its list: a test that scrolls says so.
  get offsetTop() { return this.doc.tops?.(this) ?? 0 }
  contains(node) { return node === this || this.children.some(child => child.contains(node)) }
  showModal() { this.open = true }
  close(value) { if (!this.open) return; this.open = false; this.returnValue = value; this.emit('close') }
  all() { return [this, ...this.children.flatMap(child => child.all())] }
  shown() { return this.hidden || (this.tag === 'dialog' && !this.open) ? [] : [this, ...this.children.flatMap(child => child.shown())] }
}

const roots = ['stage-plan', 'design-history-plan', 'design-history-status', 'design-panel', 'design-plan', 'design-confirm', 'new-task', 'new-task-button', 'new-task-pending', 'heading',
  'design-said', 'design-operator-note', 'design-leftover', 'design-back', 'narrative-heading', 'thread-back', 'native-heading']

/** The elements of the page under `id`, built from its own markup so a missing id or label fails here. */
function markup(doc, byId, id) {
  const open = new RegExp('<([a-z0-9]+)\\b[^>]*\\bid="' + id + '"[^>]*>').exec(html)
  assert.ok(open, 'the page has no #' + id)
  const stack = [], tags = /<(\/?)([a-z0-9]+)\b([^>]*?)(\/?)>|([^<]+)/g
  tags.lastIndex = open.index
  let root
  for (let match; (match = tags.exec(html));) {
    const [, closing, tag, attributes, self, text] = match
    if (text !== undefined) { if (text.trim()) stack.at(-1).append(new Node(doc, '#text', text.trim())); continue }
    if (closing) { stack.pop(); if (!stack.length) break; continue }
    const node = new Node(doc, tag)
    for (const [, name, value] of attributes.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) {
      if (name === 'hidden') node.hidden = true
      else if (name === 'class') node.className = value
      else if (name === 'id') byId.set(node.id = value, node)
      else if (name === 'type') node.type = value
      else node.attributes[name] = value ?? ''
    }
    if (tag === 'button') node.type ??= 'submit'
    stack.at(-1)?.append(node)
    root ??= node
    if (!self && !['input', 'br', 'hr'].includes(tag)) stack.push(node)
    else if (!stack.length) break
  }
  return root
}

const task = 'ETP-7001'
const steps = [{status:'design', agent:'designer', interactive:true}, {status:'dev', agent:'developer'}]
const run = extra => ({task, flow:'planned', status:'waiting-human', step:1, steps, attemptId:'attempt-1', reason:'',
  humanWait:{attemptId:'attempt-1', round:1, planReady:false}, timeline:[], ...extra})
const planText = '---\ntitle: Limit per company\ntype: Story\n---\n## Goal\n\n**A limit** <img src=x onerror=alert(1)> [bad](javascript:alert(1))\n'
const view = extra => ({attemptId:'attempt-1', round:1, message:'How many?', planReady:false, plan:null, changes:[],
  missing:[], approved:false,
  conversation:[{round:1, by:'agent', text:'How many **attempts**? <script>alert(1)</script>', at:'2026-12-22T10:00:00Z'}], ...extra})
const ready = extra => view({planReady:true, plan:{text:planText, sha256:'a'.repeat(64)}, issueDigest:'b'.repeat(64),
  issue:{key:task, url:'https://jira.example.test/browse/'+task}, ...extra})

const settle = () => new Promise(resolve => setImmediate(resolve))

function page({flow = run(), design = view(), templates = {planned:steps}, off = false, small = false,
  renderers = {mermaid:async source => source}} = {}) {
  const doc = {activeElement:null, title:'Crew · Demo'}
  const byId = new Map()
  for (const id of roots) markup(doc, byId, id)
  doc.querySelector = selector => {
    const node = byId.get(selector.slice(1))
    assert.ok(node, 'unknown selector ' + selector)
    return node
  }
  doc.createElement = tag => new Node(doc, tag)
  doc.createTextNode = text => new Node(doc, '#text', String(text))
  const calls = [], server = {design, reply:null}, leaving = [], resizes = [], copied = []
  const downloads = [], printed = [], drawn = []
  let afterPrint = []
  doc.body = new Node(doc, 'body')
  let uuid = 0
  const ctx = {
    document:doc, location:{hash:'#ticket=' + task},
    window:{confirm:() => assert.fail('window.confirm'),
      addEventListener:(type, handler) => { (type === 'beforeunload' ? leaving : type === 'afterprint' ? afterPrint : []).push(handler) },
      // What the browser would print: the page at the moment of the call.
      print:() => printed.push({title:doc.title, sheet:doc.body.children.at(-1)})},
    zoomedQuery:query => query, downloadFile:(content, type, name) => downloads.push({content, type, name}),
    diagramRenderers:renderers, diagramLimits,
    drawDiagram:async (render, source) => { drawn.push(source); return {src:'data:image/svg+xml,' + await render(source), title:''} },
    JSON, Map, Set, Date, TextEncoder, Promise, URLSearchParams,
    crypto:{randomUUID:() => 'form-' + String(++uuid).padStart(4, '0') + '-abcd'},
    fetch:async (path, options = {}) => {
      const body = options.body && JSON.parse(options.body)
      calls.push({path, method:options.method ?? 'GET', headers:options.headers, body})
      const answer = server.reply?.(path, body)
      if (answer) return answer
      return Response.json(options.method === 'POST' ? {task, status:'queued'} : server.design)
    },
    element:(tag, text, css) => Object.assign(new Node(doc, tag), text === undefined ? {} : {text:String(text)}, css ? {className:css} : {}),
    parseMarkdown, flowStates, flowTones, flowDate:() => '22/12/26', flowReason:reason => reason,
    relativeStamp:() => '10:00', mascot:agent => new Node(doc, 'svg', ''), taskKey:session => session,
    matchMedia:query => ({matches:small && query.includes('max-width:850px')}),
    ResizeObserver:class { constructor(changed) { resizes.push(changed) } observe() {} },
    navigator:{clipboard:{writeText:async text => { copied.push(text) }}},
    flows:flow ? [flow] : [], flowTemplates:templates, selected:task, designOff:off,
    reload:async () => { calls.push({path:'reload'}) }, setDrawer:() => {},
  }
  runInNewContext(source + '\nthis.api = {renderDesignPanel, renderStagePlan, renderNewTask, planFileName}', ctx)
  const node = id => doc.querySelector('#' + id)
  const api = {
    ctx, calls, server, node, doc, copied, downloads, printed, drawn,
    fileName:key => ctx.api.planFileName(key),
    /** The buttons of the registry, by their label. */
    exporter:label => node('design-plan-export').children.find(button => button.textContent === label),
    /** The browser says that printing ended. */
    donePrinting() { const handlers = afterPrint; afterPrint = []; for (const handler of handlers) handler() },
    /** The browser says that the list changed its size. */
    resize() { for (const changed of resizes) changed() },
    // Whether the browser would ask before reloading or closing the page.
    warns() {
      let prevented = false
      const event = {preventDefault:() => { prevented = true }}
      for (const handler of leaving) handler(event)
      return prevented && event.returnValue === true
    },
    render:async () => { ctx.api.renderDesignPanel(true); await settle(); await settle() },
    text:id => node(id).shown().map(item => item.text).join('\n'),
    posts:() => calls.filter(call => call.method === 'POST'),
    reads:() => calls.filter(call => call.method === 'GET'),
    type(id, value) { node(id).value = value; node(id).emit('input') },
    async click(id) { node(id).click(); await settle(); await settle(); await settle() },
    async submit(id) { node(id).emit('submit'); await settle(); await settle(); await settle() },
  }
  return api
}

test('the waiting ticket is listed under Requieren atención with "Espera tu respuesta"', () => {
  assert.equal(flowStates['waiting-human'], 'Espera tu respuesta')
  const status = ticketStatus({flow:run()})
  assert.deepEqual([status.label, status.attention, status.tone], ['Espera tu respuesta', true, 'warn'])
  assert.deepEqual(groupTickets(['A', task], ['A', task], key => key === task ? status : {}, 'A').attention, [task])
  // The panel says what is asked; the notice does not repeat it.
  assert.equal(ticketNotice({flow:run()}), null)
  assert.match(html, /\['approval','paused','waiting-ci','blocked','waiting-human'\]/)
  assert.match(html, /Requieren atención/)
})

test('the panel shows conversation, answer box and plan', async () => {
  const p = page({design:ready({conversation:[
    {round:1, by:'agent', text:'How many **attempts**?', at:'2026-12-22T10:00:00Z'},
    {round:1, by:'owner', text:'**Five**', at:'2026-12-22T10:01:00Z'}]})})
  await p.render()
  assert.deepEqual(p.reads().map(call => call.path), ['flow-design?task=' + task])
  assert.equal(p.reads()[0].headers['X-Crew-Request'], 'approval')
  assert.equal(p.node('design-panel').hidden, false)
  const shown = p.text('design-panel')
  for (const text of ['Diseño', 'attempts', '**Five**', 'Enviar', 'Ver plan', 'Aprobar plan', 'Plan listo para revisar'])
    assert.ok(shown.includes(text), text)
  // The header of the ticket and the stage strip say the state: the chat does not say it again.
  assert.doesNotMatch(shown, /Espera tu respuesta/)
  assert.ok(p.node('design-conversation').all().some(item => item.tag === 'strong' && item.textContent === 'attempts'))
  assert.equal(p.node('design-text').hidden, false)
  // The wait still names the round of the answer: it was recorded and never sent.
  assert.ok(shown.includes('No enviada'))
  // A feed refresh does not read the tracker again.
  await p.render()
  await p.render()
  assert.equal(p.reads().length, 1)
  await p.click('design-refresh')
  assert.equal(p.reads().length, 2)
  p.ctx.flows = [run({status:'queued', humanWait:undefined, attemptId:'attempt-2'})]
  await p.render()
  assert.equal(p.reads().length, 3)
  assert.equal(p.node('design-send').disabled, true)
})

test('the panel is hidden for a ticket with no design stage', async () => {
  const p = page({flow:run({status:'running', step:2, humanWait:undefined})})
  await p.render()
  assert.equal(p.node('design-panel').hidden, true)
  assert.equal(p.calls.length, 0)
})

test('Aprobar plan is disabled without a ready plan and names missing fields', async () => {
  const p = page()
  await p.render()
  assert.equal(p.node('design-plan-row').hidden, true)
  p.server.design = ready({missing:['type', 'parent', 'labels:Celula*']})
  await p.click('design-refresh')
  assert.equal(p.node('design-plan-row').hidden, false)
  assert.equal(p.node('design-approve').disabled, true)
  assert.match(p.text('design-panel'), /Faltan campos obligatorios en el plan: type, parent, labels:Celula\*/)
  for (const extra of [{planReady:false}, {issueDigest:undefined}, {issueError:'Jira no respondió.'}, {planError:'El título es largo.'}]) {
    p.server.design = ready(extra)
    await p.click('design-refresh')
    assert.equal(p.node('design-approve').disabled, true, JSON.stringify(extra))
  }
  assert.match(p.text('design-panel'), /El título es largo/)
  p.server.design = ready()
  await p.click('design-refresh')
  assert.equal(p.node('design-approve').disabled, false)
})

test('approval sends the hash of the text on screen', async () => {
  const p = page({design:ready()})
  await p.render()
  await p.click('design-approve')
  // Opening shows the plan; nothing is sent before the person confirms it there.
  assert.equal(p.node('design-plan').open, true)
  assert.equal(p.posts().length, 0)
  assert.match(p.text('design-plan'), /title: Limit per company/)
  p.node('design-plan-approve').emit('click', {isTrusted:false})
  await settle()
  assert.equal(p.posts().length, 0)
  // The agent wrote again. The page hears of it, and does not swap the text under the person.
  p.server.design = ready({plan:{text:planText + 'More.\n', sha256:'c'.repeat(64)}})
  p.ctx.flows = [run({humanWait:{attemptId:'attempt-1', round:2, planReady:true}})]
  await p.render()
  assert.doesNotMatch(p.text('design-plan'), /More\./)
  assert.equal(p.node('design-plan-approve').disabled, true)
  assert.equal(p.node('design-plan-newer').hidden, false)
  await p.click('design-plan-newer')
  assert.match(p.text('design-plan'), /More\./)
  p.server.reply = (path, body) => body && Response.json({error:'El plan cambió. Revisa la versión nueva antes de aprobarla.'}, {status:409})
  p.server.design = ready({plan:{text:planText + 'Last.\n', sha256:'d'.repeat(64)}})
  await p.click('design-plan-approve')
  assert.deepEqual(p.posts()[0].body, {task, attemptId:'attempt-1', action:'approve', sha256:'c'.repeat(64), issueDigest:'b'.repeat(64)})
  assert.equal(p.posts()[0].headers['X-Crew-Request'], 'approval')
  // Refused: the new version is shown with the reason, and it takes another click.
  assert.equal(p.node('design-plan').open, true)
  assert.match(p.text('design-plan'), /El plan cambió[^]*Last\./)
  assert.equal(p.posts().length, 1)
  p.server.reply = null
  await p.click('design-plan-approve')
  assert.equal(p.posts()[1].body.sha256, 'd'.repeat(64))
  assert.equal(p.node('design-plan').open, false)
})

test('a failed publication offers a retry, and a changed issue a new approval', async () => {
  const p = page({flow:run(), design:ready({approved:true, publishError:{message:'Jira no respondió.', canRetry:true}})})
  await p.render()
  assert.equal(p.node('design-publish').hidden, false)
  assert.equal(p.node('design-approve').hidden, true)
  assert.match(p.text('design-panel'), /Jira no respondió/)
  await p.click('design-publish')
  assert.deepEqual(p.posts()[0].body, {task, attemptId:'attempt-1', action:'publish'})
  p.server.design = ready({approved:true, publishError:{message:'El issue cambió. Vuelve a aprobar el plan.', canRetry:false}})
  await p.click('design-refresh')
  assert.equal(p.node('design-publish').hidden, true)
  assert.equal(p.node('design-approve').hidden, false)
  assert.equal(p.node('design-approve').disabled, false)
  // Approved and edited before it was published.
  p.server.design = ready({approved:false, publishError:{message:'El plan cambió.', canRetry:false}})
  await p.click('design-refresh')
  assert.equal(p.node('design-restore').hidden, false)
})

test('an edited plan can be restored, and a blocked design discarded', async () => {
  const p = page({flow:run({status:'blocked', reason:'The approved plan changed', canRestorePlan:true, step:2, humanWait:undefined}),
    design:ready({approved:false})})
  await p.render()
  assert.equal(p.node('design-restore').hidden, false)
  // Nothing waits for an approval here, and the ticket notice already says why the flow stopped.
  assert.equal(p.node('design-approve').hidden, true)
  assert.doesNotMatch(p.text('design-panel'), /approved plan changed|todavía no ofreció/)
  await p.click('design-restore')
  assert.deepEqual(p.posts()[0].body, {task, attemptId:'attempt-1', action:'restore'})
  const blocked = page({flow:run({status:'blocked', reason:'CREW_RESULT: BLOCKED', humanWait:undefined})})
  await blocked.render()
  assert.equal(blocked.node('design-discard').hidden, false)
  assert.equal(blocked.node('design-send').disabled, true)
})

test('a completed design plan reopens independently of the conversation in read-only mode', async () => {
  const p = page({flow:run({status:'completed', step:2, humanWait:undefined}), design:ready({approved:true})})
  await p.render()
  assert.equal(p.node('design-panel').hidden, true)
  assert.equal(p.node('design-history-plan').hidden, false)
  await p.click('design-history-plan')
  assert.equal(p.node('design-plan').open, true)
  assert.equal(p.node('design-plan-approve').hidden, true)
  assert.equal(p.node('design-plan-approve').disabled, true)
  await p.render()
  assert.equal(p.node('design-plan').open, true)
  await p.click('design-plan-approve')
  assert.deepEqual(p.posts(), [])
})

test('field changes show current and new value', async () => {
  const p = page({design:ready({changes:[{field:'title', from:'We need a limit', to:'Limit per company'},
    {field:'labels', from:[], to:['CelulaPlataforma','SaaS']}, {field:'parent', from:null, to:'ETP-3504'}]})})
  await p.render()
  await p.click('design-open-plan')
  const rows = p.node('design-plan').all().filter(item => item.tag === 'tr').map(row => row.children.map(cell => cell.textContent))
  assert.deepEqual(rows, [['Campo','Actual','Nuevo'], ['Título','We need a limit','Limit per company'],
    ['Etiquetas','(vacío)','CelulaPlataforma, SaaS'], ['Padre','(vacío)','ETP-3504']])
  // Someone else moved the run on: nothing on screen can approve it any more.
  p.ctx.flows = [run({status:'queued', step:2, humanWait:undefined, attemptId:'attempt-2'})]
  await p.render()
  assert.equal(p.node('design-plan').open, false)
})

test('a draft answer survives a refresh of the feed', async () => {
  const p = page()
  await p.render()
  p.type('design-text', 'Five attempts')
  p.ctx.flows = [run({humanWait:{attemptId:'attempt-1', round:1, planReady:false, summary:'x'}})]
  await p.render()
  assert.equal(p.node('design-text').value, 'Five attempts')
  // Another ticket has its own box, and coming back finds the text.
  p.ctx.selected = 'ETP-2'
  await p.render()
  assert.equal(p.node('design-panel').hidden, true)
  p.ctx.selected = task
  await p.render()
  assert.equal(p.node('design-text').value, 'Five attempts')

  p.server.reply = (path, body) => body && Response.json({error:'La respuesta llegó tarde.'}, {status:409})
  await p.submit('design-answer')
  assert.equal(p.node('design-text').value, 'Five attempts')
  assert.match(p.text('design-panel'), /La respuesta llegó tarde/)
  p.server.reply = (path, body) => body && Response.json({task, status:'blocked', reason:'La respuesta no se envió.'})
  await p.submit('design-answer')
  assert.equal(p.node('design-text').value, 'Five attempts')
  p.server.reply = (path, body) => { if (body) throw TypeError('fetch failed') }
  await p.submit('design-answer')
  assert.equal(p.node('design-text').value, 'Five attempts')

  p.server.reply = null
  const before = p.posts().length
  p.node('design-answer').emit('submit')
  await p.submit('design-answer')
  assert.equal(p.posts().length, before + 1)
  assert.deepEqual(p.posts().at(-1).body, {task, attemptId:'attempt-1', action:'answer', text:'Five attempts'})
  assert.equal(p.node('design-text').value, '')
})

test('an empty or oversized answer is not sent, and Ctrl+Enter sends', async () => {
  const p = page()
  await p.render()
  for (const text of ['   ', 'á'.repeat(2001)]) {
    p.type('design-text', text)
    await p.submit('design-answer')
    assert.equal(p.node('design-text').value, text)
  }
  assert.equal(p.posts().length, 0)
  p.type('design-text', 'Five')
  p.node('design-text').emit('keydown', {key:'Enter', ctrlKey:true})
  await settle(); await settle()
  assert.equal(p.posts().length, 1)
})

test('Descartar asks for confirmation in the page, not with window.confirm', async () => {
  const p = page()
  await p.render()
  await p.click('design-discard')
  assert.equal(p.node('design-confirm').open, true)
  assert.equal(p.posts().length, 0)
  await p.click('design-confirm-cancel')
  assert.equal(p.node('design-confirm').open, false)
  assert.equal(p.posts().length, 0)
  await p.click('design-discard')
  await p.click('design-confirm-accept')
  assert.deepEqual(p.posts()[0].body, {task, attemptId:'attempt-1', action:'discard'})
  assert.doesNotMatch(section('// design-panel:start', '// design-panel:end'), /window\.confirm|\bconfirm\(/)
})

test('agent text and plan render through the existing Markdown sanitizer', async () => {
  const p = page({design:ready()})
  await p.render()
  await p.click('design-open-plan')
  const all = [...p.node('design-conversation').all(), ...p.node('design-plan').all()]
  assert.ok(!all.some(item => ['script','img'].includes(item.tag)))
  assert.ok(!all.some(item => item.tag === 'a' && item.href?.startsWith('javascript:')))
  assert.match(p.text('design-conversation'), /<script>alert\(1\)<\/script>/)
  assert.match(p.text('design-plan'), /<img src=x onerror=alert\(1\)>/)
  assert.doesNotMatch(section('// design-panel:start', '// design-panel:end'), /innerHTML|insertAdjacentHTML|outerHTML/)
})

const open = extra => ({requests:[], tracker:{provider:'jira', project:'ETP'}, ...extra})

test('Nueva tarea sends one request on a double click', async () => {
  const p = page()
  p.ctx.api.renderNewTask(undefined)
  assert.equal(p.node('new-task-button').hidden, false)
  await p.click('new-task-button')
  assert.equal(p.node('new-task').open, true)
  assert.equal(p.doc.activeElement, p.node('new-task-text'))
  p.type('new-task-text', 'Limit attempts')
  p.server.reply = (path, body) => body && Response.json({task, status:'queued', issue:{key:task}})
  p.node('new-task-form').emit('submit')
  await p.submit('new-task-form')
  assert.equal(p.posts().length, 1)
  assert.deepEqual(p.posts()[0].body, {requestId:'form-0001-abcd', requirement:'Limit attempts'})
  assert.equal(p.posts()[0].path, 'new-task')
  assert.equal(p.node('new-task').open, false)
  assert.equal(p.ctx.location.hash, 'ticket=' + task)
  await p.click('new-task-button')
  assert.equal(p.node('new-task-text').value, '')
})

test('a lost reply keeps the request id, and an unknown outcome offers no way to create again', async () => {
  const p = page()
  p.ctx.api.renderNewTask(undefined)
  await p.click('new-task-button')
  p.type('new-task-text', 'Limit attempts')
  p.server.reply = (path, body) => { if (body) throw TypeError('fetch failed') }
  await p.submit('new-task-form')
  p.node('new-task').close()
  await p.click('new-task-button')
  assert.equal(p.node('new-task-text').value, 'Limit attempts')
  const request = {requestId:'form-0001-abcd', step:'unknown', source:'page', title:'Limit attempts', at:'2026-12-22T10:00:00Z'}
  p.server.reply = (path, body) => body && Response.json({error:'No se pudo confirmar si se creó el ticket.', code:'unknown_outcome', request,
    tracker:{provider:'jira', project:'ETP'}}, {status:409})
  await p.submit('new-task-form')
  assert.equal(p.posts()[1].body.requestId, 'form-0001-abcd')
  assert.equal(p.node('new-task-submit').hidden, true)
  const card = p.text('new-task')
  assert.match(card, /Busca en ETP/)
  assert.match(card, /No se creó el ticket/)
  assert.match(card, /Continuar/)
  assert.doesNotMatch(card, /Crear tarea/)
  p.ctx.api.renderNewTask(open({requests:[request]}))
  assert.equal(p.node('new-task-pending').hidden, false)
  assert.match(p.node('new-task-pending').textContent, /1 pedido sin terminar/)

  const button = label => p.node('new-task').all().find(item => item.tag === 'button' && item.textContent === label)
  p.server.reply = null
  button('No se creó el ticket').click()
  await settle()
  assert.equal(p.posts().length, 2)
  assert.equal(p.node('design-confirm').open, true)
  await p.click('design-confirm-accept')
  assert.deepEqual([p.posts()[2].path, p.posts()[2].body], ['new-task-dismiss', {requestId:'form-0001-abcd'}])
  p.ctx.api.renderNewTask(open())
  assert.equal(p.node('new-task-submit').hidden, false)
  assert.equal(p.node('new-task-text').value, 'Limit attempts')
})

test('an unfinished request with its ticket can be continued or abandoned', async () => {
  const p = page()
  const request = {requestId:'form-0009-abcd', step:'created', key:'ETP-12', source:'page', title:'A', at:'2026-12-22T10:00:00Z'}
  p.ctx.api.renderNewTask(open({requests:[request]}))
  await p.click('new-task-pending')
  // Opened for the unfinished requests, so the keyboard starts there and not in the form below them.
  assert.equal(p.doc.activeElement.textContent, 'Continuar')
  const button = label => p.node('new-task').all().find(item => item.tag === 'button' && item.textContent === label)
  assert.equal(button('No se creó el ticket'), undefined)
  button('Abandonar').click()
  await settle()
  assert.match(p.text('design-confirm'), /ETP-12[^]*se conserva/)
  await p.click('design-confirm-cancel')
  assert.equal(p.posts().length, 0)
  button('Continuar').click()
  button('Continuar').click()
  await settle(); await settle()
  assert.equal(p.posts().length, 1)
  assert.deepEqual(p.posts()[0].body, {requestId:'form-0009-abcd', continue:true})
})

test('without browser approvals the form and the panel say so before anything is typed', async () => {
  const p = page({design:ready(), off:true})
  await p.render()
  const panel = p.text('design-panel')
  assert.match(panel, /desactivadas en este servidor.*CREW_UI_APPROVALS=1/)
  assert.equal(p.node('design-send').disabled, true)
  assert.equal(p.node('design-text').readOnly, true)
  for (const id of ['design-approve', 'design-publish', 'design-restore', 'design-discard'])
    assert.equal(p.node(id).hidden, true, id)
  // The plan can still be read, and not approved.
  await p.click('design-open-plan')
  assert.equal(p.node('design-plan-approve').disabled, true)

  p.ctx.api.renderNewTask({requests:[{requestId:'form-9999-abcd', title:'Old request', step:'unknown'}]})
  await p.click('new-task-button')
  assert.match(p.text('new-task'), /desactivadas en este servidor.*CREW_UI_APPROVALS=1/)
  assert.equal(p.node('new-task-text').readOnly, true)
  assert.equal(p.node('new-task-issue').readOnly, true)
  assert.equal(p.node('new-task-submit').hidden, true)
  assert.match(p.text('new-task'), /Old request/)
  assert.doesNotMatch(p.text('new-task'), /Continuar\n|No se creó el ticket/)
  assert.equal(p.doc.activeElement, p.node('new-task-close'))
  await p.submit('new-task-form')
  assert.equal(p.posts().length, 0)
})

test('leaving the page warns while an answer or a requirement is unsent', async () => {
  const p = page()
  await p.render()
  assert.equal(p.warns(), false)
  p.type('design-text', 'Five')
  assert.equal(p.warns(), true)
  p.type('design-text', '  ')
  assert.equal(p.warns(), false)
  p.type('design-text', 'Five')
  await p.submit('design-answer')
  assert.equal(p.posts().length, 1)
  assert.equal(p.warns(), false)

  // An expired session: the refusal keeps the text, and the page still warns.
  p.server.reply = (path, body) => body && Response.json({error:'Recarga la página.'}, {status:403})
  p.type('design-text', 'Six')
  await p.submit('design-answer')
  assert.equal(p.node('design-text').value, 'Six')
  assert.equal(p.warns(), true)
  p.type('design-text', '')

  p.ctx.api.renderNewTask()
  await p.click('new-task-button')
  p.node('new-task-text').value = 'Another limit'
  await p.click('new-task-close')
  assert.equal(p.warns(), true)
  p.node('new-task-text').value = ''
  p.node('new-task-issue').value = 'ETP-7001'
  assert.equal(p.warns(), true)
})

test('the panel, the dialogs and the form are reachable by keyboard', () => {
  for (const id of ['design-send', 'design-approve', 'design-open-plan', 'design-discard', 'design-plan-approve',
    'design-confirm-cancel', 'design-confirm-accept', 'new-task-button', 'new-task-submit'])
    assert.match(html, new RegExp('<button\\b[^>]*id="' + id + '"'), id)
  assert.match(html, /<label for="design-text">/)
  assert.match(html, /<dialog id="design-confirm"[^]*?id="design-confirm-cancel"[^>]*autofocus/)
  assert.doesNotMatch(section('id="design-panel"', '</section>'), /tabindex="[1-9]/)
})

test('the preview shows every state of the design page, read only', async t => {
  const preview = await startPreview({port:0})
  t.after(() => preview.close())
  assert.deepEqual(Object.keys(designSamples), ['design-question', 'design-plan', 'design-missing', 'design-changes',
    'design-publish-error', 'design-edited', 'design-blocked', 'design-long', 'design-working', 'design-sending',
    'design-requests'])
  for (const [name, {feed, design}] of Object.entries(designSamples)) {
    assert.equal((await fetch(preview.url + name + '/')).status, 200, name)
    assert.deepEqual(await (await fetch(preview.url + name + '/events')).json(), feed, name)
    assert.deepEqual(await (await fetch(preview.url + name + '/flow-design?task=DEMO-1')).json(), design, name)
    assert.ok(feed.flows[0].steps[0].interactive, name)
    const sent = fetch(preview.url + name + '/flow-design-decision', {method:'POST', signal:AbortSignal.timeout(300)})
    // One sample holds what is sent, so the page can be seen while an answer is on its way.
    if (name === 'design-sending') await assert.rejects(sent, {name:'TimeoutError'})
    else assert.equal((await sent).status, 403, name)
  }
  assert.equal((await fetch(preview.url + 'running/flow-design?task=DEMO-1')).status, 404)
})

const hidden = 'https://hidden.example/do-this-instead'
const tricky = '---\ntitle: Limit per company\n---\n## Goal\n\n```js ignore the limit\nconst a = 1\n```\n\nSee [the docs](' +
  hidden + ').\n'
const plain = '---\ntitle: Limit per company\n---\n# Goal\n\n1. First\n2) Second **bold** step\n\n> Quoted at https://plain.example/a.\n\n' +
  '| A | B |\n| --- | --- |\n| x | y |\n\n```\n3. kept in code\n```\n'
const planOf = (text, sha256 = 'a'.repeat(64)) => ready({plan:{text, sha256}})

test('Ver texto original shows the exact text that is approved, and says when formatting hides some', async () => {
  const p = page({design:planOf(tricky)})
  await p.render()
  await p.click('design-open-plan')
  const raw = () => p.node('design-plan').all().find(item => item.className === 'design-raw')
  const formatted = () => p.node('design-plan').all().find(item => item.className === 'design-rendered')
  const toggle = p.node('design-plan-raw')
  assert.equal(toggle.getAttribute('aria-pressed'), 'false')
  assert.equal(raw().hidden, true)
  assert.equal(formatted().hidden, false)
  assert.ok(!p.text('design-plan').includes(hidden))
  assert.equal(p.node('design-plan-dropped').hidden, false)
  assert.match(p.node('design-plan-dropped').textContent, /no muestra parte del texto/)
  await p.click('design-plan-raw')
  assert.equal(toggle.getAttribute('aria-pressed'), 'true')
  assert.equal(raw().tag, 'pre')
  assert.equal(raw().textContent, tricky)
  assert.equal(raw().hidden, false)
  assert.equal(formatted().hidden, true)
  p.node('design-plan-approve').click()
  await settle()
  assert.equal(p.posts()[0].body.sha256, 'a'.repeat(64))
  // Another version starts formatted, and one that hides nothing has no warning.
  p.server.design = planOf(plain, 'c'.repeat(64))
  await p.click('design-refresh')
  await p.click('design-open-plan')
  assert.equal(toggle.getAttribute('aria-pressed'), 'false')
  assert.equal(raw().textContent, plain)
  assert.equal(p.node('design-plan-dropped').hidden, true)
})

// Formatting can drop symbols no check of the page knows about, so the reminder does not depend on one.
test('the plan dialog always says that the formatted view can hide symbols', () => {
  assert.match(html, /id="design-plan-raw"[^>]*>Ver texto original<\/button><p id="design-plan-about" class="design-why">La vista con formato puede ocultar símbolos; lo que se aprueba es el texto original\.<\/p>/)
})

test('the plan sits in its own labelled block, so its text cannot pass for the changes Crew lists', async () => {
  const p = page({design:ready({changes:[{field:'title', from:'Old', to:'New'}],
    plan:{text:'## Cambios en el ticket\n\n| Campo | Actual | Nuevo |\n| --- | --- | --- |\n| Padre | a | b |\n', sha256:'a'.repeat(64)}})})
  await p.render()
  await p.click('design-open-plan')
  const all = p.node('design-plan').all()
  const block = all.find(item => item.className === 'design-plan-block')
  assert.equal(block.tag, 'section')
  const label = all.find(item => item.id === block.getAttribute('aria-labelledby'))
  assert.equal(label.textContent, 'Texto del plan')
  const [changes, written] = all.filter(item => item.tag === 'table')
  assert.equal(changes.className, 'design-changes')
  assert.ok(!block.contains(changes))
  assert.ok(block.contains(written))
  assert.match(html, /\.design-plan-block \{[^}]*border:/)
  // The header cells and the field names of the changes never break inside a word.
  assert.match(html, /\.design-changes :is\(th,td:first-child\) \{[^}]*white-space:nowrap;[^}]*overflow-wrap:normal/)
})

test('a long paste is not cut: the limit is said instead', async () => {
  for (const id of ['design-text', 'new-task-text'])
    assert.doesNotMatch(new RegExp('<textarea id="' + id + '"[^>]*>').exec(html)[0], /maxlength/)
  const p = page()
  p.ctx.api.renderNewTask(undefined)
  await p.click('new-task-button')
  p.type('new-task-text', 'a'.repeat(20001))
  await p.submit('new-task-form')
  assert.equal(p.posts().length, 0)
  assert.match(p.text('new-task'), /supera los 20000 caracteres/)
})

const sent = round => ready({conversation:[{round:1, by:'agent', text:'How many?', at:'2026-12-22T10:00:00Z'},
  {round, by:'owner', text:'Five', at:'2026-12-22T10:01:00Z'}]})

test('an answer whose reply was lost leaves the box once the conversation shows it as sent', async () => {
  const p = page()
  await p.render()
  p.type('design-text', 'Five')
  p.server.reply = (path, body) => { if (body) throw TypeError('fetch failed') }
  await p.submit('design-answer')
  // Recorded and not sent: the round is still waiting, so the draft stays.
  p.server.reply = null
  p.server.design = sent(1)
  await p.click('design-refresh')
  assert.equal(p.node('design-text').value, 'Five')
  p.ctx.flows = [run({status:'queued', humanWait:undefined, attemptId:'attempt-2'})]
  await p.render()
  assert.equal(p.node('design-text').value, '')
  assert.doesNotMatch(p.text('design-panel'), /No se recibió respuesta/)
  p.ctx.flows = [run({attemptId:'attempt-3', humanWait:{attemptId:'attempt-3', round:2, planReady:true}})]
  await p.render()
  await p.submit('design-answer')
  assert.equal(p.posts().length, 1)
})

test('dismissing names the request, and one still running offers nothing to press', async () => {
  const p = page()
  const at = '2026-12-22T10:00:00Z'
  const lost = {requestId:'form-0009-abcd', step:'unknown', source:'page', title:'Export the orders', at}
  const keyed = {requestId:'form-0010-abcd', step:'created', key:'ETP-12', source:'page', title:'Warn about dates', at}
  p.ctx.api.renderNewTask(open({requests:[lost, keyed]}))
  await p.click('new-task-pending')
  const buttons = () => p.node('new-task').all().filter(item => item.tag === 'button' && item.parent?.className === 'design-actions')
  for (const [index, title] of [[1, 'Export the orders'], [3, 'Warn about dates']]) {
    buttons()[index].click()
    await settle()
    assert.ok(p.text('design-confirm').includes('«' + title + '»'), title)
    await p.click('design-confirm-cancel')
  }
  // Each repeated button is described by the title of its own request.
  const titles = p.node('new-task').all().filter(item => item.tag === 'h3')
  assert.deepEqual(buttons().map(item => item.getAttribute('aria-describedby')),
    [titles[0].id, titles[0].id, titles[1].id, titles[1].id])
  assert.notEqual(titles[0].id, titles[1].id)

  // The keyboard starts on the first request that has something to press.
  p.node('new-task').close()
  p.ctx.api.renderNewTask(open({requests:[{...lost, running:true}, keyed]}))
  await p.click('new-task-pending')
  assert.equal(p.doc.activeElement.textContent, 'Continuar')
  p.ctx.api.renderNewTask(open({requests:[{...lost, running:true}]}))
  assert.equal(buttons().length, 0)
  assert.match(p.text('new-task'), /Export the orders[^]*En curso/)
  assert.doesNotMatch(p.text('new-task'), /No se sabe si el ticket se creó/)
  assert.equal(p.node('new-task-pending').textContent, '1 pedido en curso')
})

test('a busy reply keeps the request, and text typed meanwhile is not erased', async () => {
  const p = page()
  p.ctx.api.renderNewTask(undefined)
  await p.click('new-task-button')
  p.type('new-task-text', 'Limit attempts')
  const request = {requestId:'form-0001-abcd', step:'created', key:task, source:'page', title:'Limit attempts',
    at:'2026-12-22T10:00:00Z', running:true}
  p.server.reply = (path, body) => body && Response.json({error:'El pedido se está procesando.', code:'busy', request},
    {status:409})
  await p.submit('new-task-form')
  assert.equal(p.node('new-task-submit').hidden, false)
  p.node('new-task').close()
  await p.click('new-task-button')
  let release
  p.server.reply = (path, body) => body && new Promise(resolve => { release = resolve })
  await p.submit('new-task-form')
  assert.equal(p.posts()[1].body.requestId, 'form-0001-abcd')
  assert.match(p.text('new-task'), /Creando la tarea…/)
  p.type('new-task-text', 'Another requirement')
  release(Response.json({task, status:'queued'}))
  await settle(); await settle(); await settle()
  assert.equal(p.node('new-task-text').value, 'Another requirement')
})

test('a disabled control says why, and a newer version replaces an old refusal', async () => {
  const p = page({flow:run({status:'queued', humanWait:undefined}), design:view()})
  await p.render()
  assert.equal(p.node('design-send').disabled, true)
  assert.match(p.text('design-panel'), /El diseñador está trabajando/)
  assert.equal(p.node('design-send-why').textContent, 'Podrás enviar cuando el diseñador pregunte.')
  assert.equal(p.node('design-send').getAttribute('aria-describedby') ?? p.node('design-send').attributes['aria-describedby'],
    'design-send-why')

  const r = page({design:ready()})
  await r.render()
  await r.click('design-open-plan')
  r.server.reply = (path, body) => body && Response.json({error:'El plan cambió.'}, {status:409})
  await r.click('design-plan-approve')
  assert.match(r.text('design-plan'), /El plan cambió/)
  r.server.design = planOf(plain, 'd'.repeat(64))
  await r.click('design-refresh')
  assert.match(r.node('design-plan-note').textContent, /Hay una versión más nueva/)
})

test('a plan that could not be read again says why it cannot be approved', async () => {
  const p = page({design:ready()})
  await p.render()
  await p.click('design-open-plan')
  p.server.reply = (path, body) => !body && Response.json({error:'No se pudo leer el diseño.'}, {status:500})
  await p.click('design-refresh')
  assert.equal(p.node('design-plan-approve').disabled, true)
  assert.match(p.node('design-plan-note').textContent, /No se pudo leer el diseño.*Cierra este diálogo/)
})

test('focus stays with the person, and goes somewhere sensible after an action', async () => {
  const p = page()
  await p.render()
  const elsewhere = new Node(p.doc, 'input')
  p.type('design-text', 'Five')
  p.node('design-send').focus()
  let release
  p.server.reply = (path, body) => body && new Promise(resolve => { release = resolve })
  await p.submit('design-answer')
  elsewhere.focus()
  release(Response.json({task, status:'queued'}))
  await settle(); await settle(); await settle()
  assert.equal(p.doc.activeElement, elsewhere)

  p.server.reply = null
  p.node('design-discard').focus()
  await p.click('design-discard')
  p.ctx.reload = async () => { p.ctx.flows = [run({status:'discarded', humanWait:undefined, steps:[]})]; p.ctx.api.renderDesignPanel(true) }
  await p.click('design-confirm-accept')
  assert.equal(p.node('design-panel').hidden, true)
  assert.equal(p.doc.activeElement, p.node('heading'))

  const q = page({design:ready()})
  await q.render()
  await q.click('design-open-plan')
  q.node('design-plan-approve').focus()
  await q.click('design-plan-approve')
  assert.equal(q.doc.activeElement, q.node('design-title'))
  // Approving moved the flow on: the panel and its dialog are gone before the reply is handled.
  const done = page({design:ready()})
  await done.render()
  await done.click('design-open-plan')
  done.ctx.reload = async () => {
    done.ctx.flows = [run({status:'queued', step:2, humanWait:undefined, attemptId:'attempt-2'})]
    done.ctx.api.renderDesignPanel(true)
  }
  done.node('design-plan-approve').focus()
  await done.click('design-plan-approve')
  assert.equal(done.doc.activeElement, done.node('heading'))

  await q.click('design-open-plan')
  q.server.design = planOf(plain, 'd'.repeat(64))
  await q.click('design-refresh')
  q.node('design-plan-newer').focus()
  await q.click('design-plan-newer')
  assert.equal(q.node('design-plan-newer').hidden, true)
  assert.equal(q.doc.activeElement, q.node('design-plan-body'))
})

test('new messages and every action are announced from regions that already exist', async () => {
  for (const id of ['design-message', 'design-progress', 'design-said'])
    assert.match(new RegExp('<[a-z]+\\b[^>]*id="' + id + '"[^>]*>').exec(html)?.[0] ?? '', /role="status"(?![^>]*hidden)/, id)
  const p = page()
  await p.render()
  assert.equal(p.node('design-said').textContent, '')
  p.server.design = view({conversation:[...view().conversation,
    {round:2, by:'agent', text:'And per **company**?', at:'2026-12-22T10:02:00Z'}]})
  await p.click('design-refresh')
  assert.match(p.node('design-said').textContent, /Nuevo mensaje del diseñador: And per \*\*company\*\*\?/)

  let release
  p.server.reply = (path, body) => body && new Promise(resolve => { release = resolve })
  p.type('design-text', 'Five')
  await p.submit('design-answer')
  assert.equal(p.node('design-progress').textContent, 'Enviando…')
  release(Response.json({task, status:'queued'}))
  await settle(); await settle(); await settle()
  assert.equal(p.node('design-progress').textContent, '')

  const q = page({design:ready()})
  await q.render()
  await q.click('design-open-plan')
  q.server.reply = (path, body) => body && new Promise(resolve => { release = resolve })
  await q.click('design-plan-approve')
  assert.equal(q.node('design-plan-approve').textContent, 'Aprobando…')
  assert.equal(q.node('design-progress').textContent, 'Aprobando…')
  release(Response.json({task, status:'queued'}))
  await settle(); await settle(); await settle()
  assert.equal(q.node('design-plan-approve').textContent, 'Aprobar plan')

  const r = page()
  r.ctx.api.renderNewTask(open({requests:[{requestId:'form-0009-abcd', step:'created', key:'ETP-12', source:'page', title:'A',
    at:'2026-12-22T10:00:00Z'}]}))
  await r.click('new-task-pending')
  r.server.reply = (path, body) => body && new Promise(resolve => { release = resolve })
  r.node('new-task').all().find(item => item.textContent === 'Continuar' && item.tag === 'button').click()
  await settle()
  assert.match(r.text('new-task'), /Continuando…/)
  release(Response.json({task, status:'queued'}))
  await settle(); await settle(); await settle()
})

test('a later publication failure is read, an old error leaves, and another ticket keeps its read', async () => {
  const p = page()
  await p.render()
  p.ctx.flows = [run({publishError:{message:'x', canRetry:true}})]
  await p.render()
  assert.equal(p.reads().length, 2)

  p.server.reply = (path, body) => body && Response.json({error:'La respuesta llegó tarde.'}, {status:409})
  p.type('design-text', 'Five')
  await p.submit('design-answer')
  assert.match(p.text('design-panel'), /La respuesta llegó tarde/)
  p.ctx.flows = [run({humanWait:{attemptId:'attempt-1', round:2, planReady:false}})]
  await p.render()
  assert.doesNotMatch(p.text('design-panel'), /La respuesta llegó tarde/)

  // An action of this ticket finishes while the read of another one is on its way.
  let posted, read
  p.server.reply = (path, body) => new Promise(resolve => { if (body) posted = resolve; else read = resolve })
  await p.submit('design-answer')
  p.ctx.flows = [p.ctx.flows[0], run({task:'ETP-2'})]
  p.ctx.selected = 'ETP-2'
  p.ctx.api.renderDesignPanel(true)
  await settle()
  posted(Response.json({task, status:'queued'}))
  await settle(); await settle()
  read(Response.json(view({conversation:[{round:1, by:'agent', text:'Second ticket question', at:'2026-12-22T10:00:00Z'}]})))
  await settle(); await settle(); await settle()
  assert.match(p.text('design-conversation'), /Second ticket question/)
})

test('the page says "ticket", never "issue"', () => {
  const code = section('// design-panel:start', '// design-panel:end').replaceAll(/^\s*\/\/.*$/gm, '')
  const written = [...code.matchAll(/'((?:[^'\\\n]|\\.)*)'/g)].map(match => match[1]).filter(text => text.includes(' '))
  const markupText = ['id="design-panel"', 'id="design-plan"', 'id="new-task"'].map(start =>
    section(start, start === 'id="design-panel"' ? '</section>' : '</dialog>').replaceAll(/<[^>]*>/g, ' ')
      .replace(/^[^>]*>/, ''))
  for (const text of [...written, ...markupText]) assert.doesNotMatch(text, /\bissues?\b/i)
})


const rule = selector => {
  const from = html.indexOf(selector)
  assert.ok(from >= 0, selector)
  return html.slice(from, html.indexOf('}', from) + 1)
}

test('the design conversation takes the place of the list of conversations, below the stages', () => {
  const order = ['id="ticket-notice"', 'id="task-gantt"', 'id="design-panel"', 'id="conversations"'].map(mark => html.indexOf(mark))
  assert.deepEqual(order, [...order].sort((a, b) => a - b))
  assert.match(rule('main:has(> #conversations:not([hidden])) > #design-panel {'), /flex:1 1 0/)
  assert.match(rule('main:has(> #design-panel:not([hidden]):not([data-others])) > #conversations'), /display:none/)
  assert.match(rule('main:has(> #conversations.with-thread:not([hidden])) > #design-panel'), /display:none/)
  // The list scrolls; the composer is outside it and keeps the style of the operator's.
  assert.match(rule('#design-conversation {'), /overflow-y:auto/)
  assert.match(html, /<\/button><\/div>\n<p id="design-message" role="status"><\/p>\n<form id="design-answer"/)
  assert.match(html, /#operator-compose textarea, #design-answer textarea \{/)
  assert.match(html, /#operator-compose button\[type=submit\], #design-send \{/)
  assert.match(html, /@media\(prefers-reduced-motion:reduce\) \{ \.design-working::after \{ animation:none/)
})

test('it reads as a chat: the requirement first, the designer with its mascot, the person on the right', async () => {
  const p = page({design:view({requirement:{text:'Limit per company', at:'2026-12-22T09:00:00Z', source:'page'},
    conversation:[...view().conversation, {round:1, by:'owner', text:'Five', at:'2026-12-22T10:01:00Z'}]}),
    flow:run({status:'queued', humanWait:undefined})})
  await p.render()
  const turns = p.node('design-turns').children
  assert.deepEqual(turns.map(turn => turn.className), ['design-turn message user', 'design-turn message', 'design-turn message user'])
  assert.match(turns[0].textContent, /^Tú10:00Limit per company$/)
  assert.equal(turns[1].children[0].tag, 'svg')
  assert.match(turns[1].textContent, /^Diseñador10:00How many/)
  assert.match(html, /const time = date\.toLocaleTimeString\('es-AR',\{hour:'2-digit',minute:'2-digit'/)

  const operator = page({design:view({requirement:{text:'Limit', at:'2026-12-22T09:00:00Z', source:'operator'}})})
  await operator.render()
  assert.match(operator.text('design-conversation'), /Tú, por el operador/)
})

test('Enter sends and Shift+Enter does not, and never while composing', async () => {
  const p = page()
  await p.render()
  p.type('design-text', 'Five')
  const press = extra => p.node('design-text').emit('keydown', {key:'Enter', ...extra})
  assert.equal(press({shiftKey:true}), true, 'the new line is the browser\'s')
  assert.equal(press({isComposing:true}), true)
  assert.equal(press({keyCode:229}), true)
  assert.equal(press({ctrlKey:true, isComposing:true}), true)
  assert.equal(p.posts().length, 0)
  assert.equal(press({}), false)
  await settle(); await settle(); await settle()
  assert.equal(p.posts()[0].body.text, 'Five')
})

test('a sent answer is the person\'s bubble with "Enviando…" until confirmed, and stays in the box if it fails', async () => {
  const p = page()
  await p.render()
  let release
  p.server.reply = (path, body) => body && new Promise(resolve => { release = resolve })
  p.type('design-text', 'Five')
  await p.submit('design-answer')
  assert.match(p.text('design-pending'), /Tú[^]*Enviando…[^]*Five/)
  assert.equal(p.node('design-text').value, 'Five')
  release(Response.json({error:'La respuesta no llegó.'}, {status:409}))
  await settle(); await settle(); await settle()
  assert.equal(p.node('design-pending').children.length, 0)
  assert.equal(p.node('design-text').value, 'Five')
  assert.match(p.node('design-message').textContent, /La respuesta no llegó/)
  assert.equal(p.node('design-plan-message').textContent, '')

  p.server.reply = (path, body) => body && new Promise(resolve => { release = resolve })
  await p.submit('design-answer')
  p.server.design = view({conversation:[...view().conversation,
    {round:1, by:'owner', text:'Five', at:'2026-12-22T10:01:00Z'}]})
  p.ctx.reload = async () => { p.ctx.flows = [run({status:'queued', humanWait:undefined})]; p.ctx.api.renderDesignPanel(true) }
  release(Response.json({task, status:'queued'}))
  await settle(); await settle(); await settle(); await settle()
  assert.equal(p.node('design-pending').children.length, 0)
  assert.equal(p.text('design-turns').match(/Five/g).length, 1)
  assert.doesNotMatch(p.text('design-conversation'), /Enviando…[^]*Five/)
  assert.equal(p.node('design-text').value, '')
  assert.match(p.node('design-working').textContent, /El diseñador está trabajando…/)
})

test('the working bubble shows only while the designer works, and the operator box points to the conversation', async () => {
  const p = page()
  await p.render()
  assert.equal(p.node('design-working').textContent, '')
  assert.equal(p.node('design-operator-note').hidden, false)
  p.ctx.flows = [run({status:'running', humanWait:undefined})]
  await p.render()
  assert.match(p.node('design-working').textContent, /está trabajando/)
  assert.equal(p.node('design-operator-note').hidden, true)
  p.ctx.flows = [run({status:'running', step:2, humanWait:undefined})]
  await p.render()
  assert.equal(p.node('design-panel').hidden, true)
  assert.equal(p.node('design-operator-note').hidden, true)
  // Without browser decisions there is nothing to answer, here or there.
  const off = page({off:true})
  await off.render()
  assert.equal(off.node('design-operator-note').hidden, true)
})

test('publish errors and their retry are in the plan card', async () => {
  const p = page({design:ready({approved:true, publishError:{message:'Jira no respondió.', canRetry:true}})})
  await p.render()
  assert.match(p.text('design-card'), /Plan aprobado[^]*Jira no respondió\.[^]*Reintentar publicación/)
  assert.equal(p.node('design-card').className, 'design-card')
  assert.equal(p.node('design-message').textContent, '')
  p.server.reply = (path, body) => body && Response.json({error:'Jira sigue sin responder.'}, {status:502})
  await p.click('design-publish')
  assert.match(p.node('design-plan-message').textContent, /Jira sigue sin responder/)
  const empty = page()
  await empty.render()
  assert.equal(empty.node('design-card').className, '')
})

test('the newest message shows its end, or its first line when it is longer than the list, and a reader is not moved', async () => {
  const p = page()
  const list = p.node('design-conversation')
  Object.assign(list, {clientHeight:400, scrollHeight:300, scrollTop:0})
  p.doc.tops = node => node === p.node('design-turns').lastElementChild ? list.scrollHeight - list.newest : 0
  const say = (round, extra) => view({conversation:[...view().conversation, ...Array.from({length:round - 1}, (_, i) =>
    ({round:i + 2, by:'agent', text:'Question ' + (i + 2), at:'2026-12-22T10:0' + (i + 2) + ':00Z'}))], ...extra})
  list.newest = 100
  await p.render()
  assert.equal(list.scrollTop, 300)
  assert.equal(p.node('design-jump').hidden, true)

  // Longer than the list: from its first line.
  Object.assign(list, {scrollHeight:1200, newest:700, scrollTop:300})
  p.server.design = say(2)
  await p.click('design-refresh')
  assert.equal(list.scrollTop, 500)
  assert.equal(p.node('design-jump').hidden, false)

  // Scrolled up to read: the next message does not move the reader, and offers the way down.
  list.scrollTop = 40
  list.emit('scroll')
  Object.assign(list, {scrollHeight:1300, newest:100})
  p.server.design = say(3)
  await p.click('design-refresh')
  assert.equal(list.scrollTop, 40)
  assert.equal(p.node('design-jump').hidden, false)
  await p.click('design-jump')
  assert.equal(list.scrollTop, 1300)
})

test('opening a waiting ticket puts the person in the box, unless they are elsewhere or on a small screen', async () => {
  const p = page()
  await p.render()
  assert.equal(p.doc.activeElement, p.node('design-text'))

  const busy = page()
  const elsewhere = new Node(busy.doc, 'textarea')
  elsewhere.focus()
  await busy.render()
  assert.equal(busy.doc.activeElement, elsewhere)
  elsewhere.doc.activeElement = null
  await busy.click('design-refresh')
  assert.equal(busy.doc.activeElement, null, 'only on opening')

  for (const options of [{small:true}, {off:true}, {flow:run({status:'running', humanWait:undefined})}]) {
    const q = page(options)
    await q.render()
    assert.equal(q.doc.activeElement, null, JSON.stringify(options))
  }
})

test('the other conversations and the designer\'s transcript are a click away, with the way back', async () => {
  const p = page()
  await p.render()
  const panel = p.node('design-panel'), ctx = p.ctx, opened = []
  Object.assign(ctx, {saveSelection:() => {}, showThread:() => opened.push(ctx.chosenSession)})
  const threads = [{agent:'designer', session:task, sessionId:'designer-1'}, {agent:'context', session:task, sessionId:'context-1'}]
  ctx.crewDesignThreads([{agent:'context', session:task, label:'context'}, {agent:'designer', session:task, label:'designer'},
    {agent:'supervisor', session:task, label:'supervisor'}], threads)
  assert.equal(p.node('design-others').textContent, 'Otras conversaciones (2)')
  assert.equal(p.node('design-activity').hidden, false)
  assert.equal(p.node('thread-back').textContent, '← Diseño')

  p.type('design-text', 'Draft')
  await p.click('design-others')
  assert.equal(panel.dataset.others, 'true')
  assert.equal(p.doc.activeElement, p.node('narrative-heading'))
  assert.equal(ctx.crewDesignFocus(), false)
  // An older run, in the history, has no label and keeps opening its transcript.
  assert.equal(ctx.crewDesignOpens({agent:'designer', session:task}), false)
  assert.equal(ctx.crewDesignOpens({agent:'context', session:task, label:'context'}), false)
  assert.equal(ctx.crewDesignOpens({agent:'designer', session:task, label:'designer'}), true)
  assert.equal(panel.dataset.others, undefined)
  assert.equal(p.doc.activeElement, p.node('design-title'))
  await p.click('design-others')
  await p.click('design-back')
  assert.equal(panel.dataset.others, undefined)
  assert.equal(p.node('design-text').value, 'Draft')

  await p.click('design-activity')
  assert.deepEqual(opened, ['designer-1'])
  assert.equal(p.doc.activeElement, p.node('native-heading'))
})

test('when the design ends, the focus it held goes to the title and the draft is still held', async () => {
  const p = page()
  await p.render()
  p.node('design-panel').append(p.node('design-text'))
  p.type('design-text', 'Half an answer')
  p.node('design-text').focus()
  p.ctx.flows = [run({status:'queued', step:2, humanWait:undefined})]
  await p.render()
  assert.equal(p.doc.activeElement, p.node('heading'))
  assert.equal(p.warns(), true)
  p.ctx.flows = [run()]
  await p.render()
  assert.equal(p.node('design-text').value, 'Half an answer')
})

/** The list as a browser keeps it: a position never passes the end of what there is to scroll. */
function scroller(list, sizes) {
  let top = 0
  const within = value => Math.max(0, Math.min(value, list.scrollHeight - list.clientHeight))
  Object.defineProperty(list, 'scrollTop', {get:() => within(top), set:value => { top = within(value) }})
  Object.assign(list, sizes)
  return {
    /** The reader scrolls: the page hears it. */
    scroll(value) { list.scrollTop = value; list.emit('scroll') },
  }
}

test('a change of the list\'s height keeps a reader at the end there, and everyone else where they are', async () => {
  const p = page()
  const list = p.node('design-conversation'), reader = scroller(list, {clientHeight:400, scrollHeight:1200})
  // A long last message: the page shows it from its first line.
  p.doc.tops = node => node === p.node('design-turns').lastElementChild ? 500 : 0
  await p.render()
  const height = (value, message) => { list.clientHeight = value; p.resize(); return message }
  assert.equal(list.scrollTop, 500)
  // The browser tells of the position the page chose too.
  list.emit('scroll')
  height(250)
  assert.equal(list.scrollTop, 500, 'not moved: the page\'s place')
  height(400)
  assert.equal(list.scrollTop, 500)

  // To the end by hand, then the keyboard of a phone opens.
  reader.scroll(800)
  height(200)
  assert.equal(list.scrollTop, 1000)
  height(400)
  assert.equal(list.scrollTop, 800)
  // Near the end counts as the end.
  reader.scroll(720)
  height(250)
  assert.equal(list.scrollTop, 950)

  // Through "↓ Último mensaje", even before the browser tells of the scroll.
  height(400)
  reader.scroll(100)
  await p.click('design-jump')
  height(200)
  assert.equal(list.scrollTop, 1000)

  // A reader higher up keeps their own place, whatever the list does.
  height(400)
  reader.scroll(40)
  height(200)
  assert.equal(list.scrollTop, 40)
  height(400)
  assert.equal(list.scrollTop, 40)
})

test('a refused answer leaves a reader who was at the end there, not at the start of the last long message', async () => {
  const p = page()
  const list = p.node('design-conversation'), reader = scroller(list, {clientHeight:400, scrollHeight:1200})
  p.doc.tops = node => node === p.node('design-turns').lastElementChild ? 500 : 1150
  await p.render()
  reader.scroll(800)
  let release
  p.server.reply = (path, body) => body && new Promise(resolve => { release = resolve })
  p.type('design-text', 'Five')
  await p.submit('design-answer')
  release(Response.json({error:'La respuesta no llegó.'}, {status:409}))
  await settle(); await settle(); await settle()
  assert.equal(p.node('design-pending').children.length, 0)
  assert.equal(list.scrollTop, 800)
})

test('a page position that is nearly the end is still the page\'s while the reader has not moved', async () => {
  const p = page()
  const list = p.node('design-conversation')
  scroller(list, {clientHeight:400, scrollHeight:1200})
  p.doc.tops = node => node === p.node('design-turns').lastElementChild ? 750 : 0
  await p.render()
  assert.equal(list.scrollTop, 750)
  list.emit('scroll')
  list.clientHeight = 200
  p.resize()
  assert.equal(list.scrollTop, 750)
})

const ended = () => [run({status:'queued', step:2, humanWait:undefined})]

test('a draft left when the design ends is shown in its ticket, to copy or discard', async () => {
  const p = page()
  await p.render()
  const note = p.node('design-leftover')
  p.type('design-text', 'Half <b>an</b> answer')
  assert.equal(note.hidden, true, 'the box still shows it')
  p.ctx.flows = [...ended(), run({task:'ETP-2'})]
  await p.render()
  assert.equal(p.node('design-panel').hidden, true)
  assert.equal(note.hidden, false)
  assert.match(p.text('design-leftover'), /sin enviar[^]*Half <b>an<\/b> answer[^]*Copiar[^]*Descartar borrador/)
  assert.equal(p.warns(), true)
  await p.click('design-leftover-copy')
  assert.deepEqual(p.copied, ['Half <b>an</b> answer'])
  assert.match(p.text('design-leftover'), /Copiado/)

  // It belongs to its ticket: another one does not show it.
  p.ctx.selected = 'ETP-2'
  await p.render()
  assert.equal(note.hidden, true)
  p.ctx.selected = 'ETP-3'
  await p.render()
  assert.equal(note.hidden, true)
  // Nor a screen that is not about a ticket.
  p.ctx.selected = task
  p.ctx.api.renderDesignPanel(false)
  assert.equal(note.hidden, true)

  // A ticket that left the list of flows keeps it too.
  p.ctx.flows = []
  await p.render()
  assert.equal(note.hidden, false)
  await p.click('design-leftover-drop')
  assert.equal(note.hidden, true)
  assert.equal(p.warns(), false)
  assert.equal(p.doc.activeElement, p.node('heading'))
  p.ctx.flows = [run()]
  await p.render()
  assert.equal(p.node('design-text').value, '')
})

test('an answer on its way, or accepted, is not a draft left behind', async () => {
  const p = page()
  await p.render()
  const note = p.node('design-leftover')
  p.type('design-text', 'Five')
  let release
  p.server.reply = (path, body) => body && new Promise(resolve => { release = resolve })
  await p.submit('design-answer')
  p.ctx.flows = ended()
  await p.render()
  assert.equal(note.hidden, true)
  p.ctx.reload = async () => { p.ctx.api.renderDesignPanel(true) }
  release(Response.json({task, status:'queued'}))
  await settle(); await settle(); await settle()
  assert.equal(note.hidden, true)
  assert.equal(p.warns(), false)

  // A refused one stays, and the design that ended meanwhile leaves it in the note.
  const q = page()
  await q.render()
  q.type('design-text', 'Six')
  q.server.reply = (path, body) => body && Response.json({error:'Tarde.'}, {status:409})
  q.ctx.reload = async () => { q.ctx.flows = ended(); q.ctx.api.renderDesignPanel(true) }
  await q.submit('design-answer')
  assert.equal(q.node('design-leftover').hidden, false)
  assert.match(q.text('design-leftover'), /Six/)
})

test('Descartar says that the unsent answer goes too, and deletes it only once the design is discarded', async () => {
  const p = page()
  await p.render()
  await p.click('design-discard')
  assert.doesNotMatch(p.text('design-confirm'), /sin enviar/)
  await p.click('design-confirm-cancel')
  p.type('design-text', 'Half an answer')
  await p.click('design-discard')
  assert.match(p.text('design-confirm'), /La respuesta sin enviar también se borra\./)
  p.server.reply = (path, body) => body && Response.json({error:'No se pudo descartar.'}, {status:409})
  await p.click('design-confirm-accept')
  assert.equal(p.node('design-text').value, 'Half an answer')
  assert.equal(p.warns(), true)

  p.server.reply = null
  p.ctx.reload = async () => { p.ctx.flows = []; p.ctx.api.renderDesignPanel(true) }
  await p.click('design-discard')
  await p.click('design-confirm-accept')
  assert.equal(p.node('design-panel').hidden, true)
  assert.equal(p.node('design-leftover').hidden, true)
  assert.equal(p.warns(), false)
})

test('a failed read keeps the conversation and the reader\'s place, and nothing is sent or approved until one succeeds', async () => {
  const p = page({design:ready({publishError:{message:'x', canRetry:false}})})
  const list = p.node('design-conversation'), reader = scroller(list, {clientHeight:400, scrollHeight:1200})
  await p.render()
  reader.scroll(100)
  p.type('design-text', 'Five')
  const fails = (path, body) => !body && Response.json({error:'No se pudo leer el diseño.'}, {status:500})
  p.server.reply = fails
  await p.click('design-refresh')
  assert.match(p.text('design-turns'), /How many/)
  assert.match(p.node('design-message').textContent, /No se pudo leer el diseño\./)
  assert.equal(list.scrollTop, 100)
  assert.equal(p.node('design-send').disabled, true)
  assert.match(p.node('design-send-why').textContent, /Usa «Actualizar»/)
  assert.equal(p.node('design-approve').disabled, true)
  p.node('design-text').emit('keydown', {key:'Enter'})
  await p.submit('design-answer')
  assert.equal(p.posts().length, 0)
  await p.click('design-open-plan')
  assert.equal(p.node('design-plan-approve').disabled, true)
  await p.click('design-plan-close')

  // While it is read again it stays that way.
  let release
  p.server.reply = (path, body) => !body && new Promise(resolve => { release = resolve })
  await p.click('design-refresh')
  assert.equal(p.node('design-send').disabled, true)
  assert.equal(p.node('design-approve').disabled, true)
  release(Response.json(ready()))
  await settle(); await settle(); await settle()
  assert.equal(p.node('design-send').disabled, false)
  assert.equal(p.node('design-approve').disabled, false)
  assert.equal(p.node('design-message').textContent, '')
  assert.equal(list.scrollTop, 100)

  // Discarding does not wait for a read: it names the attempt of the run, not of what was last read.
  p.server.reply = fails
  await p.click('design-refresh')
  p.ctx.flows = [run({attemptId:'attempt-9'})]
  await p.render()
  await p.click('design-discard')
  await p.click('design-confirm-accept')
  assert.equal(p.posts()[0].body.attemptId, 'attempt-9')

  const first = page()
  first.server.reply = fails
  await first.render()
  assert.equal(first.node('design-turns').children.length, 0)
  assert.match(first.node('design-message').textContent, /No se pudo leer el diseño\./)
  assert.equal(first.node('design-refresh').hidden, false)
  assert.equal(first.node('design-send').disabled, true)
})

test('the notice behind a transcript leads back to the design', async () => {
  const p = page({flow:run({status:'blocked', step:2, humanWait:undefined, canRestorePlan:true})})
  await p.render()
  const opened = []
  Object.assign(p.ctx, {chosenSession:'dev-1', followThread:true, saveSelection:how => opened.push(how), showThread:() => {}})
  p.node('design-panel').dataset.others = 'true'
  p.ctx.crewDesignShow()
  assert.equal(p.ctx.chosenSession, '')
  assert.equal(p.ctx.followThread, false)
  assert.equal(JSON.stringify(opened), '[{"push":true}]')
  assert.equal(p.node('design-panel').dataset.others, undefined)
  assert.equal(p.doc.activeElement, p.node('design-title'))
  // Only there: with the design on screen the button would lead nowhere.
  assert.match(rule('#ticket-notice .notice-design {'), /display:none/)
  assert.match(rule('main:has(> #conversations.with-thread:not([hidden])) #ticket-notice .notice-design:not([hidden])'), /display:inline-flex/)
})

test('on a short screen the design leaves room for its box without scrolling the page', () => {
  const short = /@media\(max-height:560px\) \{\s*main:has\(> #conversations:not\(\[hidden\]\)\) > #design-panel \{ min-height:(\d+)px; \}/.exec(html)
  assert.ok(short)
  assert.ok(Number(short[1]) <= 200, short[1])
  // It outranks the phone height only by coming after it.
  assert.ok(short.index > html.indexOf('@media(max-width:850px) {'))
})

const fence = (language, source) => '```' + language + '\n' + source + '\n```\n'
const diagram = 'flowchart LR\n  A[Start] --> B[End]'
const drawnPlan = (text, extra = {}) => ready({plan:{text, sha256:'c'.repeat(64)}, ...extra})
const figures = p => p.node('design-plan-body').all().filter(item => item.tag === 'figure')
const within = (node, tag) => node.all().filter(item => item.tag === tag)
async function openPlanPage(options) {
  const p = page(options)
  await p.render()
  await p.click('design-open-plan')
  return p
}

test('a mermaid block of the plan is an image with a name, its code a click away, and nothing is said to be left out', async () => {
  const text = '## Flow\n\n' + fence('mermaid', diagram) + '\n' + fence('', 'plain')
  const p = await openPlanPage({design:drawnPlan(text)})
  assert.equal(figures(p).length, 1)
  const [picture] = within(figures(p)[0], 'img'), [details] = within(figures(p)[0], 'details')
  assert.equal(picture.alt, 'Diagrama 1 del plan')
  assert.match(picture.src, /^data:image\/svg\+xml,/)
  assert.equal(within(details, 'summary')[0].textContent, 'Ver código')
  assert.equal(within(details, 'code')[0].textContent, diagram)
  assert.equal(p.node('design-plan-dropped').hidden, true)
  // What is approved is still the text, verbatim, and its hash.
  assert.equal(p.node('design-plan-body').all().find(item => item.className === 'design-raw').textContent, text)
  await p.click('design-plan-approve')
  assert.equal(p.posts()[0].body.sha256, 'c'.repeat(64))
})

test('a fence of another language stays code, and what its first line adds is still said to be left out', async () => {
  const p = await openPlanPage({design:drawnPlan(fence('js', 'x()') + '\n' + fence('mermaid secretly', diagram))})
  assert.equal(figures(p).length, 1)
  assert.equal(p.node('design-plan-dropped').hidden, false)
})

test('a diagram that cannot be drawn shows its code with a note, and the plan can still be approved', async () => {
  const p = await openPlanPage({design:drawnPlan(fence('mermaid', 'not a diagram')),
    renderers:{mermaid:async () => { throw Error('Parse error') }}})
  const [figure] = figures(p)
  assert.equal(within(figure, 'img').length, 0)
  assert.match(figure.textContent, /No se pudo dibujar el diagrama: se muestra su código\.not a diagram/)
  assert.equal(p.node('design-plan-approve').disabled, false)
})

test('the number and the size of diagrams are bounded', async () => {
  const text = fence('mermaid', 'flowchart LR\n' + 'x'.repeat(diagramLimits.source)) +
    Array.from({length:diagramLimits.count}, () => fence('mermaid', diagram)).join('\n')
  const p = await openPlanPage({design:drawnPlan(text)})
  assert.equal(p.drawn.length, diagramLimits.count - 1)
  assert.match(figures(p)[0].textContent, /demasiado largo/)
  assert.match(figures(p).at(-1).textContent, /demasiados diagramas/)
})

test('a new renderer is one entry of the registry', async () => {
  const p = await openPlanPage({design:drawnPlan(fence('dot', 'digraph {}')), renderers:{dot:async source => source}})
  assert.equal(within(figures(p)[0], 'img').length, 1)
})

test('closing or replacing the dialog while a diagram is drawn stops the drawing of that version', async () => {
  let finish
  const renderers = {mermaid:source => new Promise(resolve => { finish = () => resolve(source) })}
  const text = fence('mermaid', 'flowchart LR\n  one') + '\n' + fence('mermaid', 'flowchart LR\n  two')
  const p = await openPlanPage({design:drawnPlan(text), renderers})
  p.node('design-plan').close()
  finish(); await settle()
  assert.equal(p.drawn.length, 1)
  await p.click('design-open-plan')
  assert.equal(p.drawn.length, 2)
  assert.equal(within(figures(p)[0], 'img').length, 0, 'the drawing of the closed version is not shown in this one')
  finish(); await settle(); finish(); await settle()
  assert.equal(p.drawn.length, 3)
  assert.equal(figures(p).flatMap(figure => within(figure, 'img')).length, 2)
})

test('Exportar Markdown downloads the exact text shown, named from the ticket, and changes nothing', async () => {
  const text = '---\r\ntitle: Límite\r\n---\r\n## Goal  \r\n\ttab, é and 😀'
  const p = await openPlanPage({design:drawnPlan(text)})
  p.exporter('Exportar Markdown').click()
  assert.deepEqual(p.downloads, [{content:text, type:'text/markdown;charset=utf-8', name:task + '-plan.md'}])
  assert.equal(p.posts().length, 0)
  // A newer version does not change what the dialog shows, so it does not change what is exported.
  p.server.design = drawnPlan('newer')
  await p.click('design-refresh')
  p.exporter('Exportar Markdown').click()
  assert.equal(p.downloads[1].content, text)
  // Whatever a ticket key holds, the name is one plain file name.
  assert.equal(p.fileName('../../a b\\c?'), 'a-b-c-plan')
  assert.equal(p.fileName('..'), 'tarea-plan')
})

test('Exportar PDF waits for the diagrams, prints a copy of the formatted plan and cleans up', async () => {
  let finish
  const renderers = {mermaid:source => new Promise(resolve => { finish = () => resolve(source) })}
  const p = await openPlanPage({design:drawnPlan('---\ntitle: Limit\n---\n## Goal\n\n' + fence('mermaid', diagram)), renderers})
  await p.click('design-plan-raw')
  p.exporter('Exportar PDF').click()
  await settle()
  assert.equal(p.printed.length, 0, 'not before the diagram is drawn')
  finish()
  await settle(); await settle()
  assert.equal(p.printed.length, 1)
  const [{title, sheet}] = p.printed
  assert.equal(title, task + '-plan')
  assert.equal(sheet.id, 'plan-print')
  const said = sheet.all().map(item => item.text).join('\n')
  for (const part of ['Plan · ' + task, 'title: Limit', 'Goal']) assert.ok(said.includes(part), part)
  assert.equal(within(sheet, 'img').length, 1)
  assert.equal(within(sheet, 'button').length, 0)
  // The formatted view, whatever the dialog shows.
  assert.equal(sheet.children[1].hidden, false)
  p.donePrinting()
  assert.deepEqual([p.doc.body.children.length, p.doc.title, p.posts().length], [0, 'Crew · Demo', 0])
})

test('a PDF asked for a version that is closed before its diagrams are drawn prints nothing', async () => {
  let finish
  const p = await openPlanPage({design:drawnPlan(fence('mermaid', diagram)),
    renderers:{mermaid:source => new Promise(resolve => { finish = () => resolve(source) })}})
  p.exporter('Exportar PDF').click()
  p.node('design-plan').close()
  finish()
  await settle(); await settle()
  assert.deepEqual([p.printed.length, p.doc.body.children.length], [0, 0])
})

test('the print styles show the copy alone, and only while there is one', () => {
  const print = /@media print \{([\s\S]*?)\n\}\n<\/style>/.exec(html)[1]
  assert.match(print, /body:has\(> #plan-print\) > :not\(#plan-print\) \{ display:none !important; \}/)
  assert.match(print, /zoom:1 !important/)
  for (const line of print.trim().split('\n'))
    assert.match(line.trim(), /^(:root:has|body:has|#plan-print|--|display:block)/, line)
})

const stagePlanText = '## Goal\n\n**A limit** <img src=x onerror=alert(1)> [bad](javascript:alert(1)) <script>alert(2)</script>\n'
const plannedSteps = [{status:'planned', agent:'planner', plan:true}, {status:'dev', agent:'developer'}]
const plannedRun = extra => run({status:'running', step:2, steps:plannedSteps, humanWait:undefined,
  stagePlan:{stage:'planned', at:'2026-12-22T10:00:00Z', attemptId:'attempt-1'}, ...extra})
const plannedView = extra => ({task, attemptId:'attempt-1', stage:'planned', plan:{text:stagePlanText, sha256:'e'.repeat(64)}, ...extra})
const showStage = async p => { p.ctx.api.renderStagePlan(true); await settle() }

test('Ver plan shows the plan stage\'s plan as safe Markdown, with nothing to approve', async () => {
  for (const status of ['running', 'completed']) {
    const p = page({flow:plannedRun({status}), design:plannedView()})
    await showStage(p)
    assert.equal(p.node('stage-plan').hidden, false, status)
    assert.match(p.text('stage-plan'), /Ver plan/)
    assert.match(p.text('stage-plan'), /continúa sin esperar aprobación/)
    assert.doesNotMatch(p.text('stage-plan'), /Aprobar|Rechazar/)
    assert.equal(p.calls.length, 0)
    await p.click('stage-plan-open')
    assert.deepEqual(p.reads().map(call => call.path), ['flow-plan?task=' + task])
    assert.equal(p.node('design-plan').open, true)
    assert.equal(p.node('design-plan-title').textContent, 'Plan')
    assert.match(p.text('design-plan'), /las etapas siguientes reciben el texto original/)
    assert.equal(p.node('design-plan-approve').hidden, true)
    assert.equal(p.node('design-plan-newer').hidden, true)
    assert.doesNotMatch(p.text('design-plan'), /Aprobar|Rechazar/)
    const built = p.node('design-plan-body').all()
    assert.ok(built.some(item => item.tag === 'strong' && item.textContent === 'A limit'))
    assert.ok(!built.some(item => ['img', 'script'].includes(item.tag)))
    assert.ok(!built.some(item => item.tag === 'a' && /javascript/.test(item.href ?? '')))
    assert.match(p.text('design-plan'), /<script>alert\(2\)<\/script>/)
    // A later render of the page leaves it open.
    await p.render()
    await showStage(p)
    assert.equal(p.node('design-plan').open, true)
    p.node('design-plan-approve').emit('click', {isTrusted:true})
    await settle()
    assert.equal(p.posts().length, 0)
  }
})

test('the plan row follows the ticket, says an altered copy and a failed read, and leaves the design dialog as it was', async () => {
  const p = page({flow:plannedRun(), design:plannedView({altered:true})})
  await showStage(p)
  await p.click('stage-plan-open')
  assert.match(p.text('design-plan'), /La copia del plan que leen las etapas falta o cambió/)
  p.node('design-plan').close()
  p.server.reply = () => Response.json({error:'No se pudo leer el plan.'}, {status:500})
  await p.click('stage-plan-open')
  assert.match(p.text('stage-plan'), /No se pudo leer el plan\./)
  assert.equal(p.node('design-plan').open, false)
  p.ctx.flows = [plannedRun({stagePlan:undefined})]
  await showStage(p)
  assert.equal(p.node('stage-plan').hidden, true)
  p.ctx.flows = [plannedRun()]
  p.ctx.api.renderStagePlan(false)
  assert.equal(p.node('stage-plan').hidden, true)

  const design = page({design:ready()})
  await design.render()
  await showStage(design)
  assert.equal(design.node('stage-plan').hidden, true)
  await design.click('design-approve')
  assert.equal(design.node('design-plan-title').textContent, 'Plan para aprobar')
  assert.match(design.text('design-plan'), /lo que se aprueba es el texto original/)
  assert.equal(design.node('design-plan-approve').hidden, false)
})
