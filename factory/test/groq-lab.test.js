import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { here } from '../evals/lab/isolation.mjs'
import { apiRecorder, compare, createPair, executePair, seal } from '../evals/lab/report.mjs'
import { actionIdentity, channel, client, serve } from '../evals/lab/chat/channel.mjs'
import { groq, observe, paced } from '../evals/lab/chat/groq.mjs'
import { budgetFor, checkPrefix, digest, files, hash, limits, model, recordedLimits, repo, requestFor, requireDispatch, reservationTokens, thread } from '../evals/lab/chat/policy.mjs'
import { broker } from '../evals/lab/chat/protocol.mjs'
import { cleanEnv } from '../evals/lab/chat/sandbox.mjs'

const sha = 'a'.repeat(40)
const manual = {
  GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REPOSITORY: repo,
  GITHUB_REF: 'refs/heads/main', LAB_DEFAULT: 'main', GITHUB_SHA: sha, GITHUB_WORKFLOW_SHA: sha,
  GITHUB_WORKFLOW_REF: repo + '/.github/workflows/groq-lab.yml@refs/heads/main',
  LAB_TRUSTED_SHA: sha, GITHUB_RUN_ATTEMPT: '1', GITHUB_RUN_ID: '321', LAB_MODE: 'groq',
  LAB_FREE: 'GROQ_FREE_CONFIRMED', LAB_QUOTA: 'QUOTA_AND_HISTORY_VERIFIED',
}
const offline = { ...manual, GITHUB_EVENT_NAME: 'pull_request', LAB_MODE: 'offline' }
const key = 'gsk_' + 'x'.repeat(32)
const quota = {
  'x-ratelimit-limit-requests': '100', 'x-ratelimit-limit-tokens': '8000',
  'x-ratelimit-remaining-requests': '98', 'x-ratelimit-remaining-tokens': '7721',
}
const body = (id = 'completion-1', content = 'OK') => ({
  id, model, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
  usage: { prompt_tokens: 18, completion_tokens: 42, total_tokens: 60,
    completion_tokens_details: { reasoning_tokens: 40 } },
})

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'groq-lab-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// Replace the TLS boundary, never the transport, budget or response validator.
function connection(answer) {
  const calls = []
  const send = (options, reply) => {
    const req = new EventEmitter()
    req.end = payload => {
      calls.push({ options, payload })
      if (answer.error) return req.emit('error', Error(answer.error))
      const res = Readable.from([Buffer.from(answer.data ?? JSON.stringify(answer.body))])
      reply(Object.assign(res, { statusCode: answer.status ?? 200, headers: answer.headers ?? quota }))
    }
    return req
  }
  return { calls, send }
}

test('untrusted dispatch is diagnosed before Docker, a reservation or credential use', () => {
  requireDispatch(manual)
  for (const mutation of [
    { GITHUB_REPOSITORY: 'fork/repo' }, { LAB_DEFAULT: 'develop' }, { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_WORKFLOW_REF: 'other' }, { GITHUB_REF: 'refs/heads/topic' }, { GITHUB_WORKFLOW_SHA: 'b'.repeat(40) },
    { LAB_TRUSTED_SHA: 'b'.repeat(40) }, { GITHUB_RUN_ATTEMPT: '2' }, { GITHUB_RUN_ID: '../1' },
    { LAB_FREE: '' }, { LAB_QUOTA: '' }, { GITHUB_ACTIONS: 'false' },
  ]) assert.throws(() => actionIdentity({ ...manual, ...mutation }), /untrusted-dispatch/)
  assert.throws(() => actionIdentity({ ...manual, LAB_MODE: 'offline' }), /untrusted-dispatch/)
  assert.throws(() => actionIdentity(manual, 'provider'), /untrusted-dispatch/)
  assert.throws(() => actionIdentity({ ...manual, LAB_SIDE: 'provider', GITHUB_JOB: 'factory' }, 'provider'),
    /untrusted-dispatch/)
  assert.equal(actionIdentity({ ...manual, LAB_SIDE: 'provider', GITHUB_JOB: 'provider' }, 'provider'), '321-1-' + sha)
})

