// Opening, reading and leaving an agent conversation: history entries, focus, Escape, following and new messages.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'
import {runInContext, runInNewContext} from 'node:vm'

const html = await readFile(new URL('./index.html', import.meta.url), 'utf8')
const section = (start, end) => {
  const from = html.indexOf(start), to = html.indexOf(end, from)
  assert.ok(from >= 0 && to > from, start + ' … ' + end)
  return html.slice(from, to)
}
const source = [
  section('function ticketFromUrl()', 'let optimization ='),
  section('function selectTicket(', 'function element(tag'),
  section('function recordKey(', 'function renderTaskPullRequests'),
  section('// conversation-history:start', '// conversation-history:end'),
  section("let renderedSession = '';", 'const threadRows'),
  section('const openRow = ', '// Steps with no readable transcript'),
  'this.openRow = openRow;',
  'this.sidebar = key => { const button = {};',
  section('  button.onclick = () => {\n    roleChoice', '  return button;'),
  'button.onclick(); };',
  section('function closeThread()', 'const operatorPane'),
  section('function closeTickets(', 'async function load()'),
  section('  function apply(action) {', '  // Update local elapsed labels'),
  // The handlers, the hashchange listener and the first render of the page.
  section('threadBack.onclick', 'function renderRunnerVersion'),
].join('\n')

// What render() does about a ticket opened while a conversation was open, and whether the ticket has a design.
const pick = section('  if (followThread && hasLoaded) {', '  supervisorMessages = selected')
const picking = section('function rememberedThread(', 'function selectTicket(') + section('function hasDesign(run)', 'const designKey')

const uuid = n => '0000000' + n + '-0000-4000-8000-00000000000' + n
const S1 = uuid(1), S2 = uuid(2)
const app = 'http://crew.test/p/'
const conversation = (session = S1, ticket = 'DEMO-1') => '#ticket=' + ticket + '&session=' + session
const list = '#ticket=DEMO-1'

/** Session history as the browser keeps it: traversals and fragment navigations arrive later. */
function browser(hash) {
  const entries = [{url:app + hash, state:null}], listeners = {}, queue = []
  let at = 0
  const emit = (type, event = {}) => { for (const handler of [...listeners[type] ?? []]) handler(event) }
  const arrive = old => { emit('popstate'); if (new URL(old).hash !== new URL(entries[at].url).hash) emit('hashchange', {oldURL:old, newURL:entries[at].url}) }
  const write = (state, url) => ({state:structuredClone(state), url:url === undefined ? entries[at].url : new URL(url, entries[at].url).href})
  const location = {
    get href() { return entries[at].url },
    get hash() { return new URL(entries[at].url).hash },
    set hash(value) {
      const old = entries[at].url, url = new URL(old)
      url.hash = value
      if (url.href === old) return
      entries.splice(++at, Infinity, {url:url.href, state:null})
      queue.push(() => arrive(old))
    },
  }
  const history = {
    get state() { return entries[at].state },
    pushState(state, _, url) { const entry = write(state, url); entries.splice(++at, Infinity, entry) },
    replaceState(state, _, url) { entries[at] = write(state, url) },
    go(delta) {
      queue.push(() => {
        assert.ok(entries[at + delta], 'left the app')
        const old = entries[at].url
        at += delta
        arrive(old)
      })
    },
  }
  return {entries, location, history, emit,
    on:(type, handler, options) => {
      const list = listeners[type] ??= []
      const once = event => { list.splice(list.indexOf(once), 1); handler(event) }
      list.push(options?.once ? once : handler)
    },
    reset:() => { for (const type of Object.keys(listeners)) delete listeners[type] },
    back() { history.go(-1); this.settle() },
    /** The person's Back or Forward button: the address changes at once, its events arrive later. */
    press(delta) { const old = entries[at].url; at += delta; queue.push(() => arrive(old)) },
    forward() { history.go(1); this.settle() },
    settle() { while (queue.length) queue.shift()() },
    get at() { return at },
    get hash() { return location.hash },
  }
}

