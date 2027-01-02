import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import {runInNewContext} from 'node:vm'

import {dashboardSource} from './dashboard-source.mjs'
import {orderTickets,ticketStatus} from './ticket-status.mjs'

const html = dashboardSource
const between = (from,to) => html.slice(html.indexOf(from),html.indexOf(to))
const source = between('// human-actions:start','// human-actions:end') + between('// autopilot:start','// autopilot:end')

class FakeNode {
  constructor(tag, text = '') { this.tag = tag; this.own = text; this.children = []; this.hidden = false; this.attributes = {}; this.dataset = {}; this.value = '' }
  get textContent() { return this.own + this.children.map(child => child.textContent).join('') }
  set textContent(value) { this.own = String(value); this.children = [] }
  append(...items) { this.children.push(...items.map(item => item instanceof FakeNode ? item : new FakeNode('#text', String(item)))) }
  replaceChildren(...items) { this.own = ''; this.children = []; this.append(...items) }
  setAttribute(name, value) { this.attributes[name] = value }
  focus() {}
  closest() { return null }
  toggleAttribute(name, on) { if (on) this.attributes[name] = ''; else delete this.attributes[name] }
  all() { return [this, ...this.children.flatMap(child => child.all())] }
}

function fixture(state) {
  const nodes = new Map(), calls = []
  const document = {hidden:false, querySelector:selector => {
    const id = selector.slice(1)
    if (!nodes.has(id)) nodes.set(id, new FakeNode(id))
    return nodes.get(id)
  },getElementById:id => [...nodes.values()].flatMap(node => node.all()).find(node => node.id === id)}
  const ctx = {document, Node:FakeNode, JSON, Date, Error, Promise, Set, URLSearchParams, navigator:{}, location:{hash:'#view=actions'},
    taskKey:value => value, taskInspection:null, roleLabel:value => value, showFlowRun() {},
    element:(tag, text, css) => Object.assign(new FakeNode(tag, text ?? ''), css ? {className:css} : {}),
    flowDate:value => 'fecha:' + value, setTimeout() {}, setInterval() {},
    fetch:async (path, options) => {
      calls.push({path, options})
      return {ok:true, status:200, json:async () => structuredClone(state)}
    }}
  runInNewContext(source + `
    globalThis.api = {
      load:loadAutopilot,
      actions(summary,list) { humanActions = summary; humanActionList = list; humanActionAttempt = summary.revision },
      show:showHumanActions,
    };`, ctx)
  return {calls, api:ctx.api, node:id => document.querySelector('#' + id)}
}

const id = '00000000-0000-4000-8000-000000000001'
const action = {id, status:'proposed', task:'app-1', title:'Publicar el paquete', why:'Falta', kind:'manual', createdAt:'2026-12-01T10:00:00Z',
  createdBy:{session:'app-1', role:'developer'}, payload:{instructions:'Publica'}, preconditions:[], expectedProof:'x', expiresAt:'2999-01-01T00:00:00Z', result:null}
const state = {available:true, running:true, enabled:true, now:{task:'app-2', stage:'dev'}, next:'app-3', lastCheck:'2026-12-01T10:00:00Z',
  queued:[{key:'app-3', repo:'app', number:3, type:'issue', title:'Arreglar el inicio', url:'https://github.com/acme/app/issues/3'}],
  error:null, resolved:[id], log:[{at:'1', text:'primero'}, {at:'2', text:'segundo'}],
  needs:[{key:'app-1', reason:'Falta iniciar sesión.', step:'Inicia sesión en npm.', url:'https://github.com/acme/app/issues/1'},
    {key:'app-4', reason:'<img src=x>', step:'s', url:'javascript:alert(1)'}]}

test('the card, the things a person must do and the requests already carried out', async () => {
  const page = fixture(state)
  page.api.actions({pending:1, total:1, revision:'r1'}, {revision:'r1', actions:[action], decisionAvailable:true})
  page.api.show()
  await page.api.load()
  assert.equal(page.node('autopilot').hidden, false)
  assert.equal(page.node('autopilot-switch').checked, true)
  assert.equal(page.node('autopilot-state').textContent, 'Encendido')
  assert.equal(page.node('autopilot-now').textContent, 'Ahora: app-2 · dev')
  assert.equal(page.node('autopilot-queue').textContent, 'En colaapp #3Arreglar el inicio' +
    'Necesitan algo de tiapp-1Falta iniciar sesión.app-4<img src=x>')
  assert.equal(page.node('autopilot-needs').textContent, 'Necesitan algo de ti: 2')
  assert.match(page.node('autopilot-check').textContent, /fecha:2026-12-01T10:00:00Z/)
  assert.deepEqual(page.node('autopilot-log').children.map(item => item.textContent), ['fecha:2 · segundo', 'fecha:1 · primero'])
  const sections = page.node('actions-pending').children
  assert.deepEqual(sections.map(section => section.children[0].textContent.split(':')[0]),
    ['Necesitan tu atención', 'Resueltas por el piloto automático'])
  assert.match(sections[0].textContent, /Inicia sesión en npm\./)
  assert.match(sections[0].textContent, /<img src=x>/)
  const links = sections[0].all().filter(item => item.tag === 'a')
  assert.deepEqual(links.map(link => link.href), ['https://github.com/acme/app/issues/1'])
  const buttons = sections[0].all().filter(item => item.tag === 'button' && item.textContent === 'Ya lo hice, continuar')
  assert.equal(buttons.length, 2)
  assert.equal(page.node('actions-nav-count').textContent, '2', 'the carried out request no longer counts')

  // Only a real click posts.
  buttons[0].onclick({isTrusted:false})
  assert.equal(page.calls.filter(call => call.options.method === 'POST').length, 0)
  buttons[0].onclick({isTrusted:true})
  const post = page.calls.find(call => call.options.method === 'POST')
  assert.equal(post.path, 'human-actions/autopilot/continue')
  assert.equal(post.options.body, '{"key":"app-1"}')
  assert.equal(post.options.headers['X-Crew-Request'], 'human-actions')

  const box = {checked:false}
  page.node('autopilot-switch').onchange({isTrusted:true, target:box})
  assert.equal(box.checked, true, 'the box waits for the server')
  assert.equal(page.calls.findLast(call => call.options.method === 'POST').options.body, '{"enabled":false}')
})

