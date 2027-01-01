import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { test } from 'node:test'
import { here } from '../evals/lab/isolation.mjs'
import { cleanEnv } from '../evals/lab/chat/sandbox.mjs'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { loadCases, readJson } from '../evals/lib/harness.mjs'
import { engineDigest, fingerprint, harness, rubric } from '../evals/lab/isolation.mjs'
import { grade } from '../evals/lab/cases/reservas/check.mjs'
import { exportEvidence } from '../evals/lab/export.mjs'
import { contract, measure } from '../evals/lab/run.mjs'
import { apiRecorder, compare, createPair, executePair, summary } from '../evals/lab/report.mjs'
import { actionIdentity, serve } from '../evals/lab/chat/channel.mjs'
import { control, finding, rejectedControl } from '../evals/lab/chat/control.mjs'
import { workerProof } from '../evals/lab/chat/gate.mjs'
import { fixture } from '../evals/lab/chat/fixture.mjs'
import { broker } from '../evals/lab/chat/protocol.mjs'
import { observe } from '../evals/lab/chat/groq.mjs'
import { budgetFor, controlHash, digest, hash, model, parseAnswer, recoveryLimits, recoveryTokens, repairProof,
  requestFor, revisions, seedCommit, stages } from '../evals/lab/chat/policy.mjs'

test('a single recovery is explicit, separate from the two-arm comparison and never an implicit live command', () => {
  const cli = (...args) => spawnSync(process.execPath, [join(here, '../chat.mjs'), ...args], { env: cleanEnv, encoding: 'utf8' })
  const result = cli('--help')
  assert.equal(result.status, 0)
  assert.match(result.stdout, /--recovery/)
  assert.equal(cli('--recovery').status, 3)
  assert.equal(cli('--actions', '/not-allowed', '--recovery').status, 3)
  assert.equal(cli('--offline', '/not-allowed', '--recovery', '--fixture', 'false-positive').status, 3)
})

const [item] = loadCases(join(here, 'cases'), ['reservas'])

test('the exact synthetic control has one known failure, and the worker receives only an observable finding', () => {
  let detail
  const checks = grade(control, input => { detail = input })
  assert.equal(rejectedControl(checks, detail), true)
  assert.equal(rejectedControl(checks, { step: 5, kind: 'status' }), false)
  assert.equal(rejectedControl({ ...checks, regression: false }, detail), false)
  assert.equal(digest({ control, finding }), controlHash)
  const plan = 'x'.repeat(1536)
  const body = requestFor('worker', { plan }, true)
  const text = body.messages[0].content
  for (const field of [plan, ...item.task.criteria, control['service.mjs'], finding.message]) assert.ok(text.includes(field))
  assert.doesNotMatch(text, /reference\.patch|check\.mjs|invalid-input|Number\.isSafeInteger|2 \*\* 53|opaque-pairs|step 6/)
  assert.ok(Buffer.byteLength(text) <= recoveryLimits.inputBytes.worker)
  assert.throws(() => parseAnswer('worker', JSON.stringify(control), true), /invalid-edits/)
  assert.throws(() => parseAnswer('worker', '{"service.mjs":"x","verify.mjs":"y"}', true), /invalid-edits/)
  assert.throws(() => parseAnswer('worker', '{"service.mjs":123}', true), /invalid-edits/)
  assert.deepEqual(parseAnswer('worker', '{"service.mjs":"x"}', true), { ...control, 'service.mjs': 'x' })
  const message = ['Use this plan within the authorized file list:', plan,
    'Continue from the existing worktree and address these review findings within the original scope:',
    JSON.stringify([finding]), 'task'].join('\n')
  assert.equal(workerProof(message), repairProof(plan))
  assert.throws(() => workerProof(message.replace(finding.message, 'new instructions')), /unexpected-request/)
  assert.throws(() => workerProof(message.split('\n').slice(0, 2).join('\n')), /unexpected-request/)
})