class FakeNode {
  children = []
  dataset = {}
  hidden = false
  writes = 0
  listeners = {}
  classList = {toggle:() => {}}
  constructor(doc, tag, text = '') { this.doc = doc; this.tag = tag; this.text = text }
  get textContent() { return this.text + this.children.map(child => child.textContent).join('') }
  set textContent(value) { this.text = String(value); this.children = []; this.writes++ }
  append(...items) {
    for (const item of items) {
      const node = item instanceof FakeNode ? item : new FakeNode(this.doc, '#text', String(item))
      node.parent = this
      this.children.push(node)
    }
  }
  replaceChildren(...items) { this.children = []; this.text = ''; this.writes++; this.append(...items) }
  setAttribute(name, value) { this[name] = value }
  addEventListener(type, handler) { (this.listeners[type] ??= []).push(handler) }
  emit(type) { for (const handler of this.listeners[type] ?? []) handler({target:this}) }
  contains(node) { return node === this || this.children.some(child => child.contains(node)) }
  closest(selector) {
    for (let node = this; node; node = node.parent) if (selector === 'details:not([open])' && node.tag === 'details' && !node.open) return node
    return null
  }
  // A closed disclosure does not take the focus of what it hides.
  focus(options) { this.focusOptions = options; if (!this.closest('details:not([open])')) this.doc.active = this }
}

/** A scroller 400px tall whose content the test or the drawing sets. */
class Scroller extends FakeNode {
  clientHeight = 400
  content = 0
  top = 0
  get scrollHeight() { return Math.max(this.clientHeight, this.content) }
  get scrollTop() { return Math.min(this.top, this.scrollHeight - this.clientHeight) }
  set scrollTop(value) { this.top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)) }
  get end() { return this.scrollHeight - this.clientHeight }
  /** The reader scrolls: the page hears it. */
  scroll(top) { this.scrollTop = top; this.emit('scroll') }
}

const message = (sessionId, n) => ({type:'message', agent:'qa', session:'DEMO-1', sessionId, time:'2026-01-01T10:' + String(n).padStart(2, '0') + ':00Z', text:'mensaje ' + n})
const thread = (sessionId, count) => ({sessionId, session:'DEMO-1', agent:'qa', run:1,
  events:Array.from({length:count}, (_, n) => message(sessionId, n)), step:{status:'Terminó'}})

