import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { chatDetails, chatKind, chatMaxLength, chatMessage, chatOptions, chatWidthForKey, chatWidthKey, chatWidthLimits, chatWidthRange, clampChatWidth } from './operator-chat.mjs'

const vendor = name => new URL('./vendor/deep-chat/' + name, import.meta.url)

test('messages are classified by role and mapped to Deep Chat roles', () => {
  assert.deepEqual([{me:true}, {me:false}, {note:true}].map(chatKind), ['me', 'operator', 'note'])
  assert.deepEqual(chatMessage({me:true, text:'a\nb'}), {role:'user', text:'a\nb'})
  assert.deepEqual(chatMessage({me:false, text:'**x**'}), {role:'ai', text:'**x**'})
  assert.deepEqual(chatMessage({note:true, text:'aviso'}), {role:'note', text:'aviso'})
})

test('the widget keeps raw HTML off, bounds the composer and needs no strings-as-code attributes', () => {
  const options = chatOptions()
  assert.equal(options.remarkable.html, false)
  assert.equal(options.textInput.characterLimit, chatMaxLength)
  assert.equal(chatMaxLength, 4000, 'the same bound the server enforces')
  assert.equal(options.displayLoadingBubble, true)
  assert.ok(options.messageStyles.default.note, 'notices have their own style')
  assert.doesNotMatch(JSON.stringify(options), /https?:|url\(/, 'no remote assets')
})

test('the vendored Deep Chat bundle is the pinned, unmodified npm file and carries its licenses', async () => {
  const bundle = await readFile(vendor('deepChat.bundle.js'))
  assert.equal(createHash('sha512').update(bundle).digest('hex').slice(0, 20), '5cbf49c32152574a7d35')
  assert.match(await readFile(vendor('LICENSE'), 'utf8'), /^MIT License[\s\S]*Ovidijus Parsiunas/)
  assert.match(await readFile(vendor('THIRD-PARTY-LICENSES.txt'), 'utf8'), /remarkable[\s\S]*fetch-event-source[\s\S]*speech-to-element/)
  assert.match(await readFile(vendor('README.md'), 'utf8'), /deep-chat@2\.5\.1/)
  assert.equal(bundle.toString().match(/;export\{[^}]*\};?\s*$/g)?.length, 1, 'exactly one trailing export, stripped by the server')
  assert.doesNotMatch(bundle.toString(), /<\/script/i, 'safe to inline')
})

test('the served page hosts the widget in a labelled pane with status/alert regions and no hand-made composer', async () => {
  const page = await readFile(new URL('./index.html', import.meta.url), 'utf8')
  assert.match(page, /<aside id="operator-chat" aria-label="Chat del operador" hidden>/)
  assert.match(page, /<span id="operator-ticket">/)
  assert.match(page, /<p id="operator-error" role="alert" hidden>/)
  assert.match(page, /<small id="operator-feedback" role="status">/)
  assert.doesNotMatch(page, /<textarea id="operator-draft"/)
  assert.ok(page.includes('/*__OPERATOR_CHAT__*/') && page.includes('<!--__DEEP_CHAT__-->'))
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
  const page = await readFile(new URL('./index.html', import.meta.url), 'utf8')
  assert.match(page, /<div id="operator-resizer" role="separator" aria-orientation="vertical"[^>]*tabindex="0"/)
  assert.match(page, /<details id="operator-details"><summary>Detalles<\/summary>/)
  assert.doesNotMatch(page, /<details id="operator-details" open/)
  assert.match(page, /@media\(max-width:850px\) \{.*:is\(#nav-resizer,#operator-resizer,#conversation-resizer\) \{ display:none; \}/)
  assert.match(page, /grid-template-columns:var\(--nav-w,220px\) minmax\(0,1fr\) var\(--operator-w,300px\)/)
})

test('the per-response disclosure is collapsed, labelled, text-only and states what is and is not live', async () => {
  const page = await readFile(new URL('./index.html', import.meta.url), 'utf8')
  assert.match(page, /<details id="operator-turns"><summary>Detalles por respuesta<\/summary>/)
  assert.match(page, /<ol id="operator-turn-list" aria-label=/)
  assert.doesNotMatch(page, /tiempo real/, 'no filler about timing: the existing poll is the behaviour')
  assert.match(page, /#operator-chat > #operator-widget \{ grid-row:3; \}/, 'the flexible row stays with the widget')
  assert.match(page, /grid-template-rows:auto auto minmax\(0,1fr\) auto auto auto auto/)
  const sync = page.slice(page.indexOf('async function sync()'), page.indexOf('// Per-response disclosure'))
  assert.doesNotMatch(sync, /if \(syncing \|\| busy\)/, 'the poll runs while this tab is sending')
  assert.match(sync, /started !== epoch/, 'a read that began before a send started or settled is dropped')
  assert.match(page, /busy = true; epoch\+\+; thread\.live = \{tools:\[\], at:Date\.now\(\)\}; paintTurns\(\);/, 'the running entry shows the moment a send starts')
  const script = page.slice(page.indexOf('function paintTurns()'), page.indexOf('const redraw'))
  assert.doesNotMatch(script, /innerHTML|insertAdjacentHTML/, 'details are built with textContent only')
  assert.doesNotMatch(page.slice(page.indexOf('id="operator-turns"'), page.indexOf('operator-turn-list')), /https?:/)
})
