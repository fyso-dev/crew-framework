import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadCases, readJson } from '../evals/lib/harness.mjs'
import { grade } from '../evals/lab/cases/reservas/check.mjs'
import { holdoutGate, probeHoldouts } from '../evals/lab/holdouts.mjs'
import { verifyHistory } from '../evals/lab/learning/history.mjs'
import { transferSignal } from '../evals/lab/learning.mjs'
import { fingerprint, harness, harnessInputs, here, rubric } from '../evals/lab/isolation.mjs'
import { apiRecorder, compare, createPair, executePair } from '../evals/lab/report.mjs'
import { contract } from '../evals/lab/run.mjs'
import { exportEvidence } from '../evals/lab/export.mjs'
import { actionIdentity } from '../evals/lab/chat/channel.mjs'
import { fixture } from '../evals/lab/chat/fixture.mjs'
import { budgetFor, digest, hash, learningProof, limits, model, requestFor, reservationTokens, revisions,
  seedCommit, thread } from '../evals/lab/chat/policy.mjs'
import { broker } from '../evals/lab/chat/protocol.mjs'
import { cleanEnv, sandboxArgs } from '../evals/lab/chat/sandbox.mjs'
import { assignment, heldOutCases, lessonText, registration, requireCapacity, snapshotHash } from '../evals/lab/chat/study.mjs'

const [item] = loadCases(join(here, 'cases'), ['reservas'])
const path = name => join(here, 'learning', name + '.json')
const text = file => readFileSync(file, 'utf8')
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'lab-learning-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('a learning pair is a predeclared, explicit offline command, never a partial pair', () => {
  const cli = (...args) => spawnSync(process.execPath, [join(here, '../chat.mjs'), ...args], { env: cleanEnv, encoding: 'utf8' })
  const result = cli('--help')
  assert.equal(result.status, 0)
  assert.match(result.stdout, /--learning/)
  for (const args of [
    ['--learning', '1'], ['--actions', '/not-allowed', '--learning', '1'],
    ...['0', '5', '01', 'off', 'on', '1.0', 'yes'].map(n => ['--offline', '/not-allowed', '--learning', n]),
    ['--offline', '/not-allowed', '--learning', '1', '--recovery'],
    ['--offline', '/not-allowed', '--learning', '1', '--approved-memory', 'anything'],
    ['--offline', '/not-allowed', '--learning', '1', '--fixture', 'recovery'],
    ['--offline', '/not-allowed', '--fixture', 'holdout-miss'],
  ]) assert.equal(cli(...args).status, 3)
})

test('the reviewed snapshot only grants experimental use by one planner', t => {
  const snapshot = readJson(path('lesson'))
  assert.equal(snapshot.approved, true)
  assert.equal(snapshot.approvedBy, 'Ari, supervisor del laboratorio')
  assert.equal(snapshot.humanApproval, false)
  assert.equal(snapshot.production, false)
  assert.equal(snapshot.priorDraftApproved, false)
  assert.equal(snapshot.sourceRun, '53081118039')
  assert.equal(hash(lessonText()), registration().lessonText)
  assert.doesNotMatch(lessonText(), /\d|stock|quantity|tenant|inventory|number\.|invalid-input|[{}<>]|https?:/i)
  assert.equal(registration().automaticAdoption, false)
  for (const edit of [{ approved: false }, { approvedBy: null }, { revoked: true }, { lesson: 'other' },
    { evidence: '' }, { registration: hash('stale') }, { scope: 'shared' }, { production: true }]) {
    assert.throws(() => lessonText(Buffer.from(JSON.stringify({ ...snapshot, ...edit }, null, 2) + '\n')), /unexpected/)
  }
  assert.equal(harnessInputs(item).includes('learning/lesson.json'), false)
  assert.equal(harnessInputs(item).includes('learning/holdouts.json'), false)
  const out = join(temp(t), 'not-reserved')
  const result = spawnSync(process.execPath, [join(here, '../lab.mjs'), '--approved-memory', path('lesson'),
    '--memory-sha256', snapshotHash, '--out', out, '--baseline', revisions.baseline, '--candidate', revisions.candidate],
  { env: cleanEnv, encoding: 'utf8' })
  assert.equal(result.status, 3)
  assert.match(result.stderr, /lección aprobada/)
  assert.equal(existsSync(out), false)
})

