import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildInsights, canonical, classify, computeInsights, fingerprint, indexTranscripts, loadRules, parseInsightsArgs, parseWindow, readFlowInputs,
  renderMarkdown, sessionAttempts, sessionFacts, stringify, ticketFactSheet, writeInsights,
} from './insights.mjs'
import { insightPlans } from './insight-plans.mjs'
import { sessions, writeFixture } from '../tests/fixtures/insights-fixture.mjs'

const cli = fileURLToPath(new URL('../crew.mjs', import.meta.url))
const golden = fileURLToPath(new URL('../tests/fixtures/insights-expected.json', import.meta.url))

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'crew-insights-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  return {root, ...writeFixture(root)}
}
/** Small samples are enough for the golden run, so every detector is allowed to fire on the fixture. */
function relaxed() {
  const rules = loadRules()
  for (const detector of Object.values(rules.detectors)) {
    for (const key of ['minN', 'minTickets']) if (key in detector) detector[key] = 2
  }
  rules.detectors['ticket-token-outlier'].ratio = 1.5
  rules.detectors['peak-input-over-cap'].capTokens = 5000
  return rules
}
const build = (paths, rules = relaxed(), window = parseWindow()) => buildInsights({files: readFlowInputs(paths.crew), index: indexTranscripts(paths.home), rules, window})

test('matches the golden insights for the synthetic project', t => {
  const paths = fixture(t)
  const text = stringify(build(paths))
  if (process.env.UPDATE_GOLDEN) writeFileSync(golden, text)
  assert.equal(text, readFileSync(golden, 'utf8'))
})

test('two runs over the same inputs are byte-identical, with sorted keys and no clock', t => {
  const paths = fixture(t)
  const first = stringify(build(paths))
  const second = stringify(build(paths))
  assert.equal(first, second)
  const parsed = JSON.parse(first)
  assert.deepEqual(canonical(parsed), parsed)
  assert.doesNotMatch(first, /generatedAt|computedAt/)
  assert.match(parsed.inputHash, /^[a-f0-9]{64}$/)
  assert.equal(parsed.rulesVersion, loadRules().version)
  // Same facts from a copy of the project: nothing depends on absolute paths.
  const copy = fixture(t)
  assert.equal(stringify(build(copy)), first)
})

test('the input hash follows the contents of flows and transcripts, not files outside the analysis', t => {
  const paths = fixture(t)
  const before = build(paths).inputHash
  writeFileSync(join(paths.crew, 'flows', 'ETP-3.json.bak-retry'), 'a backup the analysis ignores')
  assert.equal(build(paths).inputHash, before)
  const claude = join(paths.home, '.claude', 'projects', '-synthetic-project', `${sessions.ctx}.jsonl`)
  writeFileSync(claude, readFileSync(claude, 'utf8') + '\n')
  const afterTranscript = build(paths).inputHash
  assert.notEqual(afterTranscript, before)
  const flow = join(paths.crew, 'flows', 'ETP-3.json')
  writeFileSync(flow, readFileSync(flow, 'utf8') + ' ')
  assert.notEqual(build(paths).inputHash, afterTranscript)
})

test('one row per attempt: archived copies and unreadable files do not duplicate or break it', t => {
  const paths = fixture(t)
  const insights = build(paths)
  const ids = insights.attempts.map(row => row.attemptId)
  assert.equal(new Set(ids).size, ids.length)
  assert.equal(ids.length, 15)
  assert.equal(insights.counts.unreadableFlowFiles, 1)
  const row = insights.attempts.find(item => item.attemptId === 'a-dev-1')
  assert.deepEqual({stage: row.stage, outcome: row.outcome, tryIndex: row.tryIndex, ownerWaitMin: row.ownerWaitMin, sessionId: row.sessionId, queuedAt: row.queuedAt, endedAt: row.endedAt},
    {stage: 'dev', outcome: 'blocked', tryIndex: 0, ownerWaitMin: 120, sessionId: sessions.dev, queuedAt: '2026-12-20T10:11:00.000Z', endedAt: '2026-12-20T10:30:00.000Z'})
  // The live flow wins over its archived copy as the evidence pointer.
  assert.deepEqual(row.source, {file: 'flows/ETP-1.json', index: 5})
  assert.equal(insights.attempts.find(item => item.attemptId === 'c-dev-2').returnIndex, 1)
})

test('a resumed session is split by attempt time window and the parts add up', t => {
  const paths = fixture(t)
  const insights = build(paths)
  const [first, second] = ['a-dev-1', 'a-dev-2'].map(id => insights.attempts.find(row => row.attemptId === id))
  assert.deepEqual(first.tokens, {input: 50, cacheRead: 7000, cacheWrite: 1000, output: 500, reasoning: 0, total: 8550})
  assert.deepEqual(second.tokens, {input: 90, cacheRead: 11000, cacheWrite: 500, output: 900, reasoning: 0, total: 12490})
  assert.deepEqual([first.effort, second.effort, first.compactions, second.compactions, first.peakInput, second.peakInput], ['medium', 'high', 0, 1, 4030, 6050])
  // The whole session, read without splitting, equals both attempts together.
  const whole = JSON.parse(stringify(build(paths, relaxed(), parseWindow())))
  assert.equal(whole.tickets['ETP-1'].tokens.attempts, 4)
  // Cost is reported once for the session and is never divided between attempts.
  assert.equal(first.costUsd, null)
  assert.equal(first.costShared, true)
  assert.equal(insights.attempts.find(row => row.attemptId === 'a-ctx-1').costUsd, 0.5)
  assert.equal(insights.tickets['ETP-1'].costUsd, 2.5)
})