test('a project without settings shows nothing', async () => {
  const page = fixture({available:false})
  await page.api.load()
  assert.equal(page.node('autopilot').hidden, true)
  assert.equal(page.node('actions-nav').hidden, true)
  assert.equal(page.calls.length, 1)
})

// --- «Iniciar» ----------------------------------------------------------------------------------------------------

/** The real button, menu and follow-up code over a server that answers as the route does. */
function iniciar(server, {selected = '', managed = false, strict = false} = {}) {
  const nodes = new Map(), calls = [], timers = [], opened = [], dialogs = []
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, Object.assign(new FakeNode(id), {dataset:{},showModal() { dialogs.push(id) },close() {},
      removeAttribute(name) { delete this.attributes[name] },elements:new Proxy({}, {get:() => new FakeNode('field')}),reset() {}}))
    return nodes.get(id)
  }
  const document = {hidden:false, documentElement:{dataset:{operator:'1'}}, querySelector:selector => node(selector.slice(1)),
    getElementById:id => node(id)}
  const ctx = {document, Node:FakeNode, Option:class {}, JSON, Date, Error, Promise, Set, Map, URLSearchParams, navigator:{},
    location:{hash:''}, taskKey:value => value, taskInspection:null, roleLabel:value => value, showFlowRun() {},
    element:(tag, text, css) => Object.assign(new FakeNode(tag, text ?? ''), css ? {className:css} : {}),
    flowDate:value => 'fecha:' + value, setInterval() {}, setTimeout:(callback, ms) => timers.push({callback, ms}),
    fetch:async (path, options) => {
      calls.push({path, options})
      const [status, body] = server(options.method === 'POST' ? JSON.parse(options.body) : undefined)
      return {ok:status >= 200 && status < 300, status, json:async () => structuredClone(body)}
    },
    selected, chosenSession:'', flows:[], threadRows:new Map(), hasLoaded:true, etendo:false, archived:[], taskWorkflowError:'',
    archivedSignature:'[]', taskFilter:{hidden:false}, verifyMerge:{}, ticketMenu:{open:false}, sessionFeedback:node('session-feedback'),
    renderHandoff() {}, uuidName:/^never$/, isFlowOwned:key => managed && key !== '', eligibleMerge:() => false, stageLock:() => '',
    progressView:() => false, sharedTask:() => false, sessionMenuVisible:() => !!ctx.selected, labelQueueArchive() {},
    standaloneDenied:() => strict, showTicketMenu:visible => { node('ticket-menu').hidden = !visible },
    sessionRequest:async path => { calls.push({path, options:{}}); return {roles:['developer','supervisor']} },
    selectTicket:task => { opened.push(task); ctx.selected = task }, saveSelection() {}, reload:async () => {},
  }
  runInNewContext(between('function renderSessionControls(','/** One row as data') + source + `
    globalThis.api = {load:loadAutopilot};
    globalThis.render = () => { renderSessionControls(true); renderPreparing(); };`, ctx)
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(done => setImmediate(done)) }
  const button = () => node('open-start-session')
  const click = async (event = {isTrusted:true,detail:1}) => { button().onclick(event); await settle() }
  const poll = async () => { for (const timer of timers.splice(0)) if (timer.ms === 2000) await timer.callback(); await settle() }
  const load = async () => { await ctx.api.load(); await settle(); ctx.render() }
  const posts = () => calls.filter(call => call.options.method === 'POST').map(call => call.options.body)
  return {ctx, node, button, click, poll, load, posts, opened, dialogs, calls, settle}
}

/** The route: what it shows, and what a pass adds to it. */
function autopilot(extra = {}) {
  const state = {available:true, running:true, enabled:false, now:null, next:null, queue:'Dev', passes:3, started:null, failed:null,
    error:null, needs:[], resolved:[], log:[], ...extra}
  const answer = body => {
    if (body) state.enabled = body.enabled
    return [200, body ? {...state, immediate:state.immediate !== false} : state]
  }
  return Object.assign(answer, {state})
}

test('one click turns it on with no form, opens the task it starts once, and later starts leave the selection alone', async () => {
  const server = autopilot(), page = iniciar(server, {selected:'mine'})
  await page.load()
  assert.equal(page.button().textContent, 'Iniciar')
  assert.equal(page.node('autopilot-hint').textContent, 'Toma las tareas de Dev del tablero, de a una.')
  await page.click()
  assert.deepEqual(page.posts(), ['{"enabled":true}'])
  assert.deepEqual(page.dialogs, [])
  assert.equal(page.node('session-feedback').textContent, 'Buscando la próxima tarea…')
  assert.equal(page.button().textContent, 'Detener')
  await page.poll()
  assert.deepEqual(page.opened, [], 'no pass has finished yet')
  Object.assign(server.state, {started:{task:'app-1', pass:4}, passes:4, now:{task:'app-1', stage:'dev'}})
  await page.poll()
  assert.deepEqual(page.opened, ['app-1'])
  assert.equal(page.node('session-feedback').textContent, 'Se inició app-1.')
  assert.equal(page.node('autopilot-hint').textContent, 'Trabajando en app-1 · dev')
  assert.equal(page.node('autopilot-preparing').hidden, false)
  page.ctx.threadRows.set('run', {})
  page.ctx.render()
  assert.equal(page.node('autopilot-preparing').hidden, true)
  Object.assign(server.state, {started:{task:'app-2', pass:9}, passes:9, now:{task:'app-2', stage:'dev'}})
  await page.load(); await page.poll(); await page.load()
  assert.deepEqual(page.opened, ['app-1'])
  assert.equal(page.node('autopilot-hint').textContent, 'Trabajando en app-2 · dev')
})