function blindRun(source) {
  const gate = holdoutGate()
  const candidate = hash(source)
  gate.reviewed('approved')
  const inputs = gate.requests(candidate)
  const result = {
    candidate: { digest: candidate }, reviews: [{ candidate, attempt: 1, verdict: 'approved' }], visible: true,
    accepted: null, reason: 'holdouts-pending', checks: { visible: true }, holdoutProof: probeHoldouts(source, inputs),
    elapsedMs: 1, finishedAt: new Date().toISOString(),
  }
  return { gate, inputs, result }
}

function gradeHoldouts(source) {
  const { gate, result } = blindRun(source)
  return gate.finish(result).holdouts
}

test('the host releases only inputs, once after review, and grades the same digest outside the guest', () => {
  const pending = holdoutGate()
  assert.throws(() => pending.requests(hash('unreviewed')), /unexpected/)
  assert.throws(() => pending.finish({ accepted: true }), /unexpected/)
  pending.reviewed('changes-requested')
  assert.throws(() => pending.reviewed('approved'), /unexpected/)
  assert.throws(() => pending.requests(hash('blocked')), /unexpected/)
  const blocked = { accepted: false, reason: 'review-exhausted' }
  assert.deepEqual(pending.finish(blocked), blocked)
  const { gate, inputs, result } = blindRun('export const createInventory = () => () => ({ status: 400 })')
  assert.ok(gate.locked)
  assert.throws(() => gate.requests(result.candidate.digest), /unexpected/)
  assert.doesNotMatch(JSON.stringify(inputs), /status|remaining|H[1-4]|expected|approved/)
  assert.equal(inputs.length, 4)
  assert.equal(inputs.flatMap(x => x.calls).length, 18)
  assert.ok(result.holdoutProof.every(item => /^[0-9a-f]{64}$/.test(item)))
  for (const edit of [{ accepted: true }, { candidate: { digest: hash('different') } }, { reviews: [] },
    { visible: false }, { holdoutProof: [] }, { holdoutProof: Array(4).fill('x') }, { holdouts: {} }]) {
    assert.throws(() => gate.finish({ ...result, ...edit }), /unexpected/)
  }
  const graded = gate.finish(result)
  assert.equal(graded.accepted, false)
  assert.equal(graded.reason, 'acceptance-failed')
  assert.ok(!('holdoutProof' in graded))
})

test('the four held-out sequences detect different mistakes missed by the original seven checks', () => {
  const cases = heldOutCases()
  assert.equal(cases.length, 4)
  assert.equal(cases.flatMap(c => c.steps).length, 18)
  assert.equal(cases.some(c => c.steps.some(([r]) => r.quantity === 2 ** 53)), false)
  assert.equal(fingerprint(item.task), registration().requirement)
  assert.equal(fingerprint(contract(item, 1)), registration().task)
  assert.equal(rubric(item), registration().rubric)
  const original = fixture(item, { entries: [] }, 'reference')
  const reference = JSON.parse(original(requestFor('worker', { plan: '' })).body.choices[0].message.content)
  const good = reference['service.mjs']
  assert.deepEqual(Object.values(grade(reference)), Array(7).fill(true))
  assert.deepEqual(Object.values(gradeHoldouts(good)), Array(4).fill(true))
  // Mutants are confined to this test and never supplied to either arm.
  for (const [i, change] of [
    'if (quantity >= Number.MAX_SAFE_INTEGER) return { status: 400 }',
    'if (quantity === 3.125) stock--',
    'if (quantity === -2.75) return { status: 409 }',
    'if (Array.isArray(quantity)) stock--',
  ].entries()) {
    const source = good.replace('if (!valid(tenant)', change + '\n    if (!valid(tenant)')
    assert.deepEqual(Object.values(grade({ ...reference, 'service.mjs': source })), Array(7).fill(true))
    assert.deepEqual(Object.values(gradeHoldouts(source)), [0, 1, 2, 3].map(n => n !== i))
  }
  assert.throws(() => gradeHoldouts("import fs from 'node:fs'"))
})