test('the receiving CLI explains its guard and never inherits a provider secret', t => {
  const dir = temp(t)
  const entry = join(here, '../chat.mjs')
  for (const env of [cleanEnv, { ...cleanEnv, ...offline, LAB_SIDE: 'provider' },
    { ...cleanEnv, ...offline, LAB_SIDE: 'factory', GROQ_API_KEY: key }]) {
    const result = spawnSync(process.execPath, [entry, '--actions', join(dir, 'pair')], { env, encoding: 'utf8' })
    assert.equal(result.status, 2)
    assert.match(result.stderr, /Actions/)
    assert.doesNotMatch(result.stderr, /Docker|gsk_/)
    assert.deepEqual(readdirSync(dir), [])
  }
})

test('the provider sends a single bounded POST only to Groq and accounts for observed usage', async () => {
  const { calls, send } = connection({ body: body() })
  const rows = []
  const provider = broker(paced(groq(key, send)), (row, event) => rows.push({ ...row, event }), observe)
  const { answer, receipt } = await provider.invoke('smoke', 'smoke')
  assert.equal(answer, 'OK')
  assert.equal(calls.length, 1)
  const [{ options, payload }] = calls
  assert.equal(options.protocol + '//' + options.hostname + options.path, 'https://api.groq.com/openai/v1/chat/completions')
  assert.equal(options.headers.authorization, 'Bearer ' + key)
  assert.equal(options.method, 'POST')
  assert.equal(options.port, 443)
  assert.equal(options.agent, false)
  assert.ok(options.signal instanceof AbortSignal)
  assert.deepEqual(JSON.parse(payload), requestFor('smoke'))
  assert.equal(receipt.model, model)
  assert.equal(receipt.total, 60)
  assert.equal(receipt.cached, null)
  assert.equal(receipt.reasoning, 40)
  assert.equal(receipt.rpd, 100)
  assert.equal(receipt.tpm, 8000)
  assert.equal(receipt.httpStatus, 200)
  assert.equal(receipt.quotaWaitMs, 0)
  assert.equal(receipt.budgetTokens, receipt.inputBytes + limits.formatAllowance + limits.output.smoke)
  assert.equal(receipt.response, hash(body().id))
  assert.equal(rows[0].event, 'claim')
  assert.equal(rows[1].event, 'result')
  assert.ok(Number.isFinite(receipt.networkMs))
  assert.doesNotMatch(payload + JSON.stringify(rows), /gsk_|completion-1|authorization/i)
  for (const stage of ['smoke', 'plan', 'worker', 'review']) {
    const request = requestFor(stage, { plan: 'plan', edits: {} })
    assert.equal(request.model, model)
    assert.equal(request.reasoning_effort, 'low')
    assert.equal(request.include_reasoning, false)
    assert.equal(request.seed, 188)
    assert.equal(request.max_completion_tokens, limits.output[stage])
    const bound = budgetFor(stage, limits.inputBytes[stage])
    assert.equal(bound, { smoke: 736, plan: 4352, worker: 7424, review: 7608 }[stage])
    assert.ok(bound <= (stage === 'smoke' ? limits.smokeTokens : limits.stageTokens))
  }
  assert.equal(limits.formatAllowance, 512)
  assert.ok(limits.stageTokens < 8000)
  assert.equal(limits.calls, 7)
  assert.equal(limits.pairTokens, limits.smokeTokens + 6 * limits.stageTokens)
  assert.equal(reservationTokens, 736 + 2 * (4352 + 7424 + 7608))
  assert.ok(reservationTokens < limits.pairTokens)
  assert.ok(limits.spacingMs > 60000)
  assert.equal(limits.requestMs, 30000)
})

test('only the exact fixed prefix gets a smaller charge, including the observed 6,923-byte request', () => {
  const edits = Object.fromEntries(files.map(file => [file, '']))
  const measure = () => requestFor('review', { edits }).messages[0].content
  const initial = measure()
  const prefix = limits.reviewPrefix
  assert.equal(prefix.bytes, 2059)
  assert.equal(prefix.tokens, 659)
  assert.equal(initial.slice(prefix.bytes - 6, prefix.bytes + 1), ' stock ')
  assert.equal(hash(initial.slice(0, prefix.bytes)), prefix.sha256)
  for (const altered of ['X' + initial.slice(1), initial.replace(' stock }\\n', ' stockY}\\n'), initial.slice(0, 100)]) {
    assert.throws(() => checkPrefix(altered), /unexpected-request/)
  }
  assert.throws(() => budgetFor('review', prefix.bytes - 1), /unexpected-request/)
  for (const bytes of [6200, 6201, 6923, 7600]) {
    edits['README.md'] += 'x'.repeat(bytes - Buffer.byteLength(measure()))
    assert.equal(Buffer.byteLength(measure()), bytes)
    assert.equal(budgetFor('review', bytes), bytes - 2059 + 659 + 512 + 896)
    assert.ok(budgetFor('review', bytes) < 8000)
  }
  const previous = recordedLimits({ limits: { inputBytes: { review: 6200 } } })
  assert.equal(budgetFor('review', 6200, previous), 7608)
  assert.equal(previous.reviewPrefix, undefined)
  assert.equal(limits.inputBytes.review, 7600)
})

