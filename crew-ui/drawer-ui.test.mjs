// Medium and small screens: the ticket first, the sidebar and the operator panel as drawers.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {runInNewContext} from 'node:vm'
import {dashboardSource} from './dashboard-source.mjs'

const html = dashboardSource
const css = html.slice(html.indexOf('<style>') + 7, html.indexOf('</style>')).replace(/\/\*[\s\S]*?\*\//g, '')
const section = (start, end) => {
  const from = html.indexOf(start), to = html.indexOf(end, from)
  assert.ok(from >= 0 && to > from, start + ' … ' + end)
  return html.slice(from, to)
}
const media = query => css.match(new RegExp('@media\\s*\\(' + query + '\\)\\s*\\{((?:[^{}]*\\{[^{}]*\\})*)[^{}]*\\}', 'g'))?.join('\n') ?? ''

/** Just enough of the page for the drawers: who is inert, hidden or open, and where the focus is. */
class Node {
  children = []
  attributes = {}
  listeners = {}
  parent = null
  inert = false
  hidden = false
  text = ''
  constructor(doc, tag, {id = '', css = '', href} = {}) { Object.assign(this, {doc, tag, id, css, href}) }
  get textContent() { return this.text }
  set textContent(value) { this.text = String(value) }
  append(...nodes) { for (const node of nodes) { node.remove(); node.parent = this; this.children.push(node) } }
  prepend(...nodes) { for (const node of [...nodes].reverse()) { node.remove(); node.parent = this; this.children.unshift(node) } }
  remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null }
  setAttribute(name, value) { this.attributes[name] = String(value) }
  removeAttribute(name) { delete this.attributes[name] }
  toggleAttribute(name, on) { if (on) this.attributes[name] = ''; else delete this.attributes[name] }
  addEventListener(type, handler) { (this.listeners[type] ??= []).push(handler) }
  contains(node) { for (; node; node = node.parent) if (node === this) return true; return false }
  matches(selector) {
    if (selector === 'a[href^="#"]') return this.tag === 'a' && this.href?.startsWith('#') === true
    if (selector === 'button.navitem') return this.tag === 'button' && this.css.split(' ').includes('navitem')
    throw Error('unexpected selector ' + selector)
  }
  closest(selector) {
    for (let node = this; node; node = node.parent) if (selector.split(',').some(part => node.matches(part.trim()))) return node
    return null
  }
  focus() { this.doc.active = this }
  scrollIntoView(options) { this.scrolled = options }
  before(node) { node.remove(); node.parent = this.parent; this.parent.children.splice(this.parent.children.indexOf(this), 0, node) }
  after(node) { node.remove(); node.parent = this.parent; this.parent.children.splice(this.parent.children.indexOf(this) + 1, 0, node) }
}

