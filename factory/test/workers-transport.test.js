import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { digest, hash, repairProof, repo } from '../evals/lab/chat/policy.mjs'
import { control } from '../evals/lab/chat/control.mjs'
import { serve } from '../evals/lab/chat/channel.mjs'
import { harnessInputs } from '../evals/lab/isolation.mjs'
import { workersBroker, workersBudget } from '../evals/lab/standby/transport.mjs'

const model = '@cf/openai/gpt-oss-120b'
const account = 'aa01'.repeat(8)
const token = 'test_token_' + 'x'.repeat(34)
const commit = 'f'.repeat(40)
const now = () => new Date('2027-01-01T12:00:00Z')
const env = {
  GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: repo, GITHUB_JOB: 'provider',
  GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_WORKFLOW_REF: repo + '/.github/workflows/workers-ai-lab.yml@refs/heads/main',
  GITHUB_REF: 'refs/heads/main', LAB_DEFAULT: 'main', GITHUB_SHA: commit, GITHUB_WORKFLOW_SHA: commit,
  LAB_TRUSTED_SHA: commit, GITHUB_RUN_ID: '81', GITHUB_RUN_ATTEMPT: '1', LAB_MODE: 'workers-ai',
  LAB_EXERCISE: 'pair', CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token,
}
const allocation = {
  plan: 'Workers Free', model, canInfer: true, reconciled: true, exclusive: true,
  day: '2027-01-01', remaining: 2197, exercise: 'pair', run: '81', commit,
}
const plan = 'Implement the contract and verify retries.'
const edits = { ...control, 'service.mjs': control['service.mjs'].replace('Number.isInteger', 'Number.isSafeInteger') }
const review = JSON.stringify({ verdict: 'approved', findings: [] })
const completion = (id, content = 'OK') => ({
  model, id: 'response-' + id, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
  usage: { prompt_tokens: 54, completion_tokens: 12, total_tokens: 66 },
})

test('current workflows, provider launchers and guest image cannot select the standby transport', () => {
  const file = name => new URL(name, import.meta.url)
  assert.equal(existsSync(file('../../.github/workflows/workers-ai-lab.yml')), false)
  for (const path of ['../evals/workers-ai.mjs', '../evals/chat.mjs', '../evals/lab/chat/dispatch.mjs',
    '../../.github/workflows/groq-lab.yml', '../../.github/workflows/workers-ai.yml']) {
    assert.doesNotMatch(readFileSync(file(path), 'utf8'), /workersBroker|standby\/transport/)
  }
  const item = { id: 'reservas', path: fileURLToPath(file('../evals/lab/cases/reservas')) }
  assert.ok(!harnessInputs(item).some(name => name.includes('standby/')))
})

// Replace only the TLS peer. No environment credentials, live network or
// candidate execution. Exercise the provider half of the real Factory relay.
function peer(sequence, history) {
  return (options, onResponse) => {
    const req = new EventEmitter()
    req.end = data => {
      history.push({ kind: 'send', options, data })
      const item = sequence.shift()
      if (item instanceof Error) return req.emit('error', item)
      const res = Readable.from([Buffer.from(item.raw ?? JSON.stringify(item))])
      onResponse(Object.assign(res, { statusCode: item.status ?? 200 }))
    }
    return req
  }
}

test('Workers AI budgets count full UTF-8 limits plus framing and estimated neuron headroom', () => {
  const pair = workersBudget('pair')
  const recovery = workersBudget('recovery')
  assert.equal(pair.model, model)
  assert.deepEqual([pair.calls, pair.tokens, pair.estimated, pair.reserve], [7, 45888, 1757, 2197])
  assert.deepEqual([recovery.calls, recovery.tokens, recovery.estimated, recovery.reserve], [4, 23568, 901, 1127])
  assert.deepEqual(pair.costs, recovery.costs)
  assert.deepEqual(Object.values(pair.costs).map(x => [x.input, x.output, x.neurons]),
    [[1120, 128, 45], [4096, 768, 183], [5632, 2304, 337], [8624, 896, 336]])
  assert.throws(() => workersBudget('fallback'), /unexpected-request/)
})