test('a reported overage by one prompt token closes the review even below the generic stage limit', () => {
  const inputBytes = 6923
  const budgetTokens = budgetFor('review', inputBytes)
  assert.equal(budgetTokens, 6931)
  const result = input => ({ body: { ...body(), usage: {
    prompt_tokens: input, completion_tokens: 10, total_tokens: input + 10,
  } }, headers: quota })
  const row = { index: 4, inputBytes, budgetTokens }
  observe(result(6035), 'review', { ...row })
  assert.throws(() => observe(result(6036), 'review', { ...row }), /token-limit/)
  assert.throws(() => observe(result(6036), 'review', { ...row, budgetTokens: 7608 }), /token-limit/)
})

test('seven bounded starts span six full quota intervals and the wait is separate from network time', async () => {
  let ms = 0
  const starts = []
  const rows = []
  const call = paced(() => {
    starts.push(ms)
    ms += 2500
    return { status: 200 }
  }, { now: () => ms, wait: duration => { ms += duration } })
  for (let i = 0; i < limits.calls; i++) {
    const row = {}
    await call(requestFor('smoke'), row)
    rows.push(row)
    ms += 1000
  }
  assert.deepEqual(starts, [0, 61000, 122000, 183000, 244000, 305000, 366000])
  assert.equal(starts[3] - starts[1], 122000)
  assert.equal(starts[6] - starts[4], 122000)
  assert.equal(rows[0].quotaWaitMs, 0)
  for (const row of rows.slice(1)) {
    assert.equal(row.quotaWaitMs, 57500)
    assert.equal(row.networkMs, 2500)
  }
  assert.ok(limits.factorySeconds * 1000 > 3 * (limits.spacingMs + limits.requestMs))
})

test('invalid authorization, transport, provider, budget and quota evidence close the broker without replay', async () => {
  const { calls, send } = connection({ body: body() })
  for (const bad of [null, '', 'other', key + '\n']) assert.throws(() => groq(bad, send), /authentication/)
  for (const change of [{ tools: [] }, { service_tier: 'flex' }, { model: 'other' }, { extra: key }]) {
    await assert.rejects(() => groq(key, send)({ ...requestFor('smoke'), ...change }, new AbortController().signal),
      /unexpected-request/)
  }
  assert.equal(calls.length, 0)
  for (const [change, outcome] of [
    [{ status: 301 }, 'provider-unconfirmed'], [{ status: 429 }, 'quota'], [{ status: 401 }, 'authentication'],
    [{ status: 404 }, 'model-unavailable'], [{ error: key }, 'transport'], [{ data: '{' }, 'provider-unconfirmed'],
    [{ data: 'x'.repeat(limits.responseBytes + 1) }, 'size-limit'], [{ body: body(key) }, 'provider-unconfirmed'],
    [{ body: { ...body(), usage: null } }, 'usage-unconfirmed'],
    [{ body: { ...body(), usage: { ...body().usage, total_tokens: 0 } } }, 'usage-unconfirmed'],
    [{ body: { ...body(), usage: { ...body().usage, prompt_tokens: 8000, total_tokens: 8042 } } }, 'token-limit'],
    [{ headers: {} }, 'quota-unconfirmed'], [{ headers: { ...quota, 'x-ratelimit-limit-tokens': '9000' } }, 'quota-unconfirmed'],
    [{ headers: { ...quota, 'x-ratelimit-limit-requests': '99' } }, 'quota-unconfirmed'],
    [{ headers: { ...quota, 'x-ratelimit-remaining-requests': '5' } }, 'quota'],
  ]) {
    const records = []
    const wire = connection({ body: body(), ...change })
    const provider = broker(paced(groq(key, wire.send)), row => records.push({ ...row }), observe)
    await assert.rejects(() => provider.invoke('smoke', 'smoke'), { message: outcome })
    await assert.rejects(() => provider.invoke('baseline', 'plan'), /unexpected-request/)
    assert.equal(wire.calls.length, 1)
    assert.equal(records.at(-1).outcome, outcome)
    assert.notEqual(records.at(-1).dispatch, 'pre-dispatch')
    assert.doesNotMatch(JSON.stringify(records), /gsk_|completion-1|authorization/i)
  }
})