test('with nothing selected the wait says «Preparando la tarea…», and a person who moved on is not pulled back', async () => {
  const server = autopilot(), page = iniciar(server)
  await page.load(); await page.click()
  assert.equal(page.node('autopilot-preparing').hidden, false)
  page.ctx.selected = 'elsewhere'
  Object.assign(server.state, {started:{task:'app-1', pass:4}, passes:4})
  await page.poll()
  assert.deepEqual(page.opened, [])
  assert.equal(page.node('session-feedback').textContent, 'Se inició app-1. Está en la lista.')
  assert.equal(page.node('autopilot-preparing').hidden, true)
})

test('nothing to take, a failed start and a wait after an error are said as they are', async () => {
  for (const [outcome, expected] of [
    [{passes:4}, 'No hay tareas para tomar en Dev.'],
    [{passes:4, needs:[{key:'a'}]}, 'No hay tareas para tomar en Dev. Necesitan algo de ti: 1.'],
    [{passes:4, failed:{message:'app-1: no se pudo iniciar: x', pass:4}}, 'app-1: no se pudo iniciar: x'],
    [{passes:4, error:{message:'GitHub limitó las consultas'}}, 'GitHub limitó las consultas Se reintentará.'],
    [{passes:4, now:{task:'app-7', stage:'review'}}, 'Ya hay una tarea en curso: app-7.'],
  ]) {
    const server = autopilot(), page = iniciar(server)
    await page.load(); await page.click()
    Object.assign(server.state, outcome)
    await page.poll()
    assert.equal(page.node('session-feedback').textContent, expected)
    assert.deepEqual(page.opened, [])
  }
  const waiting = autopilot({error:{message:'GitHub caído', waiting:true}}), page = iniciar(waiting)
  await page.load(); await page.click()
  assert.equal(page.node('session-feedback').textContent, 'GitHub caído Se reintentará.')
  const later = autopilot({immediate:false}), other = iniciar(later)
  await other.load(); await other.click()
  assert.match(other.node('session-feedback').textContent, /en la próxima revisión/)
  assert.equal(other.node('autopilot-preparing').hidden, true)
})

test('a double click posts once, a script click not at all, and a refused post leaves it off', async () => {
  const server = autopilot(), page = iniciar(server)
  await page.load()
  await page.click({isTrusted:false, detail:1})
  assert.deepEqual(page.posts(), [])
  page.button().onclick({isTrusted:true, detail:1})
  page.button().onclick({isTrusted:true, detail:1})
  assert.equal(page.button().disabled, true)
  await page.settle()
  await page.click({isTrusted:true, detail:2})
  assert.deepEqual(page.posts(), ['{"enabled":true}'])
  const refused = iniciar(body => body ? [403, {error:'Recarga la página del proyecto para decidir desde Crew.'}] : autopilot()())
  await refused.load(); await refused.click()
  assert.equal(refused.node('session-feedback').textContent, 'Recarga la página del proyecto para decidir desde Crew.')
  assert.equal(refused.button().textContent, 'Iniciar')
  assert.equal(refused.button().disabled, false)
})

test('«Detener» stops taking tasks, says the current one finishes, and reflects a switch changed elsewhere', async () => {
  const server = autopilot({enabled:true, now:{task:'app-1', stage:'dev'}}), page = iniciar(server, {selected:'app-1', managed:true})
  await page.load()
  assert.equal(page.button().textContent, 'Detener')
  assert.equal(page.button().hidden, false, 'it stays on a ticket a flow owns')
  await page.click()
  assert.deepEqual(page.posts(), ['{"enabled":false}'])
  assert.equal(page.node('session-feedback').textContent, 'Detenido: no toma tareas nuevas. Si hay una en curso, termina.')
  assert.equal(page.button().textContent, 'Iniciar')
  Object.assign(server.state, {enabled:true, now:null})
  await page.load()
  assert.equal(page.button().textContent, 'Detener')
  assert.equal(page.node('autopilot-hint').textContent, 'Esperando tareas')
})

test('the manual form moves to the menu under the same rules, and a project without autopilot keeps «Iniciar»', async () => {
  const page = iniciar(autopilot())
  await page.load()
  assert.equal(page.node('open-manual-session').hidden, false)
  assert.equal(page.node('ticket-menu').hidden, false, 'the menu is there to reach it with nothing selected')
  assert.equal(page.node('open-manual-session').textContent, 'Sesión manual…')
  page.node('open-manual-session').onclick(); await page.settle()
  assert.deepEqual(page.dialogs, ['start-session'])
  assert.deepEqual(page.posts(), [])
  const strict = iniciar(autopilot(), {strict:true})
  await strict.load()
  assert.equal(strict.node('open-manual-session').textContent, 'Sesión manual (supervisor)…')
  const managed = iniciar(autopilot(), {selected:'app-1', managed:true})
  await managed.load()
  assert.equal(managed.node('open-manual-session').hidden, true)
  for (const without of [[200, {available:false}], [404, {}]]) {
    const plain = iniciar(() => without)
    await plain.load()
    assert.equal(plain.button().textContent, 'Iniciar')
    await plain.click()
    assert.deepEqual(plain.dialogs, ['start-session'])
    assert.deepEqual(plain.posts(), [])
  }
})