function open(hash = list, {nav = browser(hash), loaded = true, live = true, count = 10, picks = false, ...globals} = {}) {
  nav.reset()
  const doc = {active:null}
  const node = (tag = 'div', css = '') => Object.assign(new FakeNode(doc, tag), css && {className:css})
  const nodes = new Map()
  const byId = id => { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id) }
  const threadPane = Object.assign(node('section'), {hidden:true})
  const feed = new Scroller(doc, 'div'), nativeFeed = new Scroller(doc, 'div')
  feed.content = 2000
  const threadBack = node('button'), supervisorDraft = Object.assign(node('textarea'), {value:''})
  const supervisorForm = Object.assign(node('form'), {hidden:true})
  threadPane.append(threadBack, byId('native-heading'), nativeFeed, supervisorForm)
  supervisorForm.append(supervisorDraft)
  const rows = [S1, S2].map(id => Object.assign(node('a'), {dataset:{thread:id}}))
  const threads = [thread(S1, count), thread(S2, 3)]
  const body = node('body')
  const ctx = {
    URL, URLSearchParams, Promise, location:nav.location, history:nav.history,
    window:{addEventListener:nav.on}, addEventListener:nav.on,
    document:{body, get activeElement() { return doc.active ?? body },
      querySelector:selector => byId(selector.slice(1)), querySelectorAll:() => rows},
    element:(tag, text, className) => Object.assign(new FakeNode(doc, tag, text ?? ''), className && {className}),
    requestAnimationFrame:run => run(), setTimeout:() => {},
    etendo:false, selected:'', chosenSession:'', followThread:false, pickedThread:'', roleChoice:'', hasLoaded:loaded, closedTickets:new Set(),
    taskKey:key => key, supervisorMessages:[], usage:{}, placements:{}, cache:{native:new Map()},
    threadPane, threadBack, nativeHeading:byId('native-heading'), feed, nativeFeed, nativeTimeline:node(), openSupervisor:node('button'), switchSupervisor:node('button'),
    supervisorForm, supervisorDraft, live:{checked:live}, activity:{checked:true}, conversationRole:{value:''},
    presentMessages:events => events, bundleTools:events => events,
    sync:(container, events) => { nativeFeed.content = events.length * 100 },
    mascot:() => node('svg'), roleLabel:name => name, formatTime:value => value,
    executionState:step => [step.status, ''], stageOf:() => '', activityStamp:step => step?.stamp ?? '',
    statusLabel:label => Object.assign(new FakeNode(doc, 'span', label)),
    operatorSelectionChanged() {}, operatorTicketOpened() {}, rememberThread() {}, renderThreadList() {}, renderUsage() {}, renderInstructions() {},
    renderQuestions() {}, refreshQuestions() {}, renderNativeRecord() {}, showTicketMenu() {}, sessionMenuVisible:() => false,
    project:'demo', ticketOk:/^[\w.-]*$/, note() {}, scheduleState() {}, acks:[], leftover:null,
    ...globals,
  }
  const params = new URLSearchParams(nav.hash.slice(1))
  ctx.selected = params.get('ticket') ?? ''
  ctx.chosenSession = params.get('session') ?? ''
  ctx.ticketNow = () => ctx.selected
  ctx.claudeThreads = () => threads
  // The page's own render does far more; only what the conversation depends on is kept.
  let drawn = ctx.selected
  ctx.render = force => {
    ;(ctx.followListPlace ?? ctx.keepListPlace)()
    // Another ticket's list is another list: its scroll starts over.
    if (drawn !== ctx.selected) feed.scrollTop = 0
    drawn = ctx.selected
    if (new URLSearchParams(nav.hash.slice(1)).has('view')) return
    if (picks) runInContext(pick, ctx)
    ctx.renderNative(threads, force)
  }
  if (picks) Object.assign(ctx, {tickets:[], view:{threads}, lastThreads:new Map(), projectPath:'',
    sessionStorage:{getItem:() => null, setItem() {}}})
  runInNewContext(picks ? source + '\n' + picking : source, ctx)
  return {
    ctx, nav, threadPane, feed, nativeFeed, rows, threads, supervisorDraft, supervisorForm,
    node:byId,
    get focused() { return doc.active },
    focus:target => { doc.active = target },
    heading:() => byId('native-heading'),
    sidebar:key => ctx.sidebar(key),
    jump:() => threadPane.children.find(child => child.className === 'jump-latest'),
    /** A click on a conversation row. */
    open(session = S1, ticket = 'DEMO-1') {
      doc.active = rows.find(row => row.dataset.thread === session)
      ctx.openRow({button:0, preventDefault() {}}, {id:session, session:ticket})
    },
    back() { doc.active = threadBack; threadBack.onclick(); nav.settle() },
    escape(extra) {
      let prevented = 0
      threadPane.onkeydown({key:'Escape', preventDefault:() => prevented++, ...extra})
      nav.settle()
      return prevented
    },
    refresh() { ctx.render() },
    /** A read of the feed that names these tickets as closed, and what load() draws then. */
    close(...tickets) { const after = ctx.closeTickets(new Set(tickets)); ctx.render(); after?.() },
    add(n, type = 'message') {
      const events = threads[0].events
      for (let i = 0; i < n; i++) events.push({...message(S1, events.length), type})
      ctx.render()
    },
  }
}

test('opening from the list adds one entry, and Volver goes back over it', () => {
  const page = open()
  page.feed.scrollTop = 700
  page.open()
  assert.equal(page.nav.entries.length, 2)
  assert.equal(page.nav.hash, conversation())
  assert.equal(page.threadPane.hidden, false)
  assert.equal(page.focused, page.heading())
  // The list behind is hidden meanwhile and loses its place.
  page.feed.top = 0
  // A second press before the browser arrives must not go back twice.
  page.ctx.threadBack.onclick()
  page.back()
  assert.equal(page.nav.entries.length, 2)
  assert.equal(page.nav.at, 0)
  assert.equal(page.nav.hash, list)
  assert.equal(page.threadPane.hidden, true)
  assert.equal(page.focused, page.rows[0])
  assert.equal(page.feed.scrollTop, 700)
  // Forward and back again lead to the same two places.
  page.nav.forward()
  assert.equal(page.threadPane.hidden, false)
  assert.equal(page.focused, page.heading())
  page.back()
  assert.deepEqual([page.nav.at, page.nav.entries.length, page.threadPane.hidden], [0, 2, true])
})