function pair(dir) {
  const factory = channel(dir, 'factory', { ...offline, LAB_SIDE: 'factory' })
  const provider = channel(dir, 'provider', { ...offline, LAB_SIDE: 'provider' })
  symlinkSync(join(dir, 'out'), join(dir, 'in'), 'dir')
  return { factory, provider }
}

test('a one-byte overflow reaches both ledgers as a local stop without a fourth send or a second arm',
  { timeout: 15000 }, async t => {
    const dir = temp(t)
    const { factory, provider } = pair(temp(t))
    const plan = createPair(dir, { provider: 'groq' }, Object.fromEntries(['baseline', 'candidate'].map(arm =>
      [arm, { commit: hash(arm).slice(0, 40), engine: hash(arm) }])))
    const edits = Object.fromEntries(files.map(name => [name, 'UTF-8 "á"\n']))
    const bytes = () => Buffer.byteLength(requestFor('review', { edits }).messages[0].content)
    // Under 3,000 raw bytes, but JSON must escape quotes, backslashes and newlines.
    edits['README.md'] += '"\\\n'.repeat(Math.floor((7600 - bytes()) / 6))
    edits['README.md'] += 'x'.repeat(7600 - bytes())
    assert.equal(bytes(), 7600)
    const content = requestFor('review', { edits }).messages[0].content
    assert.deepEqual(JSON.parse(content.slice(content.lastIndexOf('\n') + 1)).solution, edits)
    edits['README.md'] += 'x'
    assert.ok(Buffer.byteLength(Object.values(edits).join('')) < 3000)
    const answers = ['OK', 'plan', JSON.stringify(edits)]
    const sent = []
    const persisted = []
    let ms = 0
    const transport = paced(request => {
      sent.push(request)
      return { status: 200, body: body('reply-' + sent.length, answers.shift()), headers: quota }
    }, { now: () => ms, wait: value => { ms += value } })
    const server = assert.rejects(serve(provider, record => broker(transport, record, observe),
      (row, event) => persisted.push({ ...row, event })), { message: 'size-limit' })
    const consumer = client(factory, digest(plan), apiRecorder(dir))
    await consumer.invoke('smoke', 'smoke')
    await consumer.invoke('baseline', 'plan')
    await consumer.invoke('baseline', 'worker ' + hash('plan'))
    await assert.rejects(() => consumer.invoke('baseline', 'review ' + digest(edits)), { message: 'size-limit' })
    await server
    assert.equal(sent.length, 3)
    assert.equal(ms, 2 * limits.spacingMs)
    const report = compare(dir)
    const stop = report.api.at(-1)
    assert.deepEqual({ ...stop, event: 'result' }, persisted.at(-1))
    assert.equal(stop.dispatch, 'pre-dispatch')
    assert.equal(stop.outcome, 'size-limit')
    assert.equal(stop.inputBytes, 7601)
    assert.equal(stop.limitBytes, 7600)
    assert.equal(stop.index, 4)
    assert.equal(stop.stage, 'review')
    for (const key of ['request', 'sentAt', 'httpStatus', 'total', 'response', 'budgetTokens']) assert.ok(!(key in stop))
    assert.doesNotMatch(JSON.stringify(persisted), /UTF-8|README|gsk_|authorization|reply-/)
    assert.equal(report.comparison, null)
    assert.equal(report.runs[1].reason, 'not-started')
    const path = join(dir, 'api-4.result.json')
    for (const change of [{ sentAt: stop.startedAt }, { inputBytes: 7600 }, { limitBytes: 6200 }, { outcome: 'ok' }, { total: 1 }]) {
      rmSync(path)
      seal(path, { ...stop, ...change })
      assert.throws(() => compare(dir), /incompatible/)
    }
    rmSync(path)
    assert.equal(compare(dir).api.at(-1).outcome, 'unconfirmed')
    assert.equal(compare(dir).api.at(-1).dispatch, undefined)
  })

