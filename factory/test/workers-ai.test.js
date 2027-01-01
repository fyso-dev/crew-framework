import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkDispatch, inspectStandby, models } from '../evals/lab/standby/workers-ai.mjs'
import { report } from '../evals/lab/standby/report.mjs'

const sha = 'a'.repeat(40)
const now = () => new Date('2027-01-01T01:00:00.000Z')
const repo = 'fyso-dev/crew-framework'
const token = 'test_token_' + 'x'.repeat(34)
const account = 'a1'.repeat(16)
const manual = {
  GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: repo, GITHUB_JOB: 'provider',
  GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_RUN_ID: '821', GITHUB_RUN_ATTEMPT: '1',
  GITHUB_REF: 'refs/heads/main', GITHUB_WORKFLOW_SHA: sha, GITHUB_SHA: sha,
  GITHUB_WORKFLOW_REF: repo + '/.github/workflows/workers-ai.yml@refs/heads/main',
  LAB_DEFAULT: 'main', LAB_TRUSTED_SHA: sha, LAB_CHECK: 'catalog', LAB_QUOTA: '',
}
const smoke = { ...manual, LAB_CHECK: 'smoke', LAB_QUOTA: 'FREE_100_NEURONS_EXCLUSIVE_RECONCILED_2027-01-01' }
const credentials = { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account }
const schema = { input: { oneOf: [{ properties: { messages: { type: 'array' }, max_tokens: { type: 'integer' },
  response_format: { properties: { type: { enum: ['json_object'] } } } } }] }, output: { type: 'object' } }
const ok = result => ({ success: true, result, errors: [] })
const catalog = model => ok([{ name: model, task: { name: 'Text Generation' } }])
const replies = () => models.flatMap(model => [catalog(model), ok(schema)])
const completion = () => ({
  model: models[0], choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }],
  usage: { prompt_tokens: 54, completion_tokens: 12, total_tokens: 66 },
})

// The TLS boundary is the only substitute. No network, API or account is used.
async function exercise(sequence, event = manual, secrets = credentials, clock = now) {
  const calls = []
  const claims = []
  const send = (options, onResponse) => {
    const req = new EventEmitter()
    req.end = data => {
      calls.push({ options, data })
      const row = sequence.shift()
      if (row instanceof Error) return req.emit('error', row)
      const res = Readable.from([Buffer.from(row?.raw ?? JSON.stringify(row ?? {}))])
      onResponse(Object.assign(res, { statusCode: row?.status ?? 200 }))
    }
    return req
  }
  const env = { ...event, ...secrets }
  const receipt = await inspectStandby(env, claim => claims.push(claim), { send, clock })
  assert.equal(env.CLOUDFLARE_API_TOKEN, undefined)
  assert.equal(env.CLOUDFLARE_ACCOUNT_ID, undefined)
  for (const word of [account, token, 'tainted-private-value', 'Authorization', 'api.cloudflare.com']) {
    assert.ok(!JSON.stringify([receipt, claims]).includes(word))
    assert.ok(!JSON.stringify(report(receipt)).includes(word))
  }
  return { calls, receipt, claims }
}

test('manual main and exact reviewed workflow only, before any credential read', async () => {
  checkDispatch(manual, now())
  for (const change of [
    { GITHUB_ACTIONS: 'false' }, { GITHUB_REPOSITORY: 'fork/repo' }, { GITHUB_JOB: 'factory' },
    { GITHUB_EVENT_NAME: 'pull_request_target' }, { GITHUB_REF: 'refs/heads/test' }, { GITHUB_SHA: 'b'.repeat(40) },
    { GITHUB_RUN_ATTEMPT: '2' }, { GITHUB_RUN_ID: '../1' }, { GITHUB_WORKFLOW_SHA: 'c'.repeat(40) },
    { GITHUB_WORKFLOW_REF: 'other' }, { LAB_DEFAULT: 'dev' }, { LAB_TRUSTED_SHA: sha + ' ' },
    { LAB_CHECK: 'unknown' }, { LAB_CHECK: 'smoke' }, { LAB_QUOTA: smoke.LAB_QUOTA },
    { LAB_CHECK: 'smoke', LAB_QUOTA: smoke.LAB_QUOTA.replace('01-01', '01-02') },
  ]) {
    const invalid = { ...manual, ...change, get CLOUDFLARE_API_TOKEN() { assert.fail('credential access') } }
    await assert.rejects(inspectStandby(invalid, assert.fail, { send: assert.fail, clock: now }), /untrusted/)
  }
})