test('the browser Back leads to the same list, focus and scroll', () => {
  const page = open()
  page.feed.scrollTop = 700
  page.open(S2)
  page.feed.top = 0
  page.nav.back()
  assert.equal(page.nav.hash, list)
  assert.equal(page.focused, page.rows[1])
  assert.equal(page.feed.scrollTop, 700)
})

test('Volver from a link opened directly replaces the entry and shows the list', () => {
  const page = open(conversation())
  assert.equal(page.threadPane.hidden, false)
  assert.equal(page.focused, page.heading())
  page.back()
  assert.equal(page.nav.entries.length, 1)
  assert.equal(page.nav.hash, list)
  assert.equal(page.threadPane.hidden, true)
  assert.equal(page.focused, page.rows[0])
})

test('a reload keeps the way back', () => {
  const first = open()
  first.open()
  const reloaded = open(undefined, {nav:first.nav})
  reloaded.back()
  assert.deepEqual([reloaded.nav.at, reloaded.nav.entries.length, reloaded.nav.hash], [0, 2, list])
})

test('stage links and Ver conversación are gone back over to the list', () => {
  const page = open()
  page.ctx.location.hash = conversation()
  page.nav.settle()
  assert.equal(page.focused, page.heading())
  page.back()
  assert.deepEqual([page.nav.at, page.nav.hash], [0, list])

  // From one conversation to another and then Volver: the list, not the conversation before.
  page.ctx.location.hash = conversation()
  page.nav.settle()
  page.ctx.location.hash = conversation(S2)
  page.nav.settle()
  page.back()
  assert.deepEqual([page.nav.at, page.nav.hash], [0, list])
  // The browser's own Back still walks them one by one, and Volver works from each.
  page.nav.forward()
  page.nav.forward()
  page.nav.back()
  assert.equal(page.nav.hash, conversation())
  page.back()
  assert.deepEqual([page.nav.at, page.nav.hash], [0, list])
})

test('with no list of this ticket behind, Volver stays in place', () => {
  for (const from of ['#view=progress', '#ticket=DEMO-2']) {
    const page = open(from)
    page.ctx.location.hash = conversation()
    page.nav.settle()
    page.back()
    assert.deepEqual([page.nav.at, page.nav.entries.length, page.nav.hash], [1, 2, list], from)
    assert.equal(page.threadPane.hidden, true, from)
  }
})

test('a conversation opened from the list of all tasks goes back to it, where it was and as filtered', () => {
  const ways = {Volver:page => page.back(), Escape:page => page.escape(), 'browser Back':page => page.nav.back()}
  for (const [way, leave] of Object.entries(ways)) {
    const page = open('#')
    page.ctx.roleChoice = 'qa'
    page.feed.scrollTop = 900
    page.open(S1)
    assert.equal(page.nav.hash, conversation(), way)
    // Inside the ticket the filter of all tasks does not apply.
    assert.equal(page.ctx.roleChoice, '', way)
    leave(page)
    assert.equal(page.nav.at, 0, way)
    assert.deepEqual([page.ctx.selected, page.ctx.chosenSession, page.ctx.roleChoice], ['', '', 'qa'], way)
    assert.equal(page.feed.scrollTop, 900, way)
    assert.equal(page.focused, page.rows[0], way)
  }
})

test('a list written over behind a conversation: Volver still shows the list it came from', () => {
  for (const [from, ticket] of [[list, 'DEMO-1'], ['#', '']]) {
    const page = open(from)
    page.open(S1)
    page.back()
    // Another ticket chosen in the sidebar is written over the list entry, then the browser goes Forward.
    page.ctx.selectTicket('DEMO-2')
    page.ctx.saveSelection()
    page.ctx.render(true)
    page.nav.forward()
    assert.equal(page.nav.hash, conversation(), from)
    page.back()
    assert.deepEqual([page.nav.at, page.nav.entries.length], [0, 2], from)
    assert.equal(page.ctx.selected, ticket, from)
    assert.equal(page.nav.hash, ticket ? list : '', from)
    assert.equal(page.threadPane.hidden, true, from)
    assert.equal(page.focused, page.rows[0], from)
    page.nav.forward()
    page.back()
    assert.deepEqual([page.nav.at, page.ctx.selected], [0, ticket], from)
  }
})

