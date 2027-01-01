import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { chatReplyLabel, chatPanelKey, chatRequestAuthor, chatJobRequest, chatThreadLabel, chatJobThreads, chatJobActions, chatDetails, chatKind, chatMaxLength, chatWidthForKey, chatWidthKey, chatWidthLimits, chatWidthRange, clampChatWidth } from './operator-chat.mjs'
import {dashboardSource} from './dashboard-source.mjs'

test('the served page hosts the concurrent composer in a labelled pane with status/alert regions', async () => {
  const page = dashboardSource
  assert.match(page, /<aside id="operator-chat" aria-label="Chat del operador" hidden>/)
  assert.match(page, /<span id="operator-ticket">/)
  assert.match(page, /<p id="operator-error" role="alert" hidden>/)
  assert.match(page, /<small id="operator-feedback" role="status">/)
  assert.match(page, /<div id="operator-compose">/)
  assert.match(page, /<textarea rows="2" aria-label="Mensaje para el operador global"/)
  assert.match(page, /<details id="operator-history" hidden>/)
  assert.ok(page.includes('/*__OPERATOR_CHAT__*/'))
  assert.doesNotMatch(page, /__DEEP_CHAT__|customElements\.define\("deep-chat"/)
  assert.deepEqual([{me:true}, {me:false}, {note:true}].map(chatKind), ['me', 'operator', 'note'])
  assert.equal(chatMaxLength, 4000)
})

test('chat width is clamped so the main column keeps its room, and bad stored values fall back to the default', () => {
  assert.deepEqual(chatWidthLimits(1600), {min:260, max:640})
  assert.deepEqual(chatWidthLimits(1280), {min:260, max:604}, 'main keeps 360px')
  assert.deepEqual(chatWidthLimits(900), {min:260, max:260}, 'a narrow window never pushes the chat under its minimum')
  assert.equal(clampChatWidth(10, 1600), 260)
  assert.equal(clampChatWidth(5000, 1600), 640)
  assert.equal(clampChatWidth('412', 1600), 412)
  for (const bad of [null, undefined, '', 'abc', NaN, Infinity]) assert.equal(clampChatWidth(bad, 1600), chatWidthRange.def, String(bad))
  assert.equal(chatWidthKey('abc123'), 'crew.operator.width.abc123', 'one preference per project')
})

test('keyboard moves the separator: left widens, right narrows, Home/End jump, Enter resets', () => {
  const at = (key, current = 300, big = false) => chatWidthForKey(key, current, 1600, big)
  assert.equal(at('ArrowLeft'), 324)
  assert.equal(at('ArrowRight'), 276)
  assert.equal(at('ArrowLeft', 300, true), 396)
  assert.equal(at('ArrowRight', 270), 260, 'stops at the minimum')
  assert.equal(at('ArrowLeft', 630), 640, 'stops at the maximum')
  assert.equal(at('Home'), 260)
  assert.equal(at('End'), 640)
  assert.equal(at('Enter', 500), 300)
  assert.equal(at('a'), null)
})

test('details only list recorded facts and say so when one is missing', () => {
  const rows = Object.fromEntries(chatDetails({project:'demo', cwd:'/p/demo', ticket:'ETP-1', session:'s', sessions:2, messages:[{me:true}, {me:false}, {me:false}]}))
  assert.deepEqual(rows, {Proyecto:'demo', Directorio:'/p/demo', Contexto:'Ticket ETP-1', 'Sesión actual':'s', 'Sesiones de Claude':'2', 'Mensajes guardados':'1 tuyos · 2 del operador'})
  const empty = Object.fromEntries(chatDetails({}))
  assert.equal(empty.Directorio, 'sin dato'); assert.equal(empty['Sesiones de Claude'], 'sin dato'); assert.equal(empty['Sesión actual'], 'Aún no hay sesión')
  assert.doesNotMatch(JSON.stringify(chatDetails({})), /token|coste|cost/i, 'nothing invented about usage')
})

test('the page has a keyboard separator and a collapsed details panel, hidden on narrow layouts', async () => {
  const page = dashboardSource
  assert.match(page, /<div id="operator-resizer" role="separator" aria-orientation="vertical"[^>]*tabindex="0"/)
  assert.match(page, /<details id="operator-details"><summary>Detalles<\/summary>/)
  assert.doesNotMatch(page, /<details id="operator-details" open/)
  // A drawer has a set width, and a single column has nothing to resize.
  assert.match(page, /@media\(max-width:1100px\) \{[\s\S]*?#operator-chat #operator-resizer \{ display:none; \}/)
  assert.match(page, /@media\(max-width:850px\) \{[\s\S]*?#nav-resizer, #conversation-resizer \{ display:none; \}/)
  assert.match(page, /grid-template-columns:var\(--nav-w,220px\) minmax\(0,1fr\) var\(--operator-w,300px\)/)
})

test('concurrent threads keep distinct requests, attach replies, and deduplicate polled updates', () => {
  const root = {id:'one',text:'hello',status:'running'}
  const other = {id:'two',text:'hello',status:'queued'}
  const child = {id:'child',parentId:'one',text:'more'}
  const nested = {id:'next',parentId:'child',text:'more'}
  const done = {...root,status:'done',answer:'result'}
  assert.deepEqual(chatJobThreads([root,other,child,nested,done]),[[done,child,nested],[other]])
  assert.deepEqual(chatJobThreads([child,other,nested]),[[child,nested],[other]])
  assert.deepEqual(chatJobActions('queued'),['prioritize','cancel'])
  assert.deepEqual(chatJobActions('running'),['cancel'])
  for (const status of ['failed','cancelled','done']) assert.deepEqual(chatJobActions(status),[])
})

test('operator composer stays available while queued work runs and rejects stale responses',async () => {
  const page = dashboardSource
  const script = page.slice(page.indexOf('const operatorHeaders'),page.indexOf('const supervisorForm'))
  assert.match(script,/started !== epoch/)
  assert.match(script,/fetch\('operator-job'/)
  assert.match(script,/draft\.value = '';\s+draft\.focus\(\);\s+try \{\s+const job = await writeJob/)
  assert.match(script,/chatJobRequest\(text,key,parentId\)/)
  assert.match(script,/taskKey\(selected\)/)
  assert.match(script,/widget\.append\(log\);\s+composer\.append\(form\)/)
  assert.match(script,/log\.hidden = form\.hidden = !visible/)
  assert.match(script,/showPanel\(panel,key === target\)/)
  assert.match(script,/panels\.get\('global'\)\.form\.cloneNode\(true\)/)
  assert.match(script,/chatPanelKey\(job\) === key/)
  assert.match(script,/if \(panels\.has\(key\)\) return panels\.get\(key\)/)
  assert.doesNotMatch(script,/draft\.disabled|innerHTML|insertAdjacentHTML/)
  assert.match(script,/chatJobActions\(job.status\)/)
  assert.match(script,/jobViews\.get\(job.id\)/)
  assert.match(script,/'X-Crew-Request':'operator'/)
  assert.match(page,/#operator-chat > #operator-destination \{ grid-row:3; \}/)
  assert.match(page,/#operator-chat > #operator-widget \{ grid-row:4; \}/)
})

test('operator long poll preserves jobs across deltas, consumes actions first and retries from the last applied cursor', async () => {
  const page = dashboardSource
  const code = page.slice(page.indexOf("let cursor = '', reading"), page.indexOf('async function writeJob(body)'))
  const jobs = new Map(), seen = [], calls = [], history = [], delays = []
  const doc = {hidden:false}
  let response
  const loop = runInNewContext(`
    let epoch=0, writes=0, loaded=false, serverDetails
    const panels=new Map(),target='',activePanel=()=>({log:{}}),jobViews=new Map(), error={}, operatorHeaders={}
    const paintHistory = thread => history.push(thread.session)
    const pull = async () => seen.push(cursor)
    const paintJobs = () => {}, paintDetails = () => {}, atBottom = () => false, scrollToEnd = () => {}, updateJump = () => {}
    const paintActivity = () => {}
    let openThread = '', settleUntil = 0
    ${code}
    ;({sync,pauseUpdates,scheduleUpdates,write:()=>epoch++})
  `,{document:doc,jobs,seen,history,URLSearchParams,AbortSignal,AbortController,
    setTimeout:(_,ms)=>delays.push(ms),clearTimeout(){},
    fetch:async url=>{calls.push(url); return response}})
  const update = async data => {
    response = {ok:true,status:200,json:async()=>data}
    await loop.sync()
  }
  await update({reset:true,cursor:'a+b',thread:{session:'one'},jobs:[{id:'a'},{id:'b'}]})
  await update({cursor:'second',actionsPending:true,jobs:[{id:'b',status:'done'}]})
  assert.deepEqual(calls,['operator-updates','operator-updates?cursor=a%2Bb'])
  assert.deepEqual(seen,['a+b'])
  assert.deepEqual([...jobs.keys()],['a','b'])
  assert.equal(jobs.get('b').status,'done')
  response = {ok:true,status:204}
  await loop.sync()
  assert.deepEqual(history,['one'])
  response = {ok:true,status:200,json:async()=>{loop.write();return {cursor:'stale',removed:['b']}}}
  await loop.sync()
  await update({cursor:'third',removed:['a']})
  assert.equal(calls.at(-1),'operator-updates?cursor=second')
  assert.deepEqual([...jobs.keys()],['b'])
  await update({reset:true,cursor:'new',thread:{session:'two'},jobs:[]})
  assert.equal(jobs.size,0)
  assert.deepEqual(history,['one','two'])
  response = {ok:false}
  await loop.sync()
  await loop.sync()
  assert.deepEqual(delays.slice(-2),[1000,2000])
  doc.hidden = true
  const count = calls.length
  await loop.sync()
  assert.equal(calls.length,count)
})

test('global requests and independent roots use explicit scope, replies inherit and keep stable IDs', () => {
  const id = '12345678-0000-4000-8000-123456789012'
  const root = {id:'root',threadId:id,text:'one',scope:'global'}
  const reply = {...root,id:'reply',parentId:'expired',text:'two'}
  assert.deepEqual(chatJobThreads([root,reply]),[[root,reply]])
  assert.equal(chatThreadLabel(reply),'Global · #12345678')
  assert.equal(chatThreadLabel({...reply,scope:undefined}),'Hilo sin tarea · #12345678')
  assert.deepEqual(chatJobRequest('a','global'),{text:'a',scope:'global'})
  assert.deepEqual(chatJobRequest('b','thread'),{text:'b',scope:'thread'})
  assert.deepEqual(chatJobRequest('c',id,reply.id),{text:'c',parentId:'reply'})
  assert.throws(() => chatJobRequest('d',id),/no está disponible/)
})


test('global, canonical tasks and historical threads have separate panels and send targets', () => {
  const old = {id:'job',threadId:'abc12345'}
  const task = {...old,scope:'thread',task:'global'}
  assert.equal(chatPanelKey(old),old.threadId)
  assert.equal(chatPanelKey(task),'task:global')
  assert.equal(chatPanelKey({...task,scope:'global'}),'global')
  assert.equal(chatRequestAuthor(old),'Tú')
  assert.equal(chatRequestAuthor({...task,delegated:true}),'Operador global')
  assert.equal(chatRequestAuthor({...task,scheduled:true}),'Programado')
  assert.deepEqual(chatJobRequest('a',chatPanelKey(task)),{text:'a',scope:'thread',task:'global'})
  assert.deepEqual(chatJobRequest('b',chatPanelKey(task),'job'),{text:'b',parentId:'job'})
  assert.deepEqual(chatJobRequest('c','global','globalJob'),{text:'c',parentId:'globalJob'})
})

test('inline replies quote the chosen message and preserve the primary composer across updates',async () => {
  const page = dashboardSource
  const request = {text:'Informe',answer:'Dos\npendientes'}
  assert.equal(chatReplyLabel(request),'En respuesta a Operador · «Dos pendientes»')
  assert.equal(chatReplyLabel({text:'Informe'}),'En respuesta a tu mensaje · «Informe»')
  assert.match(page,/const form = panel\.form\.cloneNode\(true\)/)
  assert.match(page,/replying:job\.id,close/)
  assert.match(page,/jobViews\.get\(job\.id\)\.node\.append\(form\)/)
  assert.match(page,/content\.replaceChildren\(\)/)
  assert.match(page,/actionButton\('Cancelar',close\)/)
  assert.match(page,/hover:hover/)
  assert.match(page,/any-pointer:coarse/)
})

/** The operator panel as the page declares it, in a DOM small enough to read, under the page's own operator script. */
class Node {
  constructor(tag, doc) {
    Object.assign(this, {tag, doc, children:[], parent:null, attributes:{}, dataset:{}, className:'', text:'', writes:0,
      value:'', disabled:false, scrollTop:0, scrollHeight:1000, clientHeight:400, offsetHeight:40, style:{}, listeners:{}})
    this._hidden = false
  }
  get hidden() { return this._hidden }
  // Like a browser, a box that stops being shown forgets where it was scrolled.
  set hidden(value) { this._hidden = Boolean(value); if (value) this.scrollTop = 0 }
  get shown() { return !this._hidden && (!this.parent || this.parent.shown) }
  get offsetTop() { return this.parent ? this.parent.children.indexOf(this) * 44 : 0 }
  select() { this.selected = true }
  setSelectionRange(start, end, direction = 'none') { Object.assign(this, {selectionStart:start, selectionEnd:end, selectionDirection:direction}) }
  get textContent() { return this.text + this.children.map(child => child.textContent).join('') }
  set textContent(value) { this.text = String(value); for (const child of this.children) child.parent = null; this.children = []; this.writes++ }
  get classList() {
    const names = () => this.className.split(' ').filter(Boolean)
    return {contains:name => names().includes(name), toggle:() => {},
      add:name => { this.className = [...new Set([...names(), name])].join(' ') },
      remove:name => { this.className = names().filter(item => item !== name).join(' ') }}
  }
  adopt(item) {
    const node = item instanceof Node ? item : Object.assign(new Node('#text', this.doc), {text:String(item)})
    node.remove()
    node.parent = this
    return node
  }
  append(...items) { for (const item of items) { const node = this.adopt(item); this.children.push(node) } }
  prepend(...items) { const nodes = items.map(item => this.adopt(item)); this.children.unshift(...nodes) }
  replaceChildren(...items) { this.textContent = ''; this.append(...items) }
  insertBefore(item, before) {
    const node = this.adopt(item)
    const at = before ? this.children.indexOf(before) : this.children.length
    this.children.splice(at, 0, node)
  }
  after(item) { this.parent.insertBefore(item, this.parent.children[this.parent.children.indexOf(this) + 1] ?? null) }
  remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null }
  replaceWith(item) { this.parent.insertBefore(item, this); this.remove() }
  cloneNode() {
    const copy = new Node(this.tag, this.doc)
    Object.assign(copy, {className:this.className, text:this.text, attributes:{...this.attributes}, dataset:{...this.dataset},
      value:this.value, type:this.type, placeholder:this.placeholder})
    copy._hidden = this._hidden
    copy.append(...this.children.map(child => child.cloneNode()))
    return copy
  }
  setAttribute(name, value) { this.attributes[name] = String(value) }
  getAttribute(name) { return this.attributes[name] ?? null }
  removeAttribute(name) { delete this.attributes[name]; if (name.startsWith('data-')) delete this.dataset[name.slice(5)] }
  toggleAttribute(name, on) { if (on) this.attributes[name] = ''; else this.removeAttribute(name) }
  addEventListener(type, handler) { (this.listeners[type] ??= []).push(handler) }
  get firstElementChild() { return this.children.find(child => child.tag !== '#text') ?? null }
  get lastElementChild() { return this.children.findLast(child => child.tag !== '#text') ?? null }
  get parentElement() { return this.parent }
  get options() { return this.children }
  get all() { return this.children.flatMap(child => child.tag === '#text' ? [] : [child, ...child.all]) }
  is(compound) {
    return (compound.match(/:not\([^)]*\)|\[[^\]]*\]|[#.]?[\w-]+/g) ?? []).every(token => {
      if (token.startsWith(':not(')) return !this.is(token.slice(5, -1))
      if (token.startsWith('[')) {
        const name = token.slice(1, -1)
        if (name === 'hidden') return this._hidden
        return name in this.attributes || (name.startsWith('data-') && name.slice(5) in this.dataset)
      }
      if (token.startsWith('#')) return this.attributes.id === token.slice(1)
      if (token.startsWith('.')) return this.classList.contains(token.slice(1))
      return this.tag === token
    })
  }
  matches(selector) {
    const chain = selector.trim().split(/\s+/)
    if (!this.is(chain.pop())) return false
    let node = this.parent
    for (const compound of chain.reverse()) {
      while (node && !node.is(compound)) node = node.parent
      if (!node) return false
      node = node.parent
    }
    return true
  }
  querySelectorAll(selector) { return this.all.filter(node => node.matches(selector)) }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }
  closest(selector) { for (let node = this; node; node = node.parent) if (node.is(selector)) return node; return null }
  contains(other) { for (let node = other; node; node = node.parent) if (node === this) return true; return false }
  focus() { if (this.shown) this.doc.active = this }
  scrollIntoView() {}
  requestSubmit() { return this.onsubmit({preventDefault() {}}) }
}

function parse(markup, doc) {
  const root = new Node('#root', doc)
  let open = root
  for (const [, closing, tag, attributes, text] of markup.matchAll(/<(\/?)([a-z][a-z0-9]*)([^>]*)>|([^<]+)/g)) {
    if (text !== undefined) { if (text.trim()) open.append(text); continue }
    if (closing) { open = open.parent; continue }
    const node = new Node(tag, doc)
    for (const [, name, value] of attributes.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) {
      node.attributes[name] = value ?? ''
      if (name === 'class') node.className = value
      else if (name === 'hidden') node._hidden = true
      else if (name.startsWith('data-')) node.dataset[name.slice(5)] = value ?? ''
      else if (name === 'type' || name === 'placeholder') node[name] = value
    }
    open.append(node)
    if (!['input', 'br', 'img'].includes(tag)) open = node
  }
  return root
}

const operatorChat = await import('./operator-chat.mjs')
const pageFunction = (page, name) => {
  const from = page.indexOf('\nfunction ' + name + '(')
  assert.ok(from > 0, name)
  return page.slice(from, page.indexOf('\n}\n', from) + 3)
}
const settle = () => new Promise(setImmediate)

async function operatorPage({ticket = 'DEMO-1', jobs = [], tickets = ['DEMO-1', 'DEMO-2', 'DEMO-3'], thread = null} = {}) {
  const page = dashboardSource
  const head = 'if (document.documentElement.dataset.operator) {\n  // The operator belongs to the project'
  const from = page.indexOf(head), to = page.indexOf('const supervisorForm', from)
  assert.ok(from > 0 && to > from)
  const body = page.slice(page.indexOf('\n', from), to).trimEnd().replace(/\}$/, '')
  const doc = {active:null}
  const root = parse(page.slice(page.indexOf('<aside id="operator-chat"'), page.indexOf('</aside>', page.indexOf('<aside id="operator-chat"')) + 8), doc)
  const timers = [], requests = [], actions = []
  let next, ids = 0
  const element = (tag, text, css) => {
    const node = new Node(tag, doc)
    if (text !== undefined) node.textContent = text
    if (css) node.className = css
    return node
  }
  const ctx = {
    ...operatorChat, element, operatorPane:root.querySelector('#operator-chat'),
    document:{hidden:false, documentElement:{dataset:{operator:'1', project:'demo'}}, addEventListener() {},
      createElement:tag => element(tag),
      querySelector:selector => root.querySelector(selector), querySelectorAll:selector => root.querySelectorAll(selector),
      get activeElement() { return doc.active?.shown ? doc.active : null }},
    Option:class { constructor(text, value) { const node = element('option', text); node.value = value; return node } },
    URLSearchParams, AbortSignal, AbortController, confirm:() => true,
    setTimeout:run => timers.push(run), clearTimeout() {}, setInterval() {},
    sessionStorage:{getItem:() => thread, setItem() {}, removeItem() {}},
    fetch:(url, options) => {
      if (url.startsWith('operator-updates')) return Promise.resolve({ok:true, status:200, json:async () => next})
      if (url === 'operator-job') return new Promise(resolve => {
        const body = JSON.parse(options.body)
        requests.push({body, reply(extra = {}) {
          const id = 'sent-' + ++ids
          resolve({ok:true, json:async () => ({job:{id, threadId:id, text:body.text, status:'queued', at:Date.now(),
            scope:body.scope, task:body.task, ...extra}})})
        }, fail() { resolve({ok:false, json:async () => ({error:'sin conexión'})}) }})
      })
      return Promise.resolve({ok:true, status:200, json:async () => url.startsWith('operator-ui/actions') ? {actions:actions.splice(0)} : {}})
    },
    selected:ticket, view:'', chosenSession:'', followThread:false, taskKey:key => key, taskMembers:key => [key],
    all:tickets.map(session => ({session})), progressData:[], etendo:false, operatorReady:null, live:{checked:true}, usage:{},
    visibleThreads:[], leaving:null, sessionMatches:() => true, operatorEditing:() => false, operatorSelectionChanged:() => {},
    scrollToEnd:node => { node.scrollTop = node.scrollHeight }, relativeStamp:() => '', plainText:text => text,
    messageBody:text => element('div', text), mascot:() => element('svg'), roleLabel:name => name,
    toolGroupTitle() {}, toolCard:() => element('details'),
    closeThread() {}, showThread() {}, closedTickets:new Set(), history:{state:null}, hiddenSession:() => false,
    hasLoaded:true, forgetTicket() {},
    // The hook of the drawer button, which lives outside the operator script.
    operatorActivity:counts => { ctx.pending = {...counts} },
  }
  ctx.selectTicket = value => { ctx.selected = value }
  ctx.saveSelection = () => ctx.operatorSelectionChanged()
  ctx.render = () => ctx.operatorSelectionChanged()
  for (const [name, view] of [['humanActionView', 'actions'], ['flowsView', 'flows'], ['improvementView', 'improve'],
    ['progressView', 'progress'], ['optimizationView', 'token-saver'], ['costsView', 'costs'], ['catalogView', 'crew']]) ctx[name] = () => ctx.view === view
  // Factory uses the real navigation helper from state.js, including its observer guard.
  ctx.location = {get hash() { return '#view=' + ctx.view }}
  runInNewContext(pageFunction(page, 'factoryConfigurationView'), ctx)
  runInNewContext(body + '\nthis.setDestination = setDestination', ctx)
  // What load() does with the closed tickets of a read, taken from the page.
  runInNewContext(pageFunction(page, 'closeTickets'), ctx)
  const $ = selector => root.querySelector(selector)
  let cursor = 0
  const api = {
    ctx, root, requests, doc, $,
    get pending() { return ctx.pending },
    // A box of the page outside the panel, to put the focus somewhere else.
    elsewhere() { const node = element('textarea'); node.focus(); return node },
    get notices() { return $('#operator-alerts').querySelectorAll('.operator-notice') },
    get bar() { return $('#operator-compose').querySelector('.operator-replying') },
    get submit() { return api.form.querySelector('button') },
    thread(index) { $('#operator-jobs').querySelectorAll('.thread-row')[index].onclick() },
    back() { $('.operator-thread-back').onclick() },
    button(scope, name) { return scope.querySelectorAll('button').find(button => button.textContent === name) },
    close(tickets) { ctx.closedTickets = new Set(tickets); ctx.selected = ''; ctx.operatorSelectionChanged() },
    // A read of the feed that names these tickets as closed.
    read(tickets) { ctx.closeTickets(new Set(tickets)); ctx.operatorSelectionChanged() },
    regroup(from, to) { ctx.taskKey = key => key === from ? to : key; ctx.selected = to; ctx.operatorSelectionChanged() },
    // The next scheduled read of the operator.
    async sync() {
      const run = timers.findLast(timer => timer.name === 'sync')
      timers.splice(timers.indexOf(run), 1)
      await run()
    },
    async poll(update) {
      next = {cursor:String(++cursor), ...update}
      await api.sync()
      assert.equal(root.querySelector('#operator-error').textContent, '', 'the page applied the read')
    },
    async act(action) { actions.push({id:'a' + ++ids, project:'demo', ...action}); await api.poll({actionsPending:true}) },
    open(value) { ctx.selected = value; ctx.operatorSelectionChanged() },
    repaint() { ctx.operatorSelectionChanged() },
    get destination() { return $('#operator-destination').dataset.value },
    get label() { return $('#operator-ticket').textContent },
    get toTicket() { return $('#operator-to-ticket') },
    get toGlobal() { return $('#operator-to-global') },
    get loose() { return $('#operator-destination select') },
    // The one message box on screen: whatever the label names, there is never a second one to type into.
    get form() {
      const shown = $('#operator-compose').querySelectorAll('form').filter(form => form.shown)
      assert.equal(shown.length, 1, 'exactly one composer on screen')
      return shown[0]
    },
    get draft() { return api.form.querySelector('textarea') },
    get log() {
      const shown = $('#operator-widget').querySelectorAll('.operator-log').filter(log => log.shown)
      assert.equal(shown.length, 1, 'exactly one log on screen')
      return shown[0]
    },
    send(text) { api.draft.value = text; return api.form.requestSubmit() },
  }
  await api.poll({reset:true, thread:{}, jobs})
  return api
}

const uuid = n => n.repeat(8) + '-0000-4000-8000-000000000000'
const globalJob = (id, extra = {}) => ({id, threadId:uuid('a'), scope:'global', text:'Resumí el avance', status:'done', answer:'Hecho', at:1, ...extra})
const taskJob = (task, id, extra = {}) => ({id, threadId:uuid('b'), scope:'thread', task, text:'Revisá esto', status:'done', answer:'Listo', at:2, ...extra})
const looseJob = (id, extra = {}) => ({id, threadId:uuid('c'), text:'Pregunta suelta', status:'done', answer:'Sí', at:3, ...extra})

test('opening a ticket selects its chat, and the label beside the message box names whoever receives it', async () => {
  const page = await operatorPage()
  assert.equal(page.destination, 'task:DEMO-1')
  assert.equal(page.label, 'Para: Ticket DEMO-1')
  assert.equal(page.toTicket.getAttribute('aria-pressed'), 'true')
  assert.equal(page.log.getAttribute('aria-label'), 'DEMO-1')

  page.toGlobal.onclick()
  assert.equal(page.destination, 'global')
  assert.equal(page.label, 'Para: Operador global · hilo nuevo')
  assert.deepEqual([page.toTicket.getAttribute('aria-pressed'), page.toGlobal.getAttribute('aria-pressed')], ['false', 'true'])
  assert.equal(page.log.getAttribute('id'), 'operator-global')

  // The choice holds through the refreshes, other views and coming back to the same ticket.
  page.repaint()
  page.ctx.view = 'flows'
  page.repaint()
  assert.equal(page.destination, 'global')
  page.ctx.view = ''
  page.open('')
  assert.equal(page.toTicket.disabled, true)
  page.open('DEMO-1')
  assert.equal(page.destination, 'global')

  page.open('DEMO-2')
  assert.equal(page.label, 'Para: Ticket DEMO-2')
  // A view that shows no ticket has no ticket chat.
  page.ctx.view = 'progress'
  page.repaint()
  assert.equal(page.label, 'Para: Operador global · hilo nuevo')
})

test('Factory configuration routes drafts to the global operator without sending or replacing other drafts', async () => {
  const page = await operatorPage({jobs:twoThreads()})
  const drawers = []
  page.ctx.setDrawer = name => drawers.push(name)
  page.draft.value = 'unsent task message'
  page.ctx.view = 'factory-configuration'
  page.repaint()
  assert.equal(page.ctx.factoryConfigurationView(), true)
  assert.equal(page.destination, 'global')
  assert.equal(page.label, 'Para: Operador global · hilo nuevo')
  assert.equal(page.toTicket.disabled, true)
  assert.equal(page.draft.value, '')

  page.thread(0)
  page.draft.value = 'unsent thread reply'
  const draft = 'Prepare a Factory template change; do not send or save.'
  assert.equal(page.ctx.crewFactoryConfigDraft(draft), true)
  assert.equal(page.label, 'Para: Operador global · hilo nuevo')
  assert.equal(page.draft.value, draft)
  assert.deepEqual(drawers, ['operator'])
  assert.equal(page.requests.length, 0, 'opening a draft never sends a message')

  assert.equal(page.ctx.crewFactoryConfigDraft('replacement'), false)
  assert.equal(page.draft.value, draft)
  page.thread(0)
  assert.equal(page.draft.value, 'unsent thread reply')
  assert.equal(page.ctx.crewFactoryConfigDraft('replacement while thread open'), false)
  assert.equal(page.draft.value, 'unsent thread reply')
  page.back()
  assert.equal(page.draft.value, draft)
  assert.equal(page.requests.length, 0)
  assert.deepEqual(drawers, ['operator'])

  page.ctx.view = ''
  page.repaint()
  page.toTicket.onclick()
  assert.equal(page.draft.value, 'unsent task message')
})

test('drafts for the ticket and the global operator survive switching between them and changing ticket', async () => {
  const page = await operatorPage()
  page.draft.value = 'para el ticket uno'
  page.toGlobal.onclick()
  assert.equal(page.draft.value, '')
  assert.equal(page.toTicket.textContent, 'Ticket · borrador')
  page.draft.value = 'para todos'
  page.toTicket.onclick()
  assert.equal(page.draft.value, 'para el ticket uno')
  assert.equal(page.toGlobal.textContent, 'Global · borrador')
  page.open('DEMO-2')
  assert.equal(page.draft.value, '')
  page.draft.value = 'para el ticket dos'
  page.open('DEMO-1')
  assert.equal(page.draft.value, 'para el ticket uno')
  page.toGlobal.onclick()
  assert.equal(page.draft.value, 'para todos')
  page.open('DEMO-2')
  assert.equal(page.draft.value, 'para el ticket dos')
})

test('a message goes to the destination shown when Enviar was pressed, wherever the screen moves while it travels', async () => {
  const page = await operatorPage()
  const ticketDraft = page.draft
  ticketDraft.focus()
  const sent = page.send('hola ticket')
  assert.deepEqual(page.requests[0].body, {text:'hola ticket', scope:'thread', task:'DEMO-1'})
  page.open('DEMO-2')
  page.draft.value = 'otra cosa'
  page.draft.focus()
  const focused = page.ctx.document.activeElement
  page.requests[0].reply()
  await sent
  assert.equal(page.destination, 'task:DEMO-2')
  assert.equal(page.draft.value, 'otra cosa')
  assert.equal(page.ctx.document.activeElement, focused)
  assert.equal(page.requests.length, 1)

  page.toGlobal.onclick()
  const global = page.send('hola global')
  assert.deepEqual(page.requests[1].body, {text:'hola global', scope:'global'})
  page.open('DEMO-3')
  page.requests[1].reply()
  await global
  assert.equal(page.destination, 'task:DEMO-3')
  // Its thread is not opened behind the person's back.
  page.toGlobal.onclick()
  assert.equal(page.$('#operator-global').getAttribute('data-thread'), null)
  assert.equal(page.$('#operator-global').dataset.thread, undefined)

  // A composer that is no longer on screen cannot send.
  page.open('DEMO-1')
  ticketDraft.value = 'escondido'
  page.toGlobal.onclick()
  await ticketDraft.closest('form').requestSubmit()
  assert.equal(page.requests.length, 2)
})

test('a later message of a ticket chat continues it, and a failed send says for whom it was', async () => {
  const page = await operatorPage({jobs:[taskJob('DEMO-1', 'one')]})
  const sent = page.send('seguimos')
  assert.deepEqual(page.requests[0].body, {text:'seguimos', parentId:'one'})
  page.open('DEMO-2')
  page.requests[0].fail()
  await sent
  const notice = page.$('#operator-alerts').querySelector('.operator-notice')
  assert.match(notice.textContent, /Envío sin confirmar \(Ticket DEMO-1\)/)
  assert.equal(page.destination, 'task:DEMO-2')
  notice.querySelectorAll('button')[0].onclick()
  assert.deepEqual([page.ctx.selected, page.destination, page.draft.value], ['DEMO-1', 'task:DEMO-1', 'seguimos'])
})

test('a reply inside a global thread stays in that thread', async () => {
  const jobs = [globalJob('root'), globalJob('turn', {parentId:'root', at:2}), globalJob('other', {threadId:uuid('d'), at:3}), taskJob('DEMO-1', 'one')]
  const page = await operatorPage({jobs})
  page.toGlobal.onclick()
  page.$('#operator-jobs').querySelectorAll('.thread-row')[0].onclick()
  assert.equal(page.$('#operator-global').dataset.thread, 'open')
  const bar = page.$('#operator-compose').querySelector('.operator-replying')
  assert.equal(bar.shown, true)
  page.toTicket.onclick()
  // Nothing under another destination says the message goes to a global thread.
  assert.equal(bar.shown, false)
  await page.poll({jobs:[globalJob('later', {parentId:'turn', at:4})]})
  assert.equal(bar.shown, false)
  page.toGlobal.onclick()
  assert.equal(bar.shown, true)
  await page.poll({removed:['later']})
  const sent = page.send('en el hilo')
  assert.deepEqual(page.requests[0].body, {text:'en el hilo', parentId:'turn'})
  page.requests[0].fail()
  await sent
  // Recovering the text goes back to its own thread, not to the one being read.
  page.$('.operator-thread-back').onclick()
  page.$('#operator-jobs').querySelectorAll('.thread-row').at(-1).onclick()
  page.toTicket.onclick()
  page.$('#operator-alerts').querySelector('[data-unsent]').onclick()
  assert.equal(page.destination, 'global')
  assert.equal(page.draft.value, 'en el hilo')
  page.send(page.draft.value)
  assert.deepEqual(page.requests[1].body, {text:'en el hilo', parentId:'turn'})
})

test('text that was meant to start a global thread is recovered outside any thread', async () => {
  const page = await operatorPage({jobs:[globalJob('root')]})
  page.toGlobal.onclick()
  const sent = page.send('tema nuevo')
  page.$('#operator-jobs').querySelectorAll('.thread-row')[0].onclick()
  page.requests[0].fail()
  await sent
  page.$('#operator-alerts').querySelector('[data-unsent]').onclick()
  assert.equal(page.draft.value, 'tema nuevo')
  page.send(page.draft.value)
  assert.deepEqual(page.requests[1].body, {text:'tema nuevo', scope:'global'})
})

test('with no ticket open, a thread without one is offered by name and keeps its own draft', async () => {
  const page = await operatorPage({jobs:[looseJob('loose')]})
  assert.equal(page.loose.hidden, true, 'hidden while a ticket is open')
  page.open('')
  assert.equal(page.destination, 'global')
  assert.equal(page.loose.hidden, false)
  assert.ok(page.loose.options.some(option => /Hilo sin tarea.*#cccccccc.*Pregunta suelta/.test(option.textContent)))
  page.loose.value = uuid('c')
  page.loose.onchange()
  assert.equal(page.destination, uuid('c'))
  assert.equal(page.label, 'Para: Hilo sin tarea #cccccccc')
  assert.deepEqual([page.toTicket.getAttribute('aria-pressed'), page.toGlobal.getAttribute('aria-pressed')], ['false', 'false'])
  page.send('una más')
  assert.deepEqual(page.requests[0].body, {text:'una más', parentId:'loose'})
  page.open('DEMO-1')
  assert.equal(page.destination, 'task:DEMO-1')
  assert.equal(page.loose.hidden, true)
})

test('without a thread of its own there is no extra selector', async () => {
  const page = await operatorPage({ticket:''})
  assert.equal(page.loose.hidden, true)
  assert.equal(page.label, 'Para: Operador global · hilo nuevo')
})

test('news for a destination that is not shown marks it with text, without switching or moving focus', async () => {
  const page = await operatorPage({jobs:[taskJob('DEMO-1', 'one', {status:'running', answer:undefined}), looseJob('loose')]})
  assert.deepEqual([page.toTicket.textContent, page.toGlobal.textContent], ['Ticket', 'Global'], 'history is not news')
  page.draft.value = 'a medias'
  page.draft.focus()
  const focused = page.ctx.document.activeElement
  await page.poll({jobs:[globalJob('asked')]})
  assert.equal(page.toGlobal.textContent, 'Global · sin leer')
  assert.equal(page.destination, 'task:DEMO-1')
  assert.equal(page.ctx.document.activeElement, focused)
  assert.equal(page.draft.value, 'a medias')
  page.toGlobal.onclick()
  assert.equal(page.toGlobal.textContent, 'Global')

  await page.poll({jobs:[taskJob('DEMO-1', 'one')]})
  assert.equal(page.toTicket.textContent, 'Ticket · sin leer')
  assert.equal(page.destination, 'global')
  page.toTicket.onclick()
  assert.equal(page.toTicket.textContent, 'Ticket')

  // A thread without ticket says so in its option, and another ticket in a notice.
  page.open('')
  await page.poll({jobs:[looseJob('more', {parentId:'loose'})]})
  assert.ok(page.loose.options.some(option => /#cccccccc · sin leer/.test(option.textContent)))
  assert.equal(page.destination, 'global')
  await page.poll({jobs:[taskJob('DEMO-3', 'far', {threadId:uuid('e')})]})
  assert.match(page.$('#operator-alerts').textContent, /DEMO-3 · #eeeeeeee · Listo/)
  assert.equal(page.destination, 'global')
  page.open('DEMO-3')
  assert.equal(page.toTicket.textContent, 'Ticket')
})

test('a message sent from here is not news when its destination is left before the server confirms it', async () => {
  const page = await operatorPage()
  const sent = page.send('propio')
  page.toGlobal.onclick()
  page.requests[0].reply()
  await sent
  assert.equal(page.toTicket.textContent, 'Ticket')
})

test('a ticket the operator opens does not take the message box from the global operator', async () => {
  const page = await operatorPage({ticket:''})
  page.draft.value = 'y después'
  page.draft.focus()
  await page.act({type:'select_ticket', ticket:'DEMO-2'})
  assert.equal(page.ctx.selected, 'DEMO-2')
  assert.equal(page.destination, 'global')
  assert.equal(page.draft.value, 'y después')
  assert.match(page.$('#operator-alerts').textContent, /DEMO-2.*Sigues escribiendo al operador global/)
  // From a ticket chat, the chat follows the ticket on screen and says so.
  page.toTicket.onclick()
  await page.act({type:'select_ticket', ticket:'DEMO-3'})
  assert.equal(page.label, 'Para: Ticket DEMO-3')
  assert.match(page.$('#operator-alerts').textContent, /DEMO-3.*Ahora escribes a Ticket DEMO-3/)
  await page.act({type:'select_ticket', ticket:''})
  assert.equal(page.label, 'Para: Operador global · hilo nuevo')
  assert.match(page.$('#operator-alerts').textContent, /Vista general.*Ahora escribes a Operador global/)
})

test('switching destinations keeps each scroll, and a refresh rewrites nothing that did not change', async () => {
  const page = await operatorPage({jobs:[taskJob('DEMO-1', 'one'), looseJob('loose')]})
  page.log.scrollTop = 100
  page.toGlobal.onclick()
  page.toTicket.onclick()
  assert.equal(page.log.scrollTop, 100)
  page.log.scrollTop = 600
  page.toGlobal.onclick()
  page.toTicket.onclick()
  assert.equal(page.log.scrollTop, page.log.scrollHeight, 'at the end it stays at the end')
  const nodes = () => [page.$('#operator-ticket'), page.toTicket, page.toGlobal].map(node => node.writes)
  const before = nodes()
  page.repaint()
  page.repaint()
  assert.deepEqual(nodes(), before)
})

test('the ticket chat lives in the operator panel, titled Operador with YOLO beside it and the model in Detalles', async () => {
  const page = dashboardSource
  assert.doesNotMatch(page, /task-chat/)
  const panel = page.slice(page.indexOf('<aside id="operator-chat"'), page.indexOf('</aside>', page.indexOf('<aside id="operator-chat"')))
  assert.match(panel, /<h2 class="side-title">Operador<\/h2><span class="operator-mode">YOLO<\/span>/)
  assert.match(panel, /<div id="operator-destination" role="group" aria-label="Destino del mensaje">/)
  assert.match(panel, /<button type="button" id="operator-to-ticket" aria-pressed="false">Ticket<\/button><button type="button" id="operator-to-global" aria-pressed="true">Global<\/button>/)
  const details = panel.slice(panel.indexOf('<details id="operator-details">'), panel.indexOf('</details>'))
  assert.match(details, /Modelo: Claude/)
  assert.match(details, /Modo YOLO/)
  // The label sits with the message box, not in the panel heading.
  assert.ok(panel.indexOf('<span id="operator-ticket">') > panel.indexOf('<div id="operator-compose">'))
  assert.equal(panel.split('<textarea').length, 2, 'one composer in the markup: the rest are copies of it')
})

test('in a drawer the panel is as tall as the screen and the log takes what is left, never less than a few lines', async () => {
  const page = dashboardSource
  const drawer = /@media\(max-width:1100px\) \{[\s\S]*?#operator-chat \{ ([^}]*)\}/.exec(page)?.[1]
  assert.match(drawer, /height:calc\(100 \* var\(--dvh\)\)/)
  assert.match(drawer, /grid-template-rows:auto auto auto minmax\(120px,1fr\) auto auto auto auto/)
  assert.match(drawer, /overflow:auto/)
})

test('what a closed drawer would hide is counted for the button that opens it', async () => {
  const page = await operatorPage({jobs:[globalJob('root'), taskJob('DEMO-1', 'mine')]})
  const none = {unread:0, running:0, queued:0, notices:0, failed:false}
  assert.deepEqual(page.pending, none, 'history at first load is not news')
  page.ctx.operatorInView(false)
  await page.poll({jobs:[taskJob('DEMO-1', 'next', {status:'running', answer:undefined})]})
  assert.deepEqual(page.pending, {...none, unread:1, running:1}, 'even for the destination the label names')
  await page.poll({jobs:[taskJob('DEMO-1', 'next'), globalJob('other', {status:'queued', answer:undefined, threadId:uuid('d')})]})
  // The finished answer also has its "Ver" notice, which stays until closed.
  assert.deepEqual(page.pending, {...none, unread:2, queued:1, notices:1})
  // Looking changes neither who receives the next message nor what is written, and clears what was on screen.
  page.draft.value = 'a medio escribir'
  page.ctx.operatorInView(true)
  assert.equal(page.destination, 'task:DEMO-1')
  assert.equal(page.draft.value, 'a medio escribir')
  assert.deepEqual(page.pending, {...none, unread:1, queued:1, notices:1}, 'the other destination is still unread')
  page.toGlobal.onclick()
  assert.deepEqual(page.pending, {...none, queued:1, notices:1})
})

test('the button stops naming news the panel cannot show: the chat of a ticket that is not open', async () => {
  const page = await operatorPage()
  page.ctx.operatorInView(false)
  await page.poll({jobs:[taskJob('DEMO-2', 'far', {status:'running', answer:undefined})]})
  await page.poll({jobs:[taskJob('DEMO-2', 'far'), looseJob('aside')]})
  assert.equal(page.pending.unread, 1, 'only the thread without a ticket, not even just arrived')
  // The other ticket keeps its notice, which says how to get there.
  assert.equal(page.pending.notices, 2)
  // Opening that ticket brings its chat into the panel, and its news into the count.
  page.open('DEMO-2')
  assert.equal(page.pending.unread, 2)
  // Opening what it counts clears it.
  page.ctx.operatorInView(true)
  assert.equal(page.pending.unread, 1)
  page.loose.value = uuid('c')
  page.loose.onchange()
  assert.equal(page.pending.unread, 0)
  page.ctx.operatorInView(false)
  assert.equal(page.pending.unread, 0)
})

test('the button stops naming news of a ticket that was closed since', async () => {
  const page = await operatorPage()
  page.ctx.operatorInView(false)
  await page.poll({jobs:[taskJob('DEMO-1', 'mine')]})
  assert.equal(page.pending.unread, 1)
  page.read(['DEMO-1'])
  assert.equal(page.pending.unread, 0)
})

test('news of a loose thread that was dropped since is not named any more', async () => {
  const page = await operatorPage({jobs:[looseJob('loose', {status:'running', answer:undefined})]})
  page.ctx.operatorInView(false)
  await page.poll({jobs:[looseJob('loose')]})
  assert.equal(page.pending.unread, 1)
  await page.poll({removed:['loose']})
  assert.equal(page.loose.hidden, true, 'the thread is gone')
  assert.equal(page.pending.unread, 0)
})

test('an unread thread without a ticket is offered while a ticket is open, and only choosing it moves the box', async () => {
  const page = await operatorPage({jobs:[looseJob('loose', {status:'running', answer:undefined})]})
  assert.equal(page.loose.hidden, true, 'nothing unread')
  page.draft.value = 'a medias'
  await page.poll({jobs:[looseJob('loose')]})
  assert.equal(page.loose.hidden, false)
  assert.match(page.loose.options[0].textContent, /· 1 sin leer/)
  assert.ok(page.loose.options.some(option => /#cccccccc · sin leer/.test(option.textContent)))
  assert.deepEqual([page.destination, page.draft.value, page.loose.value, page.ctx.selected], ['task:DEMO-1', 'a medias', '', 'DEMO-1'])
  page.loose.value = uuid('c')
  page.loose.onchange()
  assert.equal(page.label, 'Para: Hilo sin tarea #cccccccc')
  page.open('DEMO-1')
  assert.equal(page.loose.hidden, true, 'read: no picker over the ticket')
})

test('a failed update is named for the button until a read works again', async () => {
  const page = await operatorPage()
  const {fetch} = page.ctx
  page.ctx.operatorInView(false)
  page.ctx.fetch = () => Promise.resolve({ok:false, status:500, json:async () => ({})})
  await page.sync()
  assert.equal(page.$('#operator-error').hidden, false)
  assert.equal(page.pending.failed, true)
  page.ctx.fetch = fetch
  await page.sync()
  assert.equal(page.pending.failed, false)
})

test('notices count as pending until the person closes them', async () => {
  const page = await operatorPage()
  page.ctx.operatorInView(false)
  await page.act({type:'set_live', enabled:false})
  assert.equal(page.pending.notices, 1)
  page.button(page.notices[0], 'Cerrar').onclick()
  assert.equal(page.pending.notices, 0)
})

const twoThreads = () => [globalJob('root'), globalJob('second', {threadId:uuid('d'), text:'Otro tema', at:3})]

test('each global thread keeps its own draft, and so does a new message', async () => {
  const page = await operatorPage({ticket:'', jobs:twoThreads()})
  assert.equal(page.label, 'Para: Operador global · hilo nuevo')
  page.draft.value = 'tema nuevo'
  page.thread(0)
  assert.equal(page.label, 'Para: Operador global · hilo #aaaaaaaa')
  assert.equal(page.draft.value, '')
  page.draft.value = 'respuesta a'
  page.back()
  assert.equal(page.draft.value, 'tema nuevo')
  page.thread(1)
  assert.equal(page.label, 'Para: Operador global · hilo #dddddddd')
  assert.equal(page.draft.value, '')
  page.back()
  const rows = () => page.$('#operator-jobs').querySelectorAll('.thread-row').map(row => /borrador/.test(row.textContent))
  assert.deepEqual(rows(), [true, false], 'the row says which thread holds a draft')
  assert.equal(page.ctx.operatorEditing(), true)
  page.draft.value = ''
  assert.equal(page.ctx.operatorEditing(), true, 'a draft stored under a thread still holds the reload')
  page.thread(0)
  assert.equal(page.draft.value, 'respuesta a')

  // A stored draft whose thread is dropped is handed over in a notice.
  page.back()
  await page.poll({removed:['root']})
  assert.equal(page.label, 'Para: Operador global · hilo nuevo')
  const notice = page.notices.at(-1)
  assert.match(notice.textContent, /El hilo ya no está disponible/)
  page.button(notice, 'Ver borrador').onclick()
  assert.equal(notice.querySelector('textarea').value, 'respuesta a')
})

test('a thread that vanishes under a draft stays the destination until the person decides', async () => {
  const page = await operatorPage({ticket:'', jobs:twoThreads()})
  page.draft.value = 'para después'
  page.thread(0)
  page.draft.value = 'respuesta a medias'
  await page.poll({removed:['root']})
  assert.equal(page.label, 'Para: Operador global · hilo #aaaaaaaa')
  assert.equal(page.draft.value, 'respuesta a medias')
  assert.equal(page.bar.shown, true)
  assert.match(page.bar.textContent, /El hilo ya no está disponible/)
  assert.equal(page.submit.disabled, true)
  await page.send(page.draft.value)
  assert.equal(page.requests.length, 0)
  // Erasing the text does not move the box by itself either.
  page.draft.value = ''
  await page.poll({jobs:[globalJob('third', {threadId:uuid('e'), at:5})]})
  assert.equal(page.label, 'Para: Operador global · hilo #aaaaaaaa')

  page.draft.value = 'respuesta a medias'
  page.button(page.bar, 'Usar en un hilo nuevo').onclick()
  assert.equal(page.label, 'Para: Operador global · hilo nuevo')
  assert.equal(page.draft.value, 'para después\nrespuesta a medias', 'the new message draft is not overwritten')
  assert.equal(page.submit.disabled, false)
  assert.equal(page.bar.shown, false)
  assert.equal(page.requests.length, 0, 'moving the text does not send it')
  page.send(page.draft.value)
  assert.deepEqual(page.requests[0].body, {text:'para después\nrespuesta a medias', scope:'global'})
})

test('leaving a vanished thread keeps its draft, and an empty box moves to a new message saying so', async () => {
  const left = await operatorPage({ticket:'', jobs:twoThreads()})
  left.thread(0)
  left.draft.value = 'no perder'
  await left.poll({removed:['root']})
  left.button(left.bar, '×').onclick()
  assert.equal(left.label, 'Para: Operador global · hilo nuevo')
  assert.equal(left.draft.value, '')
  left.button(left.notices.at(-1), 'Ver borrador').onclick()
  assert.equal(left.notices.at(-1).querySelector('textarea').value, 'no perder')

  const empty = await operatorPage({ticket:'', jobs:twoThreads()})
  empty.thread(0)
  await empty.poll({removed:['root']})
  assert.equal(empty.label, 'Para: Operador global · hilo nuevo')
  assert.match(empty.$('#operator-alerts').textContent, /El hilo ya no está disponible\. Ahora escribes un mensaje nuevo\./)
})

test('a remembered thread the server no longer has does not leave the box stuck', async () => {
  const page = await operatorPage({ticket:'', thread:uuid('f')})
  assert.equal(page.label, 'Para: Operador global · hilo nuevo')
  assert.equal(page.notices.length, 0)
  page.send('sigo')
  assert.deepEqual(page.requests[0].body, {text:'sigo', scope:'global'})
})

test('a returning request opens its thread without taking the focus from another box', async () => {
  const away = await operatorPage({ticket:''})
  away.draft.focus()
  const sent = away.send('tema nuevo')
  const other = away.elsewhere()
  away.requests[0].reply()
  await sent
  assert.equal(away.label, 'Para: Operador global · hilo #sent-1')
  assert.equal(away.ctx.document.activeElement, other)

  const still = await operatorPage({ticket:''})
  still.draft.focus()
  const reply = still.send('tema nuevo')
  still.requests[0].reply()
  await reply
  assert.equal(still.ctx.document.activeElement, still.draft)
})

test('the operator closing a conversation does not take the focus either', async () => {
  const source = dashboardSource
  for (const person of ['was already elsewhere', 'moves during the wait', 'is nowhere', 'is in the conversation']) {
    const page = await operatorPage()
    const row = page.ctx.document.createElement('a')
    let arrive
    const query = page.ctx.document.querySelector
    const pane = page.ctx.document.createElement('div'), reading = page.ctx.document.createElement('textarea')
    pane.append(reading)
    page.root.append(pane)
    Object.assign(page.ctx, {history:{state:{crew:{back:1}}}, threadPane:pane, openSupervisor:{hidden:true}})
    page.ctx.document.querySelector = selector => selector === '#narrative-heading' ? row : query(selector)
    runInNewContext(pageFunction(source, 'focusNarrative'), page.ctx)
    // Like history.go: the page closes the conversation, and focuses its row, only once the browser arrives.
    page.ctx.closeThread = () => {
      page.ctx.leaving = new Promise(resolve => { arrive = () => { page.ctx.focusNarrative('s'); page.ctx.leaving = null; resolve() } })
    }
    let typing = person === 'was already elsewhere' ? page.elsewhere() : null
    if (person === 'is in the conversation') reading.focus()
    const acting = page.act({type:'select_session', ticket:'DEMO-1', sessionId:''})
    await settle()
    if (person === 'moves during the wait') typing = page.elsewhere()
    arrive()
    await acting
    assert.equal(page.ctx.document.activeElement, typing ?? row, person)
  }
})

test('data that closes the open ticket says so, lands on a new message and hands over the ticket draft', async () => {
  const page = await operatorPage({jobs:twoThreads()})
  page.toGlobal.onclick()
  page.thread(0)
  page.toTicket.onclick()
  page.draft.value = 'para el ticket'
  page.close(['DEMO-1'])
  assert.equal(page.label, 'Para: Operador global · hilo nuevo')
  assert.equal(page.draft.value, '')
  page.repaint()
  assert.equal(page.notices.length, 1)
  const notice = page.notices[0]
  assert.match(notice.textContent, /DEMO-1 se cerró\. Ahora escribes al operador global\./)
  assert.equal(page.ctx.operatorEditing(), true, 'the draft holds the reload while its notice is on screen')
  page.button(notice, 'Ver borrador').onclick()
  assert.equal(notice.querySelector('textarea').value, 'para el ticket')
  assert.equal(page.$('#operator-alerts').style.maxHeight, '40px', 'the list makes room for the whole notice')
  assert.equal(page.ctx.operatorEditing(), true)
  page.button(notice, 'Cerrar').onclick()
  assert.equal(page.ctx.operatorEditing(), false, 'a draft nobody can see does not hold the reload')

  const bare = await operatorPage()
  bare.close(['DEMO-1'])
  assert.match(bare.notices[0].textContent, /DEMO-1 se cerró\. Ahora escribes al operador global\./)
  assert.equal(bare.button(bare.notices[0], 'Ver borrador'), undefined)
  assert.equal(bare.ctx.operatorEditing(), false)

  // Already writing to the global operator: the thread being read stays, only the stranded draft is named.
  const global = await operatorPage({jobs:twoThreads()})
  global.draft.value = 'borrador del ticket'
  global.toGlobal.onclick()
  global.thread(0)
  global.close(['DEMO-1'])
  assert.equal(global.label, 'Para: Operador global · hilo #aaaaaaaa')
  assert.match(global.notices[0].textContent, /DEMO-1 se cerró\./)
  assert.doesNotMatch(global.notices[0].textContent, /Ahora escribes/)
  assert.ok(global.button(global.notices[0], 'Ver borrador'))
})

test('two tickets regrouped into one: the text under the person stays and the other draft goes to the notice', async () => {
  for (const own of ['de B', '']) {
    const page = await operatorPage()
    page.draft.value = 'de A'
    page.open('DEMO-2')
    page.draft.value = own
    page.draft.focus()
    if (own) page.draft.setSelectionRange(1, 3)
    page.ctx.taskKey = key => ['DEMO-1', 'DEMO-2'].includes(key) ? 'DEMO-3' : key
    page.ctx.selected = 'DEMO-3'
    page.repaint()
    assert.equal(page.label, 'Para: Ticket DEMO-3')
    assert.equal(page.draft.value, own)
    assert.equal(page.ctx.document.activeElement, page.draft, 'box of ' + (own || 'no text'))
    if (own) assert.deepEqual([page.draft.selectionStart, page.draft.selectionEnd], [1, 3])
    const notice = page.notices.find(line => /DEMO-1 ahora es parte de DEMO-3/.test(line.textContent))
    page.button(notice, 'Ver borrador').onclick()
    assert.equal(notice.querySelector('textarea').value, 'de A')
  }
})

test('a ticket absorbed into the one being written to does not put its draft in that box', async () => {
  const page = await operatorPage()
  page.draft.value = 'de A'
  page.open('DEMO-2')
  page.draft.focus()
  page.regroup('DEMO-1', 'DEMO-2')
  assert.equal(page.draft.value, '')
  assert.equal(page.ctx.document.activeElement, page.draft)
  const notice = page.notices.at(-1)
  page.button(notice, 'Ver borrador').onclick()
  assert.equal(notice.querySelector('textarea').value, 'de A')
})

test('a view over a closed ticket writes to global, keeps the thread and hands over the ticket draft', async () => {
  const page = await operatorPage({jobs:twoThreads()})
  page.read(['DEMO-1'])
  page.open('DEMO-1')
  page.toGlobal.onclick()
  page.thread(0)
  page.toTicket.onclick()
  page.draft.value = 'para A'
  page.ctx.view = 'progress'
  page.repaint()
  assert.equal(page.label, 'Para: Operador global · hilo #aaaaaaaa')
  const notice = page.notices.at(-1)
  assert.match(notice.textContent, /DEMO-1 se cerró\./)
  assert.doesNotMatch(notice.textContent, /Ahora escribes/)
  page.button(notice, 'Ver borrador').onclick()
  assert.equal(notice.querySelector('textarea').value, 'para A')
})

// The box on DEMO-2, the notice of DEMO-1 open and read.
async function readingNotice() {
  const page = await operatorPage()
  page.draft.value = 'para A'
  page.open('DEMO-2')
  page.read(['DEMO-1'])
  const notice = page.notices[0]
  return {page, notice, show:() => {
    page.button(notice, 'Ver borrador').onclick()
    const copy = notice.querySelector('textarea')
    copy.focus()
    return copy
  }}
}

test('a notice being read stays when the operator opens its ticket', async () => {
  const {page, notice, show} = await readingNotice()
  const copy = show()
  page.open('DEMO-1')
  assert.equal(page.label, 'Para: Ticket DEMO-1 · cerrado')
  assert.ok(page.notices.includes(notice))
  assert.equal(page.ctx.document.activeElement, copy)
  page.elsewhere()
  page.repaint()
  assert.equal(page.notices.length, 0)
})

test('a notice being read is rewritten where it stands when its ticket is out of view again', async () => {
  for (const [name, again, text] of [
    ['the operator opens another ticket', page => page.open('DEMO-2'), /^DEMO-1 se cerró\.(?! Ahora)/],
    ['the ticket closes again', page => { page.read([]); page.read(['DEMO-1']) }, /^DEMO-1 se cerró\. Ahora escribes al operador global\./],
  ]) {
    for (const reading of ['the draft', 'the button']) {
      const {page, notice, show} = await readingNotice()
      let held = reading === 'the draft' ? show() : page.button(notice, 'Ver borrador')
      held.focus()
      page.open('DEMO-1')
      page.draft.value = 'para A, mejor'
      again(page)
      assert.deepEqual([page.notices.length, page.notices[0]], [1, notice], name)
      assert.equal(page.ctx.document.activeElement, held, name + ', ' + reading)
      assert.match(notice.textContent, text, name)
      if (reading === 'the button') held = show()
      assert.equal(held.value, 'para A, mejor', name + ', ' + reading)
      assert.equal(page.ctx.operatorEditing(), true)
    }
  }
})

test('a kept notice stops saying where the box went once the box is on that ticket', async () => {
  const closed = async () => {
    const page = await operatorPage()
    page.draft.value = 'para A'
    page.read(['DEMO-1'])
    const notice = page.notices[0]
    assert.match(notice.textContent, /DEMO-1 se cerró\. Ahora escribes al operador global\./)
    return {page, notice, close:page.button(notice, 'Cerrar')}
  }
  for (const [name, back] of [['opened again', page => page.open('DEMO-1')], ['reopened by the data', page => { page.read([]); page.open('DEMO-1') }]]) {
    const {page, notice, close} = await closed()
    close.focus()
    back(page)
    assert.match(page.label, /^Para: Ticket DEMO-1/, name)
    assert.deepEqual(page.notices, [notice], name)
    assert.equal(notice.querySelector('span').textContent, 'DEMO-1 se cerró.', name)
    assert.equal(page.ctx.document.activeElement, close, name)
  }
})

test('a notice being read takes the draft written since, and loses the one deleted since', async () => {
  const page = await operatorPage()
  page.read(['DEMO-1'])
  const notice = page.notices[0]
  const close = page.button(notice, 'Cerrar')
  close.focus()
  page.open('DEMO-1')
  page.draft.value = 'escrito después'
  page.open('DEMO-2')
  assert.deepEqual([page.notices.length, page.ctx.document.activeElement], [1, close])
  assert.ok(page.button(notice, 'Ver borrador'))
  page.open('DEMO-1')
  page.draft.value = ''
  page.open('DEMO-2')
  assert.equal(notice.textContent, 'DEMO-1 se cerró.Cerrar')
  assert.equal(page.ctx.document.activeElement, close)
})

test('the first read is not news: a closed ticket stays on screen and the remembered thread is kept', async () => {
  const page = await operatorPage({jobs:twoThreads(), thread:uuid('a')})
  page.ctx.hasLoaded = false
  page.read(['DEMO-1'])
  assert.equal(page.label, 'Para: Ticket DEMO-1 · cerrado')
  assert.equal(page.notices.length, 0)
  page.toGlobal.onclick()
  assert.equal(page.label, 'Para: Operador global · hilo #aaaaaaaa')
})

test('the notice being read stays when its ticket is opened, until the box writes to it or the focus leaves', async () => {
  for (const [name, leave] of Object.entries({'the focus leaves':page => { page.elsewhere(); page.repaint() },
    'the box goes to the ticket':page => page.toTicket.onclick()})) {
    const page = await operatorPage()
    page.draft.value = 'para el ticket'
    page.toGlobal.onclick()
    page.close(['DEMO-1'])
    const notice = page.notices[0]
    page.button(notice, 'Ver borrador').onclick()
    notice.querySelector('textarea').focus()
    page.open('DEMO-1')
    assert.equal(page.destination, 'global', name)
    assert.ok(page.notices.includes(notice), name)
    leave(page)
    assert.equal(page.notices.length, 0, name)
  }
})

test('a regrouped ticket keeps the choice of the person and takes its draft along', async () => {
  const chosen = await operatorPage()
  chosen.draft.value = 'uno'
  chosen.toGlobal.onclick()
  chosen.regroup('DEMO-1', 'DEMO-2')
  assert.equal(chosen.destination, 'global')
  assert.match(chosen.notices[0].textContent, /El borrador de DEMO-1 pasó a DEMO-2\./)
  chosen.toTicket.onclick()
  assert.equal(chosen.label, 'Para: Ticket DEMO-2')
  assert.equal(chosen.draft.value, 'uno')
  assert.equal(chosen.ctx.operatorEditing(), true)

  const writing = await operatorPage()
  writing.draft.value = 'uno'
  writing.regroup('DEMO-1', 'DEMO-2')
  assert.equal(writing.label, 'Para: Ticket DEMO-2')
  assert.equal(writing.draft.value, 'uno')
  assert.match(writing.notices[0].textContent, /DEMO-1 ahora es parte de DEMO-2\. Ahora escribes a Ticket DEMO-2\./)

  const taken = await operatorPage()
  taken.draft.value = 'del viejo'
  taken.open('DEMO-2')
  taken.draft.value = 'del nuevo'
  taken.open('DEMO-1')
  taken.regroup('DEMO-1', 'DEMO-2')
  assert.equal(taken.draft.value, 'del nuevo')
  const notice = taken.notices[0]
  taken.button(notice, 'Ver borrador').onclick()
  assert.equal(notice.querySelector('textarea').value, 'del viejo')
})

test('recovering the text of a regrouped or closed ticket keeps it readable in the notice', async () => {
  for (const change of [page => page.regroup('DEMO-1', 'DEMO-2'), page => page.close(['DEMO-1'])]) {
    const page = await operatorPage()
    const sent = page.send('seguimos')
    change(page)
    page.requests[0].fail()
    await sent
    const notice = page.notices.at(-1)
    page.button(notice, 'Recuperar texto').onclick()
    assert.equal(notice.querySelector('textarea')?.value, 'seguimos')
    assert.ok(page.notices.includes(notice))
    assert.equal(page.ctx.operatorEditing(), true)
  }
})

test('the hold on global after the operator opens a ticket ends when the person leaves it or opens one', async () => {
  const left = await operatorPage({ticket:''})
  await left.act({type:'select_ticket', ticket:'DEMO-2'})
  assert.equal(left.destination, 'global')
  left.open('')
  left.open('DEMO-2')
  assert.equal(left.destination, 'task:DEMO-2')

  const again = await operatorPage({ticket:''})
  await again.act({type:'select_ticket', ticket:'DEMO-2'})
  again.ctx.operatorTicketOpened()
  again.repaint()
  assert.equal(again.destination, 'task:DEMO-2')

  // What the person picked is theirs and stays.
  const picked = await operatorPage({ticket:''})
  await picked.act({type:'select_ticket', ticket:'DEMO-2'})
  picked.toGlobal.onclick()
  picked.open('')
  picked.open('DEMO-2')
  assert.equal(picked.destination, 'global')

  const page = dashboardSource
  assert.match(page, /operatorTicketOpened\(\);\s+if \(key !== selected \|\| etendo\) selectTicket\(key\)/)
})

test('notices keep their buttons together and the list ends on whole notices', async () => {
  const source = dashboardSource
  assert.match(source, /#operator-alerts \.operator-notice > span \{ flex:1 1 9em; min-width:0; \}/)
  assert.match(source, /#operator-alerts \.operator-notice > textarea \{ flex:1 1 100%;/)
  assert.match(source, /#operator-alerts \{ scroll-snap-type:y mandatory; \}/)
  const page = await operatorPage()
  const alerts = page.$('#operator-alerts')
  alerts.clientHeight = 101
  for (let index = 0; index < 4; index++) await page.act({type:'set_live', enabled:true})
  assert.equal(alerts.style.maxHeight, '84px', 'two whole notices, not two and a half')
})

// A ticket left open over the global thread, then closed by a read of the feed.
async function closedOverThread(jobs = twoThreads()) {
  const page = await operatorPage({jobs})
  page.toGlobal.onclick()
  page.thread(0)
  page.toTicket.onclick()
  page.read(['DEMO-1'])
  return page
}
const closedNotice = page => page.notices.filter(notice => /DEMO-1 se cerró/.test(notice.textContent))

test('a closed ticket the person opens again keeps the box, and the draft stays in view', async () => {
  const ways = {
    'a notice Ver':async page => {
      await page.poll({jobs:[taskJob('DEMO-1', 'late')]})
      page.button(page.notices.at(-1), 'Ver').onclick()
    },
    // The hashchange of Back selects the ticket and renders.
    'browser Back':async page => page.open('DEMO-1'),
  }
  for (const [way, reopen] of Object.entries(ways)) {
    const page = await closedOverThread()
    assert.equal(page.label, 'Para: Operador global · hilo nuevo', way)
    await reopen(page)
    assert.equal(page.label, 'Para: Ticket DEMO-1 · cerrado', way)
    assert.equal(closedNotice(page).length, 0, 'the notice that said the box had moved is gone: ' + way)
    page.draft.value = 'sigo acá'
    page.draft.focus()
    const box = page.draft
    assert.equal(page.ctx.operatorEditing(), true, way)
    page.read(['DEMO-1'])
    assert.equal(page.label, 'Para: Ticket DEMO-1 · cerrado', way)
    assert.equal(page.draft, box, way)
    assert.equal(page.draft.value, 'sigo acá', way)
    assert.equal(page.ctx.document.activeElement, box, way)

    // Leaving is the person's move: the draft is handed over, and nothing says the page moved the box.
    page.open('')
    assert.equal(closedNotice(page).length, 1, way)
    assert.doesNotMatch(closedNotice(page)[0].textContent, /Ahora escribes/, way)
    page.button(closedNotice(page)[0], 'Ver borrador').onclick()
    assert.equal(closedNotice(page)[0].querySelector('textarea').value, 'sigo acá', way)
  }
})

test('a ticket reopened by the data and closed again moves the box out loud, on a new message', async () => {
  const page = await closedOverThread()
  page.open('DEMO-1')
  page.toGlobal.onclick()
  page.thread(0)
  page.toTicket.onclick()
  page.draft.value = 'primero'
  page.read([])
  assert.equal(page.label, 'Para: Ticket DEMO-1')
  assert.equal(page.draft.value, 'primero')
  page.read(['DEMO-1'])
  assert.equal(page.label, 'Para: Operador global · hilo nuevo')
  assert.equal(closedNotice(page).length, 1, 'one notice, not one per close')
  assert.match(closedNotice(page)[0].textContent, /DEMO-1 se cerró\. Ahora escribes al operador global\./)
  page.button(closedNotice(page)[0], 'Ver borrador').onclick()
  assert.equal(closedNotice(page)[0].querySelector('textarea').value, 'primero')
})

test('opening a closed ticket that had no chat yet says nothing false, and can be recovered into', async () => {
  const page = await operatorPage({ticket:''})
  page.read(['DEMO-1'])
  page.open('DEMO-1')
  page.repaint()
  page.repaint()
  assert.equal(page.label, 'Para: Ticket DEMO-1 · cerrado')
  assert.equal(page.notices.length, 0)
  const sent = page.send('todavía sirve')
  assert.deepEqual(page.requests[0].body, {text:'todavía sirve', scope:'thread', task:'DEMO-1'})
  page.requests[0].fail()
  await sent
  page.button(page.notices[0], 'Recuperar texto').onclick()
  assert.equal(page.draft.value, 'todavía sirve', 'the box is on screen, so the text goes back to it')
  assert.equal(page.notices.length, 0)
})

test('the box leaves a ticket that is closed only when the close is news', async () => {
  const page = await operatorPage()
  page.read(['DEMO-1'])
  assert.equal(page.ctx.selected, '')
  page.open('DEMO-1')
  page.read(['DEMO-1', 'DEMO-2'])
  assert.equal(page.ctx.selected, 'DEMO-1')
  const source = dashboardSource
  assert.match(source, /= closeTickets\(closed\);/)
})

test('a regroup into a closed ticket lands on a new message and keeps the draft in the notice', async () => {
  for (const [name, prepare] of Object.entries({
    'the new key never had a chat':async () => {},
    'the new key was already retired':async page => {
      page.open('DEMO-2')
      page.draft.value = ''
      page.open('DEMO-1')
    },
  })) {
    const page = await operatorPage({jobs:[...twoThreads(), taskJob('DEMO-2', 'two', {threadId:uuid('e')})]})
    page.read(['DEMO-2'])
    await prepare(page)
    page.toGlobal.onclick()
    page.thread(0)
    page.toTicket.onclick()
    page.draft.value = 'uno'
    page.ctx.taskKey = key => key === 'DEMO-1' ? 'DEMO-2' : key
    page.read(['DEMO-2'])
    assert.equal(page.label, 'Para: Operador global · hilo nuevo', name)
    const notice = page.notices.find(item => /DEMO-1 ahora/.test(item.textContent))
    assert.match(notice.textContent, /DEMO-1 ahora es parte de DEMO-2, que está cerrado\. Ahora escribes al operador global\./, name)
    page.button(notice, 'Ver borrador').onclick()
    assert.equal(notice.querySelector('textarea').value, 'uno', name)
    page.open('DEMO-2')
    assert.equal(page.draft.value, '', 'nothing was carried into the closed chat: ' + name)
  }
})

test('a draft carried by a regroup takes the focus, caret and selection with it, only if they were there', async () => {
  const page = await operatorPage()
  page.draft.value = 'uno dos'
  page.draft.focus()
  page.draft.setSelectionRange(1, 4, 'backward')
  const old = page.draft
  page.regroup('DEMO-1', 'DEMO-2')
  assert.notEqual(page.draft, old)
  assert.equal(page.ctx.document.activeElement, page.draft)
  assert.deepEqual([page.draft.selectionStart, page.draft.selectionEnd, page.draft.selectionDirection], [1, 4, 'backward'])

  const away = await operatorPage()
  away.draft.value = 'uno dos'
  const other = away.elsewhere()
  away.regroup('DEMO-1', 'DEMO-2')
  assert.equal(away.ctx.document.activeElement, other)
})

test('archiving the ticket from its menu lands on a new message, and the draft is handed over', async () => {
  const page = await operatorPage({jobs:twoThreads()})
  page.toGlobal.onclick()
  page.thread(0)
  page.toTicket.onclick()
  page.draft.value = 'antes de archivar'
  // setArchived: before it leaves the ticket, then again when the list arrives.
  page.ctx.operatorTicketArchived()
  page.open('')
  assert.equal(page.label, 'Para: Operador global · hilo nuevo')
  page.ctx.hiddenSession = key => key === 'DEMO-1'
  page.repaint()
  assert.match(page.notices[0].textContent, /DEMO-1 se archivó\./)
  assert.equal(page.ctx.operatorEditing(), true)
  page.button(page.notices[0], 'Cerrar').onclick()
  assert.equal(page.ctx.operatorEditing(), false, 'an archived draft nobody sees does not hold the reload')

  const global = await operatorPage({jobs:twoThreads()})
  global.toGlobal.onclick()
  global.thread(0)
  global.ctx.operatorTicketArchived()
  assert.equal(global.label, 'Para: Operador global · hilo #aaaaaaaa', 'a box already on global keeps its thread')

  const source = dashboardSource
  assert.equal(source.match(/operatorTicketArchived\(\); selectTicket\(''\)/g)?.length, 2)
})

test('a ticket archived elsewhere keeps the box while it is on screen, and hands the draft over when left', async () => {
  const page = await operatorPage()
  page.draft.value = 'pendiente'
  page.ctx.hiddenSession = key => key === 'DEMO-1'
  page.repaint()
  assert.equal(page.label, 'Para: Ticket DEMO-1 · archivado')
  assert.equal(page.draft.value, 'pendiente')
  assert.equal(page.notices.length, 0)
  assert.equal(page.ctx.operatorEditing(), true)
  page.open('DEMO-2')
  assert.match(page.notices[0].textContent, /DEMO-1 se archivó\./)
  assert.doesNotMatch(page.notices[0].textContent, /Ahora escribes/)
  // Restored: the chat is reachable again and the notice goes once it is on screen.
  page.ctx.hiddenSession = () => false
  page.open('DEMO-1')
  assert.equal(page.label, 'Para: Ticket DEMO-1')
  assert.equal(page.draft.value, 'pendiente')
  assert.equal(page.notices.length, 0)
})

test('a thread dropped while writing to a ticket is named without claiming a new message', async () => {
  const page = await operatorPage({jobs:twoThreads()})
  page.toGlobal.onclick()
  page.thread(0)
  page.toTicket.onclick()
  await page.poll({removed:['root']})
  assert.match(page.notices[0].textContent, /El hilo ya no está disponible\./)
  assert.doesNotMatch(page.notices[0].textContent, /mensaje nuevo/)
})

test('text that compose cannot reach stays in the notice', async () => {
  const page = await operatorPage()
  const sent = page.send('para el uno')
  page.open('DEMO-2')
  page.requests[0].fail()
  await sent
  // A screen that does not move to the ticket: its box stays hidden.
  page.ctx.selectTicket = () => {}
  const notice = page.notices[0]
  page.button(notice, 'Recuperar texto').onclick()
  assert.equal(notice.querySelector('textarea').value, 'para el uno')
  assert.ok(page.notices.includes(notice))
})

test('the buttons of a notice stay in one group that does not wrap', async () => {
  const page = await operatorPage()
  const sent = page.send('algo')
  page.requests[0].fail()
  await sent
  const group = page.notices[0].querySelector('.operator-notice-actions')
  assert.deepEqual(group.querySelectorAll('button').map(button => button.textContent), ['Recuperar texto', 'Cerrar'])
  const source = dashboardSource
  assert.match(source, /#operator-alerts \.operator-notice-actions \{ flex:none; display:flex; flex-wrap:nowrap;/)
  assert.doesNotMatch(source, /\.operator-notice > button/)
})

// "Primeros pasos": the real buttons of the page, with and without the operator script behind them.
const guide = /const guideText = '([^']+)'/.exec(dashboardSource)[1]
const cut = (start, end) => dashboardSource.slice(dashboardSource.indexOf(start), dashboardSource.indexOf(end, dashboardSource.indexOf(start)))
function firstSteps(ctx, root) {
  const markup = [cut('<dialog id="first-steps"', '<dialog id="design-plan"'), cut('<button type="button" class="pill ghost" id="first-steps-open"', '</nav>'),
    cut('<section id="first-steps-empty"', '<section id="factory-conversation"')].join('').replace(/<svg.*?<\/svg>/g, '')
  root.append(parse(markup, root.doc))
  const dialog = root.querySelector('#first-steps')
  dialog.showModal = () => { dialog.open = true }
  dialog.close = () => { dialog.open = false }
  runInNewContext(cut('// first-steps:start', '// first-steps:end') + '\nthis.renderFirstSteps = renderFirstSteps', ctx)
  return dialog
}
async function operatorFirstSteps(jobs = []) {
  const page = await operatorPage({jobs})
  const drawers = []
  page.ctx.setDrawer = name => drawers.push(name)
  const dialog = firstSteps(page.ctx, page.root)
  return Object.assign(page, {drawers, dialog, choose:(id = '#first-steps-open') => page.$(id).onclick()})
}
const guideJob = (id, extra) => globalJob(id, {text:guide, ...extra})

test('without the operator, "Primeros pasos" shows the written guide', () => {
  const root = new Node('#root', {active:null})
  const ctx = {document:{documentElement:{dataset:{}}, querySelector:selector => root.querySelector(selector)},
    hasLoaded:true, selected:'', flowTemplates:{}}
  const dialog = firstSteps(ctx, root)
  for (const id of ['#first-steps-open', '#first-steps-start']) {
    dialog.close()
    assert.equal(root.querySelector(id).getAttribute('aria-haspopup'), 'dialog')
    root.querySelector(id).onclick()
    assert.equal(dialog.open, true)
  }
  assert.equal(ctx.renderFirstSteps(true, []), true)
  assert.equal(root.querySelector('#first-steps-empty').hidden, false)
  assert.equal(ctx.renderFirstSteps(true, ['DEMO-1']), false)
  assert.equal(root.querySelector('#first-steps-empty').hidden, true)
})

test('with the operator, "Primeros pasos" sends the guide once on Global and reopens its thread', async () => {
  assert.ok(guide.length < 600)
  const page = await operatorFirstSteps()
  assert.equal(page.$('#first-steps-open').getAttribute('aria-controls'), 'operator-chat')
  assert.equal(page.$('#first-steps-start').textContent, 'Empezar con el operador')
  const sending = page.choose()
  await settle()
  // Choosing it again while it is on its way sends nothing more.
  page.choose('#first-steps-start')
  await settle()
  assert.deepEqual(page.requests.map(request => request.body), [{text:guide, scope:'global'}])
  page.requests[0].reply()
  await sending
  assert.equal(page.dialog.open, undefined)
  assert.deepEqual([...new Set(page.drawers)], ['operator'])
  assert.equal(page.destination, 'global')
  assert.equal(page.bar.shown, true, 'its thread is open')
  page.back()
  assert.equal(page.bar.shown, false)
  await page.choose('#first-steps-start')
  assert.equal(page.requests.length, 1)
  assert.equal(page.bar.shown, true)
})

test('a guide already in the job list is opened, not sent again', async () => {
  // One turn that got going is enough, whatever happened to the others.
  const page = await operatorFirstSteps([guideJob('g1'), globalJob('g2', {parentId:'g1', status:'failed', at:2})])
  await page.choose()
  assert.equal(page.requests.length, 0)
  assert.equal(page.destination, 'global')
  assert.equal(page.bar.shown, true)
})

test('a guide whose every turn failed or was cancelled is sent again in the same thread', async () => {
  const page = await operatorFirstSteps([guideJob('g1', {status:'failed', answer:''}), guideJob('g2', {parentId:'g1', status:'cancelled', answer:'', at:2})])
  const sending = page.choose()
  await settle()
  assert.deepEqual(page.requests.map(request => request.body), [{text:guide, parentId:'g2'}])
  page.requests[0].reply({threadId:uuid('a')})
  await sending
  assert.equal(page.bar.shown, true)
})

test('a guide that could not be sent says so and can be chosen again', async () => {
  const page = await operatorFirstSteps()
  const failed = page.choose()
  await settle()
  page.requests[0].fail()
  await failed
  assert.match(page.notices[0].textContent, /Pulsa «Primeros pasos» para reintentar\. sin conexión/)
  page.choose()
  await settle()
  assert.equal(page.requests.length, 2)
  assert.equal(page.notices.length, 0)
})