test('catalog reads only two fixed models and their schemas and keeps inference and billing unknown', async () => {
  const { calls, receipt, claims } = await exercise(replies())
  assert.deepEqual(models, ['@cf/openai/gpt-oss-120b', '@cf/google/gemma-4-26b-a4b-it'])
  assert.equal(receipt.outcome, 'catalog-verified')
  assert.equal(receipt.inference, 'not-requested')
  assert.deepEqual(receipt.models.map(x => x.contract), ['declared', 'declared'])
  assert.equal(receipt.neurons, null)
  assert.equal(receipt.costUsd, null)
  assert.equal(receipt.accountQuota, null)
  assert.equal(receipt.plan, null)
  assert.equal(receipt.usage, null)
  assert.equal(claims.length, 0)
  assert.equal(calls.length, 4)
  calls.forEach(({ options, data }, i) => {
    assert.equal(options.hostname, 'api.cloudflare.com')
    assert.equal(options.method, 'GET')
    assert.equal(data, undefined)
    assert.equal(options.protocol, 'https:')
    assert.equal(options.port, 443)
    assert.equal(options.agent, false)
    assert.ok(options.signal instanceof AbortSignal)
    assert.equal(options.headers.authorization, 'Bearer ' + token)
    const url = new URL(options.path, 'https://api.cloudflare.com')
    assert.equal(url.pathname, '/client/v4/accounts/' + account + '/ai/models/' + (i % 2 ? 'schema' : 'search'))
    const expected = models[Math.floor(i / 2)]
    assert.equal(url.searchParams.get(i % 2 ? 'model' : 'search'), i % 2 ? expected : expected.split('/').at(-1))
    assert.ok(!options.path.includes(token))
  })
})

test('rejects missing and malformed credentials, headers, redirects, error envelopes and reflected data', async () => {
  for (const invalid of [{}, { ...credentials, CLOUDFLARE_ACCOUNT_ID: account + '/..' },
    { ...credentials, CLOUDFLARE_API_TOKEN: token + '\n' }, { ...credentials, CLOUDFLARE_API_TOKEN: 'f'.repeat(37) }]) {
    assert.equal((await exercise([], manual, invalid)).calls.length, 0)
  }
  for (const bad of [{ status: 301 }, { status: 401 }, { status: 403 }, { status: 429 },
    { success: false, result: [] }, { success: true, result: {}, errors: [] }, ok([{ name: token }]),
    { raw: 'tainted-private-value' }, { raw: 'x'.repeat(530000) }, Error('tainted-private-value')]) {
    const { calls, receipt } = await exercise([bad], smoke)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].options.method, 'GET')
    assert.equal(receipt.inference, 'not-sent')
    assert.notEqual(receipt.outcome, 'catalog-verified')
  }
})

test('the reasoning standby declares JSON in a nullable alternative with a nested oneOf', async () => {
  const props = schema.input.oneOf[0].properties
  const nested = { ...schema, input: { oneOf: [{ properties: {
    messages: props.messages, max_completion_tokens: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
    response_format: { anyOf: [{ oneOf: [props.response_format] }, { type: 'null' }] },
  } }] } }
  const { receipt } = await exercise([catalog(models[0]), ok(schema), catalog(models[1]), ok(nested)])
  assert.equal(receipt.outcome, 'catalog-verified')
})

test('similar names and mutually exclusive schema branches cannot authorize smoke', async () => {
  const split = { ...schema, input: { oneOf: [
    { properties: { messages: { type: 'array' } } },
    { properties: { ...schema.input.oneOf[0].properties, messages: undefined } },
  ] } }
  for (const sequence of [
    [catalog(models[0] + '-preview'), catalog(models[1]), ok(schema)],
    [catalog(models[0]), ok(split), catalog(models[1]), ok(schema)],
    [catalog(models[0]), ok({ input: {}, output: {} }), catalog(models[1]), ok(schema)],
  ]) {
    const { calls, receipt, claims } = await exercise(sequence, smoke)
    assert.ok(calls.every(x => x.options.method === 'GET'))
    assert.equal(claims.length, 0)
    assert.equal(receipt.inference, 'not-sent')
    assert.notEqual(receipt.models[0].contract, 'declared')
  }
})