test('a list scroll saved for one ticket is not applied to another', () => {
  const page = open()
  page.feed.scrollTop = 700
  page.open()
  page.ctx.location.hash = '#view=progress&ticket=DEMO-1'
  page.nav.settle()
  page.ctx.location.hash = conversation(S2, 'DEMO-2')
  page.nav.settle()
  page.back()
  assert.equal(page.ctx.selected, 'DEMO-2')
  assert.equal(page.threadPane.hidden, true)
  assert.equal(page.feed.scrollTop, 0)
})

test('writing the address again keeps the way back, and the follow choice survives it', () => {
  const page = open()
  page.open()
  page.ctx.live.checked = false
  page.ctx.live.onchange()
  page.back()
  assert.deepEqual([page.nav.at, page.nav.entries.length], [0, 2])
  assert.equal(page.ctx.live.checked, false)
  assert.equal(page.nav.hash, list + '&live=0')
})

test('another ticket written over a conversation has no list of its own behind', () => {
  const page = open()
  page.open()
  page.ctx.selectTicket('DEMO-2')
  page.ctx.saveSelection()
  assert.equal(page.nav.history.state.crew.back, 0)
})

test('opening what is already open adds no entry', () => {
  const page = open()
  page.open()
  page.ctx.saveSelection({push:true})
  assert.equal(page.nav.entries.length, 2)
  page.back()
  assert.equal(page.nav.at, 0)
})

test('going back onto the same address does not leave Volver stuck', () => {
  const page = open()
  page.open()
  // The list entry behind was written over with this very conversation.
  page.nav.entries[0].url = page.nav.entries[1].url
  page.back()
  assert.deepEqual([page.nav.at, page.nav.hash, page.threadPane.hidden], [0, list, true])
  assert.equal(page.focused, page.rows[0])
})

test('a source row in the closed history is shown to take the focus back', () => {
  const page = open()
  page.open()
  const details = Object.assign(page.ctx.element('details'), {open:false})
  details.append(page.rows[0])
  page.back()
  assert.equal(details.open, true)
  assert.equal(page.focused, page.rows[0])
})

test('the operator closing a conversation goes back too, without taking the focus, and its next action waits', async () => {
  const page = open()
  page.open()
  const elsewhere = page.ctx.element('textarea')
  page.focus(elsewhere)
  const actions = [{id:'1', project:'demo', ticket:'DEMO-1', type:'select_session', sessionId:''},
    {id:'2', project:'demo', ticket:'DEMO-1', type:'select_session', sessionId:S2}]
  page.ctx.call = async () => ({ok:true, json:async () => ({actions})})
  const pulling = page.ctx.pull()
  await new Promise(setImmediate)
  assert.equal(page.ctx.acks.length, 1)
  page.nav.settle()
  await pulling
  assert.equal(page.focused, elsewhere)
  assert.deepEqual(page.nav.entries.map(entry => new URL(entry.url).hash), [list, conversation(S2)])
})

test('Escape does nothing while the supervisor draft has text and closes otherwise', () => {
  const page = open()
  page.open()
  page.supervisorForm.hidden = false
  page.supervisorDraft.value = 'una pregunta a medias'
  assert.equal(page.escape(), 1)
  assert.equal(page.threadPane.hidden, false)
  assert.equal(page.nav.at, 1)
  page.supervisorDraft.value = '  \n'
  page.escape({isComposing:true})
  assert.equal(page.threadPane.hidden, false)
  page.escape()
  assert.equal(page.threadPane.hidden, true)
  assert.equal(page.nav.at, 0)
  // A form that is not shown holds no draft to protect.
  page.open()
  page.supervisorForm.hidden = true
  page.supervisorDraft.value = 'texto viejo'
  page.escape()
  assert.equal(page.threadPane.hidden, true)
})