test('separate runners complete all seven slots without publishing prompts or answers, even if review is skipped',
  { timeout: 15000 }, async t => {
    const dir = temp(t)
    const { factory, provider } = pair(dir)
    const seen = []
    const saved = []
    const manifest = hash('pair')
    const plan = 'private synthetic plan'
    const edits = Object.fromEntries(files.map(file => [file, 'unpublished ' + file]))
    const answers = ['OK', plan, JSON.stringify(edits), plan, JSON.stringify(edits),
      JSON.stringify({ verdict: 'approved', findings: [] })]
    const server = serve(provider, record => broker(() => ({
      status: 200, body: body(String(answers.length), answers.shift()), headers: quota,
    }), record, observe), (row, event) => saved.push({ ...row, event }))
    const consumer = client(factory, manifest, (row, event) => seen.push({ ...row, event }))
    await consumer.invoke('smoke', 'smoke')
    for (const arm of ['baseline', 'candidate']) {
      assert.equal((await consumer.invoke(arm, 'plan')).answer, plan)
      assert.deepEqual((await consumer.invoke(arm, 'worker ' + hash(plan))).answer, edits)
      if (arm === 'candidate') await consumer.invoke(arm, 'review ' + digest(edits))
      await consumer.finish(arm, arm === 'baseline' ? 'check-exhausted' : 'accepted')
    }
    await server
    assert.equal(answers.length, 0)
    assert.equal(seen.length, 12)
    assert.equal(saved.length, 12)
    assert.equal(saved[0].manifest, manifest)
    assert.deepEqual(seen.filter(r => r.event === 'result').map(r => ({ manifest, ...r })),
      saved.filter(r => r.event === 'result'))
    const items = readdirSync(join(dir, 'out')).filter(name => name.endsWith('.bin'))
    assert.equal(items.length, 14)
    for (const name of items) {
      assert.ok(name.startsWith('tmp-321-1-' + sha + '-'))
      assert.doesNotMatch(readFileSync(join(dir, 'out', name), 'utf8'), /private synthetic|unpublished|service\.mjs/)
    }
    assert.throws(() => factory.send({}), /unexpected-request/)
  })

test('a corrupted reply or missing acknowledgement stops the channel', async t => {
  const dir = temp(t)
  const { factory, provider } = pair(dir)
  factory.send({ message: 'smoke', arm: 'smoke', manifest: hash('manifest') })
  await provider.receive()
  provider.send({ answer: 'OK' })
  const path = join(dir, 'out', 'tmp-321-1-' + sha + '-provider-1.bin')
  const data = readFileSync(path)
  data[data.length - 1] ^= 1
  writeFileSync(path, data)
  await assert.rejects(() => factory.receive(), /channel-unconfirmed/)
  writeFileSync(join(dir, 'stop'), 'stop')
  await assert.rejects(() => provider.receive(), /channel-unconfirmed/)
})

test('pair accounting joins the exact response IDs and omits smoke from each arm while preserving quota waits', async t => {
  const dir = temp(t)
  const arms = ['baseline', 'candidate']
  createPair(dir, { provider: 'groq' }, Object.fromEntries(arms.map(arm =>
    [arm, { commit: hash(arm).slice(0, 40), engine: hash(arm) }])))
  const plan = 'test plan'
  const edits = Object.fromEntries(files.map(file => [file, 'stub']))
  const review = { verdict: 'approved', findings: [] }
  const turns = [plan, JSON.stringify(edits), JSON.stringify(review)]
  const answers = ['OK', ...turns, ...turns]
  let ms = 0
  const transport = paced(() => {
    ms += 1500
    return { status: 200, body: body('test-' + answers.length, answers.shift()), headers: quota }
  }, { now: () => ms, wait: duration => { ms += duration } })
  const provider = broker(transport, apiRecorder(dir), observe)
  await provider.invoke('smoke', 'smoke')
  const report = await executePair(dir, async ({ arm }) => {
    const started = ms
    const attempts = []
    for (const message of ['plan', 'worker ' + hash(plan), 'review ' + digest(edits)]) {
      const { receipt: row } = await provider.invoke(arm, message)
      attempts.push({ role: row.stage, session: hash(thread(row.response)), input: row.input, output: row.output,
        cached: row.cached, usd: null })
    }
    provider.finish(arm, 'reviewed')
    return { duplicates: 0, attempts, elapsedMs: ms - started, accepted: true, reason: 'accepted' }
  })
  assert.equal(report.api.length, 7)
  assert.equal(report.api[0].quotaWaitMs, 0)
  assert.ok(report.comparison)
  for (const run of report.runs) {
    assert.equal(run.networkMs, 4500)
    assert.equal(run.quotaWaitMs, 178500)
    assert.equal(run.withoutQuotaWaitMs, 4500)
    assert.equal(run.input, 54)
    assert.equal(run.output, 126)
    assert.equal(run.usd, null)
    assert.equal(run.interventions, null)
  }
  assert.deepEqual(compare(dir), report)
  rmSync(join(dir, 'api-7.result.json'))
  assert.throws(() => compare(dir), /incompatible/)
})

