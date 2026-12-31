import assert from 'node:assert/strict'
import test from 'node:test'
import {createCatalogController} from './catalog-controller.mjs'
import {mountCatalog} from './catalog-view.mjs'

const row = {path:'agents/qa.md', name:'qa', text:'# QA'}
const cards = {
  ...row, title:'Calidad', description:'Pruebas', avatar:true, badge:'Activo', tone:'ok',
  protected:true, sessions:'0', results:'sin medir', last:'sin uso', references:'1 referencia reciente',
  meta:'.crew/agents/qa.md', paragraphs:['Actividad reciente'],
  link:{label:'Última referencia', href:'#ticket=QA+%26+CI&session=qa%2F1'},
}
const initialEvents = [{type:'tool', time:1, action:'Read', crew:['.crew/agents/qa.md'], session:'QA & CI', sessionId:'qa/1'}]
const response = (...rows) => ({ok:true, json:async () => rows})

function screen(overrides = {}) {
  const state = {active:false, group:'agents', events:initialEvents, purpose:'Propósito', etendo:false, clock:new Intl.DateTimeFormat('es')}
  const requests = []
  const inputs = []
  const paints = []
  const navigations = []
  let poll, gestures
  const controller = createCatalogController({
    isActive: () => state.active,
    readGroup: () => state.group,
    readContext: () => ({events:state.events, purpose:state.purpose, etendo:state.etendo, clock:state.clock}),
    navigateGroup: group => {
      navigations.push(group)
      state.group = group
    },
    fetch: (url, options) => {
      assert.equal(url, 'catalog')
      assert.deepEqual(options, {cache:'no-store'})
      return new Promise(resolve => requests.push(resolve))
    },
    schedule: (callback, ms) => {
      assert.equal(ms, 15000)
      assert.equal(poll, undefined)
      poll = callback
    },
    mountCatalog: (_, actions) => {
      gestures = actions
      return (...args) => paints.push(args)
    },
    presentCatalog: input => {
      inputs.push(input)
      return {
        purpose:input.purpose,
        groups:[{key:'agents', label:'Agentes · 2', selected:input.group === 'agents'},
          {key:'skills', label:'Skills · 0', selected:input.group === 'skills'},
          {key:'tools', label:'Herramientas · 0', selected:input.group === 'tools'}],
        showRoles:input.group === 'agents',
        roles:[{value:'', label:'Todos'}, {value:'active', label:'Activo · 1'}],
        entries:input.group === 'agents' && input.query !== 'ocultar' ? [{...cards, text:input.items[0].text}] : [],
        sleepers:input.group === 'agents' && input.query !== 'ocultar' ? [{...cards, path:'agents/luna.md', name:'Luna', text:''}] : [],
        sleepTitle:'Durmiendo', sleepHint:'1 agente sin actividad todavía',
        noTools:input.group === 'tools' ? 'Sin herramientas locales en .crew/tools.' : '',
        toolsHeading:input.group === 'tools' ? 'Herramientas usadas en las sesiones recientes' : '',
        tools:input.group === 'tools' ? ['Read · 3 llamadas', 'Search · 2 llamadas'] : [],
        empty:'',
      }
    },
    ...overrides,
  })
  return {state, requests, inputs, paints, gestures, navigations, update:controller.update, poll}
}

test('the active screen serializes requests, discards old activations and recovers on the next poll', async () => {
  const {state, requests, inputs, paints, gestures, update, poll} = screen()
  await update()
  await poll()
  assert.equal(requests.length, 0)

  state.active = true
  const first = update()
  await poll()
  assert.equal(requests.length, 1)
  state.active = false
  update()
  await poll()
  assert.equal(requests.length, 1)

  state.active = true
  update()
  requests[0](response({name:'Obsoleto'}))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(paints.length, 0)
  assert.equal(requests.length, 2)
  requests[1]({ok:false})
  await first
  assert.match(paints.at(-1)[1].error, /Reintentando/)
  assert.equal(inputs.length, 0)

  const retry = poll()
  gestures.onGroup('skills')
  gestures.onQuery('  QA ')
  state.purpose = 'Nuevo propósito'
  requests[2](response(row))
  await retry
  assert.equal(paints.at(-1)[1].error, '')
  assert.deepEqual(inputs.at(-1), {
    items:[row], events:state.events, purpose:state.purpose, etendo:state.etendo,
    clock:state.clock, group:'skills', query:'  QA ', role:'',
  })

  const late = poll()
  state.active = false
  update()
  const before = paints.length
  requests[3]({ok:false})
  await late
  assert.equal(paints.length, before)
})

class Node {
  constructor(tag, text, css) {
    this.tag = tag
    this.text = text ?? ''
    this.className = css
    this.children = []
    this.dataset = {}
    this.listeners = new Map()
    this.attributes = {}
  }

  get textContent() { return this.text }
  set textContent(value) {
    this.text = value
    this.children = []
  }

