// The dashboard skins: the stored choice, the selector and what a change leaves alone.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'
import {runInNewContext} from 'node:vm'

const html = await readFile(new URL('./index.html', import.meta.url), 'utf8')
const from = html.indexOf('// skin:start'), to = html.indexOf('// skin:end')

/**
 * Runs the head script over a page that has nothing but the <html> attributes and the selector:
 * touching anything else (a draft, the focus, a scroll position, a panel) would throw.
 */
function page({stored = null, broken = false, mounted = true} = {}) {
  const dataset = {}, listeners = {}, writes = []
  const select = {options:[], value:'', onchange:null, append(option) { this.options.push(option) }}
  let present = false
  const storage = {
    getItem:key => { if (broken) throw Error('denied'); return key === 'crew-skin' ? stored : null },
    setItem:(key, value) => { if (broken) throw Error('denied'); writes.push([key, value]) },
  }
  const ctx = {
    document:{documentElement:{dataset}, querySelector:selector => { assert.equal(selector, '#skin'); return present ? select : null }},
    Option:class { constructor(text, value) { Object.assign(this, {text, value}) } },
    addEventListener:(type, handler) => { listeners[type] = handler },
  }
  Object.defineProperty(ctx, 'localStorage', {get:() => storage})
  runInNewContext(html.slice(from, to) + '\nthis.setSkin = setSkin; this.mountSkin = mountSkin; this.crewSkins = crewSkins', ctx)
  if (mounted) { present = true; ctx.mountSkin(select) }
  return {ctx, dataset, select, writes, storage:event => listeners.storage(event),
    choose(value) { select.value = value; select.onchange() }}
}

test('the stored choice is applied before the style block is parsed', () => {
  assert.ok(from > 0 && to > from)
  assert.ok(to < html.indexOf('<style>'), 'the script comes before the styles')
  assert.equal(page({stored:'vscode', mounted:false}).dataset.skin, 'vscode')
})

test('no choice, an unknown one and storage that throws all mean crew', () => {
  for (const options of [{}, {stored:'solarized'}, {stored:'toString'}, {broken:true}])
    assert.equal(page(options).dataset.skin, 'crew', JSON.stringify(options))
  const view = page({broken:true})
  view.choose('vscode')
  assert.equal(view.dataset.skin, 'vscode', 'the change still applies where it cannot be remembered')
})

test('the selector offers every declared skin and shows the current one', () => {
  const declared = Object.entries(page().ctx.crewSkins)
  assert.deepEqual(declared.slice(0, 2), [['crew', 'Crew'], ['vscode', 'VS Code']])
  for (const [name] of declared) {
    const view = page({stored:name})
    assert.deepEqual(view.select.options.map(option => [option.value, option.text]), declared)
    assert.deepEqual([view.dataset.skin, view.select.value], [name, name])
  }
  // The browser must not restore an old value over the stored one on reload.
  assert.match(html, /<label class="skin-choice">Apariencia <select id="skin" autocomplete="off"><\/select><\/label>/)
  assert.match(html, /mountSkin\(document\.querySelector\('#skin'\)\)/)
})

test('choosing a skin sets the attribute and stores it, and touches nothing else', () => {
  const view = page()
  view.choose('vscode')
  assert.deepEqual([view.dataset.skin, view.writes], ['vscode', [['crew-skin', 'vscode']]])
  view.ctx.setSkin('nope')
  assert.deepEqual([view.dataset.skin, view.select.value], ['crew', 'crew'])
})

test('a change in another tab updates the page and the selector', () => {
  const view = page()
  view.storage({key:'crew-skin', newValue:'vscode'})
  assert.deepEqual([view.dataset.skin, view.select.value, view.writes], ['vscode', 'vscode', []])
  view.storage({key:'another', newValue:'x'})
  assert.equal(view.dataset.skin, 'vscode')
  view.storage({key:null, newValue:null})
  assert.deepEqual([view.dataset.skin, view.select.value], ['crew', 'crew'], 'storage was cleared')
})

const zoomFrom = html.indexOf('// zoom:start'), zoomTo = html.indexOf('// zoom:end')

