// The design panel, the plan dialog and "Nueva tarea". The page code between the design markers runs against a small
// DOM built from the ids of the page and an injected fetch, so no request leaves this file.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'
import {runInNewContext} from 'node:vm'

import {parseMarkdown} from './markdown.mjs'
import {startPreview} from './preview.mjs'
import {designSamples} from './ticket-samples.mjs'
import {flowStates, flowTones, groupTickets, ticketNotice, ticketStatus} from './ticket-status.mjs'

const html = await readFile(new URL('./index.html', import.meta.url), 'utf8')
const section = (start, end) => {
  const from = html.indexOf(start), to = html.indexOf(end, from)
  assert.ok(from >= 0 && to > from, start + ' … ' + end)
  return html.slice(from, to)
}
const source = [section('function buildMarkdown', 'const statusLabels'), section('// design-panel:start', '// design-panel:end')].join('\n')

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
  contains(node) { return node === this || this.children.some(child => child.contains(node)) }
  showModal() { this.open = true }
  close(value) { if (!this.open) return; this.open = false; this.returnValue = value; this.emit('close') }
  all() { return [this, ...this.children.flatMap(child => child.all())] }
  shown() { return this.hidden || (this.tag === 'dialog' && !this.open) ? [] : [this, ...this.children.flatMap(child => child.shown())] }
}

const roots = ['design-panel', 'design-plan', 'design-confirm', 'new-task', 'new-task-button', 'new-task-pending']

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
      else if (name === 'id') byId.set(value, node)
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

function page({flow = run(), design = view(), templates = {planned:steps}} = {}) {
  const doc = {activeElement:null}
  const byId = new Map()
  for (const id of roots) markup(doc, byId, id)
  doc.querySelector = selector => {
    const node = byId.get(selector.slice(1))
    assert.ok(node, 'unknown selector ' + selector)
    return node
  }
  doc.createElement = tag => new Node(doc, tag)
  doc.createTextNode = text => new Node(doc, '#text', String(text))
  const calls = [], server = {design, reply:null}
  let uuid = 0
  const ctx = {
    document:doc, location:{hash:'#ticket=' + task}, window:{confirm:() => assert.fail('window.confirm')},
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
    flows:flow ? [flow] : [], flowTemplates:templates, selected:task,
    reload:async () => { calls.push({path:'reload'}) }, setDrawer:() => {},
  }
  runInNewContext(source + '\nthis.api = {renderDesignPanel, renderNewTask}', ctx)
  const node = id => doc.querySelector('#' + id)
  const api = {
    ctx, calls, server, node, doc,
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
  assert.match(html, /\['approval','waiting-ci','blocked','waiting-human'\]/)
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
  for (const text of ['Diseño', 'Espera tu respuesta', 'attempts', '**Five**', 'Enviar', 'Ver plan', 'Aprobar plan'])
    assert.ok(shown.includes(text), text)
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
  assert.equal(p.node('design-status').className, 'pill sm down')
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
    'design-publish-error', 'design-edited', 'design-blocked', 'design-requests'])
  for (const [name, {feed, design}] of Object.entries(designSamples)) {
    assert.equal((await fetch(preview.url + name + '/')).status, 200, name)
    assert.deepEqual(await (await fetch(preview.url + name + '/events')).json(), feed, name)
    assert.deepEqual(await (await fetch(preview.url + name + '/flow-design?task=DEMO-1')).json(), design, name)
    assert.ok(feed.flows[0].steps[0].interactive, name)
    assert.equal((await fetch(preview.url + name + '/flow-design-decision', {method:'POST'})).status, 403)
  }
  assert.equal((await fetch(preview.url + 'running/flow-design?task=DEMO-1')).status, 404)
})