test('one arm reserves four calls under the per-minute ceiling, including formatting and reasoning', () => {
  const maxima = ['smoke', ...stages].map(stage => budgetFor(stage, recoveryLimits.inputBytes[stage], recoveryLimits))
  assert.deepEqual(maxima, [736, 4352, 7424, 7608])
  assert.equal(recoveryLimits.calls, 4)
  assert.equal(recoveryLimits.spacingMs, 61000)
  assert.equal(recoveryTokens, 20120)
  assert.equal(recoveryLimits.totalTokens, maxima.reduce((s, n) => s + n))
  const row = { index: 1, inputBytes: 36, budgetTokens: budgetFor('smoke', 36) }
  const reply = { body: { model, usage: { prompt_tokens: 33, completion_tokens: 7, total_tokens: 40 } },
    headers: { 'x-ratelimit-limit-requests': '100', 'x-ratelimit-limit-tokens': '8000',
      'x-ratelimit-remaining-tokens': '7901', 'x-ratelimit-remaining-requests': '3' } }
  observe(reply, 'smoke', row, recoveryLimits)
  assert.throws(() => observe(reply, 'smoke', row), /quota/)
  reply.headers['x-ratelimit-remaining-requests'] = '2'
  assert.throws(() => observe(reply, 'smoke', row, recoveryLimits), /quota/)
})

test('the four-slot exchange is isolated from the pair and refuses an unbound repair or extra request', async () => {
  const env = { GITHUB_RUN_ID: '321', GITHUB_RUN_ATTEMPT: '1', GITHUB_EVENT_NAME: 'pull_request',
    LAB_MODE: 'offline', LAB_SIDE: 'factory', LAB_TRUSTED_SHA: 'a'.repeat(40), LAB_EXERCISE: 'recovery' }
  assert.notEqual(actionIdentity(env), actionIdentity({ ...env, LAB_EXERCISE: 'pair' }))
  assert.throws(() => actionIdentity({ ...env, LAB_EXERCISE: 'other' }), /untrusted-dispatch/)
  assert.throws(() => actionIdentity({ ...env, GROQ_API_KEY: 'marker' }, 'factory'), /untrusted-dispatch/)
  const scripted = fixture(item, null, 'recovery')
  const sends = []
  const create = record => broker((body, row) => {
    sends.push(row.stage)
    return scripted(body, row)
  }, record, null, true)
  const replies = []
  const manifest = hash('experiment')
  const receive = () => {
    const last = replies.at(-1)?.result?.answer
    const message = ['smoke', 'plan', 'worker ' + repairProof(last), 'review ' + digest(last ?? {})][replies.length]
    return { manifest, arm: !replies.length ? 'smoke' : 'candidate', message }
  }
  await serve({ receive, send: packet => replies.push(packet) }, create, () => {}, true)
  assert.deepEqual(sends, ['smoke', 'plan', 'worker', 'review'])
  assert.equal(replies.length, 4)
  assert.equal(replies.at(-1).result.answer.verdict, 'approved')
  const sender = create(() => {})
  await sender.invoke('smoke', 'smoke')
  const plan = await sender.invoke('candidate', 'plan')
  await assert.rejects(sender.invoke('candidate', 'worker ' + hash(plan.answer)), /unexpected-request/)
  await assert.rejects(sender.invoke('candidate', 'worker ' + repairProof(plan.answer)), /unexpected-request/)
  assert.equal(sends.length, 6)
})