/** One flow per ticket, its review attempts as [id, session, hour, events after running, cache write of its first request]. */
function reviewProject(t, tickets) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'crew-rounds-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  const crew = join(root, '.crew'), claude = join(root, '.claude', 'projects', '-p')
  mkdirSync(join(crew, 'flows'), {recursive: true})
  mkdirSync(claude, {recursive: true})
  const transcripts = new Map()
  const at = time => `2026-12-20T${time}.000Z`
  for (const [ticket, attempts] of Object.entries(tickets)) {
    const timeline = attempts.flatMap(([attemptId, sessionId, hour, ends, write]) => {
      if (write !== null) transcripts.set(sessionId, [...transcripts.get(sessionId) ?? [], JSON.stringify({type: 'assistant', timestamp: at(`${hour}:00:30`),
        message: {id: attemptId, model: 'claude-sonnet-5-6', usage: {input_tokens: 1, cache_read_input_tokens: write * 10, cache_creation_input_tokens: write, output_tokens: 1}}})])
      // Crew sees it running a minute after it is queued, later than its first request.
      return [['queued', '00:00'], ['running', '01:00'], ...ends.map((name, i) => [name, `1${i}:00`])].map(([name, time]) =>
        ({at: at(`${hour}:${time}`), event: name, attemptId, sessionId, status: 'review', step: 1, ...(name === 'ci-result' ? {reason: 'passed'} : {})}))
    })
    writeFileSync(join(crew, 'flows', `${ticket}.json`), JSON.stringify({session: ticket, status: 'running', timeline}))
  }
  for (const [session, rows] of transcripts) writeFileSync(join(claude, `${session}.jsonl`), rows.join('\n') + '\n')
  return {root, crew}
}
const uuid = n => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`
const record = (ticket, session, time, framework) => JSON.stringify({time: `2026-12-20T${time}.000Z`, session: ticket, label: 'claude-' + session.slice(0, 8), framework})

test('a resumed attempt is charged what it wrote before Crew polled it as running', t => {
  const {root, crew} = reviewProject(t, {'ETP-1': [['r1', uuid(1), '10', ['rejected'], 100], ['r2', uuid(1), '11', ['succeeded'], 40]]})
  assert.deepEqual(computeInsights(crew, {home: root}).attempts.map(row => row.tokens.cacheWrite), [100, 40])
})

test('each attempt of a shared session gets the build that launched it, and none is guessed', t => {
  const {root, crew} = reviewProject(t, {'ETP-1': [['r1', uuid(1), '10', ['rejected'], 1], ['r2', uuid(1), '11', ['succeeded'], 1]]})
  const builds = () => computeInsights(crew, {home: root}).attempts.map(row => row.build)
  const without = computeInsights(crew, {home: root})
  assert.deepEqual(builds(), [undefined, undefined])
  mkdirSync(join(crew, 'sessions'))
  const file = join(crew, 'sessions', 'run-cwd.jsonl')
  writeFileSync(file, ['{ torn', 'null', record('ETP-1', uuid(1), '10:00:10', '0.5.2+abc1234'), record('ETP-9', uuid(1), '11:00:05', '0.5.2+9999999'),
    record('ETP-1', uuid(1), '11:00:10', '0.5.2+def5678-dirty')].join('\n') + '\n')
  assert.deepEqual(builds(), ['0.5.2+abc1234', '0.5.2+def5678-dirty'])
  const insights = computeInsights(crew, {home: root})
  assert.notEqual(insights.inputHash, without.inputHash)
  assert.equal(ticketFactSheet(insights, 'ETP-1').attempts[1].build, '0.5.2+def5678-dirty')
  for (const framework of [undefined, 'unknown', '/Users/someone/crew']) {
    writeFileSync(file, record('ETP-1', uuid(1), '10:00:10', framework) + '\n')
    assert.deepEqual(builds(), [undefined, undefined])
  }
})

test('review rounds are grouped by build and continuation, and unfinished or unread ones are not averaged', t => {
  const {root, crew} = reviewProject(t, {
    // Continued: a CI wait and the attempt that resumes after it are one round.
    'ETP-1': [['a1', uuid(1), '10', ['rejected'], 900], ['a2', uuid(1), '11', ['waiting-ci', 'ci-result'], 30], ['a3', uuid(1), '12', ['succeeded'], 20]],
    // Two rounds: the first one rejects again.
    'ETP-2': [['b1', uuid(2), '10', ['rejected'], 900], ['b2', uuid(2), '11', ['rejected'], 10], ['b3', uuid(2), '12', ['succeeded'], 90]],
    'ETP-3': [['c1', uuid(3), '10', ['rejected'], 900], ['c2', uuid(4), '11', ['succeeded'], 700]],
    // No transcript, then no result yet.
    'ETP-4': [['d1', uuid(5), '10', ['rejected'], 900], ['d2', uuid(6), '11', ['succeeded'], null]],
    'ETP-5': [['e1', uuid(7), '10', ['rejected'], 900], ['e2', uuid(7), '11', [], 5]],
  })
  mkdirSync(join(crew, 'sessions'))
  writeFileSync(join(crew, 'sessions', 'run-cwd.jsonl'), [['ETP-1', 1, '11'], ['ETP-2', 2, '11'], ['ETP-2', 2, '12'], ['ETP-5', 7, '11']]
    .map(([ticket, n, hour]) => record(ticket, uuid(n), `${hour}:00:10`, '0.5.2+abc1234')).join('\n') + '\n')
  const insights = computeInsights(crew, {home: root})
  assert.deepEqual(insights.reviewRounds, [
    {stage: 'review', build: '0.5.2+abc1234', continued: true, rounds: 4, tickets: 3, measured: 3, cacheWrite: {mean: 50, median: 50}, cacheReadMean: 500},
    {stage: 'review', build: 'unknown', continued: false, rounds: 2, tickets: 2, measured: 1, cacheWrite: {mean: 700, median: 700}, cacheReadMean: 7000},
  ])
  assert.match(renderMarkdown(insights), /## Review rounds[^#]*\| review \| 0\.5\.2\+abc1234 \| continued \| 4 \| 3 \| 3 \| 50 \| 50 \| 500 \|/)
  // The window picks rounds by their first attempt, and still measures what they ran after it.
  const early = computeInsights(crew, {home: root, until: '2026-12-20T11:30:00.000Z'})
  assert.deepEqual([early.reviewRounds[0].rounds, early.reviewRounds[0].measured, early.reviewRounds[0].cacheWrite.mean], [3, 2, 30])
})

test('reads Claude and Codex transcripts: dedupes responses, normalizes cached input, reports model and effort', t => {
  const paths = fixture(t)
  const rows = Object.fromEntries(build(paths).attempts.map(row => [row.attemptId, row]))
  assert.deepEqual(rows['a-ctx-1'].tokens, {input: 15, cacheRead: 3000, cacheWrite: 500, output: 150, reasoning: 0, total: 3665})
  assert.equal(rows['a-ctx-1'].toolCalls, 1)
  assert.equal(rows['a-ctx-1'].largestToolOutputBytes, 20000)
  assert.deepEqual([rows['a-rev-1'].provider, rows['a-rev-1'].model, rows['a-rev-1'].effort], ['codex', 'gpt-6.3-astra', 'xhigh'])
  assert.deepEqual(rows['a-rev-1'].tokens, {input: 10000, cacheRead: 20000, cacheWrite: 0, output: 700, reasoning: 150, total: 30700})
  assert.equal(rows['a-rev-1'].peakInput, 20000)
  assert.equal(rows['a-rev-1'].costUsd, null)
  // A session without a transcript leaves the facts empty instead of inventing them.
  assert.equal(rows['a-push-1'].tokens, undefined)
  assert.equal(rows['a-push-1'].provider, undefined)
  const facts = sessionFacts(sessions.dev, {home: paths.home})
  assert.deepEqual([facts.provider, facts.model, facts.efforts, facts.costUsd], ['claude', 'claude-sonnet-5-6', ['high', 'medium'], 2])
  assert.equal(sessionFacts(sessions.missing, {home: paths.home}), null)
  assert.deepEqual([...sessionAttempts(paths.crew).get(sessions.dev)].sort(), ['a-dev-1', 'a-dev-2'])
})

test('metrics: first-pass yield, owner wait, coverage and per-ticket totals', t => {
  const insights = build(fixture(t))
  const stages = insights.stages
  assert.deepEqual(stages.dev.firstPass, {tickets: 3, passed: 1, fpy: 0.3333})
  // ETP-5's first push attempt was failed by CI, so the retry that passed is not a first pass.
  assert.deepEqual(stages.push.firstPass, {tickets: 3, passed: 0, fpy: 0})
  assert.equal(stages.review.firstPass.fpy, 0.5)
  assert.deepEqual([stages.dev.ownerWait.n, stages.dev.ownerWait.meanMin], [2, 107.5])
  assert.equal(stages.push.ownerWait.n, 1)
  assert.equal(stages.review.ownerWait.maxMin, 0.08)
  assert.deepEqual([insights.coverage.withTranscript, insights.coverage.withModel, insights.coverage.withEffort, insights.coverage.attempts], [4, 4, 4, 15])
  assert.equal(insights.perDeliveredTicket.tickets, 1)
  assert.equal(insights.perDeliveredTicket.meanTokens, 3665 + 8550 + 12490 + 30700)
  assert.equal(insights.tickets['ETP-1'].delivered, true)
  assert.equal(insights.tickets['ETP-2'].delivered, false)
  assert.equal(stages.dev.cacheWriteShare, round4(1500 / (140 + 18000 + 1500)))
})
const round4 = value => Math.round(value * 10000) / 10000

test('classifier golden: ordered first match, versioned rules, no raw text in the residue', t => {
  const rules = loadRules()
  const cases = [
    ['Push refused: authorization does not match the board-state row 7', 'push-authorization-mismatch'],
    ['CI red on the pull request', 'ci-red'],
    ['HEAD is 1201 commits behind origin/develop', 'base-drift-conflict'],
    ['vitest: 3 tests failed', 'tests-failed'],
    ['Review CHANGES: 2 blockers', 'review-changes-requested'],
    ['Workflow redirected the stage', 'workflow-redirected'],
    ['Missing or invalid structured evidence', 'evidence-gap-structured'],
    ['Jira unreadable: no API token', 'missing-evidence-env'],
    ['Dagu run is stale', 'dagu-state-conflict'],
    ['PR #12 belongs to another ticket', 'pr-state-mismatch'],
    ['Something nobody wrote a rule for', 'unclassified'],
    ['', 'unclassified'],
  ]
  for (const [text, expected] of cases) assert.equal(classify(text, rules), expected, text)
  assert.match(rules.version, /^\d+\.\d+\.\d+$/)
  const insights = build(fixture(t))
  assert.deepEqual(insights.blockCauses.flows, {'evidence-gap-structured': 1, 'push-authorization-mismatch': 1})
  // An unclassified flow is reported by ticket and digest only.
  const paths = fixture(t)
  const flow = JSON.parse(readFileSync(join(paths.crew, 'flows', 'ETP-2.json'), 'utf8'))
  flow.handoff = 'Totally unexpected wording with a secret value'
  flow.reason = 'odd'
  writeFileSync(join(paths.crew, 'flows', 'ETP-2.json'), JSON.stringify(flow))
  const residue = build(paths).blockCauses.unclassified
  assert.equal(residue.length, 1)
  assert.deepEqual(Object.keys(residue[0]).sort(), ['flow', 'sha256', 'ticket'])
  assert.doesNotMatch(JSON.stringify(residue), /secret/)
  assert.match(residue[0].sha256, /^[a-f0-9]{64}$/)
})

test('detectors respect thresholds and minimum samples, and point at evidence', t => {
  const paths = fixture(t)
  const rules = relaxed()
  const ids = insights => insights.recommendations.map(rec => rec.id)
  const base = build(paths, rules)
  assert.ok(ids(base).includes('fpy-low/push/none'))
  const rec = base.recommendations.find(item => item.id === 'fpy-low/push/none')
  assert.deepEqual([rec.value, rec.threshold, rec.n, rec.lifecycle], [0, 0.8, 3, true])
  assert.deepEqual(rec.evidence.map(item => item.attemptId), ['a-push-1', 'b-push-1', 'e-push-1'])
  assert.deepEqual(Object.keys(rec.evidence[0]).sort(), ['attemptId', 'file', 'index', 'sessionId', 'ticket'])
  assert.equal(rec.success.metric, 'fpy')
  assert.ok(ids(base).includes('peak-input-over-cap/dev/none'))
  assert.ok(ids(base).some(id => id.startsWith('telemetry-gap/')))
  // Ranks are dense and ordered by score.
  assert.deepEqual(base.recommendations.map(item => item.rank), base.recommendations.map((_, i) => i + 1))
  assert.ok(base.recommendations.every((item, i, list) => i === 0 || list[i - 1].score >= item.score))

  const strict = relaxed()
  strict.detectors['fpy-low'].minN = 4
  assert.equal(ids(build(paths, strict)).includes('fpy-low/push/none'), false)
  const lenient = relaxed()
  lenient.detectors['fpy-low'].threshold = 0
  assert.equal(ids(build(paths, lenient)).some(id => id.startsWith('fpy-low/')), false)
  const off = relaxed()
  off.detectors['peak-input-over-cap'].enabled = false
  assert.equal(ids(build(paths, off)).some(id => id.startsWith('peak-input-over-cap')), false)
  const high = relaxed()
  high.detectors['peak-input-over-cap'].capTokens = 1e9
  assert.equal(ids(build(paths, high)).some(id => id.startsWith('peak-input-over-cap')), false)
})

test('CI settles a waiting attempt, the last terminal event wins, and a retry is not a first pass', t => {
  const rows = Object.fromEntries(build(fixture(t)).attempts.map(row => [row.attemptId, row]))
  assert.deepEqual([rows['a-push-2'].outcome, rows['a-push-2'].reason, rows['a-push-2'].runMin], ['succeeded', 'passed', 19])
  assert.deepEqual([rows['e-push-1'].outcome, rows['e-push-1'].reason, rows['e-push-1'].endedAt], ['failed', 'failed', '2026-12-23T11:30:00.000Z'])
  assert.deepEqual(rows['e-push-1'].source, {file: 'flows/ETP-5.json', index: 10})
  assert.equal(rows['e-push-2'].outcome, 'succeeded')
  // succeeded, then blocked: the later event decides.
  assert.deepEqual([rows['e-dev-1'].outcome, rows['e-dev-1'].endedAt, rows['e-dev-1'].ownerWaitMin], ['blocked', '2026-12-23T08:25:00.000Z', 95])
  const rules = relaxed()
  const timeout = (reason) => buildInsights({files: [{path: 'flows/ETP-9.json', raw: Buffer.from(JSON.stringify({session: 'ETP-9', timeline: [
    {at: '2026-12-24T10:00:00.000Z', event: 'queued', attemptId: 'x', status: 'push'}, {at: '2026-12-24T10:01:00.000Z', event: 'waiting-ci', attemptId: 'x', status: 'push'},
    {at: '2026-12-24T10:05:00.000Z', event: 'ci-result', attemptId: 'x', status: 'push', reason}]}))}], rules, window: parseWindow()}).attempts[0]
  assert.equal(timeout('timeout').outcome, 'blocked')
  assert.equal(timeout('passed').outcome, 'succeeded')
  assert.equal(build(fixture(t)).attempts.find(row => row.attemptId === 'a-push-1').outcome, 'blocked')
})

test('an attempt that waits for a person is not open or failed, and the wait is not agent time', () => {
  const event = (minute, name, attemptId) => ({at: `2026-12-24T10:${minute}:00.000Z`, event: name, attemptId, status: 'design'})
  const rows = (...timeline) => Object.fromEntries(buildInsights({rules: relaxed(), window: parseWindow(), files: [{path: 'flows/ETP-9.json',
    raw: Buffer.from(JSON.stringify({session: 'ETP-9', timeline}))}]}).attempts.map(row => [row.attemptId, [row.outcome, row.runMin]]))
  const first = [event('00', 'queued', 'a'), event('01', 'running', 'a'), event('05', 'waiting-human', 'a')]
  assert.deepEqual(rows(...first), {a: ['waiting-human', 4]})
  assert.deepEqual(rows(...first, event('35', 'human-answer', 'a'), event('36', 'queued', 'b'), event('37', 'running', 'b'),
    event('39', 'waiting-human', 'b'), event('55', 'plan-approved', 'b'), event('56', 'succeeded', 'b')),
  {a: ['answered', 4], b: ['succeeded', 2]})
})

test('first-pass yield counts only the attempt that opened the stage, also inside a window', t => {
  const paths = fixture(t)
  const since = parseWindow({since: '2026-12-23T09:00:00Z'})
  const windowed = build(paths, relaxed(), since)
  // ETP-5's e-dev-2 and e-push-2 are retries: their first attempts are before the window.
  assert.deepEqual(windowed.attempts.map(row => row.attemptId), ['e-dev-2', 'e-push-1', 'e-push-2'])
  assert.deepEqual(windowed.stages.dev.firstPass, {tickets: 0, passed: 0, fpy: null})
  assert.deepEqual(windowed.stages.push.firstPass, {tickets: 1, passed: 0, fpy: 0})
  assert.equal(windowed.recommendations.some(rec => rec.id === 'fpy-low/dev/none'), false)
})

test('free-text reasons never reach the output and unreadable timestamps are counted, not measured', t => {
  const paths = fixture(t)
  const insights = build(paths)
  const text = stringify(insights)
  assert.doesNotMatch(text, /private\/file|someone/)
  assert.match(insights.attempts.find(row => row.attemptId === 'e-dev-1').reason, /^sha256:[a-f0-9]{16}$/)
  assert.equal(insights.attempts.find(row => row.attemptId === 'a-dev-1').reason, 'Missing or invalid structured evidence')
  assert.equal(insights.attempts.some(row => row.attemptId === 'f-ctx-1'), false)
  assert.equal(insights.coverage.invalidTimestamps, 1)
  assert.equal(insights.stages.context.attempts, 2)
})

test('a trial is closed, not judged, when the rules version changes, and unclassified causes never open one', t => {
  const insights = build(fixture(t))
  const rules = loadRules()
  const now = Date.parse('2026-12-25T00:00:00Z')
  const [plan] = insightPlans(insights.recommendations.filter(rec => rec.detector === 'fpy-low'), insights.attempts, [], now, rules)
  assert.equal(plan.criterion.rulesVersion, rules.version)
  const changed = insightPlans([], insights.attempts, [plan], now + 1000, {...rules, version: '9.9.9'})[0]
  assert.deepEqual([changed.status, changed.closeReason], ['expired', 'rules-version-changed'])
  assert.equal(insightPlans([], insights.attempts, [plan], now + 1000, rules)[0].status, 'trial')
  const unclassified = {id: 'block-cause-dominant/push/unclassified', detector: 'block-cause-dominant', stage: 'push', cause: 'unclassified', lifecycle: true,
    success: {metric: 'causeRate', comparator: 'lte', targetRatio: 0.5, minN: 3}, value: 0.5, stageRate: 0.4, n: 4, tickets: []}
  assert.deepEqual(insightPlans([unclassified], [], [], now, rules), [])
})

test('block-cause and owner-wait detectors rank the dominant cause and carry a relative target', t => {
  const paths = fixture(t)
  const timeline = []
  const times = [['10:00', '10:10'], ['15:00', '15:10'], ['20:00', '20:10']]
  times.forEach(([queued, end], i) => timeline.push(
    {at: `2026-12-23T${queued}:00.000Z`, step: 5, session: 'ETP-4', agent: 'shipper', event: 'queued', attemptId: `d-push-${i}`, status: 'push'},
    {at: `2026-12-23T${queued}:30.000Z`, step: 5, session: 'ETP-4', agent: 'shipper', event: 'running', attemptId: `d-push-${i}`, status: 'push'},
    {at: `2026-12-23T${end}:00.000Z`, step: 5, session: 'ETP-4', agent: 'shipper', event: 'blocked', attemptId: `d-push-${i}`, status: 'push', reason: 'Push refused: authorization mismatch'}))
  writeFileSync(join(paths.crew, 'flows', 'ETP-4.json'), JSON.stringify({task: 'ETP-4', session: 'ETP-4', status: 'blocked', reason: 'Push refused', handoff: 'Push refused: authorization mismatch', timeline}))
  const insights = build(paths)
  const cause = insights.recommendations.find(rec => rec.id === 'block-cause-dominant/push/push-authorization-mismatch')
  assert.ok(cause)
  assert.deepEqual([cause.n, cause.cause, cause.stage], [4, 'push-authorization-mismatch', 'push'])
  assert.equal(cause.success.targetRatio, 0.5)
  assert.ok(cause.evidence.every(item => item.file.startsWith('flows/')))
  const wait = insights.recommendations.find(rec => rec.id === 'owner-wait-share/push/none')
  assert.ok(wait)
  assert.ok(wait.value > wait.threshold)
  const [plan] = insightPlans([cause], insights.attempts, [], Date.parse('2026-12-24T00:00:00Z'), loadRules())
  assert.equal(plan.key, cause.id)
  assert.equal(plan.criterion.target, Math.round(cause.stageRate * 0.5 * 10000) / 10000)
  assert.equal(plan.criterion.cause, 'push-authorization-mismatch')
})

test('a window selects attempts by their start and is part of the output', t => {
  const paths = fixture(t)
  const day21 = build(paths, relaxed(), parseWindow({since: '2026-12-21T00:00:00Z', until: '2026-12-22T00:00:00Z'}))
  assert.deepEqual(day21.attempts.map(row => row.attemptId), ['b-ctx-1', 'b-push-1'])
  assert.equal(day21.window.since, '2026-12-21T00:00:00.000Z')
  assert.equal(day21.window.observedFirst, '2026-12-21T09:00:00.000Z')
  assert.throws(() => parseWindow({since: 'yesterday'}), /Invalid --since/)
  assert.throws(() => parseWindow({since: '2026-12-22T00:00:00Z', until: '2026-12-21T00:00:00Z'}), /before/)
  // A session shared with an attempt outside the window is still split correctly.
  const late = build(paths, relaxed(), parseWindow({since: '2026-12-20T12:00:00Z', until: '2026-12-20T14:00:00Z'}))
  assert.deepEqual(late.attempts.find(row => row.attemptId === 'a-dev-2').tokens.total, 12490)
})

test('the per-ticket fact sheet carries attempts, models, tokens, causes and returns', t => {
  const insights = build(fixture(t))
  const sheet = ticketFactSheet(insights, 'ETP-1')
  assert.equal(sheet.ticket, 'ETP-1')
  assert.equal(sheet.attempts.length, 6)
  assert.deepEqual(sheet.summary.models, ['claude-sonnet-5-6', 'gpt-6.3-astra'])
  assert.deepEqual(sheet.summary.efforts, ['high', 'medium', 'xhigh'])
  assert.equal(sheet.summary.costUsd, 2.5)
  assert.equal(ticketFactSheet(insights, 'ETP-404'), null)
  assert.equal(sheet.inputHash, insights.inputHash)
  assert.match(renderMarkdown(insights), /## Recommendations/)
})

test('fingerprint changes with transcripts and rules inputs but not with time', t => {
  const paths = fixture(t)
  const first = fingerprint(paths.crew, {home: paths.home})
  assert.equal(fingerprint(paths.crew, {home: paths.home}), first)
  const claude = join(paths.home, '.claude', 'projects', '-synthetic-project', `${sessions.dev}.jsonl`)
  writeFileSync(claude, readFileSync(claude, 'utf8') + JSON.stringify({type: 'user', timestamp: '2026-12-20T14:00:00.000Z', message: {content: 'x'}}) + '\n')
  assert.notEqual(fingerprint(paths.crew, {home: paths.home}), first)
})

test('improvement lifecycle: insight recommendations open a trial and a before/after comparison closes it', t => {
  const paths = fixture(t)
  const insights = build(paths)
  const rules = loadRules()
  const now = Date.parse('2026-12-23T00:00:00Z')
  const plans = insightPlans(insights.recommendations, insights.attempts, [], now, rules)
  assert.ok(plans.length > 0 && plans.length <= 3)
  const plan = plans.find(item => item.key.startsWith('fpy-low/'))
  assert.ok(plan, 'fpy-low is eligible at the relaxed minimum')
  assert.equal(plan.status, 'trial')
  assert.equal(plan.kind, 'insight-fpy-low')
  assert.ok(plan.criterion.minN >= 3)
  assert.equal(plan.criterion.target, 0.8)
  assert.equal(plan.criterion.metric, 'fpy')
  // No new plan while one is open; the trial stays open below the minimum sample.
  assert.equal(insightPlans(insights.recommendations, insights.attempts, plans, now + 1000, rules).filter(item => item.key === plan.key).length, 1)
  const attempt = (ticket, stage, outcome, minute) => ({attemptId: `${ticket}-${stage}-${outcome}`, ticket, stage, outcome, tryIndex: 0, queuedAt: new Date(now + minute * 60000).toISOString(),
    runMin: 1, queueMin: 1, ownerWaitMin: null, retries: 0})
  const trialPlan = {...plan, criterion: {...plan.criterion, stage: 'dev', metric: 'fpy', minN: 3, target: 0.8, comparator: 'gte'}, key: 'fpy-low/dev/none'}
  const settle = (outcomes) => insightPlans([], outcomes.map((outcome, i) => attempt(`ETP-${100 + i}`, 'dev', outcome, i + 1)), [trialPlan], now + 3600000, rules)[0]
  assert.equal(settle(['succeeded', 'succeeded']).status, 'trial')
  assert.equal(settle(['succeeded', 'succeeded', 'succeeded']).status, 'review')
  const withdrawn = settle(['succeeded', 'blocked', 'blocked'])
  assert.equal(withdrawn.status, 'withdrawn')
  assert.equal(withdrawn.after.runs, 3)
  // Samples queued before the trial began never count.
  assert.equal(insightPlans([], [attempt('ETP-1', 'dev', 'succeeded', -10), attempt('ETP-2', 'dev', 'succeeded', -9), attempt('ETP-3', 'dev', 'succeeded', -8)], [trialPlan], now + 3600000, rules)[0].status, 'trial')
  assert.equal(insightPlans([], [], [trialPlan], now + 31 * 86400000, rules)[0].status, 'expired')
})

test('writes insights.json and insights.md, byte-identical across runs', t => {
  const paths = fixture(t)
  const out = join(paths.root, 'out')
  writeInsights(out, computeInsights(paths.crew, {home: paths.home}))
  const first = readFileSync(join(out, 'insights.json'), 'utf8')
  writeInsights(out, computeInsights(paths.crew, {home: paths.home}))
  assert.equal(readFileSync(join(out, 'insights.json'), 'utf8'), first)
  assert.match(readFileSync(join(out, 'insights.md'), 'utf8'), /^# Crew usage insights/)
})

test('a local stage attempt counts as zero usage and does not lower coverage', () => {
  const event = (minute, name, attemptId, step) => ({at: `2026-12-24T10:${minute}:00.000Z`, event: name, attemptId, step, status: step === 1 ? 'dev' : 'sync', sessionId: attemptId})
  const flow = (session, timeline) => ({path: `flows/${session}.json`, raw: Buffer.from(JSON.stringify({session, steps: [{status: 'dev'}, {status: 'sync', engine: 'local'}], timeline}))})
  const insights = buildInsights({rules: relaxed(), window: parseWindow(), files: [
    flow('ETP-8', [event('00', 'queued', 'local-1', 2), event('01', 'succeeded', 'local-1', 2)]),
    flow('ETP-9', [event('00', 'queued', 'local-2', 2), event('01', 'succeeded', 'local-2', 2), event('02', 'queued', 'model-1', 1)])]})
  const row = insights.attempts.find(item => item.attemptId === 'local-1')
  assert.deepEqual([row.provider, row.tokens.total, row.costUsd], ['local', 0, 0])
  assert.deepEqual([insights.tickets['ETP-8'].costUsd, insights.tickets['ETP-8'].tokens.attempts], [0, 1])
  // The unknown usage of a model stage is not replaced by the zero of the local stage beside it.
  assert.deepEqual([insights.tickets['ETP-9'].costUsd, insights.tickets['ETP-9'].tokens.attempts], [null, 0])
  assert.equal(insights.coverage.transcriptRate, 0)
  assert.equal(insights.coverage.attempts, 3)
  const local = buildInsights({rules: relaxed(), window: parseWindow(), files: [flow('ETP-8', [event('00', 'queued', 'local-1', 2)])]})
  assert.equal(local.coverage.transcriptRate, 1)
  assert.equal(local.recommendations.some(item => item.detector === 'telemetry-gap'), false)
})

test('the agent attempt of an undecided local stage counts its real usage, and only the command attempt is local', t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'crew-fallback-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  const crew = join(root, '.crew'), claude = join(root, '.claude', 'projects', '-p')
  mkdirSync(join(crew, 'flows'), {recursive: true})
  mkdirSync(claude, {recursive: true})
  const command = '00000001-0000-4000-8000-000000000000', agent = '00000002-0000-4000-8000-000000000000'
  const event = (minute, name, id, extra) => ({at: `2026-12-24T10:${minute}:00.000Z`, event: name, attemptId: id, sessionId: id, status: 'sync', step: 1, ...extra})
  writeFileSync(join(crew, 'flows', 'ETP-1.json'), JSON.stringify({session: 'ETP-1', steps: [{status: 'sync', engine: 'local', fallback: true}],
    timeline: [event('00', 'queued', command), event('01', 'undecided', command), event('02', 'queued', agent, {fallback: true}),
      event('03', 'running', agent), event('05', 'succeeded', agent)]}))
  writeFileSync(join(claude, `${agent}.jsonl`), JSON.stringify({type: 'assistant', timestamp: '2026-12-24T10:04:00.000Z',
    message: {id: 'm1', model: 'claude-sonnet-5-6', usage: {input_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 10, output_tokens: 1}}}) + '\n')
  const insights = computeInsights(crew, {home: root})
  assert.deepEqual([insights.stages.sync.localAttempts, insights.stages.sync.tokensPerTicket.median], [1, 112])
  const rows = Object.fromEntries(insights.attempts.map(row => [row.attemptId, [row.outcome, row.tryIndex, row.tokens.total]]))
  assert.deepEqual(rows, {[command]: ['undecided', 0, 0], [agent]: ['succeeded', 0, 112]})
})

test('each stage reports its local attempts and its tokens per ticket, never counting unknown usage as zero', t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'crew-per-ticket-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  const crew = join(root, '.crew'), claude = join(root, '.claude', 'projects', '-p')
  mkdirSync(join(crew, 'flows'), {recursive: true})
  mkdirSync(claude, {recursive: true})
  const session = n => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`
  // Step 1 runs a model, step 2 is local, both in the stage `sync`.
  const steps = [{status: 'sync'}, {status: 'sync', engine: 'local'}]
  const tickets = {'ETP-1': [1], 'ETP-2': [2], 'ETP-3': [1], 'ETP-4': [2, 1]}
  let n = 0
  for (const [ticket, attempts] of Object.entries(tickets)) {
    const timeline = attempts.flatMap((step, i) => {
      const id = session(++n)
      return ['queued', 'running', 'succeeded'].map((event, j) =>
        ({at: `2026-12-24T1${i}:0${j}:00.000Z`, event, attemptId: id, sessionId: id, status: 'sync', step}))
    })
    writeFileSync(join(crew, 'flows', `${ticket}.json`), JSON.stringify({session: ticket, steps, timeline}))
  }
  // Only the model attempt of ETP-1 left a transcript.
  writeFileSync(join(claude, `${session(1)}.jsonl`), JSON.stringify({type: 'assistant', timestamp: '2026-12-24T10:01:30.000Z',
    message: {id: 'm1', model: 'claude-sonnet-5-6', usage: {input_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 10, output_tokens: 1}}}) + '\n')
  const insights = computeInsights(crew, {home: root})
  const stage = insights.stages.sync
  assert.deepEqual([stage.attempts, stage.tickets, stage.localAttempts], [5, 4, 2])
  // ETP-1 measured 112 and ETP-2 ran no model; ETP-3 and ETP-4 have unknown usage.
  assert.deepEqual(stage.tokensPerTicket, {n: 2, mean: 56, median: 0})
  assert.match(renderMarkdown(insights), /\| Local \| Tokens per ticket \|\n[-|]+\n\| sync \| 5 \|.*\| 2\/5 \| 0 \(2\/4\) \|\n/)
})