for (const exercise of ['pair', 'recovery']) {
  test('provider relay pins Workers AI, hashes the wire body and verifies proofs for ' + exercise, async () => {
    const history = []
    const replies = []
    const recovery = exercise === 'recovery'
    const arms = recovery ? ['candidate'] : ['baseline', 'candidate']
    const worker = recovery ? { 'service.mjs': edits['service.mjs'] } : edits
    const sequence = ['OK', ...arms.flatMap(() => [plan, JSON.stringify(worker), review])].map((s, i) => completion(i, s))
    const packets = [['smoke', 'smoke'], ...arms.flatMap(arm => [
      [arm, 'plan'], [arm, 'worker ' + (recovery ? repairProof(plan) : hash(plan))], [arm, 'review ' + digest(edits)],
    ])]
    const manifest = digest({ exercise, provider: 'workers-ai' })
    const link = { send: result => replies.push(result), receive: () => {
      const [arm, message] = packets.shift()
      return { arm, message, manifest }
    } }
    const event = { ...env, LAB_EXERCISE: exercise }
    const budget = workersBudget(exercise)
    await serve(link, record => workersBroker(event, { ...allocation, exercise, remaining: budget.reserve },
      entry => {
        history.push({ kind: 'reserve', entry })
        return true
      },
      (row, kind) => {
        record(row, kind)
        return true
      },
      { send: peer(sequence, history), clock: now }),
    (row, kind) => history.push({ kind, row }), recovery)
    assert.equal(event.CLOUDFLARE_API_TOKEN, undefined)
    assert.equal(event.CLOUDFLARE_ACCOUNT_ID, undefined)
    assert.equal(sequence.length, 0)
    assert.equal(replies.length, budget.calls)
    assert.equal(history.length, 1 + budget.calls * 3)
    assert.equal(history[0].kind, 'reserve')
    assert.equal(history[0].entry.reservedNeurons, budget.reserve)
    const records = history.filter(x => x.kind !== 'send')
    for (const secret of [account, token, 'api.cloudflare.com', 'Authorization']) {
      assert.ok(!JSON.stringify([records, replies]).includes(secret))
    }
    for (const [idx, reply] of replies.entries()) {
      const [claim, send, result] = history.slice(1 + 3 * idx, 4 + 3 * idx)
      assert.deepEqual([claim.kind, send.kind, result.kind], ['claim', 'send', 'result'])
      const { options, data } = send
      assert.equal(options.hostname, 'api.cloudflare.com')
      assert.equal(options.path, '/client/v4/accounts/' + account + '/ai/v1/chat/completions')
      assert.equal(options.protocol, 'https:')
      assert.equal(options.method, 'POST')
      assert.equal(options.agent, false)
      assert.ok(options.signal instanceof AbortSignal)
      assert.equal(options.headers.authorization, 'Bearer ' + token)
      const body = JSON.parse(data)
      const { stage } = claim.row
      assert.equal(claim.row.request, hash(data))
      assert.equal(claim.row.manifest, manifest)
      assert.equal(body.model, model)
      assert.equal(body.messages.length, 1)
      assert.equal(body.messages[0].role, 'user')
      assert.equal(body.max_tokens, budget.costs[stage].output)
      assert.equal(body.stream, false)
      assert.equal(body.seed, 188)
      assert.equal(body.temperature, 0.1)
      assert.deepEqual(body.response_format, ['worker', 'review'].includes(stage) ? { type: 'json_object' } : undefined)
      for (const word of [token, account, 'max_completion_tokens', 'reasoning_effort', 'tools":', 'opaque-pairs']) {
        assert.ok(!data.includes(word))
      }
      assert.equal(result.row.outcome, 'ok')
      assert.equal(result.row.total, 66)
      assert.equal(result.row.estimatedNeurons, 3)
      assert.equal(result.row.neurons, null)
      assert.equal(result.row.costUsd, null)
      assert.equal(result.row.actionsCostUsd, null)
      assert.equal(result.row.provider, 'workers-ai')
      assert.equal(result.row.model, model)
      assert.equal(reply.manifest, manifest)
      assert.deepEqual({ manifest: reply.manifest, ...reply.receipt }, result.row)
      if (stage === 'worker') assert.deepEqual(reply.result.answer, edits)
    }
  })
}