  append(...children) { this.children.push(...children) }
  replaceChildren(...children) {
    this.text = ''
    this.children = children
  }
  setAttribute(key, value) { this.attributes[key] = value }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, [])
    this.listeners.get(type).push(listener)
  }
  dispatch(type, target = this) {
    for (const listener of this.listeners.get(type)) listener({target})
  }
  closest(selector) { return selector === 'button[data-group]' && this.tag === 'button' ? this : null }
  querySelectorAll(selector) {
    assert.equal(selector, 'details[open][data-path]')
    return this.children.flatMap(child => {
      if (!(child instanceof Node)) return []
      const descendants = child.querySelectorAll(selector)
      return child.tag === 'details' && child.open && child.dataset.path !== undefined
        ? [child, ...descendants]
        : descendants
    })
  }
}

test('equivalent refreshes preserve the mounted DOM and changed data keeps disclosures and gesture bindings', async () => {
  const select = new Node('select')
  const search = new Node('input')
  const controls = new Node('div')
  const list = new Node('div')
  const nodes = {
    '#catalog-purpose':new Node('div'), '#catalog-controls':controls, '#catalog-search':search,
    '#role-summary':new Node('section'), '#role-filter':select, '#catalog-list':list,
  }
  let parses = 0
  const {state, requests, inputs, navigations, update, poll} = screen({
    root:{querySelector: selector => nodes[selector]},
    mountCatalog,
    helpers:{
      element:(...args) => new Node(...args),
      mascot:name => new Node('svg', name),
      icon:() => new Node('svg'),
      parseMarkdown:text => { parses++; return [text] },
      buildMarkdown:text => new Node('p', text),
    },
  })
  state.active = true
  const initial = update()
  requests[0](response(row))
  await initial
  const [card, sleepers] = list.children
  assert.equal(card.className, 'crew-card')
  assert.equal(sleepers.children[1].children[0].className, 'chip')
  assert.equal(card.children[1].children[2].href, cards.link.href)
  assert.equal(parses, 0)
  card.open = true
  card.ontoggle()
  card.ontoggle()
  assert.equal(parses, 1)

  state.events = [...structuredClone(initialEvents), {type:'message', text:'irrelevant'}]
  const equivalent = poll()
  requests[1](response({...row}))
  await equivalent
  assert.equal(inputs.length, 1)
  assert.equal(list.children[0], card)

  state.events[0].sessionId = 'qa/2'
  state.events = [...state.events]
  update()
  assert.equal(inputs.length, 2)
  assert.equal(inputs.at(-1).events, state.events)
  assert.equal(list.children[0].open, true)

  const changedRows = poll()
  requests[2](response({...row, text:'# QA actualizado'}))
  await changedRows
  assert.equal(inputs.at(-1).items[0].text, '# QA actualizado')
  assert.equal(list.children[0].open, true)
  const beforeGestures = inputs.length

  search.value = 'ocultar'
  search.dispatch('input')
  assert.equal(list.children.length, 0)
  select.value = 'active'
  select.dispatch('change')
  assert.equal(search.value, '')
  assert.equal(inputs.at(-1).role, 'active')
  assert.equal(list.children[0].open, false)

  search.value = 'QA'
  search.dispatch('input')
  controls.dispatch('click', controls.children[1])
  assert.deepEqual(navigations, ['skills'])
  assert.equal(search.value, '')
  assert.equal(nodes['#role-summary'].hidden, true)
  assert.equal(controls.children[1].attributes['aria-pressed'], 'true')
  assert.equal(inputs.length, beforeGestures + 4)

  state.group = 'agents'
  update()
  search.value = 'QA'
  search.dispatch('input')
  list.children[0].open = true
  list.children[0].ontoggle()

  const failure = poll()
  requests[3]({ok:false})
  await failure
  assert.equal(list.textContent, 'No se pudo leer .crew. Reintentando…')
  assert.equal(list.children.length, 0)

  const retry = poll()
  requests[4](response({...row, text:'# QA actualizado'}))
  await retry
  assert.equal(search.value, 'QA')
  assert.equal(select.value, 'active')
  assert.ok(list.children.every(node => !node.hidden && !node.textContent.includes('Reintentando')))
  const recovered = list.children[0]
  assert.equal(recovered.dataset.path, row.path)
  assert.equal(recovered.open, false)
  assert.equal(recovered.children[1].children.at(-1).children.length, 0)
  recovered.open = true
  recovered.ontoggle()
  assert.equal(recovered.children[1].children.at(-1).children[0].textContent, '# QA actualizado')

  state.group = 'skills'
  update()
  assert.equal(controls.children[1].attributes['aria-pressed'], 'true')
  assert.equal(list.children.length, 0)
  assert.equal(search.value, 'QA')
  state.group = 'agents'
  update()
  assert.equal(controls.children[0].attributes['aria-pressed'], 'true')
  assert.equal(inputs.at(-1).query, 'QA')
  assert.equal(list.children[0].dataset.path, row.path)
  assert.equal(list.children[0].open, false)
  assert.deepEqual(navigations, ['skills'])

  const toolsButton = controls.children.find(button => button.dataset.group === 'tools')
  controls.dispatch('click', toolsButton)
  assert.deepEqual(navigations, ['skills', 'tools'])
  assert.equal(toolsButton.attributes['aria-pressed'], 'true')
  assert.deepEqual(list.children.map(node => [node.tag, node.textContent]), [
    ['p', 'Sin herramientas locales en .crew/tools.'],
    ['h3', 'Herramientas usadas en las sesiones recientes'],
    ['p', 'Read · 3 llamadas'],
    ['p', 'Search · 2 llamadas'],
  ])
})