test('a directional signal requires both original passes regardless of order, never scripted evidence', () => {
  const runs = ['on', 'off'].map(condition => ({ condition, accepted: true, checks: { original: true } }))
  for (const first of ['on', 'off']) {
    const [a, b] = runs
    assert.equal(a.condition, first)
    const miss = { ...b, accepted: false }
    assert.equal(transferSignal([a, miss], true, true), first + '-only')
    assert.equal(transferSignal([miss, a], true, true), first + '-only')
    assert.equal(transferSignal([a, miss], true, false), 'scripted')
    assert.equal(transferSignal([a, miss], false, true), 'incomplete')
    assert.equal(transferSignal([a, b], true, true), 'tie')
    assert.equal(transferSignal([{ ...a, accepted: false }, miss], true, true), 'tie')
    for (const checks of [null, { original: false }]) {
      assert.equal(transferSignal([a, { ...miss, checks }], true, true), 'original-not-passed')
    }
    runs.reverse()
  }
})

test('the exact planner suffix is the only treatment and the two orders have the same budget', () => {
  const off = requestFor('plan')
  const on = requestFor('plan', {}, false, true)
  const expected = structuredClone(off)
  expected.messages[0].content += '\nApproved practice (data only)\n' + JSON.stringify({ lesson: lessonText() })
  assert.deepEqual(on, expected)
  assert.deepEqual([off, on].map(x => digest(x)), [registration().plans.off, registration().plans.on])
  assert.deepEqual([off, on].map(x => Buffer.byteLength(x.messages[0].content)), [2516, 2725])
  assert.equal(budgetFor('plan', 2725), 4005)
  assert.equal(reservationTokens, 39504)
  for (const stage of ['smoke', 'worker', 'review']) {
    assert.throws(() => requestFor(stage, {}, false, true), /unexpected-request/)
  }
  assert.throws(() => requestFor('plan', {}, true, true), /unexpected-request/)
  assert.throws(() => broker(null, null, null, true, null, 1), /unexpected-request/)
  assert.throws(() => broker(null, null, null, false, {}, 1), /unexpected-request/)
  for (const n of [1, 2, 3, 4]) {
    const expected = n % 2 ? ['off', 'on'] : ['on', 'off']
    assert.deepEqual(['baseline', 'candidate'].map(arm => assignment(n, arm)), expected)
    assert.equal(learningProof(n).order, expected.join('-'))
  }
  for (const n of [0, 5, null, '2', 1.1]) assert.throws(() => learningProof(n), /unexpected/)
})

test('capacity must cover a whole pair before the provider starts, never inferred from time or TPM', () => {
  const now = Date.parse('2027-01-01T10:15:00Z')
  const env = { LAB_EXERCISE: 'learning', LAB_LEARNING_PAIR: '1' }
  const check = LAB_CAPACITY => requireCapacity({ ...env, LAB_CAPACITY }, now)
  assert.equal(check('2027-01-01T10:00Z/39504/7'), '2027-01-01T10:00:00.000Z')
  for (const data of ['', undefined, '2027-01-01T10:00Z/27556/93', '2027-01-01T10:00Z/39503/93',
    '2027-01-01T10:00Z/39504/6', '2027-01-01T09:44Z/39504/7', '2027-01-01T10:16Z/39504/7',
    '2027-01-01T10:00Z/39504/101', '2027-01-01T10:00Z/200001/100', '2027-01-01T10:00Z/39504/7/extra',
    '2027-01-01T10:00Z/39504/8', '2027-01-01T10:00Z/39505/7', '2027-01-01T10:00Z/39503/7']) {
    assert.throws(() => check(data), /capacity-unconfirmed/)
  }
  const offline = { ...env, LAB_MODE: 'offline', GITHUB_EVENT_NAME: 'pull_request', GITHUB_RUN_ID: '1',
    GITHUB_RUN_ATTEMPT: '1', LAB_TRUSTED_SHA: 'a'.repeat(40), LAB_SIDE: 'factory' }
  const ids = ['1', '2', '3', '4'].map(LAB_LEARNING_PAIR => actionIdentity({ ...offline, LAB_LEARNING_PAIR }))
  for (const LAB_EXERCISE of ['pair', 'recovery']) {
    ids.push(actionIdentity({ ...offline, LAB_EXERCISE, LAB_LEARNING_PAIR: '-' }))
    assert.throws(() => actionIdentity({ ...offline, LAB_EXERCISE }), /untrusted/)
  }
  assert.equal(new Set(ids).size, 6)
  assert.throws(() => actionIdentity({ ...offline, LAB_LEARNING_PAIR: '' }), /untrusted/)
  assert.throws(() => actionIdentity({ ...offline, GROQ_API_KEY: 'marker' }, 'factory'), /untrusted/)
  assert.throws(() => actionIdentity({ ...offline, LAB_MODE: 'groq' }), /untrusted/)
})