function page({width = 390, operator = true} = {}) {
  const doc = {active:null}
  const make = (tag, options) => new Node(doc, tag, options)
  const byCss = new Map()
  const node = (selector, tag = 'div', options) => { const made = make(tag, options); byCss.set(selector, made); return made }
  const topbar = node('.topbar', 'header'), controls = node('.topbar .controls')
  const openNav = node('#open-nav', 'button'), openOperator = node('#open-operator', 'button')
  openNav.textContent = 'Tickets'; openOperator.textContent = 'Operador'
  const skinChoice = node('.topbar .skin-choice', 'label'), zoomChoice = node('.topbar .zoom-choice', 'label')
  const viewSwitch = node('.topbar .seg'), total = node('#total', 'span'), connection = node('#connection', 'span')
  controls.append(skinChoice, zoomChoice, viewSwitch, total, openOperator, connection)
  topbar.append(openNav, controls)
  const nav = node('#project-nav', 'aside'), resizer = node('#nav-resizer'), main = node('main', 'main')
  const chat = node('#operator-chat', 'aside')
  chat.hidden = !operator
  const navClose = node('#close-nav', 'button'), chatClose = node('#close-operator', 'button')
  const tools = node('#nav-tools')
  const count = node('#tickets-count', 'span'), why = node('#tickets-why', 'span')
  openNav.append(count, why)
  const summary = node('#operator-details > summary', 'summary'), sessionsLink = node('#sessions-nav', 'a', {href:'#', css:'navitem'})
  const link = make('a', {href:'#view=flows', css:'navitem'}), row = make('button', {css:'ticket navitem'}), rowText = make('span'),
    filter = make('select'), outer = make('a', {href:'https://example.com/pull/1'}), threadLink = make('a', {href:'#ticket=DEMO-2'})
  row.append(rowText)
  const primaryNav = node('#primary-nav', 'nav'), attention = make('div'), queue = node('#review-queue', 'section')
  nav.append(navClose, primaryNav, attention, link, filter, row, tools, queue)
  const composer = make('textarea')
  chat.append(chatClose, composer, threadLink, outer)
  const backdrop = node('#drawer-backdrop')
  backdrop.hidden = true
  const listeners = {}, queries = new Map()
  let viewport = width
  const matchMedia = query => {
    if (!queries.has(query)) {
      const limit = Number(/max-width:(\d+)px/.exec(query)[1])
      queries.set(query, {get matches() { return viewport <= limit }, last:viewport <= limit, onchange:null})
    }
    return queries.get(query)
  }
  const ctx = {
    screenQuery:matchMedia, leaving:undefined, ticketMenu:{open:false}, projectPicker:{open:false},
    seen:[],
    addEventListener:(type, handler) => { (listeners[type] ??= []).push(handler) },
    document:{
      get activeElement() { return doc.active },
      body:make('body'),
      querySelector:selector => selector === 'dialog[open]' ? ctx.dialog ?? null : byCss.get(selector),
    },
  }
  ctx.operatorInView = shown => ctx.seen.push(shown)
  runInNewContext(section('// drawer:start', '// drawer:end') + '\nthis.setDrawer = setDrawer', ctx)
  const emit = (type, event = {}) => {
    const seen = {defaultPrevented:false, ...event, preventDefault() { this.defaultPrevented = true }}
    for (const handler of listeners[type] ?? []) handler(seen)
    return seen
  }
  return {
    count, why, summary, sessionsLink, viewInput:viewSwitch,
    ctx, doc, topbar, controls, openNav, openOperator, viewSwitch, total, skinChoice, zoomChoice, connection, nav, resizer, main, chat, tools,
    primaryNav, queue, navClose, chatClose, link, row, rowText, filter, outer, threadLink, composer, backdrop,
    emit,
    key:(key = 'Escape', extra) => emit('keydown', {key, ...extra}),
    click(target, extra) {
      target.onclick?.({target})
      for (let node = target; node; node = node.parent) for (const handler of node.listeners.click ?? []) handler({target, ...extra})
    },
    resize(next) {
      viewport = next
      for (const query of queries.values()) {
        if (query.matches === query.last) continue
        query.last = query.matches
        query.onchange?.({matches:query.matches})
      }
    },
    expanded:() => [openNav.attributes['aria-expanded'], openOperator.attributes['aria-expanded']],
    get focused() { return doc.active },
    focus:target => { doc.active = target },
  }
}

test('the top bar has one button per drawer, each naming the panel it opens', () => {
  for (const [id, panel, label] of [['open-nav', 'project-nav', 'Tickets'], ['open-operator', 'operator-chat', 'Operador']]) {
    const button = new RegExp('<button[^>]*id="' + id + '"[^>]*>(?:<span>)?' + label + '[<]').exec(html)?.[0]
    assert.ok(button, id)
    assert.match(button, new RegExp('aria-controls="' + panel + '"'))
    assert.match(button, /aria-expanded="false"/)
    assert.match(html, new RegExp('<aside id="' + panel + '"'))
  }
  assert.match(html, /<div id="drawer-backdrop" hidden><\/div>/)
  // Each drawer can also be closed from inside, for touch and screen readers.
  assert.equal(html.match(/<button type="button" class="pill line sm drawer-close" id="close-(nav|operator)">Cerrar<\/button>/g)?.length, 2)
})

test('opening moves the focus into the drawer and puts the rest of the page out of reach', () => {
  const view = page()
  view.click(view.openNav)
  assert.equal(view.focused, view.navClose)
  assert.deepEqual(view.expanded(), ['true', 'false'])
  assert.equal(view.nav.attributes['data-open'], '')
  assert.equal(view.nav.attributes.role, 'dialog')
  assert.equal(view.nav.attributes['aria-modal'], 'true')
  assert.equal(view.backdrop.hidden, false)
  assert.deepEqual([view.topbar.inert, view.main.inert, view.resizer.inert, view.chat.inert, view.nav.inert], [true, true, true, true, false])
})