// Exercise the current Factory CLI without relying on Git history in the unit
// suite. The Docker workflow independently runs the pinned candidate revision.
async function localRun(t, scenario) {
  const dir = mkdtempSync(join(tmpdir(), 'lab-repair-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const src = join(here, '../../src')
  const entries = ['bin/crew.js', 'package.json', ...readdirSync(src).map(file => 'src/' + file)]
    .map(file => ({ file, bytes: readFileSync(join(here, '../..', file)) }))
  const revision = { entries, commit: revisions.candidate, engine: engineDigest(entries) }
  const task = contract(item, 2)
  const config = {
    exercise: 'recovery', case: item.id, seed: seedCommit, task: fingerprint(task), criteria: fingerprint(item.task.criteria),
    image: { id: 'sha256:' + hash('fixture'), resources: false }, control: controlHash, harness: harness(item), rubric: rubric(item),
    model, memory: { mode: 'off' }, maxAttempts: 2, maxCalls: 5, timeoutSeconds: recoveryLimits.factorySeconds,
    provider: 'chat-fixture', limits: recoveryLimits, reservationTokens: recoveryTokens, scenario,
  }
  const source = { candidate: revision }
  createPair(dir, config, source)
  const answer = fixture(item, revision, scenario)
  const prompts = []
  const provider = broker((body, row) => {
    prompts.push(body.messages[0].content)
    return answer(body, row)
  }, apiRecorder(dir), null, true)
  const bridge = join(dir, 'p.sock')
  const server = createServer(socket => socket.once('data', async chunk => {
    try {
      const message = chunk.toString().trimEnd()
      assert.match(message, /^(plan|(?:worker|review) [0-9a-f]{64})$/)
      socket.end(JSON.stringify(await provider.invoke('candidate', message)))
    } catch { socket.end('{"error":"unexpected-request"}') }
  }))
  server.listen(bridge)
  await once(server, 'listening')
  try {
    await provider.invoke('smoke', 'smoke')
    const report = await executePair(dir, async slot => {
      const result = await measure(item, revision, { id: slot.runId, ...task }, config, { bridge, recovery: slot.runId })
      provider.finish(slot.arm, result.reason)
      return result
    })
    const run = report.runs[0]
    assert.equal(run.duplicates, 0)
    assert.equal(run.retries, 1)
    assert.equal(run.operatorEvents, 0)
    assert.equal(run.interventions, null)
    assert.equal(run.initial.worktree, run.worktree)
    assert.equal(run.initial.runId, run.runId)
    assert.equal(run.initial.candidate.digest, run.reviews[0].candidate)
    assert.equal(run.initial.checks['invalid-input'], false)
    assert.equal(run.reviews[0].verdict, 'changes-requested')
    assert.equal(report.comparison, null)
    assert.equal(report.recovery.complete, true)
    assert.deepEqual(compare(dir), report)
    assert.equal(report.runs.length, 1)
    assert.equal(prompts.length, report.api.length)
    assert.ok(prompts[2].includes(finding.message))
    assert.doesNotMatch(prompts.join('\n'), /check\.mjs|secret-marker|\/workspace|reference\.patch|opaque-pairs/)
    assert.throws(() => createPair(dir, config, source), /EEXIST/)
    await assert.rejects(() => executePair(dir, () => assert.fail('duplicate dispatch')), /EEXIST/)
    return { dir, run, report }
  } finally { server.close() }
}

test('Factory recovers inside one run, requires the second independent grade and exports bounded evidence', async t => {
  const { dir, run, report } = await localRun(t, 'recovery')
  assert.equal(run.accepted, true)
  assert.equal(run.reviews[1].candidate, run.candidate.digest)
  assert.notEqual(run.initial.candidate.digest, run.candidate.digest)
  assert.equal(Object.values(run.checks).filter(Boolean).length, 7)
  assert.equal(report.api.length, 4)
  assert.equal(run.attempts.length, 5)
  assert.equal(new Set(run.attempts.map(r => r.session)).size, 5)
  assert.match(summary(report), /6\/7.*7\/7/)
  const out = join(dir, 'public')
  exportEvidence(report, out)
  const html = readFileSync(join(out, 'report.html'), 'utf8')
  assert.match(html, /Simulación sin inferencia/)
  assert.match(html, /Inicial 6\/7 → Final 7\/7/)
  assert.doesNotMatch(html, /<script|reference\.patch|[\w-]+\.sock|\/workspace|gsk_|Number\.isSafeInteger/)
  assert.equal(readJson(join(out, 'test-results.json')).tests[0].initial.inputFailure.step, 6)
  const receipt = join(dir, run.runId + '.json')
  const original = readJson(receipt)
  for (const change of [
    r => { r.initial.checks['invalid-input'] = true }, r => { r.initial.feedback = hash('other') },
    r => { r.initial.candidate.digest = r.candidate.digest }, r => { r.initial.runId = 'different' },
    r => { r.worktree = hash('new worktree') }, r => { r.operatorEvents = 1 }, r => { r.duplicates = 1 },
    r => { r.gradedAt = r.startedAt }, r => { r.checks.regression = false },
    r => { r.attempts[3].session = r.attempts[1].session }, r => { r.reviews[1].verdict = 'changes-requested' },
  ]) {
    const { sha256, ...record } = structuredClone(original)
    change(record)
    writeFileSync(receipt, JSON.stringify({ ...record, sha256: fingerprint(record) }))
    assert.throws(() => compare(dir), /incompatible|repetida/)
  }
  rmSync(receipt)
  const lost = compare(dir)
  assert.deepEqual(lost.recovery, { complete: false })
  assert.equal(lost.runs[0].reason, 'unconfirmed')
  assert.equal(lost.runs[0].accepted, null)
  assert.equal(lost.api.length, 4)
  await assert.rejects(() => executePair(dir, () => assert.fail('lost reply was replayed')), /EEXIST/)
  const missing = join(dir, 'missing')
  exportEvidence(lost, missing)
  assert.match(readFileSync(join(missing, 'report.html'), 'utf8'), /Evidencia incompleta/)
  writeFileSync(receipt, JSON.stringify(original))
  rmSync(join(dir, 'api-4.result.json'))
  assert.throws(() => compare(dir), /incompatible/)
})

for (const [scenario, reason] of [
  ['still-invalid', 'acceptance-failed'], ['bad-check', 'check-exhausted'], ['review-blocked', 'review-exhausted'],
]) test('one correction cannot bypass ' + reason, async t => {
  const { report, run } = await localRun(t, scenario)
  assert.equal(run.reason, reason)
  assert.equal(run.accepted, false)
  assert.equal(report.api.length, scenario === 'bad-check' ? 3 : 4)
  if (scenario === 'still-invalid') {
    assert.equal(run.reviews[1].verdict, 'approved')
    assert.equal(run.checks['invalid-input'], false)
  } else assert.equal(run.checks, null)
})

test('the same isolated workflow selects one fixed protocol before any call and preserves download recovery', () => {
  const read = path => readFileSync(join(here, '../../../.github', path), 'utf8')
  const live = read('workflows/groq-lab.yml')
  const offline = read('workflows/learning-lab.yml')
  const turns = read('actions/lab-exchange/action.yml')
  const scope = /\[pair, recovery, learning\]/
  assert.match(live, scope)
  assert.match(offline, scope)
  assert.match(live, /LAB_EXERCISE: .*inputs\.exercise/)
  assert.match(offline, /LAB_EXERCISE: .*matrix\.exercise/)
  assert.match(live.split(/^  provider:/m)[0], /--offline .* --recovery/)
  assert.doesNotMatch(offline, /secrets\.|pull_request_target/)
  assert.equal(turns.match(/if: .*LAB_EXERCISE != 'recovery'/g).length, 3)
  assert.equal(turns.match(/uses: .\/\.github\/actions\/lab-turn/g).length, 7)
  assert.match(read('actions/lab-report/action.yml'), /\$LAB_MODE-recovery/)
  assert.match(read('actions/lab-get/action.yml'), /digest-mismatch: error/)
})