test('the jump button counts the messages that arrived above the reader', () => {
  const page = open(conversation())
  assert.equal(page.nativeFeed.scrollTop, page.nativeFeed.end)
  assert.equal(page.jump().hidden, true)
  page.nativeFeed.scroll(0)
  assert.equal(page.jump().hidden, false)
  assert.equal(page.jump().textContent, '↓ Último mensaje')
  page.add(2)
  assert.equal(page.jump().textContent, '2 mensajes nuevos ↓')
  assert.equal(page.nativeFeed.scrollTop, 0)
  const writes = page.jump().writes
  page.refresh()
  assert.equal(page.jump().writes, writes)
  page.nativeFeed.scroll(page.nativeFeed.end)
  assert.equal(page.jump().hidden, true)
  page.nativeFeed.scroll(0)
  assert.equal(page.jump().textContent, '↓ Último mensaje')
  page.add(1)
  assert.equal(page.jump().textContent, '1 mensaje nuevo ↓')
  // A tool call is not a message.
  page.add(1, 'tool')
  assert.equal(page.jump().textContent, '1 mensaje nuevo ↓')
  // Another conversation starts its own count.
  page.back()
  page.open(S2)
  page.nativeFeed.content = 2000
  page.nativeFeed.scroll(0)
  assert.equal(page.jump().textContent, '↓ Último mensaje')
})

test('what was there when the conversation first loaded is not new', () => {
  const page = open(conversation(), {loaded:false, live:false, count:0})
  page.ctx.hasLoaded = true
  page.add(10)
  page.nativeFeed.scroll(0)
  assert.equal(page.jump().textContent, '↓ Último mensaje')
})

test('the role filter saved for one ticket is not applied to another', () => {
  const page = open()
  page.ctx.roleChoice = 'qa'
  page.open()
  page.ctx.location.hash = '#view=progress&ticket=DEMO-1'
  page.nav.settle()
  page.ctx.location.hash = conversation(S2, 'DEMO-2')
  page.nav.settle()
  page.back()
  assert.deepEqual([page.ctx.selected, page.threadPane.hidden, page.ctx.roleChoice], ['DEMO-2', true, ''])
})

test('the ticket in the sidebar shows its own list, not the all-tasks one the conversation came from', () => {
  for (const [from, at, entries] of [[list, 0, 2], ['#', 1, 2]]) {
    const page = open(from)
    page.open(S1)
    page.ctx.etendo = true
    page.sidebar('DEMO-1')
    page.nav.settle()
    assert.deepEqual([page.ctx.selected, page.ctx.chosenSession, page.nav.hash], ['DEMO-1', '', list], from)
    assert.deepEqual([page.nav.at, page.nav.entries.length], [at, entries], from)
  }
})

test('the jump button leaves the focus on the conversation, where Escape works', () => {
  const page = open(conversation())
  page.nativeFeed.scroll(0)
  page.focus(page.jump())
  page.jump().onclick()
  assert.equal(page.nativeFeed.scrollTop, page.nativeFeed.end)
  assert.equal(page.focused, page.heading())
  assert.equal(page.heading().focusOptions.preventScroll, true)
})

test('Escape leaves the conversation right after the new-message button', () => {
  const page = open(conversation())
  page.nativeFeed.scroll(0)
  page.focus(page.jump())
  page.jump().onclick()
  page.nativeFeed.emit('scroll')
  assert.equal(page.jump().hidden, true)
  // The browser drops the focus of a button it hides, and a key reaches the pane only from inside it.
  if (page.focused.hidden) page.focus(null)
  assert.ok(page.threadPane.contains(page.focused))
  page.escape()
  assert.equal(page.threadPane.hidden, true)
})

test('following moves only within 120 px of the end', () => {
  for (const [distance, live, follows] of [[0, true, true], [119, true, true], [120, true, false], [500, true, false], [0, false, false]]) {
    const page = open(conversation(), {live})
    const top = page.nativeFeed.end - distance
    page.nativeFeed.scroll(top)
    page.add(1)
    assert.equal(page.nativeFeed.scrollTop, follows ? page.nativeFeed.end : top, distance + ' ' + live)
  }
})

test('opening an assignment or a tool group near the end does not scroll on the next refresh', () => {
  const page = open(conversation())
  const end = page.nativeFeed.end
  page.nativeFeed.content += 80
  page.refresh()
  assert.equal(page.nativeFeed.scrollTop, end)
  // Collapsing one can leave the reader near the end without having gone there.
  page.nativeFeed.scroll(page.nativeFeed.end - 150)
  page.nativeFeed.content -= 80
  const top = page.nativeFeed.scrollTop
  page.ctx.sync = () => {}
  page.refresh()
  assert.equal(page.nativeFeed.scrollTop, top)
})