test('the chat hides the lines an unblock job writes for Crew, and only those',() => {
  const jobs = new Map()
  const answer = 'Falta un acceso.\n\nCREW_CASE: {"cause":"environment"}\n**PASO:** Dar acceso a npm.\nCREW_ACTION: NEEDS_PERSON\n'
  runInNewContext(between('// The closing line a job asked its agent for','if (update.reset || update.thread) {'),
    {jobs,update:{jobs:[{id:'a',autopilot:'app-1',answer},{id:'b',appliesAction:'x',answer},{id:'c',answer},
      {id:'d',autopilot:'app-1',answer:'Sigo con PASO: uno.\nTodavía trabajando.'}]}})
  assert.deepEqual([...jobs.values()].map(job => job.answer),
    ['Falta un acceso.','Falta un acceso.\n\nCREW_CASE: {"cause":"environment"}\n**PASO:** Dar acceso a npm.',answer,'Sigo con PASO: uno.\nTodavía trabajando.'])
})

const queueState = {available:true, running:true, enabled:true, now:{task:'app-2', stage:'dev'}, lastCheck:'2026-12-01T10:00:00Z',
  error:null, resolved:[], log:[], needs:[{key:'app-9', reason:'Falta una clave.', step:'s', repo:'app', number:9, title:'Pagos',
    url:'https://github.com/acme/app/issues/9'}],
  queued:[{key:'app-3', repo:'app', number:3, type:'issue', title:'<img src=x onerror=alert(1)>', pr:40, url:'https://github.com/acme/app/issues/3'},
    {key:'web-5', repo:'web', number:5, type:'pr', title:'Login', resumes:true, url:'https://github.com/acme/web/pull/5'},
    {key:'app-6', repo:'app', number:6, type:'issue', title:'x', url:'javascript:alert(1)'}],
  waiting:[{key:'app-1', repo:'app', number:1, title:'Uno', reason:'Esperando los checks de GitHub', since:new Date().toISOString(),
    url:'https://github.com/acme/app/issues/1'}],
  asks:[{key:'app-9', repo:'app', number:9, reason:'repetido'}, {key:'app-8', repo:'app', number:8, title:'Plan', reason:'Hay una aprobación pendiente.'}],
  hold:'Hay 3 tareas esperando checks: no se toma otra hasta que una termine.'}