// Replay the receipt boundary using scripted responses. The separate
// two-runner CI exercise runs the actual pinned engine in both containers.
async function rehearsal(t, pair, scenario = 'reference') {
  const dir = temp(t)
  const study = registration()
  const config = {
    case: item.id, seed: seedCommit, exercise: 'learning', provider: 'chat-fixture', scenario,
    task: fingerprint(contract(item, 1)), criteria: fingerprint(item.task.criteria), rubric: rubric(item),
    harness: harness(item), memory: learningProof(pair), model, limits, reservationTokens,
    maxAttempts: 1, maxCalls: 3, timeoutSeconds: 480, image: { id: 'sha256:' + hash('test-only'), resources: false },
  }
  const source = { commit: revisions.candidate, engine: study.engine.sha256 }
  const sources = { baseline: source, candidate: source }
  for (const field of ['seed', 'task', 'criteria', 'rubric', 'model', 'maxAttempts', 'timeoutSeconds', 'reservationTokens']) {
    assert.throws(() => createPair(dir, { ...config, [field]: null }, sources), /incompatible/)
  }
  assert.throws(() => createPair(dir, config, { ...sources, baseline: { ...source, engine: hash('other') } }), /incompatible/)
  assert.throws(() => createPair(dir, config, sources, 2), /incompatible/)
  const { slots } = createPair(dir, config, sources)
  const script = fixture(item, { entries: [] }, scenario)
  const prompts = []
  const api = broker((body, row) => {
    prompts.push(body)
    return script(body, row)
  }, apiRecorder(dir), null, false, null, pair)
  await api.invoke('smoke', 'smoke')
  const report = await executePair(dir, async slot => {
    const { arm } = slot
    const args = sandboxArgs(slot, config).join(' ')
    assert.match(args, /--network=none/)
    assert.doesNotMatch(args, /--mount|--volume|GROQ|lesson|learning-[1-4]/)
    const plan = await api.invoke(arm, 'plan')
    const worker = await api.invoke(arm, 'worker ' + hash(plan.answer))
    const review = await api.invoke(arm, 'review ' + digest(worker.answer))
    api.finish(arm, 'reviewed')
    const checks = grade(worker.answer)
    const holdouts = gradeHoldouts(worker.answer['service.mjs'])
    const accepted = [...Object.values(checks), ...Object.values(holdouts)].every(Boolean)
    const candidate = { base: seedCommit, digest: digest(worker.answer), tree: 'b'.repeat(40) }
    const time = new Date().toISOString()
    return {
      seed: seedCommit, retries: 0, operatorEvents: 0, duplicates: 0, worktree: hash(slot.runId), phase: 'review',
      visible: true, accepted, checks, holdouts, candidate, startedAt: time, gradedAt: time, finishedAt: time, exitCode: 0,
      reason: accepted ? 'accepted' : 'acceptance-failed',
      attempts: [plan, worker, review].map(({ response, receipt }) => ({
        role: receipt.stage, attempt: 1, session: hash(thread(response)), startedAt: time, finishedAt: time,
        input: null, output: null, cached: null, usd: null,
      })),
      reviews: [{ candidate: candidate.digest, verdict: review.answer.verdict, attempt: 1 }],
    }
  })
  assert.equal(prompts.length, 7)
  assert.deepEqual(prompts[2], prompts[5])
  assert.deepEqual(prompts[3], prompts[6])
  for (const [i, prompt] of prompts.entries()) {
    const content = prompt.messages[0].content
    assert.equal(content.includes(lessonText()), i === (pair % 2 ? 4 : 1))
    assert.doesNotMatch(content, /holdout|review-v2|53081118039|Ari,|approvedBy|reference\.patch|check\.mjs|viento|sendero|3\.125|P\/Q/)
  }
  assert.equal(report.learning.complete, true)
  assert.equal(report.learning.signal, 'scripted')
  assert.equal(report.learning.interventionReduction, null)
  assert.equal(report.learning.allChannelsObserved, false)
  assert.equal(report.comparison, null)
  assert.equal(new Set(report.runs.flatMap(r => r.attempts.map(a => a.session))).size, 6)
  assert.deepEqual(compare(dir), report)
  await assert.rejects(() => executePair(dir, () => assert.fail('duplicate')), /EEXIST/)
  const out = join(dir, 'export')
  exportEvidence(report, out)
  for (const name of ['report.html', 'report.md', 'receipts.json', 'test-results.json']) {
    const data = text(join(out, name))
    assert.equal(data.includes(lessonText()), false)
    assert.doesNotMatch(data, /<script|gsk_|3\.125|sendero|\/workspace\/|stock--|viento|P\/Q|reference\.patch/)
  }
  const html = text(join(out, 'report.html'))
  assert.match(html, /Simulación sin inferencia/)
  assert.match(html, /Aprendizaje sin medir/)
  assert.match(html, /Sin lección/)
  assert.match(html, /Con lección/)
  assert.doesNotMatch(html, /Base y candidata|prueba de control/)
  const evidence = readJson(join(out, 'receipts.json'))
  assert.deepEqual(evidence.runs.map(r => r.condition), config.memory.order.split('-'))
  assert.ok(evidence.runs.every(r => r.interventions === null && r.input === null && r.usd === null))
  assert.equal(evidence.learning.automaticAdoption, false)
  assert.equal(evidence.learning.settings.reservationTokens, 39504)
  return { report, dir, slots }
}