test('only one drawer is open at a time', () => {
  const view = page()
  view.ctx.setDrawer('nav')
  view.ctx.setDrawer('operator')
  assert.deepEqual(view.expanded(), ['false', 'true'])
  assert.equal(view.nav.attributes['data-open'], undefined)
  assert.equal(view.nav.attributes.role, undefined)
  assert.equal(view.chat.attributes['data-open'], '')
  assert.deepEqual([view.nav.inert, view.chat.inert], [true, false])
  assert.equal(view.focused, view.chatClose)
})

test('Escape, the backdrop, its close button and choosing a ticket or a view close it and give the focus back', () => {
  for (const [name, close] of [
    ['Escape', view => view.key()],
    ['backdrop', view => view.click(view.backdrop)],
    ['close button', view => view.click(view.navClose)],
    ['ticket row', view => view.click(view.rowText)],
    ['view link', view => view.click(view.link)],
  ]) {
    const view = page()
    view.click(view.openNav)
    close(view)
    assert.equal(view.nav.attributes['data-open'], undefined, name)
    assert.equal(view.focused, view.openNav, name)
    assert.equal(view.backdrop.hidden, true, name)
    assert.deepEqual([view.topbar.inert, view.main.inert, view.chat.inert], [false, false, false], name)
    assert.deepEqual(view.expanded(), ['false', 'false'], name)
  }
  const chat = page()
  chat.click(chat.openOperator)
  chat.click(chat.threadLink)
  assert.equal(chat.chat.attributes['data-open'], undefined, 'a link to a ticket in an answer')
  assert.equal(chat.focused, chat.openOperator)
})

test('what goes nowhere leaves the drawer open: a filter, an outside link, a link opened in a new tab', () => {
  const view = page()
  view.click(view.openNav)
  view.click(view.filter)
  view.click(view.link, {metaKey:true})
  assert.equal(view.nav.attributes['data-open'], '')
  const chat = page()
  chat.click(chat.openOperator)
  chat.click(chat.outer)
  chat.click(chat.composer)
  assert.equal(chat.chat.attributes['data-open'], '')
})

test('Escape is taken only by the open drawer, after whatever used it first', () => {
  const view = page()
  // Closed, it is left alone for the conversation behind.
  assert.equal(view.key().defaultPrevented, false)
  view.click(view.openOperator)
  // A reply box closed by the key, a composition and a modal dialog keep it.
  view.key('Escape', {defaultPrevented:true})
  view.key('Escape', {isComposing:true})
  view.ctx.dialog = {}
  assert.equal(view.key().defaultPrevented, false)
  view.ctx.dialog = undefined
  view.key('Enter')
  assert.equal(view.chat.attributes['data-open'], '')
  // The conversation cannot hear it: it is inert and the key is taken.
  assert.equal(view.main.inert, true)
  assert.equal(view.key().defaultPrevented, true)
  assert.equal(view.chat.attributes['data-open'], undefined)
})

test('opening a drawer closes the menus behind it', () => {
  const view = page()
  view.ctx.ticketMenu.open = view.ctx.projectPicker.open = true
  view.click(view.openNav)
  assert.deepEqual([view.ctx.ticketMenu.open, view.ctx.projectPicker.open], [false, false])
})

test('the browser going back closes it, a conversation the page itself is leaving does not', () => {
  const view = page()
  view.click(view.openOperator)
  // The operator closing a conversation goes back too: data must not close what the person opened.
  view.ctx.leaving = Promise.resolve()
  view.emit('popstate')
  assert.equal(view.chat.attributes['data-open'], '')
  view.ctx.leaving = undefined
  view.emit('popstate')
  assert.equal(view.chat.attributes['data-open'], undefined)
})

test('crossing the breakpoint closes the drawer', () => {
  const view = page({width:1000})
  view.click(view.openOperator)
  view.focus(view.composer)
  view.resize(1400)
  assert.equal(view.chat.attributes['data-open'], undefined)
  assert.equal(view.main.inert, false)
  assert.equal(view.backdrop.hidden, true)
  // Now a column: what was being written keeps the focus.
  assert.equal(view.focused, view.composer)
  const phone = page()
  phone.click(phone.openNav)
  phone.resize(900)
  assert.equal(phone.nav.attributes['data-open'], undefined)
})

test('a panel that stops being a column hands the focus to its button', () => {
  const view = page({width:1400})
  view.focus(view.composer)
  view.resize(1000)
  assert.equal(view.focused, view.openOperator)
  view.focus(view.filter)
  view.resize(390)
  assert.equal(view.focused, view.openNav)
})