test('the primary must explicitly accept the field and cap used by the fixed smoke request', async () => {
  const props = schema.input.oneOf[0].properties
  for (const field of [undefined, { type: 'integer', minimum: 256 }, { type: 'integer', maximum: 64 }]) {
    const incompatible = { ...schema, input: { properties: {
      ...props, max_tokens: field, max_completion_tokens: { type: 'integer' },
    } } }
    const { calls, receipt, claims } = await exercise([catalog(models[0]), ok(incompatible),
      catalog(models[1]), ok(schema)], smoke)
    assert.ok(calls.every(x => x.options.method === 'GET'))
    assert.equal(receipt.inference, 'not-sent')
    assert.equal(claims.length, 0)
  }
})

test('the alternate contract must also allow the declared 128-token ceiling in one field', async () => {
  const props = schema.input.oneOf[0].properties
  const response = fields => ok({ ...schema, input: { properties: { ...props, ...fields } } })
  for (const restriction of [
    { maximum: 1 }, { minimum: 129 }, { enum: [4, 256] }, { const: 256 },
    { exclusiveMaximum: 128 }, { exclusiveMinimum: 128 }, { multipleOf: 3 }, { maximum: '128' },
  ]) {
    const field = { type: 'integer', ...restriction }
    const { calls, receipt } = await exercise([catalog(models[0]), ok(schema), catalog(models[1]),
      response({ max_tokens: field, max_completion_tokens: { anyOf: [field, { type: 'null' }] } })])
    assert.equal(receipt.models[1].contract, 'unconfirmed')
    assert.equal(receipt.outcome, 'catalog-partial')
    assert.ok(calls.every(x => x.options.method === 'GET'))
  }
  const { receipt } = await exercise([catalog(models[0]), ok(schema), catalog(models[1]),
    response({ max_tokens: { type: 'integer', maximum: 1 },
      max_completion_tokens: { type: 'integer', minimum: 128, maximum: 128, enum: [128] } })])
  assert.equal(receipt.models[1].contract, 'declared')
})

test('a fresh Free and history attestation permits one fixed smoke with a prior claim, never model ranking', async () => {
  const { calls, claims, receipt } = await exercise([...replies(), completion()], smoke)
  assert.equal(calls.length, 5)
  assert.equal(claims.length, 1)
  assert.equal(claims[0].inference, 'reserved')
  assert.equal(receipt.inference, 'verified')
  assert.equal(receipt.plan, 'free-attested')
  assert.deepEqual(receipt.usage, { input: 54, output: 12, total: 66 })
  assert.equal(receipt.costUsd, null)
  assert.equal(receipt.neurons, null)
  const last = calls.at(-1)
  assert.equal(last.options.method, 'POST')
  assert.equal(last.options.path, '/client/v4/accounts/' + account + '/ai/v1/chat/completions')
  assert.deepEqual(JSON.parse(last.data), { model: models[0], messages: [{ role: 'user', content: 'Reply with only OK.' }],
    stream: false, temperature: 0, max_tokens: 128 })
})

test('no POST after UTC rollover, no retry or fallback after an ambiguous or invalid answer', async () => {
  let ticks = 0
  const later = () => ticks++ === 0 ? now() : new Date('2027-01-02T01:00:00Z')
  const stale = await exercise(replies(), smoke, credentials, later)
  assert.ok(stale.calls.every(x => x.options.method === 'GET'))
  for (const res of [{ status: 403 }, { status: 429 }, Error(token), { raw: 'invalid' },
    { ...completion(), model: models[1] }, { ...completion(), usage: null }, { ...completion(), success: false },
    { ...completion(), usage: { prompt_tokens: 1, completion_tokens: 129, total_tokens: 130 } },
    { ...completion(), choices: [{ ...completion().choices[0], message: { role: 'assistant', content: 'OK', tool_calls: [{}] } }] }]) {
    const { calls, receipt, claims } = await exercise([...replies(), res], smoke)
    assert.equal(claims.length, 1)
    assert.equal(calls.length, 5)
    assert.equal(receipt.inference, 'unconfirmed')
    assert.notEqual(receipt.outcome, 'smoke-verified')
  }
})