test('a missing artifact can be read again in the same slot without sending another request', t => {
  const root = temp(t)
  const dir = join(root, 'lab-wire')
  const log = join(root, 'env')
  const peer = 'tmp-321-1-' + sha + '-provider-4.bin'
  const env = { ...cleanEnv, ...offline, LAB_SIDE: 'factory', RUNNER_TEMP: root, GITHUB_ENV: log }
  const relay = (...args) => spawnSync(process.execPath, [join(here, 'chat/relay.mjs'), ...args],
    { env, encoding: 'utf8', timeout: 10000 })
  mkdirSync(join(dir, 'out'), { recursive: true })
  const sent = join(dir, 'out', peer.replace('provider', 'factory'))
  writeFileSync(sent, 'single request')
  assert.equal(relay('route', '4').status, 0)
  const state = () => readFileSync(log, 'utf8').trim().split('\n').map(row => row.split('='))
  Object.assign(env, Object.fromEntries(state()))
  assert.equal(env.LAB_PEER, peer)
  const target = join(dir, 'in', peer)
  env.LAB_DOWNLOAD_OUTCOME = 'failure'
  assert.equal(relay('collect', '4', '0').status, 0)
  assert.equal(Object.fromEntries(state()).LAB_PENDING, 'yes')
  assert.equal(existsSync(target), false)
  mkdirSync(env.LAB_INCOMING)
  const frame = join(env.LAB_INCOMING, peer)
  writeFileSync(frame, 'one reply')
  env.LAB_DOWNLOAD_OUTCOME = 'success'
  assert.equal(relay('collect', '4', '1').status, 0)
  assert.equal(Object.fromEntries(state()).LAB_PENDING, 'no')
  assert.equal(readFileSync(target, 'utf8'), 'one reply')
  assert.equal(existsSync(frame), false)
  writeFileSync(frame, 'second copy')
  assert.equal(relay('collect', '4', '2').status, 2)
  assert.equal(readFileSync(target, 'utf8'), 'one reply')
  assert.equal(readFileSync(sent, 'utf8'), 'single request')
  assert.equal(readdirSync(join(dir, 'out')).length, 1)
})

test('an unsuccessful download never delivers leftover bytes, even if there is exactly one file', t => {
  const root = temp(t)
  const dir = join(root, 'lab-wire')
  const log = join(root, 'env')
  const peer = 'tmp-321-1-' + sha + '-factory-2.bin'
  const incoming = join(dir, 'download-2')
  const collect = (outcome, poll, patch = {}) => spawnSync(process.execPath,
    [join(here, 'chat/relay.mjs'), 'collect', '2', poll], { encoding: 'utf8', timeout: 5000, env: {
      ...cleanEnv, ...offline, LAB_SIDE: 'provider', RUNNER_TEMP: root, GITHUB_ENV: log,
      LAB_PENDING: 'yes', LAB_PEER: peer, LAB_INCOMING: incoming, LAB_DOWNLOAD_OUTCOME: outcome, ...patch,
    } })
  mkdirSync(incoming, { recursive: true })
  assert.equal(collect('failure', '6').status, 2)
  assert.equal(collect('success', '6').status, 2)
  writeFileSync(join(incoming, peer), 'untrusted-marker')
  for (const [status, poll, patch] of [
    ['failure', '0'], ['cancelled', '0'], ['skipped', '0'], ['', '0'], ['success', '7'],
    ['success', '0', { LAB_PEER: 'different-slot' }], ['success', '0', { LAB_PENDING: 'no' }],
    ['success', '0', { LAB_INCOMING: root }],
  ]) {
    const result = collect(status, poll, patch)
    assert.equal(result.status, 2)
    assert.doesNotMatch(result.stderr + result.stdout, /untrusted-marker/)
    assert.equal(existsSync(join(dir, 'in')), false)
    assert.equal(existsSync(log), false)
  }
  writeFileSync(join(incoming, peer), '')
  assert.equal(collect('success', '6').status, 2)
  assert.equal(existsSync(join(dir, 'in')), false)
})