test('a column is not a drawer, and there is no operator drawer without an operator', () => {
  const wide = page({width:1400})
  wide.ctx.setDrawer('operator')
  wide.ctx.setDrawer('nav')
  assert.equal(wide.backdrop.hidden, true)
  assert.equal(wide.main.inert, false)
  const medium = page({width:1000})
  medium.ctx.setDrawer('nav')
  assert.equal(medium.backdrop.hidden, true)
  const none = page({operator:false})
  none.ctx.setDrawer('operator')
  assert.equal(none.backdrop.hidden, true)
  assert.match(css, /#open-nav, #open-operator[^{}]*\{ display:none; \}/)
  assert.match(media('max-width:1100px'), /html\[data-operator\] #open-operator \{ display:inline-flex; \}/)
})

test('the operator hears whether its panel is in sight', () => {
  const view = page({width:1000})
  assert.equal(view.ctx.seen.at(-1), false)
  view.click(view.openOperator)
  assert.equal(view.ctx.seen.at(-1), true)
  view.key()
  assert.equal(view.ctx.seen.at(-1), false)
  view.resize(1400)
  assert.equal(view.ctx.seen.at(-1), true)
})

test('the operator button names pending activity as text', () => {
  const view = page()
  const activity = counts => view.ctx.operatorActivity({unread:0, running:0, queued:0, notices:0, failed:false, ...counts})
  activity({running:1})
  assert.equal(view.openOperator.textContent, 'Operador, 1 en curso')
  // Jobs are counted over every ticket, unlike the news: the full name says so.
  assert.equal(view.openOperator.attributes['aria-label'], 'Operador, 1 en curso en todos los tickets')
  // The most useful one is on the button; its name has them all.
  activity({unread:2, running:1, queued:3, notices:1})
  assert.equal(view.openOperator.textContent, 'Operador, 2 sin leer')
  assert.equal(view.openOperator.attributes['aria-label'], 'Operador, 2 sin leer, 1 en curso en todos los tickets, 3 en cola en todos los tickets, 1 aviso')
  activity({notices:2})
  assert.equal(view.openOperator.textContent, 'Operador, 2 avisos')
  // A panel that stopped updating comes first: what it says may be out of date.
  activity({failed:true, unread:1})
  assert.equal(view.openOperator.textContent, 'Operador, con error')
  assert.equal(view.openOperator.attributes['aria-label'], 'Operador, con error, 1 sin leer')
  activity({})
  assert.equal(view.openOperator.textContent, 'Operador')
  assert.equal(view.openOperator.attributes['aria-label'], undefined)
})

test('the Tickets button names how many need attention, updated in place', () => {
  const view = page()
  const {count, why, openNav} = view
  view.ctx.ticketsWaiting(3)
  assert.deepEqual([count.textContent, why.hidden], [', 3', false])
  assert.equal(openNav.attributes['aria-label'], 'Tickets, 3 por atender')
  assert.deepEqual(openNav.children, [count, why], 'the button is not rebuilt')
  // The same number again changes nothing, so nothing is announced on each refresh.
  let writes = 0
  const set = openNav.setAttribute.bind(openNav)
  openNav.setAttribute = (...args) => { writes++; set(...args) }
  view.ctx.ticketsWaiting(3)
  assert.equal(writes, 0)
  view.ctx.ticketsWaiting(0)
  assert.deepEqual([count.textContent, why.hidden], ['', true])
  assert.equal(openNav.attributes['aria-label'], undefined)
  assert.doesNotMatch(/<button[^>]*id="open-nav"[^>]*>/.exec(html)[0], /aria-live|role=/)
  // The words give way to the number where one line has no room for them; the name keeps them.
  assert.match(media('max-width:640px'), /#tickets-why \{ display:none; \}/)
})

test('below the third column the skin and zoom selectors, the view switches and the token total move into the sidebar, and back', () => {
  const view = page()
  assert.deepEqual(view.tools.children, [view.skinChoice, view.zoomChoice, view.viewSwitch, view.total])
  view.resize(1000)
  assert.deepEqual(view.tools.children, [view.skinChoice, view.zoomChoice, view.viewSwitch, view.total])
  view.resize(1400)
  assert.deepEqual(view.controls.children, [view.skinChoice, view.zoomChoice, view.viewSwitch, view.total, view.openOperator, view.connection])
  view.resize(900)
  assert.deepEqual(view.tools.children, [view.skinChoice, view.zoomChoice, view.viewSwitch, view.total])
  assert.match(media('max-width:1100px'), /\.nav-tools \{ display:flex;/)
})

test('in the sidebar column the view switches come before the ticket lists, in the drawer after them', () => {
  const view = page({width:1000})
  const at = node => view.nav.children.indexOf(node)
  for (const [width, column] of [[1000, true], [390, false], [900, true], [1400, true], [390, false]]) {
    view.resize(width)
    if (column) assert.equal(at(view.tools), at(view.primaryNav) + 1, width + ' px')
    else assert.equal(at(view.tools), at(view.queue) - 1, width + ' px')
  }
})

test('a focused view switch that moves within a sidebar column is scrolled back into view', () => {
  for (const [from, to] of [[1400, 1000], [390, 900]]) {
    const view = page({width:from})
    view.focus(view.viewSwitch)
    view.resize(to)
    assert.equal(view.focused, view.viewSwitch)
    assert.equal(view.viewSwitch.scrolled?.block, 'nearest', from + ' to ' + to)
  }
})

test('widening with the focus on Cerrar moves it to the first control of the panel that became a column', () => {
  for (const [width, opener, first] of [[390, 'openNav', 'sessionsLink'], [390, 'openOperator', 'summary'], [1000, 'openOperator', 'summary']]) {
    const view = page({width})
    view.click(view[opener])
    view.resize(1400)
    assert.equal(view.focused, view[first], opener + ' from ' + width)
  }
  // The phone menu becomes the column from 851 px, with the operator still a drawer.
  const view = page()
  view.click(view.openNav)
  view.resize(1000)
  assert.equal(view.focused, view.sessionsLink)
  // A browser that already moved the focus off the vanished button says so with the body.
  const lost = page({width:1000})
  lost.click(lost.openOperator)
  lost.focus(lost.ctx.document.body)
  lost.resize(1400)
  assert.equal(lost.focused, lost.summary)
})

test('three columns above 1100 px, the operator as a drawer below, both below 850', () => {
  assert.match(media('min-width:1101px'), /grid-template-columns:var\(--nav-w,220px\) minmax\(0,1fr\) var\(--operator-w,300px\)/)
  const medium = media('max-width:1100px'), narrow = media('max-width:850px')
  const drawer = (text, id, width) => {
    const closed = new RegExp(id + ' \\{ ([^}]*position:fixed[^}]*)\\}').exec(text)?.[1]
    assert.ok(closed, id)
    assert.match(closed, width)
    assert.match(closed, /height:calc\(100 \* var\(--dvh\)\)/)
    assert.match(closed, /visibility:hidden/)
    assert.match(text, new RegExp(id + '\\[data-open\\] \\{[^}]*visibility:visible'))
  }
  drawer(medium, '#operator-chat', /width:min\(400px,calc\(calc\(100 \* var\(--vw\)\) - 48px\)\)/)
  drawer(narrow, '#project-nav', /width:min\(320px,calc\(calc\(100 \* var\(--vw\)\) - 48px\)\)/)
  assert.doesNotMatch(medium, /#project-nav \{/)
  // The log takes what is left, so notices and a long draft never squeeze the message box off the screen.
  assert.match(medium, /grid-template-rows:auto auto auto minmax\(120px,1fr\) auto auto auto auto/)
  // The keyboard shrinks the page, and with it the drawer.
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content">/)
})

test('on a phone the ticket comes first: one scrolling column and one line for the current stage', () => {
  const narrow = media('max-width:850px')
  assert.match(narrow, /main \{ overflow-y:auto; \}/)
  // The Factory strip shows its own stages and scrolls independently.
  assert.match(narrow, /\.stage-line:not\(\.run-factory-stages\) li:not\(\[data-current\]\), \.stage-line li \+ li::before \{ display:none; \}/)
  assert.match(narrow, /\.stage-line:not\(:has\(li\[data-current\]\)\) li:last-child \{ display:flex; \}/)
  assert.match(narrow, /\.stage-count \{ display:block; \}/)
  assert.doesNotMatch(css, /@media\(min-width:851px\) and \(max-width:920px\)/)
  assert.equal(css.match(/@media\(max-width:850px\)/g).length, 1, 'one set of phone rules')
})