test('the queue in the card: order, titles as text, links, waiting and what needs you; beside the tickets no queued task is listed twice', async () => {
  const page = fixture({...queueState, notices:[{key:'web', reason:'La rama main de web tiene checks en rojo.'}]})
  await page.api.load()
  assert.equal(page.node('queue-nav').hidden, false)
  const card = page.node('autopilot-queue'), nav = page.node('queue-nav-list')
  const lists = card.all().filter(node => ['ol','ul'].includes(node.tag))
  assert.deepEqual(lists.map(list => list.tag), ['ol','ul','ul'])
  assert.deepEqual(lists[0].children.map(row => row.children[0].textContent), ['app #3 · PR #40', 'web #5', 'app #6'])
  assert.match(lists[0].children[0].textContent, /<img src=x onerror=alert\(1\)>/)
  assert.match(lists[0].children[1].textContent, /Reanuda su flujo detenido/)
  assert.match(lists[1].textContent, /Esperando los checks de GitHub desde las \d\d:\d\d\./)
  assert.deepEqual(lists[2].children.map(row => row.children[0].textContent), ['app #9', 'app #8', 'web'])
  assert.match(card.textContent, /Hay 3 tareas esperando checks/)
  assert.match(card.textContent, /La rama main de web tiene checks en rojo/)
  assert.deepEqual(card.all().filter(node => node.tag === 'a').map(node => node.href), ['https://github.com/acme/app/issues/3',
    'https://github.com/acme/web/pull/5', 'https://github.com/acme/app/issues/1', 'https://github.com/acme/app/issues/9'])
  assert.equal(page.node('queue-nav').attributes['data-off'], undefined)
  // The queued tasks are rows of the ticket list, so this section has the rest.
  assert.equal(nav.children[0].textContent, 'En curso: app-2 · dev')
  assert.deepEqual(nav.all().filter(node => ['ol','ul'].includes(node.tag)).map(node => node.tag), ['ul','ul'])
  assert.doesNotMatch(nav.textContent, /web #5|Reanuda su flujo/)
  assert.equal(page.calls.length, 1)
  const quiet = fixture({...queueState, now:null, needs:[], asks:[], waiting:[], hold:null})
  await quiet.api.load()
  assert.equal(quiet.node('queue-nav').hidden, true)
})

test('off, the last queue stays, dimmed and said to be off; never read and off shows nothing beside the tickets', async () => {
  const off = fixture({...queueState, enabled:false, now:null})
  await off.api.load()
  assert.equal(off.node('queue-nav').hidden, false)
  assert.equal(off.node('queue-nav').attributes['data-off'], '')
  assert.equal(off.node('autopilot-queue').attributes['data-off'], '')
  assert.match(off.node('queue-nav-list').textContent, /^Piloto apagado\. Cola de la última lectura: /)
  assert.doesNotMatch(off.node('queue-nav-list').textContent, /En curso/)
  const never = fixture({available:true, enabled:false, lastCheck:null, needs:[]})
  await never.api.load()
  assert.equal(never.node('queue-nav').hidden, true)
  const none = fixture({available:false})
  await none.api.load()
  assert.equal(none.node('queue-nav').hidden, true)
})

test('a pull request in another repository is named with it',async () => {
  const page = fixture({...queueState, queued:[{key:'issues-5', repo:'issues', number:5, type:'issue', title:'x', pr:5, prRepo:'impl'}]})
  await page.api.load()
  const [list] = page.node('autopilot-queue').all().filter(node => node.tag === 'ol')
  assert.deepEqual(list.children.map(row => row.children[0].textContent),['issues #5 · PR impl #5'])
})

test('a request the autopilot carried out can be read but not run again',async () => {
  const page = fixture(state)
  page.api.actions({pending:1, total:1, revision:'r1'}, {revision:'r1', actions:[action], decisionAvailable:true})
  page.api.show()
  await page.api.load()
  const resolved = page.node('actions-pending').children.at(-1)
  assert.match(resolved.textContent,/Publicar el paquete/)
  assert.match(resolved.textContent,/Resuelta por el piloto/)
  assert.doesNotMatch(resolved.textContent,/Pendiente|Vencida|Si aceptas/)
  assert.deepEqual(resolved.all().filter(node => node.tag === 'button').map(node => node.textContent),[])
})

// --- Queued and merged as the status of the task --------------------------------------------------------------------

test('the status of a ticket: «En cola» with its place until it starts, then its real stage, and «Mergeada»', () => {
  const of = input => { const {label,attention} = ticketStatus(input); return [label,attention] }
  const queued = {position:2}
  assert.deepEqual(of({autopilot:queued}),['En cola · 2',false])
  assert.deepEqual(of({autopilot:queued,flow:{status:'blocked'}}),['En cola · 2',false],'the autopilot resumes it by itself')
  assert.deepEqual(of({autopilot:queued,flow:{status:'completed'}}),['En cola · 2',false])
  assert.deepEqual(of({flow:{status:'blocked'}}),['Bloqueado',true])
  assert.deepEqual(of({autopilot:queued,flow:{status:'running'}}),['En curso',false])
  assert.deepEqual(of({autopilot:queued,flow:{status:'approval'}}),['Por aprobar',true])
  assert.deepEqual(of({autopilot:{merged:true},flow:{status:'completed'}}),['Mergeada',false])
  assert.deepEqual(of({autopilot:{merged:true}}),['Mergeada',false])
  assert.deepEqual(of({autopilot:{merged:true},flow:{status:'running'}}),['En curso',false])
  // Those still to start go first, in the order they are taken; one that started keeps its place by its start.
  assert.deepEqual(orderTickets(['old','app-3','new','app-6'],new Map([['old',1],['new',2]]),['app-6','app-3','old']),
    ['app-6','app-3','new','old'])
})

test('the ticket list and the ticket view take the queued and merged status from what the server saved', async () => {
  const inlined = readFileSync(new URL('./ticket-status.mjs',import.meta.url),'utf8').replace(/^(?:import .*\n|export )/gm,'')
  const server = {...queueState, merged:['app-7'], queued:queueState.queued}
  const scope = (enabled,schedulePreview = []) => {
    const node = new FakeNode('node')
    const ctx = {document:{hidden:false,querySelector:() => node}, Node:FakeNode, JSON, Date, Error, Promise, Set, Map, URLSearchParams,
      location:{hash:''}, element:(tag,text,css) => Object.assign(new FakeNode(tag,text ?? ''),css ? {className:css} : {}),
      flowDate:value => value, setTimeout() {}, setInterval() {}, renderHumanActionsNav() {}, humanActionView:() => false, humanActions:null,
      renderStartControl() {},
      schedulePreview,taskLocks:[], reviewQueue:[], progressData:[], taskStatus:() => 'unset',
      taskStatusLabels:schedulePreview.length ? {unset:'Sin estado'} : {}, taskKey:value => value,
      flowStageName:value => value, flowReason:value => value, taskFilter:{hidden:!schedulePreview.length}, etendo:false, selected:'',
      hasLoaded:false, fetch:async () => ({ok:true,json:async () => structuredClone({...server,enabled})})}
    for (const view of ['projectStatusView','boardView','flowsView','improvementView','progressView','optimizationView','costsView','catalogView'])
      ctx[view] = () => false
    ctx.humanActionNode = () => node
    runInNewContext(inlined + between('function ticketInput','/** The latest execution') +
      between('/** One row as data','function sidebarButton') + between('// autopilot:start','// autopilot:end') +
      ';globalThis.api = {load:loadAutopilot,queued:autopilotQueued,row:(key,flow) => sidebarRow(key,ticketStatus(ticketInput(key,flow)),flow,0),' +
      'status:key => ticketStatus(ticketInput(key))};',ctx)
    return ctx.api
  }
  const on = scope(true)
  await on.load()
  assert.deepEqual([...on.queued()],['app-3','web-5','app-6'])
  assert.equal(on.row('app-3').label,'En cola · 1')
  assert.equal(on.status('app-6').label,'En cola · 3')
  assert.equal(on.row('app-7').label,'Mergeada')
  assert.equal(on.row('app-3',{task:'app-3',status:'running',step:1,flow:'delivery',steps:[{status:'dev'}]}).label,'En curso')
  const off = scope(false)
  await off.load()
  assert.deepEqual([...off.queued()],[])
  assert.equal(off.status('app-3').label,'')
  assert.equal(off.status('app-7').label,'Mergeada')
  const chain = scope(false,[{kind:'flow-chain',session:'stock'},{kind:'flow-chain',session:'orders'}])
  await chain.load()
  assert.equal(chain.row('stock').label,'En cola · 1')
  assert.equal(chain.row('stock').stage,'')
  assert.equal(chain.row('orders').label,'En cola · 2')
  assert.equal(chain.row('stock',{task:'stock',status:'running',step:1,flow:'delivery',steps:[{status:'dev'}]}).label,'En curso')
})

const pulled = (repo,number,state) => ({repo,number,state,url:'https://github.com/acme/' + repo + '/pull/' + number})
const several = {...state,now:{task:'app-2-r2',stage:'dev'},pulls:{'app-2':[pulled('app',5,'ready'),pulled('ext',7,'checks')],
  'app-3':[pulled('app',8,'merged'),pulled('ext',9,'needs'),pulled('biz',4,'excluded'),{repo:'x',number:1,state:'ready',url:'javascript:alert(1)'}]},
  waiting:[{key:'app-2',repo:'app',number:2,pr:5,reason:'Esperando los checks.',url:'https://github.com/acme/app/issues/2'}]}

test('every pull request of a task is shown with its link and state: the current one, the queue and the waiting list', async () => {
  const page = fixture(several)
  await page.api.load()
  const links = node => node.all().filter(item => item.tag === 'a').map(link => link.href)
  const pulls = node => node.all().filter(item => item.className === 'autopilot-pull').map(item => item.textContent)
  // A later round goes by its task's pull requests.
  assert.deepEqual(pulls(page.node('autopilot-now')),['app #5 listo','ext #7 checks en curso'])
  assert.deepEqual(pulls(page.node('autopilot-queue')),['app #8 mergeado','ext #9 falta algo','biz #4 excluido','app #5 listo','ext #7 checks en curso'])
  assert.equal(links(page.node('autopilot-queue')).includes('javascript:alert(1)'),false)
  assert.ok(links(page.node('autopilot-queue')).includes('https://github.com/acme/ext/pull/9'))
  assert.match(page.node('queue-nav-list').textContent,/En curso: app-2-r2 · dev.*app #5 listo/)
  // The list says it once.
  assert.doesNotMatch(page.node('autopilot-queue').textContent,/· PR #5/)
  assert.deepEqual(page.node('autopilot-now').all().filter(item => item.className?.startsWith('pill')).map(item => item.className),['pill sm ok','pill sm warn'])
})

test('the ticket shows the state of each pull request beside its link, and follows a change', async () => {
  const panel = new FakeNode('p')
  let autopilotState = {pulls:{'app-1':[pulled('app',5,'ready'),pulled('ext',7,'needs')]}}
  const ctx = {document:{querySelector:() => panel},element:(tag,text,css) => Object.assign(new FakeNode(tag,text ?? ''),css ? {className:css} : {}),
    all:[],reviewQueue:[],taskKey:value => value,JSON,URL,Map}
  runInNewContext(between('function renderTaskPullRequests','const ticketFeedback') +
    between('// Every pull request of a task, as the last pass saw it.','function autopilotRow') +
    'globalThis.show = state => { autopilotState = state; renderTaskPullRequests("app-1-r2") }; var autopilotState',ctx)
  ctx.show(autopilotState)
  assert.equal(panel.hidden,false)
  assert.equal(panel.textContent,'PR vinculados acme/app #5 listo acme/ext #7 falta algo ')
  assert.deepEqual(panel.all().filter(item => item.tag === 'a').map(link => link.href),['https://github.com/acme/app/pull/5','https://github.com/acme/ext/pull/7'])
  ctx.show({pulls:{'app-1':[pulled('app',5,'merged'),pulled('ext',7,'ready')]}})
  assert.equal(panel.textContent,'PR vinculados acme/app #5 mergeado acme/ext #7 listo ')
})

test('the pull requests of a task fit a phone: they wrap and each link is a touch target', () => {
  const css = readFileSync(new URL('./styles/flows.css',import.meta.url),'utf8')
  const narrow = readFileSync(new URL('./styles/responsive.css',import.meta.url),'utf8')
  assert.match(css,/\.autopilot-pulls \{ display:flex; flex-wrap:wrap;/)
  assert.match(css,/\.autopilot-pull \{[^}]*min-width:0; overflow-wrap:anywhere;/)
  assert.match(narrow,/\.autopilot-pulls a \{[^}]*min-height:44px;/)
})

// --- What a click says ---------------------------------------------------------------------------------------------

const asked = {key:'app-1',reason:'Falta iniciar sesión.',step:'Inicia sesión en npm.',at:'t1',url:'https://github.com/acme/app/issues/1'}
const received = 'Pedido recibido. El piloto la retoma en unos segundos.'

/** A server whose answers to a click wait until the test gives them, and whose state the test changes. */
function clicking(extra = {}) {
  const nodes = new Map(), posts = [], timers = []
  const server = {state:{available:true,enabled:true,running:true,now:null,passes:3,queued:[],waiting:[],asks:[],needs:[asked],resolved:[],log:[],queue:'Dev',...extra}}
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, Object.assign(new FakeNode(id),{setAttribute(name,value) { this.attributes[name] = value }}))
    return nodes.get(id)
  }
  const document = {hidden:false,querySelector:selector => node(selector.slice(1)),getElementById:id => node(id)}
  const ctx = {document,Node:FakeNode,JSON,Date,Error,Promise,Set,Map,URLSearchParams,navigator:{},location:{hash:'#view=actions'},
    taskKey:value => value,taskInspection:null,roleLabel:value => value,showFlowRun() {},
    element:(tag,text,css) => Object.assign(new FakeNode(tag,text ?? ''),css ? {className:css} : {}),
    flowDate:value => 'fecha:' + value,setInterval() {},setTimeout:(callback,ms) => timers.push({callback,ms}),
    fetch:async (path,options) => {
      let status = 200, body = server.state
      if (options.method === 'POST') {
        const answer = await new Promise(resolve => posts.push({path,body:options.body,resolve}))
        status = answer[0]; body = answer[1]
      }
      return {ok:status < 300,status,json:async () => structuredClone(body)}
    }}
  runInNewContext(source + `globalThis.api = {load:loadAutopilot,
    actions() { humanActions = {pending:0,total:0,revision:'r1'}; humanActionList = {revision:'r1',actions:[]}; humanActionAttempt = 'r1'; }};`,ctx)
  ctx.api.actions()
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(done => setImmediate(done)) }
  const load = async (changes = {}) => { Object.assign(server.state,changes); await ctx.api.load(); await settle() }
  const shown = () => node('actions-pending').textContent
  const find = text => node('actions-pending').all().find(item => item.tag === 'button' && item.textContent === text)
  const button = () => node('actions-pending').all().find(item => item.tag === 'button' && /Ya lo hice|Retomando/.test(item.textContent))
  const click = (element,isTrusted = true) => element.onclick({isTrusted,currentTarget:element})
  const answer = async (status = 200,body = {passes:3,enabled:server.state.enabled}) => { posts.shift().resolve([status,body]); await settle() }
  const poll = async () => { for (const timer of timers.splice(0)) if (timer.ms === 2000) await timer.callback(); await settle() }
  const toggle = async enabled => { node('autopilot-switch').onchange({isTrusted:true,target:{checked:enabled}}); await settle() }
  return {server,node,posts,timers,load,shown,find,button,click,answer,poll,toggle,settle}
}

/** Loaded, clicked and accepted by the server. */
async function resumed(extra) {
  const page = clicking(extra)
  await page.load()
  page.click(page.button())
  await page.answer()
  return page
}

test('the button says it is working in the same frame, and a second click does nothing', async () => {
  const page = clicking()
  await page.load()
  const button = page.button()
  page.click(button)
  // Nothing has been awaited: this is what the click itself drew.
  assert.equal(button.disabled,true)
  assert.equal(button.attributes['aria-busy'],'true')
  assert.equal(button.textContent,'Retomando…')
  assert.deepEqual(button.children.map(item => item.className ?? item.tag),['busy-mark','#text'])
  assert.equal(button.children[0].attributes['aria-hidden'],'true')
  assert.equal(page.node('autopilot-announce').textContent,'Retomando…')
  page.click(button)
  await page.settle()
  // The card drawn again while the server has not answered is busy too.
  assert.equal(page.button().disabled,true)
  page.click(page.button())
  await page.settle()
  assert.equal(page.posts.length,1)
})

test('once accepted the card says so in place, and keeps saying it when the page draws it again', async () => {
  const page = await resumed()
  assert.match(page.shown(),new RegExp('Tarea app-1.*' + received))
  assert.equal(page.button(),undefined)
  assert.equal(page.node('autopilot-announce').textContent,received)
  // Another request arrives and everything is drawn again.
  await page.load({needs:[asked,{key:'app-4',reason:'Otra.',step:'s',at:'t2'}]})
  assert.match(page.shown(),new RegExp(received + '.*Tarea app-4'))
})

for (const [name,changes,said] of [
  ['it started',{needs:[],passes:4,now:{task:'app-1-r2',stage:'dev'}},'Retomada: app-1-r2 está en marcha.'],
  ['it is behind the task in progress',{needs:[],passes:4,now:{task:'app-9',stage:'dev'}},'Retomada: queda en cola detrás de app-9.'],
  ['it waits for GitHub',{needs:[],passes:4,waiting:[{key:'app-1',reason:'Esperando los checks de GitHub'}]},'Retomada: Esperando los checks de GitHub.'],
  ['it will be asked again',{needs:[],passes:4,asks:[{key:'app-1',reason:'Sigue igual.'}]},'El piloto vuelve a pedirte: Sigue igual.'],
  ['two passes did not take it',{needs:[],passes:5},'Retomada: el piloto ya la revisó y todavía no la empezó.'],
]) test('the card then says what happened: ' + name, async () => {
  const page = await resumed()
  await page.load(changes)
  assert.ok(page.shown().includes(said),page.shown())
  assert.equal(page.node('autopilot-announce').textContent,said)
  assert.doesNotMatch(page.shown(),/Pedido recibido|Falta iniciar sesión/)
  // It stays until it is closed.
  await page.load({lastCheck:'later'})
  assert.ok(page.shown().includes(said))
  page.click(page.find('Cerrar'))
  assert.doesNotMatch(page.shown(),/app-1/)
})

test('asked for again, the card shows the new reason and gives the button back', async () => {
  const page = await resumed()
  await page.load({needs:[{...asked,at:'t2',reason:'Falta la clave.'}],passes:4})
  assert.match(page.shown(),/Falta la clave\..*El piloto vuelve a pedirte: Falta la clave\./)
  const again = page.button()
  assert.equal(again.textContent,'Ya lo hice, continuar')
  assert.notEqual(again.disabled,true)
  page.click(again)
  await page.settle()
  assert.equal(page.posts.length,1)
})

test('nothing is concluded before a pass has applied the click', async () => {
  const page = await resumed()
  // The request is still listed, whatever else runs.
  await page.load({passes:6,now:{task:'app-9',stage:'dev'}})
  assert.ok(page.shown().includes(received))
  // Gone from the list, but no pass has ended since the click.
  await page.load({needs:[],passes:3})
  assert.ok(page.shown().includes(received))
})

test('switched off, the card says the request was saved and needs Iniciar', async () => {
  const page = await resumed({enabled:false})
  assert.match(page.shown(),/Pedido guardado\. El piloto está apagado: pulsa Iniciar para retomarla\./)
  await page.load({lastCheck:'later'})
  assert.match(page.shown(),/pulsa Iniciar/)
  // Turned on, it is followed as any other.
  await page.load({enabled:true})
  assert.ok(page.shown().includes(received))
  await page.load({needs:[],passes:4,now:{task:'app-1',stage:'dev'}})
  assert.match(page.shown(),/Retomada: app-1 está en marcha\./)
})

test('a refused click gives the button back with the reason beside it', async () => {
  const page = clicking()
  await page.load()
  page.click(page.button())
  await page.answer(409,{error:'Esa tarea ya no está esperando.'})
  assert.notEqual(page.button().disabled,true)
  assert.equal(page.button().textContent,'Ya lo hice, continuar')
  assert.match(page.shown(),/Ya lo hice, continuarEsa tarea ya no está esperando\./)
  assert.equal(page.node('autopilot-announce').textContent,'Esa tarea ya no está esperando.')
  page.click(page.button())
  await page.settle()
  assert.equal(page.posts.length,1)

  const reload = clicking()
  await reload.load()
  reload.click(reload.button())
  await reload.answer(403,{error:'Recarga la página.',reload:true})
  assert.ok(reload.find('Recargar para decidir'))
})

test('the state is followed every two seconds, and after the limit the card says it is still pending', async () => {
  const page = await resumed()
  let reads = 0
  while (page.timers.some(timer => timer.ms === 2000) && reads < 200) { await page.poll(); reads++ }
  assert.equal(reads,90)
  assert.match(page.shown(),/Sigue pendiente: el pedido está guardado y el piloto todavía no respondió\./)
  // A later read still tells the outcome.
  await page.load({needs:[],passes:4,now:{task:'app-1',stage:'dev'}})
  assert.match(page.shown(),/Retomada: app-1 está en marcha\./)

  const answered = await resumed()
  await answered.poll()
  Object.assign(answered.server.state,{needs:[],passes:4,now:{task:'app-1',stage:'dev'}})
  await answered.poll()
  assert.match(answered.shown(),/está en marcha/)
  await answered.poll()
  assert.equal(answered.timers.filter(timer => timer.ms === 2000).length,0,'it stops asking once told')
})

test('the switch in Acciones answers at once, takes one change, and says what followed', async () => {
  const page = clicking({enabled:false,needs:[]})
  await page.load()
  await page.toggle(true)
  const box = page.node('autopilot-switch'), label = page.node('autopilot-state')
  assert.equal(box.disabled,true)
  assert.equal(box.attributes['aria-busy'],'true')
  assert.equal(box.checked,false,'the box shows what the server holds')
  assert.equal(label.textContent,'Encendiendo…')
  assert.equal(label.children[0].className,'busy-mark')
  await page.toggle(true)
  assert.equal(page.posts.length,1)
  Object.assign(page.server.state,{enabled:true})
  await page.answer(200,{passes:3})
  const feedback = () => page.node('autopilot-switch-feedback').textContent
  assert.equal(box.disabled,false)
  assert.equal(feedback(),'Encendido. Buscando la próxima tarea…')
  await page.load({lastCheck:'later'})
  assert.equal(feedback(),'Encendido. Buscando la próxima tarea…')
  await page.load({passes:4,started:{task:'app-2',pass:4},now:{task:'app-2',stage:'dev'}})
  assert.equal(feedback(),'Encendido: empezó app-2.')

  await page.toggle(false)
  assert.equal(label.textContent,'Apagando…')
  Object.assign(page.server.state,{enabled:false})
  await page.answer(200,{})
  assert.equal(feedback(),'Apagado: no toma tareas nuevas. Si hay una en curso, termina.')
  await page.load({lastCheck:'even later'})
  assert.match(feedback(),/^Apagado/)
  // Turned on from somewhere else: what was said here is old.
  await page.load({enabled:true})
  await page.load()
  assert.equal(feedback(),'')
})

for (const [name,changes,said] of [
  ['one already in progress',{now:{task:'app-9',stage:'dev'}},'Encendido: hay una tarea en curso, app-9.'],
  ['nothing to take',{passes:4},'Encendido: no hay tareas para tomar.'],
  ['nothing but what needs you',{passes:4,needs:[asked]},'Encendido: no hay tareas para tomar. Necesitan algo de ti: 1.'],
  ['a failed start',{passes:4,failed:{pass:4,message:'app-2: no se pudo iniciar'}},'Encendido. app-2: no se pudo iniciar'],
  ['a failed read',{error:{message:'gh falló.'}},'Encendido. No pudo revisar el tablero: gh falló. Se reintentará.'],
  ['turned off elsewhere',{enabled:false},'El piloto quedó apagado desde otro lugar.'],
]) test('after turning it on the switch says: ' + name, async () => {
  const page = clicking({enabled:false,needs:[]})
  await page.load()
  await page.toggle(true)
  page.server.state.enabled = true
  await page.answer(200,{passes:3})
  await page.load(changes)
  assert.equal(page.node('autopilot-switch-feedback').textContent,said)
})

test('a refused switch comes back with the reason beside it, and a slow one says it is still pending', async () => {
  const page = clicking({enabled:false,needs:[]})
  await page.load()
  await page.toggle(true)
  await page.answer(409,{error:'Falta .crew/autopilot.json.'})
  assert.equal(page.node('autopilot-switch').disabled,false)
  assert.equal(page.node('autopilot-state').textContent,'Apagado')
  assert.equal(page.node('autopilot-switch-feedback').textContent,'Falta .crew/autopilot.json.')

  await page.toggle(true)
  page.server.state.enabled = true
  await page.answer(200,{passes:3})
  for (let i = 0; i < 90; i++) await page.poll()
  assert.match(page.node('autopilot-switch-feedback').textContent,/^Sigue pendiente/)
})

test('the busy mark does not move for who asks for less motion, and announcements have their place', () => {
  const css = readFileSync(new URL('./styles/tickets-and-operator.css',import.meta.url),'utf8')
  assert.match(css,/@media \(prefers-reduced-motion: reduce\) \{ \.busy-mark \{ animation:none; \} \}/)
  assert.match(css,/\.stage-said, \.autopilot-said \{ position:absolute;/)
  assert.match(html,/<p id="autopilot-announce" class="autopilot-said" role="status"><\/p>/)
})