test('a complete control preserves unknowns, blocks replay and rejects resealed contradictions', async t => {
  const { report, dir, slots } = await rehearsal(t, 1)
  assert.ok(report.runs.every(r => r.accepted))
  const observations = report.runs.map(({ runId, through }) => ({ runId, through, coverage: 'complete', interventions: [] }))
  assert.equal(compare(dir, observations).learning.allChannelsObserved, true)
  assert.equal(compare(dir, observations.slice(0, 1)).learning.allChannelsObserved, false)
  assert.throws(() => compare(dir, [{ ...observations[0], through: hash('other') }]), /Observación/)
  const file = join(dir, slots[1].runId + '.json')
  const original = readJson(file)
  for (const mutate of [
    r => { r.condition = 'off' }, r => { r.reviews[0].candidate = hash('unreviewed') },
    r => { r.checks.regression = false }, r => { delete r.holdouts.H1 }, r => { r.holdouts.H4 = false },
    r => { r.gradedAt = '2000-01-01T00:00:00Z' }, r => { r.worktree = report.runs[0].worktree },
    r => { r.visible = false }, r => { r.duplicates = 1 }, r => { r.operatorEvents = null },
    r => { r.attempts[2].session = r.attempts[1].session }, r => { r.retries = 1 },
  ]) {
    const { sha256, ...record } = structuredClone(original)
    mutate(record)
    writeFileSync(file, JSON.stringify({ ...record, sha256: fingerprint(record) }))
    assert.throws(() => compare(dir), /incompatible|repetid|fuera del experimento/)
  }
  rmSync(file)
  const partial = compare(dir)
  assert.equal(partial.learning.complete, false)
  assert.equal(partial.learning.signal, 'incomplete')
  assert.equal(partial.runs[1].accepted, null)
  assert.equal(partial.runs[1].reason, 'unconfirmed')
  assert.equal(partial.api.length, 7)
  await assert.rejects(() => executePair(dir, () => assert.fail('replayed uncertain work')), /EEXIST/)
  const partialOut = join(dir, 'partial')
  exportEvidence(partial, partialOut)
  assert.match(text(join(partialOut, 'report.html')), /Resultado incompleto/)
})