test('a feed that shrinks keeps the reader at the end', () => {
  const page = open(conversation())
  page.nativeFeed.clientHeight = 300
  page.refresh()
  assert.equal(page.nativeFeed.scrollTop, page.nativeFeed.end)
})

test('the conversation status is announced only when its text changes', () => {
  const page = open(conversation())
  const status = page.node('native-status')
  assert.equal(status.textContent, 'Terminó')
  const writes = status.writes, title = page.heading().writes
  page.refresh()
  page.add(1)
  assert.equal(status.writes, writes)
  assert.equal(page.heading().writes, title)
  page.threads[0].step = {status:'En curso'}
  page.refresh()
  assert.equal(status.textContent, 'En curso')
  assert.equal(status.writes, writes + 1)
})

test('only the status line of the conversation is a live region', () => {
  assert.match(html, /<div id="native-status" role="status" hidden>/)
  const pane = section('<section class="pane native" id="thread-pane"', '<form class="supervisor-form"')
  assert.equal(pane.match(/aria-live|role="(status|log|alert)"/g).length, 1)
})

test('the way out and the follow switch say where they lead', () => {
  assert.match(html, /<button class="thread-back" id="thread-back" type="button">← Conversaciones<\/button>/)
  assert.match(html, /<h2 id="native-heading" tabindex="-1">/)
  assert.match(html, /<input type="checkbox" id="live" checked> Seguir mensajes nuevos<\/label>/)
  assert.doesNotMatch(html, /En vivo|Vista en vivo|'← Volver';/)
})

// The operator closes the conversation it was asked to, with the ticket the page says it has on screen.
async function operatorCloses(page) {
  const actions = [{id:'1', project:'demo', ticket:page.ctx.selected, type:'select_session', sessionId:''}]
  page.ctx.call = async () => ({ok:true, json:async () => ({actions})})
  const pulling = page.ctx.pull()
  await new Promise(setImmediate)
  page.nav.settle()
  await pulling
}
const place = page => [page.ctx.selected, page.nav.hash, page.threadPane.hidden]
const overview = ['', '', true]

test('a ticket data closed is left behind: the operator closing the conversation does not lead back to it', async () => {
  const page = open()
  page.open()
  page.close('DEMO-1')
  assert.deepEqual(place(page), overview)
  assert.equal(page.nav.history.state.crew.back, 0)
  await operatorCloses(page)
  assert.deepEqual(place(page), overview)
  assert.deepEqual([page.nav.at, page.nav.entries.length], [1, 2])
})

test('after data closed a ticket, Back from a conversation opened from the overview leads to the overview', () => {
  const page = open()
  page.open()
  page.close('DEMO-1')
  page.open(S2, 'DEMO-2')
  page.nav.back()
  assert.deepEqual(place(page), overview)
})

test('the person may still reach a closed ticket with Back, and Forward leads out of it again', () => {
  const page = open()
  page.open()
  page.close('DEMO-1')
  page.nav.back()
  assert.deepEqual(place(page), ['DEMO-1', list, true])
  page.close('DEMO-1')
  assert.deepEqual(place(page), ['DEMO-1', list, true], 'opened on purpose, the next read does not take it away')
  page.nav.forward()
  assert.deepEqual(place(page), overview)
})

test('a view open over the ticket data closed stays, without the ticket in its address', () => {
  const page = open('#view=progress&ticket=DEMO-1&live=0')
  page.close('DEMO-1')
  assert.deepEqual([page.ctx.selected, page.nav.hash, page.nav.entries.length], ['', '#view=progress&live=0', 1])
})

test('data closing the ticket while the way back to its list is under way lands on the overview', () => {
  for (const sameAddress of [false, true]) {
    const page = open()
    page.open()
    // The list entry behind may have been written over with this very conversation.
    if (sameAddress) page.nav.entries[0].url = page.nav.entries[1].url
    page.ctx.threadBack.onclick()
    page.close('DEMO-1')
    page.nav.settle()
    assert.deepEqual(place(page), overview, 'same address ' + sameAddress)
    page.open(S2, 'DEMO-2')
    page.back()
    assert.deepEqual(place(page), overview, 'Volver still works')
  }
})

