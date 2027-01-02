import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { harness, harnessInputs, here } from '../evals/lab/isolation.mjs'
import { loadCases } from '../evals/lib/harness.mjs'
import { fixture } from '../evals/lab/chat/fixture.mjs'
import { apiRecorder, compare, createPair } from '../evals/lab/report.mjs'
import { digest, files, hash, limits, model, requestFor, revisions, synthetic } from '../evals/lab/chat/policy.mjs'
import { parseCompletion, broker as createBroker } from '../evals/lab/chat/protocol.mjs'
import { cleanEnv, sandboxArgs } from '../evals/lab/chat/sandbox.mjs'

const message = content => ({ role: 'assistant', content })
const choice = content => ({ index: 0, finish_reason: 'stop', message: message(content) })
const ok = content => ({ status: 200, body: { id: randomUUID(), model, choices: [choice(content)] } })
const edits = Object.fromEntries(files.map(file => [file, 'scripted ' + file]))
const approval = { verdict: 'approved', findings: [] }
const invoke = (broker, stage, content) => broker.invoke('baseline', stage + (content ? ' ' + content : ''))

test('the large offline service reaches review intact with the full task and original implementation', () => {
  const [item] = loadCases(join(here, 'cases'), ['reservas'])
  const answer = fixture(item, { entries: [] }, 'reference')
  const solution = parseCompletion('worker', answer(requestFor('worker', { plan: 'test' }))).answer
  const { task, seed } = synthetic()
  // The prior review format used 2,844 bytes with three empty file values.
  const empty = Object.fromEntries(files.map(file => [file, '']))
  const previous = 2844 + Buffer.byteLength(JSON.stringify(solution)) - Buffer.byteLength(JSON.stringify(empty))
  assert.ok(previous > 6200)
  const body = requestFor('review', { edits: solution })
  const content = body.messages[0].content
  assert.equal(Buffer.byteLength(content), 6923)
  assert.ok(Buffer.byteLength(content) <= limits.inputBytes.review)
  assert.deepEqual(JSON.parse(content.slice(content.lastIndexOf('\n') + 1)), {
    task, original: seed['service.mjs'], solution,
  })
  assert.equal(body.max_completion_tokens, 896)
  assert.equal(digest(requestFor('smoke')), 'b6f75bf015c8c1006bac506fee46ca91670ef4bb76b40ed28a196d8c50884e4d')
  assert.equal(digest(requestFor('plan')), 'd66686e0113e51c8e3fc66e7e7c25740e8d660b6c822f06f99d869f26425eb64')
})

test('the offline protocol accepts only its own staged answers and never reuses context', async () => {
  const requests = []
  const receipts = []
  const answers = ['OK', 'first plan', JSON.stringify(edits), JSON.stringify(approval),
    'second plan', JSON.stringify(edits), JSON.stringify(approval)]
  const broker = createBroker(body => {
    requests.push(body)
    return ok(answers.shift())
  }, (row, kind) => receipts.push({ ...row, kind }))
  await broker.invoke('smoke', 'smoke')
  for (const arm of ['baseline', 'candidate']) {
    const plan = await broker.invoke(arm, 'plan')
    const worker = await broker.invoke(arm, 'worker ' + hash(plan.answer))
    const review = await broker.invoke(arm, 'review ' + digest(worker.answer))
    assert.deepEqual(review.answer, approval)
    broker.finish(arm, 'accepted')
  }
  await assert.rejects(() => broker.invoke('smoke', 'smoke'), /unexpected-request/)
  assert.equal(requests.length, limits.calls)
  assert.equal(receipts.length, 2 * limits.calls)
  assert.equal(receipts[0].kind, 'claim')
  assert.equal(receipts.at(-1).kind, 'result')
  assert.deepEqual(requests[1], requests[4])
  assert.equal(requests[2].response_format.type, 'json_object')
  assert.equal(requests[3].response_format.type, 'json_object')
  assert.match(requests[2].messages[0].content, /first plan/)
  assert.doesNotMatch(JSON.stringify(requests.slice(4)), /first plan/)
  assert.doesNotMatch(JSON.stringify(requests), /reference\.patch|check\.mjs|\.git\/|\/workspace|github\.com|secret-marker|opaque-pairs/)
  assert.doesNotMatch(JSON.stringify(receipts), /first plan|scripted|service\.mjs/)
  assert.ok(requests.every(body => body.model === model && body.stream === false && !body.tools))
})

test('a wrong handoff, file digest or extra filename stops the pair without a second request', async () => {
  for (const stage of ['worker', 'review']) {
    const answers = ['OK', 'my plan', JSON.stringify(edits), JSON.stringify(approval)]
    const broker = createBroker(() => ok(answers.shift()), () => {})
    await broker.invoke('smoke', 'smoke')
    await invoke(broker, 'plan')
    if (stage === 'review') await invoke(broker, 'worker', hash('my plan'))
    const left = answers.length
    await assert.rejects(() => invoke(broker, stage, hash('other bytes')), /unexpected-request/)
    await assert.rejects(() => broker.invoke('candidate', 'plan'), /unexpected-request/)
    assert.equal(answers.length, left)
  }
  assert.throws(() => parseCompletion('worker', ok(JSON.stringify({ ...edits, '../bad': 'x' }))), /invalid-edits/)
  assert.throws(() => requestFor('worker', { plan: 'x'.repeat(limits.inputBytes.worker) }), /size-limit/)
  assert.throws(() => parseCompletion('review', ok('{"verdict":"approved","findings":[{}]}')), /invalid-review/)
})