/** Runs the zoom script over a page with the <html> style, the selector and one media rule. */
function zoomed({stored = null, broken = false} = {}) {
  const style = {}, listeners = {}, writes = [], resized = [], queries = []
  const select = {options:[], value:'', onchange:null, append(option) { this.options.push(option) }}
  const rule = {media:{mediaText:'(max-height:560px) and (max-width:850px)'}}
  let present = false, width = 1000
  const ctx = {
    document:{
      documentElement:{style:{setProperty:(name, value) => { style[name] = value }, removeProperty:name => { delete style[name] }}},
      styleSheets:[{cssRules:[rule, {}]}], querySelector:selector => { assert.equal(selector, '#zoom'); return present ? select : null },
    },
    matchMedia:query => {
      const list = {query, onchange:null, get matches() { return width <= Number(/max-width:([\d.]+)px/.exec(query)[1]) }}
      queries.push(list)
      return list
    },
    Option:class { constructor(text, value) { Object.assign(this, {text, value}) } },
    Event:class { constructor(type) { this.type = type } },
    addEventListener:(type, handler) => { listeners[type] = handler },
    dispatchEvent:event => resized.push(event.type),
  }
  Object.defineProperty(ctx, 'localStorage', {get:() => ({
    getItem:key => { if (broken) throw Error('denied'); return key === 'crew-zoom' ? stored : null },
    setItem:(key, value) => { if (broken) throw Error('denied'); writes.push([key, value]) },
  })})
  runInNewContext(html.slice(zoomFrom, zoomTo), ctx)
  present = true
  ctx.mountZoom(select)
  return {ctx, style, select, writes, rule, resized, queries, storage:event => listeners.storage(event),
    choose(value) { select.value = value; select.onchange() }, resize(next) { width = next }}
}

test('the stored zoom is applied before the style block, and 100 sets nothing at all', () => {
  assert.ok(zoomFrom > 0 && zoomTo > zoomFrom && zoomTo < html.indexOf('<style>'))
  assert.deepEqual(zoomed({stored:'125'}).style, {zoom:1.25, '--ui-zoom':1.25})
  for (const options of [{}, {stored:'100'}, {stored:'300'}, {stored:'80%'}, {stored:''}, {broken:true}]) {
    const view = zoomed(options)
    assert.deepEqual([view.style, view.select.value], [{}, '100'], JSON.stringify(options))
    assert.equal(view.rule.media.mediaText, '(max-height:560px) and (max-width:850px)')
  }
})

test('Zoom offers its levels beside Apariencia, and a choice is stored and applied', () => {
  const view = zoomed()
  assert.deepEqual(view.select.options.map(option => option.value), ['80', '90', '100', '110', '125', '150'])
  assert.match(html, /<label class="skin-choice zoom-choice">Zoom <select id="zoom" autocomplete="off"><\/select><\/label>/)
  view.choose('150')
  assert.deepEqual([view.style.zoom, view.writes, view.resized], [1.5, [['crew-zoom', 150]], ['resize']])
  view.choose('100')
  assert.deepEqual(view.style, {})
  const blocked = zoomed({broken:true})
  blocked.choose('80')
  assert.equal(blocked.style.zoom, 0.8, 'the change still applies where it cannot be remembered')
})

test('a change in another tab follows, and clearing the storage goes back to 100', () => {
  const view = zoomed()
  view.storage({key:'crew-zoom', newValue:'90'})
  assert.deepEqual([view.style.zoom, view.select.value, view.writes], [0.9, '90', []])
  view.storage({key:'crew-skin', newValue:'vscode'})
  assert.equal(view.style.zoom, 0.9)
  view.storage({key:null, newValue:null})
  assert.deepEqual([view.style, view.select.value], [{}, '100'])
})

test('media queries count in page pixels, in the styles and for the script that listens', () => {
  const view = zoomed(), screen = view.ctx.screenQuery('(max-width:850px)'), changes = []
  screen.onchange = () => changes.push(screen.matches)
  assert.equal(screen.matches, false)
  view.choose('125')
  assert.equal(view.rule.media.mediaText, '(max-height:700px) and (max-width:1062.5px)')
  assert.deepEqual([screen.matches, changes], [true, [true]])
  view.queries.at(-1).onchange()
  assert.equal(changes.length, 2, 'the window still reaches the listener')
  view.choose('100')
  assert.equal(view.rule.media.mediaText, '(max-height:560px) and (max-width:850px)')
  assert.equal(screen.matches, false)
})

test('no height or width of the window is used without dividing it by the zoom', () => {
  const css = html.slice(html.indexOf('<style>'), html.indexOf('</style>'))
  assert.deepEqual((css.match(/\b\d+(dvh|vh|vw)\b/g) ?? []).filter(value => !/^1(dvh|vh|vw)$/.test(value)), [])
})