test('workflow keeps secrets in one provider step and never runs a PR or a generated solution', () => {
  const wf = readFileSync(new URL('../../.github/workflows/workers-ai.yml', import.meta.url), 'utf8')
  assert.match(wf, /on:\n  workflow_dispatch:/)
  assert.match(wf, /permissions:\n  contents: read\n\n/)
  assert.match(wf, /github\.ref == 'refs\/heads\/main'/)
  assert.match(wf, /github\.sha == inputs\.trusted_sha/)
  assert.match(wf, /github\.run_attempt == 1/)
  assert.match(wf, /persist-credentials: false/)
  assert.match(wf, /cancel-in-progress: false/)
  assert.doesNotMatch(wf, /pull_request|schedule:|push:|secrets: inherit|write-all|GITHUB_TOKEN|GROQ_API_KEY|npm |npx |docker |lab-exchange|factory\/src\//)
  assert.equal(wf.match(/secrets\./g).length, 2)
  assert.equal(wf.split('\n      - ').filter(x => x.includes('secrets.')).length, 1)
  for (const line of wf.split('\n').filter(line => line.includes('uses:'))) assert.match(line, /@[\da-f]{40}$/)
})

test('the entry point checks a clean checkout before use and refuses an existing run, even after failure', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'standby-checkout-'))
  const dir = mkdtempSync(join(tmpdir(), 'standby-receipt-'))
  t.after(() => { for (const path of [cwd, dir]) rmSync(path, { recursive: true, force: true }) })
  const env = { PATH: process.env.PATH, HOME: dir, RUNNER_TEMP: dir, GIT_CONFIG_NOSYSTEM: '1', ...manual }
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  git('-c', 'user.email=demo@example.invalid', '-c', 'user.name=Test', 'commit', '--allow-empty', '-qm', 'seed')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  const commit = git('rev-parse', 'HEAD')
  Object.assign(env, { LAB_TRUSTED_SHA: commit, GITHUB_SHA: commit, GITHUB_WORKFLOW_SHA: commit })
  const entry = fileURLToPath(new URL('../evals/workers-ai.mjs', import.meta.url))
  const run = (mode, values) => spawnSync(process.execPath, [entry, mode], {
    cwd, env: { ...env, ...values }, encoding: 'utf8', timeout: 5000,
  })
  assert.match(run('--help').stdout, /catalog/)
  assert.equal(run('--actions').status, 2)
  assert.equal(run('--verify', { CLOUDFLARE_API_TOKEN: 'tainted-private-value' }).status, 2)
  writeFileSync(join(cwd, 'dirty'), '')
  assert.equal(run('--verify').status, 2)
  rmSync(join(cwd, 'dirty'))
  assert.equal(run('--verify').status, 0)
  const invalid = { CLOUDFLARE_ACCOUNT_ID: 'invalid', CLOUDFLARE_API_TOKEN: 'tainted-private-value' }
  const probe = run('--actions', invalid)
  assert.equal(probe.status, 2)
  assert.equal(probe.stdout + probe.stderr, '')
  const read = file => readFileSync(join(dir, 'crew-standby', file), 'utf8')
  const receipt = read('receipt.json')
  const html = read('crew-standby-821-1-' + commit + '.html')
  assert.deepEqual(JSON.parse(receipt).requests, [])
  assert.equal(JSON.parse(receipt).outcome, 'credential-format')
  assert.match(html, /Configuración ausente o inválida/)
  assert.doesNotMatch(html + receipt + read('report.md'), /tainted-private-value|<script|<iframe|Bearer |CLOUDFLARE_/)
  assert.equal(decodeURIComponent(html.match(/data:application\/json;charset=utf-8,([^"]+)"/)[1]), receipt)
  assert.equal(run('--actions', invalid).status, 2)
  assert.equal(read('receipt.json'), receipt)
  assert.equal(run('--verify').status, 2)
})