test('only a first manual run on the reviewed main SHA can give the provider step a credential', () => {
  const file = name => readFileSync(join(here, '../../../.github', name), 'utf8')
  const live = file('workflows/groq-lab.yml')
  const rehearsal = file('workflows/learning-lab.yml')
  const helpers = ['exchange', 'turn', 'get', 'send', 'report'].map(name => file('actions/lab-' + name + '/action.yml'))
  const [, provider, factory] = live.split(/^  (?:provider|factory):$/m)
  assert.match(live, /^on:\n  workflow_dispatch:\n    inputs:/m)
  assert.doesNotMatch(live, /pull_request|workflow_run|push:|schedule:/)
  assert.match(live, /github\.ref == 'refs\/heads\/main' && github\.run_attempt == 1/)
  assert.match(live, /github\.sha == inputs\.trusted_sha/)
  assert.match(live, /inputs\.free_plan == 'GROQ_FREE_CONFIRMED' && inputs\.quota == 'QUOTA_AND_HISTORY_VERIFIED'/)
  assert.match(live, /cancel-in-progress: false/)
  assert.equal(live.match(/secrets\./g)?.length, 1)
  assert.match(provider, /needs: preflight/)
  assert.match(provider, /env:\n          GROQ_API_KEY: .*secrets\.GROQ_API_KEY.*\n        run:/)
  assert.match(provider, /node factory\/evals\/lab\/chat\/dispatch\.mjs/)
  assert.doesNotMatch(provider, /chat\.mjs --|--offline|docker |npm |eval /)
  assert.match(factory, /needs: preflight/)
  assert.match(factory, /chat\.mjs --actions/)
  assert.doesNotMatch([factory, rehearsal, ...helpers].join('\n'), /secrets\.|GROQ_API_KEY|pull_request_target/)
  assert.match(rehearsal, /LAB_MODE: offline/)
  for (const workflow of [live, rehearsal]) {
    assert.match(workflow, /^permissions:\n  contents: read\n\n/m)
    assert.equal(workflow.match(/^\s*permissions:/gm).length, 1)
    assert.equal(workflow.match(/persist-credentials: false/g).length, workflow.match(/actions\/checkout@/g).length)
  }
  for (const source of [live, rehearsal, ...helpers]) {
    for (const use of source.matchAll(/uses: (\S+)/g)) {
      assert.match(use[1], /^(?:\.\/\.github\/actions\/lab-[a-z]+|actions\/[a-z-]+@[a-f0-9]{40})$/)
    }
    assert.doesNotMatch(source, /write-all|id-token:|github-token:|contents: write|actions: write/)
  }
  assert.match(helpers[2], /digest-mismatch: error/)
  assert.match(helpers[2], /skip-decompress: true/)
  assert.match(helpers[2], /id: download\n +uses: actions\/download-artifact@[^\n]+\n +continue-on-error: true/)
  assert.match(helpers[2], /LAB_DOWNLOAD_OUTCOME: .*steps\.download\.outcome/)
  assert.equal(helpers.join('\n').match(/continue-on-error:/g)?.length, 1)
  assert.equal(helpers[1].match(/uses: \.\/\.github\/actions\/lab-get/g)?.length, 7)
  assert.match(helpers[3], /retention-days: 1\n/)
  assert.match(helpers[4], /report\.md[\s\S]*receipts\.json[\s\S]*test-results\.json/)
  assert.match(provider, /if: .*always\(\)[\s\S]*lab-provider\/api-\*\.json/)
})