test('authorization, quota, tools, malformed output and model changes fail closed with bounded reasons', async () => {
  for (const [reply, reason] of [
    [{ status: 401 }, 'authentication'], [{ status: 403 }, 'authentication'], [{ status: 429 }, 'quota'],
    [{ status: 302 }, 'provider-unconfirmed'], [{ status: 500, error: 'secret-marker' }, 'provider-unconfirmed'],
    [ok('not OK'), 'invalid-smoke'], [ok('x'.repeat(limits.responseBytes + 1)), 'size-limit'],
    [{ status: 200, body: { ...ok('OK').body, model: 'other' } }, 'model-unavailable'],
    ...[
      { ...choice('OK'), finish_reason: 'length' },
      { ...choice('OK'), message: { ...message('OK'), tool_calls: [{}] } },
      { ...choice('OK'), message: { ...message('OK'), refusal: 'secret-marker' } },
    ].map(bad => [{ status: 200, body: { ...ok('OK').body, choices: [bad] } }, 'provider-unconfirmed']),
  ]) {
    const ledger = []
    let calls = 0
    const broker = createBroker(() => { calls++; return reply }, row => ledger.push({ ...row }))
    await assert.rejects(() => broker.invoke('smoke', 'smoke'), { message: reason })
    await assert.rejects(() => broker.invoke('smoke', 'smoke'), /unexpected-request/)
    assert.equal(ledger.at(-1).outcome, reason)
    assert.equal(calls, 1)
    assert.doesNotMatch(JSON.stringify(ledger), /secret-marker/)
  }
})

test('duplicate provider response IDs and altered or missing operation receipts cannot become acceptance', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-claims-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const source = Object.fromEntries(Object.entries(revisions).map(([arm, commit]) => [arm, { commit, engine: hash(commit) }]))
  createPair(dir, { provider: 'chat-fixture' }, source)
  const repeated = ok('OK')
  const broker = createBroker(() => repeated, apiRecorder(dir))
  await broker.invoke('smoke', 'smoke')
  await assert.rejects(() => invoke(broker, 'plan'), /provider-unconfirmed/)
  assert.equal(compare(dir).comparison, null)
  await assert.rejects(() => createBroker(() => repeated, apiRecorder(dir)).invoke('smoke', 'smoke'), /EEXIST/)
  const filename = join(dir, 'api-2.result.json')
  const result = JSON.parse(readFileSync(filename))
  writeFileSync(filename, JSON.stringify({ ...result, outcome: 'ok' }))
  assert.throws(() => compare(dir), /alterado/)
  rmSync(filename)
  assert.equal(compare(dir).api.at(-1).outcome, 'unconfirmed')
  rmSync(join(dir, 'api-1.claim.json'))
  assert.throws(() => compare(dir), /incompatible/)
})

test('the chat guest loads the runner from its image inputs alone and reproduces the host harness', t => {
  const [item] = loadCases(join(here, 'cases'), ['reservas'])
  const root = mkdtempSync(join(tmpdir(), 'crew-chat-image-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const guest = join(root, 'factory/evals/lab')
  for (const file of ['../../package.json', ...harnessInputs(item)]) {
    const target = join(guest, file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(here, file), target)
  }
  assert.equal(existsSync(join(guest, 'evidence')), false)
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { contract, measure } from './run.mjs'
    import { harness, here } from './isolation.mjs'
    import { loadCases } from '../lib/harness.mjs'
    console.log(harness(loadCases(here + 'cases', ['reservas'])[0]))
  `], { cwd: guest, env: cleanEnv, encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.stdout.trim(), harness(item))
})

test('guest has no network, inherited credentials, host mounts or writable root and cannot select an image by tag', async () => {
  const slot = { runId: 'lab-' + randomUUID(), arm: 'baseline', engine: hash('engine') }
  const config = { image: { id: 'sha256:' + hash('fixture') }, harness: hash('lab') }
  const args = sandboxArgs(slot, config)
  for (const key of ['--network=none', '--cap-drop=ALL', '--read-only', '--pull=never', '--user=65534:65534',
    '--security-opt=no-new-privileges', '--ipc=none', '--log-driver=none']) assert.ok(args.includes(key))
  assert.deepEqual(args.filter(a => a.startsWith('--env')), ['--env=PATH=/usr/bin:/bin', '--env=HOME=/tmp'])
  assert.deepEqual(Object.keys(cleanEnv).sort(), ['HOME', 'LANG', 'PATH'])
  assert.doesNotMatch(args.join(' '), /--mount|--volume|--privileged|docker\.sock|--env-file/)
  assert.throws(() => sandboxArgs(slot, { ...config, image: { id: 'remote:latest' } }), /unexpected-request/)
})

test('CLI has no live or endpoint mode and refuses to reuse an existing directory', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-cli-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'new-pair')
  const cli = join(here, '../chat.mjs')
  for (const flag of ['--live', '--endpoint', '--model', '--key', '--repeat', '--approved-memory']) {
    const result = spawnSync(process.execPath, [cli, '--offline', path, flag, 'secret-marker'], {
      env: { ...cleanEnv, AUTH: 'secret-marker' }, encoding: 'utf8',
    })
    assert.equal(result.status, 3)
    assert.doesNotMatch(result.stderr + result.stdout, /secret-marker/)
  }
  assert.equal(existsSync(path), false)
  const reused = spawnSync(process.execPath, [cli, '--offline', dir], { env: cleanEnv, encoding: 'utf8' })
  assert.equal(reused.status, 3)
  assert.match(reused.stderr, /reservado/)
  assert.deepEqual(readdirSync(dir), [])
})