test('parses the command line strictly', () => {
  assert.deepEqual(parseInsightsArgs(['--since', '2026-01-01', '--ticket', 'ETP-5', '--json']),
    {json: true, write: true, since: '2026-01-01', until: null, ticket: 'ETP-5', out: null, home: null})
  assert.throws(() => parseInsightsArgs(['--bogus']), /Unknown option/)
  assert.throws(() => parseInsightsArgs(['--since']), /Expected a value/)
  assert.throws(() => parseInsightsArgs(['--ticket', 'not a ticket']), /ticket key/)
})

test('crew insights prints the report and writes only the canonical files', t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'crew-insights-cli-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  mkdirSync(join(root, 'project'))
  const init = spawnSync(process.execPath, [cli, 'init'], {cwd: join(root, 'project'), encoding: 'utf8'})
  assert.equal(init.status, 0, init.stderr)
  const paths = {root, ...writeFixture(root)}
  const run = (...args) => spawnSync(process.execPath, [cli, 'insights', '--state-root', paths.project, ...args], {encoding: 'utf8', env: {...process.env, CREW_SESSION: undefined}})
  const json = run('--home', paths.home, '--json')
  assert.equal(json.status, 0, json.stderr)
  assert.equal(JSON.parse(json.stdout).counts.attempts, 15)
  assert.equal(existsSync(join(paths.crew, 'optimization', 'insights.json')), true)
  assert.equal(run('--home', paths.home, '--json').stdout, json.stdout)
  const sheet = run('--home', paths.home, '--ticket', 'ETP-1', '--json')
  assert.equal(JSON.parse(sheet.stdout).ticket, 'ETP-1')
  const text = run('--home', paths.home, '--ticket', 'ETP-1', '--since', '2026-12-01T00:00:00Z')
  assert.match(text.stdout, /^# ETP-1/)
  assert.equal(run('--home', paths.home, '--ticket', 'ETP-404').status !== 0, true)
  const before = readFileSync(join(paths.crew, 'optimization', 'insights.json'), 'utf8')
  const filtered = run('--home', paths.home, '--since', '2026-12-21T00:00:00Z', '--json')
  assert.equal(JSON.parse(filtered.stdout).counts.attempts, 9)
  assert.equal(readFileSync(join(paths.crew, 'optimization', 'insights.json'), 'utf8'), before, 'a filtered run leaves the canonical report alone')
  const quiet = run('--home', paths.home, '--no-write', '--json', '--out', join(paths.root, 'elsewhere'))
  assert.equal(quiet.status, 0)
  assert.equal(existsSync(join(paths.root, 'elsewhere', 'insights.json')), false)
})
