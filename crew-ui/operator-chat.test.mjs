import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { chatKind, chatMaxLength, chatMessage, chatOptions } from './operator-chat.mjs'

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
