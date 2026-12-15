import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { chatKind, chatNearBottom, chatShouldSend, createChatView } from './operator-chat.mjs'

const fakeDoc = {createElement: tag => ({tag, className:'', textContent:'', children:[], append(...items) { this.children.push(...items) }})}
const fakeLog = () => ({children:[], scrollTop:0, scrollHeight:1000, clientHeight:200,
  append(...items) { this.children.push(...items); this.scrollHeight += 100 * items.length }, replaceChildren() { this.children = [] }})
const who = article => article.children[0].textContent

test('Enter sends; Shift+Enter, modifiers and IME composition do not', () => {
  assert.equal(chatShouldSend({key:'Enter'}), true)
  assert.equal(chatShouldSend({key:'Enter', shiftKey:true}), false)
  assert.equal(chatShouldSend({key:'Enter', ctrlKey:true}), false)
  assert.equal(chatShouldSend({key:'Enter', isComposing:true}), false)
  assert.equal(chatShouldSend({key:'Enter', keyCode:229}), false)
  assert.equal(chatShouldSend({key:'a'}), false)
})

test('messages are classified by role and labelled', () => {
  assert.deepEqual([{me:true}, {me:false}, {note:true}].map(chatKind), ['me', 'operator', 'note'])
  const log = fakeLog(), shown = createChatView(log, {doc:fakeDoc})
  shown.show('ETP-1', [{me:true, text:'hola'}, {me:false, text:'ok'}, {note:true, text:'aviso'}])
  assert.deepEqual(log.children.map(who), ['Tú', 'Operador', 'Aviso'])
  assert.deepEqual(log.children.map(article => article.className), ['chat-msg me', 'chat-msg operator', 'chat-msg note'])
})

test('only operator replies go through the Markdown renderer; the rest stays plain text', () => {
  const log = fakeLog(), calls = []
  const view = createChatView(log, {doc:fakeDoc, render: text => { calls.push(text); return ['<rendered>'] }})
  view.show('ETP-1', [{me:true, text:'**mine**'}, {me:false, text:'**theirs**'}])
  assert.deepEqual(calls, ['**theirs**'])
  assert.equal(log.children[0].children[1].textContent, '**mine**')
  assert.deepEqual(log.children[1].children[1].children, ['<rendered>'])
})

test('a ticket already on screen only gets its new messages appended', () => {
  const log = fakeLog(), view = createChatView(log, {doc:fakeDoc}), messages = [{me:true, text:'a'}]
  view.show('ETP-1', messages)
  const first = log.children[0]
  messages.push({me:false, text:'b'})
  view.show('ETP-1', messages)
  assert.equal(log.children.length, 2)
  assert.equal(log.children[0], first, 'earlier messages are not rebuilt')
  view.show('ETP-2', [{me:true, text:'z'}])
  assert.equal(log.children.length, 1, 'another ticket starts from its own history')
  messages.pop()
  view.show('ETP-1', messages)
  assert.equal(log.children.length, 1, 'a shorter list is redrawn')
})

test('follows the end only when the reader is there, on a ticket switch or when forced', () => {
  const log = fakeLog(), view = createChatView(log, {doc:fakeDoc}), messages = [{me:false, text:'a'}]
  view.show('ETP-1', messages)
  assert.equal(log.scrollTop, log.scrollHeight, 'new ticket starts at the end')
  log.scrollTop = 100                                    // reading older text: 700px above the end
  assert.equal(chatNearBottom(log), false)
  messages.push({me:false, text:'b'}); view.show('ETP-1', messages)
  assert.equal(log.scrollTop, 100, 'a reply does not pull the reader down')
  messages.push({me:true, text:'c'}); view.show('ETP-1', messages, {follow:true})
  assert.equal(log.scrollTop, log.scrollHeight, 'their own send always shows')
  log.scrollTop = log.scrollHeight - log.clientHeight - 10
  assert.equal(chatNearBottom(log), true)
  messages.push({me:false, text:'d'}); view.show('ETP-1', messages)
  assert.equal(log.scrollTop, log.scrollHeight, 'near the end keeps following')
})

test('the served page wires the composer: labelled, described, alert/status regions and no leftover placeholder', async () => {
  const page = await readFile(new URL('./index.html', import.meta.url), 'utf8')
  assert.match(page, /<div id="operator-log" role="log"[^>]*aria-label=/)
  assert.match(page, /<textarea id="operator-draft"[^>]*aria-describedby="operator-hint operator-error"/)
  assert.match(page, /<p id="operator-error" role="alert" hidden>/)
  assert.match(page, /<small id="operator-feedback" role="status">/)
  assert.ok(page.includes('/*__OPERATOR_CHAT__*/'))
})
