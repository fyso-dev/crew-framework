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