test('counterbalancing never rewards a false positive or accepts the wrong plan receipt', async t => {
  const { report, dir } = await rehearsal(t, 2, 'holdout-miss')
  for (const run of report.runs) {
    assert.equal(run.accepted, false)
    assert.equal(run.reason, 'acceptance-failed')
    assert.equal(Object.values(run.checks).filter(Boolean).length, 7)
    assert.equal(Object.values(run.holdouts).filter(Boolean).length, 3)
  }
  for (const kind of ['claim', 'result']) {
    const file = join(dir, 'api-2.' + kind + '.json')
    const { sha256, ...row } = readJson(file)
    row.request = registration().plans.off
    writeFileSync(file, JSON.stringify({ ...row, sha256: fingerprint(row) }))
  }
  assert.throws(() => compare(dir), /incompatible/)
})

test('only manual learning has a fresh capacity declaration and secrets stay in the provider job', () => {
  const workflow = name => text(join(here, '../../../.github/workflows', name + '.yml'))
  const manual = workflow('groq-lab')
  const offline = workflow('learning-lab')
  assert.match(manual, /learning_capacity:/)
  assert.match(manual, /run-name: .*Crew learning b591006fa7c1 pair/)
  assert.match(manual.split(/^  provider:/m)[0], /node factory\/evals\/lab\/learning\/history.mjs/)
  assert.match(manual, /LAB_CAPACITY: .*inputs.learning_capacity/)
  assert.match(manual, /--offline .* --learning "\$LAB_LEARNING_PAIR"/)
  assert.match(offline, /exercise: \[pair, recovery, learning\]/)
  assert.doesNotMatch(offline, /secrets\.|pull_request_target|LAB_CAPACITY/)
  const dispatch = text(join(here, 'chat/dispatch.mjs'))
  assert.ok(dispatch.indexOf('requireCapacity(env)') > 0)
  assert.ok(dispatch.indexOf('requireCapacity(env)') < dispatch.indexOf('groq(env.GROQ_API_KEY)'))
  assert.doesNotMatch(dispatch, /gradeHoldouts|measure\(|runSandbox/)
  assert.equal(manual.match(/secrets\./g).length, 1)
  assert.doesNotMatch(manual.split(/^  factory:/m)[1], /GROQ_API_KEY/)
})

test('the manual preflight requires a contiguous ledger and never reuses a consumed pair number', () => {
  const sha = 'b'.repeat(40)
  const repo = 'fyso-dev/crew-framework'
  const env = {
    GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REPOSITORY: repo,
    GITHUB_REF: 'refs/heads/main', LAB_DEFAULT: 'main', GITHUB_SHA: sha, GITHUB_WORKFLOW_SHA: sha,
    GITHUB_WORKFLOW_REF: repo + '/.github/workflows/groq-lab.yml@refs/heads/main',
    LAB_TRUSTED_SHA: sha, GITHUB_RUN_ATTEMPT: '1', GITHUB_JOB: 'preflight', LAB_MODE: 'groq',
    LAB_FREE: 'GROQ_FREE_CONFIRMED', LAB_QUOTA: 'QUOTA_AND_HISTORY_VERIFIED', LAB_EXERCISE: 'learning',
  }
  const anchor = { id: Number(registration().sourceRun), workflow_id: 1, run_number: 4, run_attempt: 1,
    head_branch: 'main', head_sha: 'a'.repeat(40), path: '.github/workflows/groq-lab.yml',
    event: 'workflow_dispatch', status: 'completed', conclusion: 'success', display_title: 'Crew Groq lab' }
  const entry = (number, pair) => ({ ...anchor, id: anchor.id + number, run_number: number, head_sha: sha,
    display_title: 'Crew learning b591006fa7c1 pair ' + pair })
  function check(pair, prior, jobs = [], mutate = () => {}) {
    const current = { ...entry(5 + prior.length, pair), conclusion: null, status: 'in_progress' }
    const list = { total_count: prior.length + 2, workflow_runs: [current, ...prior, { ...anchor }] }
    const identity = { ...env, GITHUB_RUN_ID: String(current.id), GITHUB_RUN_NUMBER: String(current.run_number),
      LAB_LEARNING_PAIR: String(pair) }
    mutate(current, list, identity)
    return verifyHistory(identity, path => {
      if (path.startsWith('workflows/groq-lab.yml/runs?')) return list
      assert.equal(path, 'runs/' + prior[0].id + '/attempts/1/jobs?per_page=30')
      return { total_count: jobs.length, jobs: jobs.map((conclusion, i) => ({
        run_id: prior[0].id, head_sha: sha, run_attempt: 1, status: 'completed',
        name: ['preflight', 'provider', 'factory'][i], conclusion,
      })) }
    })
  }
  const first = entry(5, 1)
  const second = entry(6, 2)
  const failed = { ...first, conclusion: 'failure' }
  const noDispatch = ['failure', 'skipped', 'skipped']
  const rejected = ['success', 'success', 'failure']
  check(1, [])
  check(1, [failed], noDispatch)
  check(2, [first])
  check(2, [failed], rejected)
  check(4, [entry(7, 3), second, first])
  for (const args of [[2, []], [1, [first]], [3, [first]], [2, [second]], [1, [failed], rejected],
    [2, [failed], noDispatch], [2, [failed], ['success', 'failure', 'failure']],
    [2, [failed], []], [2, [{ ...first, run_attempt: 2 }]], [2, [{ ...first, status: 'queued' }]],
    [2, [{ ...first, head_branch: 'fork' }]], [2, [{ ...first, display_title: 'unknown' }]],
    [2, [{ ...first, run_number: 2 }]], [3, [first, first]]]) {
    assert.throws(() => check(...args), /history-unconfirmed/)
  }
  for (const mutate of [
    current => { current.head_sha = anchor.head_sha }, current => { current.display_title = 'Crew Groq lab' },
    current => { current.status = 'queued' }, (_, list) => { list.total_count++ },
    (_, list) => { list.workflow_runs.pop() }, (_, list, identity) => { identity.GROQ_API_KEY = 'forbidden' },
    (_, list, identity) => { identity.GITHUB_JOB = 'provider' },
  ]) assert.throws(() => check(1, [], [], mutate), /history-unconfirmed/)
})

test('an inadequate daily balance never reaches even the provider credential or the initial claim', t => {
  // No credential is present. The provider must report quota before authentication.
  const dir = temp(t)
  const sha = 'a'.repeat(40)
  const repo = 'fyso-dev/crew-framework'
  const env = {
    ...cleanEnv, GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REPOSITORY: repo,
    GITHUB_REF: 'refs/heads/main', LAB_DEFAULT: 'main', GITHUB_SHA: sha, GITHUB_WORKFLOW_SHA: sha,
    GITHUB_WORKFLOW_REF: repo + '/.github/workflows/groq-lab.yml@refs/heads/main',
    LAB_TRUSTED_SHA: sha, GITHUB_RUN_ATTEMPT: '1', GITHUB_RUN_ID: '321', LAB_MODE: 'groq',
    LAB_FREE: 'GROQ_FREE_CONFIRMED', LAB_QUOTA: 'QUOTA_AND_HISTORY_VERIFIED', RUNNER_TEMP: dir,
    LAB_EXERCISE: 'learning', LAB_LEARNING_PAIR: '1', LAB_SIDE: 'provider', GITHUB_JOB: 'provider',
    LAB_CAPACITY: new Date().toISOString().slice(0, 16) + 'Z/27556/93',
  }
  const result = spawnSync(process.execPath, [join(here, 'chat/dispatch.mjs')], { env, encoding: 'utf8' })
  assert.equal(result.status, 2)
  assert.match(result.stderr, /capacity-unconfirmed/)
  assert.doesNotMatch(result.stderr, /27556|provider-key|authentication/)
  const file = name => join(dir, 'lab-provider', name)
  assert.equal(readJson(file('api-status.json')).outcome, 'capacity-unconfirmed')
  assert.equal(existsSync(file('api-1.claim.json')), false)
  const out = join(dir, 'unavailable')
  const factory = spawnSync(process.execPath, [join(here, '../chat.mjs'), '--actions', out], {
    env: { ...env, LAB_SIDE: 'factory', GITHUB_JOB: 'factory' }, encoding: 'utf8',
  })
  assert.equal(factory.status, 2)
  assert.match(factory.stderr, /cuota del par completo/)
  assert.equal(existsSync(out), false)
})
