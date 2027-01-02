import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openOperator } from '../evals/lab/evidence/browser.mjs'

// Local Playwright double. Never opens a real browser, project or provider.
function fixture(t, { jobs = [], draft = '', receipt = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lab-browser-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const playwrightPath = join(dir, 'playwright.cjs')
  writeFileSync(playwrightPath, 'module.exports = {}')
  const id = randomUUID()
  const project = 'a'.repeat(16)
  const url = 'http://127.0.0.1:3000/projects/' + project + '/'
  const job = { id, threadId: id, parentId: null, scope: 'global', status: 'queued', ...receipt }
  const sent = []
  const frame = {}
  let guard, confirm, closed = false
  const text = { waitFor() {}, inputValue: () => draft, fill(value) { draft = value } }
  const button = {
    isVisible: () => true,
    async click() {
      const deliver = async body => {
        const request = { url: () => url + 'operator-job', method: () => 'POST', frame: () => frame,
          headers: () => ({ 'x-crew-request': 'operator' }), postDataJSON: () => body }
        await guard({ request: () => request, abort() {}, continue() {
          sent.push(body)
          confirm({ url: request.url, request: () => request, ok: () => true, json: () => ({ job }) })
        } })
      }
      await deliver({ text: draft, parentId: randomUUID() })
      await deliver({ text: draft, scope: 'global' })
      await deliver({ text: draft, scope: 'global' })
    },
  }
  const page = {
    setDefaultTimeout() {}, mainFrame: () => frame, url: () => url, goto: () => ({ ok: () => true }),
    locator() { return this }, getAttribute: name => name === 'data-project' ? project : 'true', count: () => 0,
    getByRole(role, { name }) {
      assert.equal(name, role === 'textbox' ? 'Nuevo hilo para el operador global…' : 'Enviar')
      return role === 'textbox' ? text : button
    },
    waitForResponse(matches) {
      const initial = { url: () => url + 'operator-updates', request: () => ({ method: () => 'GET' }),
        ok: () => true, json: () => ({ reset: true, jobs, thread: { details: { sessions: 0 } } }) }
      if (matches(initial)) return initial
      return new Promise(resolve => {
        confirm = response => {
          assert.ok(matches(response))
          resolve(response)
        }
      })
    },
  }
  const context = { pages: () => [page], newPage: () => page, route(_, callback) { guard = callback }, unroute() {} }
  let options
  const browser = { newContext(settings) { options = settings; return context }, close() { closed = true } }
  createRequire(import.meta.url)(playwrightPath).chromium = { launch: async () => browser }
  return { open: () => openOperator({ url, playwrightPath }), options: () => options, id, sent, isClosed: () => closed }
}

test('native operator confirms only the single global job created by the composer', async t => {
  const fx = fixture(t)
  const browser = await fx.open()
  assert.equal(fx.options().viewport, null, 'the visible Crew page must follow the actual Chrome window on resize')
  assert.deepEqual(await browser.submit(' pedido '), { jobId: fx.id, threadId: fx.id, status: 'queued' })
  await assert.rejects(browser.submit('otra vez'), /ya intentó/)
  assert.deepEqual(fx.sent, [{ text: 'pedido', scope: 'global' }])
  await browser.close()
  assert.ok(fx.isClosed())
})

test('operator rejects non-local URLs and existing sessions before submitting a request', async t => {
  for (const url of ['https://example.net/', 'http://user@127.0.0.1/', 'http://localhost/#ticket=otro']) {
    await assert.rejects(openOperator({ url }), /URL local/)
  }
  for (const options of [{ jobs: [{ id: randomUUID() }] }, { draft: 'texto de una persona' }]) {
    const fx = fixture(t, options)
    await assert.rejects(fx.open(), /proyecto nuevo|nuevo y vacío/)
    assert.ok(fx.isClosed())
    assert.equal(fx.sent.length, 0)
  }
})

test('ambiguous operator response never retries the submission', async t => {
  const fx = fixture(t, { receipt: { parentId: randomUUID() } })
  const browser = await fx.open()
  await assert.rejects(browser.submit('pedido'), /no confirmó/)
  await assert.rejects(browser.submit('repetir'), /ya intentó/)
  assert.equal(fx.sent.length, 1)
  await browser.close()
})