test('existing jobs, forks, re-runs and insufficient allocations fail before credentials or reservations', () => {
  const blocked = { ...env, get CLOUDFLARE_API_TOKEN() { assert.fail('token access') } }
  for (const change of [
    { GITHUB_WORKFLOW_REF: env.GITHUB_WORKFLOW_REF.replace('workers-ai-lab', 'workers-ai') },
    { GITHUB_WORKFLOW_REF: env.GITHUB_WORKFLOW_REF.replace('workers-ai-lab', 'groq-lab') },
    { GITHUB_JOB: 'factory' }, { GITHUB_REPOSITORY: 'someone/fork' }, { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_EVENT_NAME: 'pull_request_target' }, { GITHUB_REF: 'refs/heads/test' }, { LAB_MODE: 'groq' },
    { LAB_TRUSTED_SHA: 'c'.repeat(40) }, { GITHUB_WORKFLOW_SHA: 'd'.repeat(40) }, { GITHUB_RUN_ATTEMPT: '2' },
    { GROQ_API_KEY: 'wrong-provider' },
  ]) {
    const event = Object.create(blocked, Object.getOwnPropertyDescriptors(change))
    assert.throws(() => workersBroker(event, allocation, assert.fail, assert.fail, { send: assert.fail, clock: now }), /untrusted/)
  }
  for (const change of [
    { plan: 'Workers Paid' }, { model: 'other' }, { canInfer: false }, { day: '2026-12-31' },
    { remaining: 2196 }, { remaining: null }, { remaining: 10001 }, { exclusive: false }, { reconciled: false },
    { exercise: 'recovery' }, { run: '80' }, { commit: 'e'.repeat(40) },
  ]) {
    assert.throws(() => workersBroker(blocked, { ...allocation, ...change }, assert.fail, assert.fail,
      { send: assert.fail, clock: now }), /quota-unconfirmed/)
  }
})

test('duplicate reservations, lost claims, late starts and untrusted prompts never dispatch', async () => {
  const history = []
  const options = { send: peer([], history), clock: now }
  const start = (reserve, record = () => true) => workersBroker({ ...env }, allocation, reserve, record, options)
  assert.throws(() => start(() => false), /quota-unconfirmed/)
  assert.throws(() => start(() => { throw Error(token) }), /quota-unconfirmed/)
  await assert.rejects(start(() => true, () => false).invoke('smoke', 'smoke'), /channel-unconfirmed/)
  await assert.rejects(start(() => true).invoke('smoke', 'smoke ' + token), /unexpected-request/)
  const times = [now(), new Date('2027-01-02T00:00:01Z')]
  options.clock = () => times.shift()
  await assert.rejects(start(() => true).invoke('smoke', 'smoke'), /quota-unconfirmed/)
  assert.equal(history.length, 0)
})

test('lost result persistence closes the session even after a successful reply', async () => {
  const history = []
  const service = workersBroker({ ...env }, allocation, () => true,
    (_, event) => event === 'claim', { send: peer([completion(0)], history), clock: now })
  await assert.rejects(service.invoke('smoke', 'smoke'), /channel-unconfirmed/)
  await assert.rejects(service.invoke('baseline', 'plan'), /unexpected-request/)
  assert.equal(history.length, 1)
})

test('a mismatched proof cannot add a prompt or start an alternate arm', async () => {
  const history = []
  const service = workersBroker({ ...env }, allocation, () => true, () => true,
    { send: peer([completion(0), completion(1, plan)], history), clock: now })
  await service.invoke('smoke', 'smoke')
  await service.invoke('baseline', 'plan')
  await assert.rejects(service.invoke('baseline', 'worker ' + hash(plan + ' x')), /unexpected-request/)
  await assert.rejects(service.invoke('candidate', 'plan'), /unexpected-request/)
  assert.equal(history.length, 2)
})

test('a redirect, quota, missing usage, reflected secret or uncertain reply cannot trigger another send', async () => {
  for (const failure of [
    { status: 301 }, { status: 401 }, { status: 403 }, { status: 429 }, { status: 503 },
    { raw: 'x'.repeat(65537) }, Error(token), { ...completion(1), id: account }, completion(2, token),
    { ...completion(3), model: 'openai/gpt-oss-120b' }, { ...completion(4), usage: {} },
    { ...completion(5), usage: { prompt_tokens: 100, completion_tokens: 150, total_tokens: 250 } },
    { ...completion(6), choices: [{ ...completion(6).choices[0], finish_reason: 'length' }] },
    { ...completion(7), choices: { 0: completion(7).choices[0], length: 1 } },
  ]) {
    const history = []
    const records = []
    const service = workersBroker({ ...env }, allocation, () => true,
      (row, kind) => {
        records.push({ row, kind })
        return true
      },
      { send: peer([failure], history), clock: now })
    await assert.rejects(service.invoke('smoke', 'smoke'), /authentication|quota|transport|size-limit|provider-unconfirmed|model-unavailable|usage-unconfirmed|token-limit/)
    await assert.rejects(service.invoke('smoke', 'smoke'), /unexpected-request/)
    assert.equal(history.length, 1)
    assert.deepEqual(records.map(x => x.kind), ['claim', 'result'])
    assert.notEqual(records[1].row.outcome, 'ok')
    assert.ok(!JSON.stringify(records).includes(token))
    assert.ok(!JSON.stringify(records).includes(account))
  }
})