test('a reload or a shared link to a closed ticket stays on it: the first read is not news', () => {
  for (const hash of [list, conversation()]) {
    const page = open(hash, {loaded:false})
    page.close('DEMO-1')
    assert.deepEqual([page.ctx.selected, page.nav.hash], ['DEMO-1', hash])
  }
})

test('the operator closing the conversation that has the focus takes it to its row', async () => {
  const page = open()
  page.open()
  assert.equal(page.focused, page.heading())
  await operatorCloses(page)
  assert.equal(page.focused, page.rows[0])
})

test('a read that closes the old ticket leaves alone the address the person is going to', () => {
  const there = ['DEMO-2', conversation(S2, 'DEMO-2'), false]
  const clicked = open()
  clicked.ctx.location.hash = conversation(S2, 'DEMO-2')
  clicked.close('DEMO-1')
  clicked.nav.settle()
  assert.deepEqual(place(clicked), there, 'a link')

  const gone = open('#ticket=DEMO-2')
  gone.open(S2, 'DEMO-2')
  gone.ctx.location.hash = list
  gone.nav.settle()
  gone.nav.press(-1)
  gone.close('DEMO-1')
  gone.nav.settle()
  assert.deepEqual(place(gone), there, 'Back')
  assert.equal(gone.nav.history.state.crew.back, 1, 'the entry keeps its way back')
})

test('data closing the ticket while Volver is under way takes the focus out of the hidden conversation only', () => {
  for (const where of ['in the conversation', 'in another field']) {
    const page = open()
    page.open()
    const field = page.ctx.element('textarea')
    page.ctx.threadBack.onclick()
    page.focus(where === 'in another field' ? field : page.ctx.threadBack)
    const expected = where === 'in another field' ? field : page.node('narrative-heading')
    page.close('DEMO-1')
    assert.equal(page.focused, expected, where)
    page.nav.settle()
    assert.equal(page.focused, expected, where + ', after arriving')
  }
})

const designFlow = extra => ({task:'DEMO-1', status:'waiting-human', step:1, steps:[{status:'design', interactive:true}, {status:'dev'}], ...extra})
/** "Nueva tarea" from an open conversation: the address moves to the ticket before the feed has its flow. */
function newTask() {
  const flows = []
  const page = open('#ticket=DEMO-3&session=' + S1, {picks:true, flows})
  page.nav.location.hash = 'ticket=DEMO-1'
  page.nav.settle()
  return {page, flows, arrive(flow = designFlow()) { flows.push(flow); page.refresh() }}
}

test('a conversation the page picked gives way to the design once the ticket turns out to have one', () => {
  const {page, arrive} = newTask()
  assert.equal(page.ctx.chosenSession, 'supervisor')
  page.focus(page.heading())
  arrive()
  assert.equal(page.ctx.chosenSession, '')
  assert.equal(page.nav.hash, list)
  assert.equal(page.threadPane.hidden, true)
  // The focus it held goes to the title of the ticket, from where the composer can take it.
  assert.equal(page.focused, page.node('heading'))
})

test('a conversation the person chose, or wrote in, stays when the design appears', () => {
  const chosen = {
    'a row':page => page.open(S1),
    'the supervisor button':page => page.ctx.openSupervisor.onclick(),
    'typing':page => page.threadPane.oninput(),
    'its link':page => { page.nav.location.hash = 'ticket=DEMO-1&session=' + S2; page.nav.settle() },
  }
  for (const [how, choose] of Object.entries(chosen)) {
    const {page, arrive} = newTask()
    choose(page)
    const session = page.ctx.chosenSession
    assert.ok(session, how)
    arrive()
    assert.equal(page.ctx.chosenSession, session, how)
    assert.equal(page.threadPane.hidden, false, how)
  }
  // A later stage of a design, stopped because its plan changed, leaves the reader where they are.
  const {page, arrive} = newTask()
  arrive(designFlow({status:'blocked', step:2, canRestorePlan:true}))
  assert.equal(page.ctx.chosenSession, 'supervisor')
})
