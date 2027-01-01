import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadCases, readJson } from '../evals/lib/harness.mjs'
import { grade } from '../evals/lab/cases/reservas/check.mjs'
import { exportEvidence } from '../evals/lab/export.mjs'
import { cleanup, harness, here, prepare, revision, sha } from '../evals/lab/isolation.mjs'
import { install, model } from '../evals/lab/provider.mjs'
import { compare, seal, summary, totals } from '../evals/lab/report.mjs'
import { contract, measure } from '../evals/lab/run.mjs'

const factory = fileURLToPath(new URL('..', import.meta.url))
const cli = join(factory, 'evals/lab.mjs')
const [item] = loadCases(join(here, 'cases'), ['reservas'])

test('the original seed is a measured negative even when reserve(null) throws', () => {
  const source = Object.fromEntries(item.task.files.map(file => [file, readFileSync(join(item.path, 'seed', file), 'utf8')]))
  const checks = grade(source)
  assert.equal(checks['invalid-input'], false)
  assert.equal(checks['replay-after-sale'], false)
  assert.equal(checks.regression, false)
  assert.equal(checks.documentation, false)
})

// No history requirement on CI. Both commits contain an actual Factory CLI.
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'crew-lab-test-'))
  const repo = join(root, 'source')
  const temp = join(root, 'tmp')
  const bin = join(root, 'bin')
  const out = join(root, 'experiment')
  for (const dir of [repo, temp, bin]) mkdirSync(dir)
  const marker = join(root, 'real-provider')
  const env = { HOME: root, TMPDIR: temp, PATH: bin + delimiter + process.env.PATH,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', CI: '1',
    OPENAI_API_KEY: 'secret-marker', CREW_SESSION: 'prior-session', CREW_STATE_ROOT: root }
  for (const name of ['codex', 'claude']) {
    writeFileSync(join(bin, name), '#!' + process.execPath + '\nrequire("node:fs").writeFileSync(' +
      JSON.stringify(marker) + ',"called")\nprocess.exit(98)\n', { mode: 0o700 })
  }
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test',
    '-c', 'user.email=test@example.com', ...args], { cwd: repo, env, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main', '--template=')
  for (const name of ['bin', 'src', 'package.json']) cpSync(join(factory, name), join(repo, 'factory', name), { recursive: true })
  function commit(message) {
    git('add', 'factory')
    git('commit', '-qm', message)
    return git('rev-parse', 'HEAD')
  }
  const baseline = commit('Baseline')
  const engine = join(repo, 'factory/bin/crew.js')
  const original = readFileSync(engine, 'utf8')
  const guard = [
    'if (process.env.OPENAI_API_KEY || process.env.CREW_SESSION || process.env.CREW_STATE_ROOT) process.exit(90)',
    'if (process.argv[2] === "run") {',
    '  const fs = await import("node:fs")',
    '  if (fs.existsSync("check.mjs") || fs.existsSync("reference.patch") || fs.existsSync(".crew")) process.exit(91)',
    '}',
  ].join('\n')
  writeFileSync(engine, original.replace('\n', '\n' + guard + '\n'))
  const candidate = commit('Check isolation')
  writeFileSync(engine, 'throw Error("uncommitted engine must not run")')
  writeFileSync(join(repo, '.env'), 'secret-marker')
  const args = [cli, '--repo', repo, '--baseline', baseline, '--candidate', candidate, '--out', out, '--json']
  const options = { cwd: root, env, encoding: 'utf8', timeout: 90_000 }
  const invoke = (flags = [], status = 0, base = args) => {
    const result = spawnSync(process.execPath, [...base, ...flags], options)
    assert.equal(result.status, status, result.error?.message ?? (result.stderr + result.stdout))
    assert.doesNotMatch(result.stdout + result.stderr, /secret-marker|prior-session/)
    return result.stdout && JSON.parse(result.stdout)
  }
  t.after(() => {
    const invoked = existsSync(marker)
    rmSync(root, { recursive: true, force: true })
    assert.equal(invoked, false, 'the fixture must never resolve a provider on the caller PATH')
  })
  return { root, repo, temp, marker, out, git, baseline, candidate, engine, commit, args, options, invoke }
}

test('--ui follows each isolated run in its own Crew session and preserves the JSON result', async t => {
  const fx = setup(t)
  const marker = join(fx.root, 'browser-url')
  const launcher = join(fx.root, 'bin', process.platform === 'darwin' ? 'open' : 'xdg-open')
  writeFileSync(launcher, '#!' + process.execPath + '\nrequire("node:fs").writeFileSync(' +
    JSON.stringify(marker) + ',process.argv[2])\n', { mode: 0o700 })
  const done = new Promise(resolve => {
    execFile(process.execPath, [...fx.args, '--ui', '--fixture', 'repair'], fx.options,
      (error, stdout, stderr) => resolve({ error, stdout, stderr }))
  })
  const wait = () => new Promise(resolve => setTimeout(resolve, 50))
  const until = Date.now() + 20_000
  while (!existsSync(marker) && Date.now() < until) await wait()
  assert.ok(existsSync(marker), 'the browser must open before the experiment finishes')
  const url = new URL(readFileSync(marker, 'utf8'))
  assert.equal(url.hostname, '127.0.0.1')
  const get = (path, init) => fetch(new URL(path, url), init)
  const page = await (await get('/')).text()
  assert.match(page, /data-ui="project"/)
  assert.match(page, /data-observer/)
  assert.match(page, /id="task-gantt"/)
  assert.match(page, /id="thread-list"/)
  assert.equal((await get('/events', { method: 'POST' })).status, 403)
  assert.equal((await get('/events', { headers: { origin: 'https://example.com' } })).status, 403)
  assert.equal((await get('/manifest.json')).status, 404)
  assert.equal((await get('/report.html')).status, 404)
  const read = async () => (await get('/events')).json()
  let live = await read()
  while (!live.flows.some(flow => flow.status === 'running') && !live.finished && Date.now() < until) {
    await wait()
    live = await read()
  }
  const { error, stdout, stderr } = await done
  assert.ifError(error)
  assert.ok(stderr.includes(url.href))
  const report = JSON.parse(stdout)
  const ids = report.runs.map(run => run.runId)
  assert.equal(url.hash, '#ticket=' + ids[0])
  assert.equal(live.currentTask, ids[0])
  assert.equal(live.flows[0].status, 'running')
  const feed = await read()
  assert.equal(feed.finished, true)
  assert.equal(feed.reportReady, true)
  assert.equal(feed.currentTask, ids[1])
  assert.deepEqual(feed.progress.map(ticket => ticket.session), ids)
  assert.deepEqual(feed.flows.map(flow => flow.task), ids)
  const log = readFileSync(join(fx.out, 'progress.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  const seen = new Set()
  for (const flow of feed.flows) {
    assert.equal(flow.status, 'completed')
    assert.equal(flow.steps.length, 5)
    assert.deepEqual(flow.timeline, log.filter(row => row.session === flow.task))
    const starts = flow.timeline.filter(row => row.event === 'running')
    assert.deepEqual(starts.map(row => row.step), [1, 2, 3, 4, 2, 3, 4, 5])
    for (const row of starts) {
      assert.equal(seen.has(row.sessionId), false)
      seen.add(row.sessionId)
      assert.ok(feed.events.some(e => e.session === flow.task && e.sessionId === row.sessionId))
    }
    assert.ok(feed.events.some(e => e.session === flow.task && e.text.includes('7/7')))
  }
  assert.doesNotMatch(JSON.stringify(feed), /secret-marker|prior-session|\.dispatch|\.git\//)
  assert.equal((await get('/report.html')).status, 200)
})

test('runs exact revisions once, preserves evidence and joins only complete observations through each receipt', async t => {
  const fx = setup(t)
  const start = () => new Promise(resolve => {
    execFile(process.execPath, fx.args, fx.options, (error, stdout) => resolve({ code: error?.code ?? 0, stdout }))
  })
  const both = await Promise.all([start(), start()])
  assert.deepEqual(both.map(r => r.code).sort(), [0, 3])
  const report = JSON.parse(both.find(r => r.code === 0).stdout)
  assert.equal(report.config.provider, 'fixture')
  assert.equal(report.config.memory.mode, 'off')
  assert.equal(report.config.model, null)
  assert.deepEqual(report.runs.map(run => run.commit), [fx.baseline, fx.candidate])
  assert.equal(new Set(report.runs.map(run => run.engine)).size, 2)
  assert.equal(new Set(report.runs.map(run => run.worktree)).size, 2)
  assert.equal(new Set(report.runs.map(run => run.runId)).size, 2)
  assert.equal(new Set(report.runs.flatMap(run => run.attempts.map(a => a.session))).size, 6)
  for (const run of report.runs) {
    assert.equal(run.seed, item.base)
    assert.equal(run.phase, 'review')
    assert.equal(run.accepted, true)
    assert.equal(run.retries, 0)
    assert.equal(run.duplicates, 0)
    assert.deepEqual(run.attempts.map(a => a.role), ['plan', 'worker', 'review'])
    assert.equal(run.reviews[0].candidate, run.candidate.digest)
    for (const field of ['input', 'output', 'usd', 'interventions', 'avoidable', 'rescues']) assert.equal(run[field], null)
  }
  assert.equal(report.comparison.delta.avoidable, null)
  assert.deepEqual(readJson(join(fx.out, 'comparison.json')), report)
  const observations = join(fx.root, 'observer.json')
  const records = report.runs.map(({ runId, through }, i) => ({
    runId, through, coverage: 'complete',
    interventions: i === 0 ? [{ kind: 'assistance', seconds: 40, rescue: true, avoidable: true }] : [],
  }))
  writeFileSync(observations, JSON.stringify(records))
  const read = [cli, '--report', fx.out, '--json', '--observations', observations]
  const measured = fx.invoke([], 0, read)
  assert.equal(measured.comparison.baseline.rescues, 1)
  assert.equal(measured.comparison.candidate.interventions, 0)
  assert.equal(measured.comparison.delta.avoidable, -1)
  assert.equal(measured.comparison.delta.humanSeconds, -40)
  records[1].through = records[0].through
  writeFileSync(observations, JSON.stringify(records))
  fx.invoke([], 3, read)
  assert.deepEqual(compare(fx.out), report)
  assert.equal(fx.git('rev-parse', 'HEAD'), fx.candidate)
  assert.equal(readFileSync(fx.engine, 'utf8'), 'throw Error("uncommitted engine must not run")')
  assert.deepEqual(readdirSync(fx.temp), [])
  assert.ok(!existsSync(fx.marker))
  const evidence = readdirSync(fx.out).map(name => readFileSync(join(fx.out, name), 'utf8')).join('')
  assert.ok(!evidence.includes(fx.root))
  assert.doesNotMatch(evidence, /secret-marker|prior-session|reference.patch|service\.mjs/)
  const published = join(fx.root, 'published')
  const publish = [cli, '--report', fx.out, '--json', '--export', published]
  Object.assign(fx.options.env, { LAB_BASE: fx.baseline, LAB_HEAD: fx.baseline, GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '2' })
  fx.invoke([], 3, publish)
  assert.equal(existsSync(published), false)
  fx.options.env.LAB_HEAD = fx.candidate
  fx.invoke([], 0, publish)
  assert.deepEqual(readdirSync(published).sort(), ['receipts.json', 'report.html', 'report.md', 'test-results.json'])
  const exported = readJson(join(published, 'receipts.json'))
  assert.deepEqual(exported.actions, { run: '42', attempt: '2' })
  assert.equal(exported.runs[1].commit, fx.candidate)
  assert.equal(exported.runs[0].through, report.runs[0].through)
  const markdown = readFileSync(join(published, 'report.md'), 'utf8')
  const html = readFileSync(join(published, 'report.html'), 'utf8')
  assert.ok(html.includes('El control externo comparó las respuestas de cada entrega'))
  assert.ok(!html.includes('Factory detuvo al menos una entrega'))
  for (const expected of [fx.candidate, fx.baseline, 'Proveedor simulado', 'Aceptación completa', item.headline, item.base,
    'Sin dato', 'Ahorro sin medir', 'Próximo paso', 'width=device-width', '@media(max-width:', "default-src 'none'"]) {
    assert.ok(html.includes(expected), expected)
  }
  assert.doesNotMatch(html, /<(?:script|iframe|img|link)\b|https?:\/\//i)
  for (const [, file, data] of html.matchAll(/download="([^"]+)" href="data:application\/json;charset=utf-8,([^"]+)"/g)) {
    assert.deepEqual(JSON.parse(decodeURIComponent(data)), readJson(join(published, file)))
  }
  for (const expected of [fx.candidate, fx.baseline, 'Simulación', item.base, 'sin dato', '1/1 → 1/1']) {
    assert.ok(markdown.includes(expected))
  }
  const file = join(fx.out, report.runs[1].runId + '.json')
  const { sha256, ...receipt } = readJson(file)
  assert.equal(sha256, report.runs[1].through)
  receipt.attempts[0].session = report.runs[0].attempts[0].session
  rmSync(file)
  seal(file, receipt)
  assert.throws(() => compare(fx.out), /Sesión repetida/)
})

test('independent acceptance rejects a collision despite a green suite and an approving reviewer', t => {
  const { invoke, root } = setup(t)
  const report = invoke(['--fixture', 'false-positive'], 1)
  for (const run of report.runs) {
    assert.equal(run.visible, true)
    assert.equal(run.reviews[0].verdict, 'approved')
    assert.equal(run.accepted, false)
    assert.equal(run.checks['opaque-pairs'], false)
    assert.equal(run.checks.regression, true)
    assert.equal(run.checks.documentation, true)
  }
  assert.equal(report.comparison.baseline.accepted, 0)
  assert.equal(report.comparison.candidate.accepted, 0)
  const projected = join(root, 'shared')
  const stale = structuredClone(report)
  stale.config.rubric = sha('different external criteria')
  assert.throws(() => exportEvidence(stale, projected), /caso local/)
  assert.equal(existsSync(projected), false)
  report.runs[0].phase = 'secret-marker'
  report.runs[0].attempts[0].error = 'secret-marker'
  report.runs[0].checks.extra = 'secret-marker'
  report.config.key = 'secret-marker'
  exportEvidence(report, projected)
  const results = readJson(join(projected, 'test-results.json'))
  assert.match(readFileSync(join(projected, 'report.html'), 'utf8'), /Hubo rechazos/)
  assert.equal(results.tests[0].external['opaque-pairs'], false)
  assert.equal(results.tests[0].visible, true)
  for (const file of readdirSync(projected)) assert.doesNotMatch(readFileSync(join(projected, file), 'utf8'), /secret-marker/)
})

test('invalid-input records the first difference from the same acceptance pass and never copies the response', t => {
  const box = prepare(item, { entries: [] })
  t.after(() => cleanup(box))
  execFileSync('git', ['apply', join(item.path, 'reference.patch')], { cwd: box.repo, env: box.env })
  const reference = Object.fromEntries(item.task.files.map(name => [name, readFileSync(join(box.repo, name), 'utf8')]))
  for (const [from, to, expected] of [
    ['', '', null],
    ['request ?? {}', 'request', { step: 1, kind: 'unusable' }],
    ['value.trim()', 'value.length', { step: 7, kind: 'status' }],
    ['Number.isSafeInteger', 'Number.isInteger', { step: 6, kind: 'status' }],
    ['return { status: 400 }', 'if (request === null) stock--\n      return { status: 400 }', { step: 11, kind: 'status' }],
    ['return { status: 400 }', 'if (request === null) stock++\n      return { status: 400 }', { step: 11, kind: 'balance' }],
    ['return { status: 400 }', 'return request === null ? { status: 400, extra: "secret-marker" } : { status: 400 }',
      { step: 1, kind: 'shape' }],
  ]) {
    const files = { ...reference, 'service.mjs': reference['service.mjs'].replace(from, to) }
    const observed = []
    const checks = grade(files, detail => observed.push(detail))
    assert.deepEqual(observed, expected ? [expected] : [])
    assert.deepEqual(Object.keys(checks).sort(), Object.keys(item.acceptance).sort())
    assert.deepEqual(Object.keys(checks).filter(k => !checks[k]), expected ? ['invalid-input'] : [])
  }
})

test('an unsafe quantity is visible on the CLI, in the sealed trial and the shareable report without a replay', t => {
  const { invoke, root, out } = setup(t)
  const report = invoke(['--fixture', 'invalid-input'], 1)
  const expected = { step: 6, kind: 'status' }
  const version = () => readdirSync(out).sort().map(file => [file, sha(readFileSync(join(out, file)))])
  const before = version()
  const dir = join(root, 'published')
  const read = invoke([], 1, [cli, '--report', out, '--json', '--export', dir])
  assert.deepEqual(read, report)
  assert.deepEqual(version(), before)
  assert.match(summary(read), /paso 6 · cantidad fuera del rango seguro/)
  const tests = readJson(join(dir, 'test-results.json')).tests
  for (const [i, run] of read.runs.entries()) {
    assert.equal(run.accepted, false)
    assert.equal(run.visible, true)
    assert.equal(run.duplicates, 0)
    assert.equal(run.reviews.at(-1).verdict, 'approved')
    assert.equal(run.candidate.digest, run.reviews.at(-1).candidate)
    assert.deepEqual(run.inputFailure, expected)
    assert.deepEqual(tests[i].inputFailure, expected)
    assert.equal(tests[i].through, run.through)
    assert.deepEqual(Object.keys(tests[i].external).filter(k => !tests[i].external[k]), ['invalid-input'])
  }
  for (const name of ['report.html', 'report.md']) {
    const content = readFileSync(join(dir, name), 'utf8')
    assert.match(content, /paso 6 · cantidad fuera del rango seguro/)
    assert.match(content, /código de respuesta inesperado/)
  }
  for (const [index, patch] of [
    { inputFailure: { step: 6, kind: 'secret-marker' } },
    { inputFailure: { step: 0, kind: 'status' } },
    { inputFailure: { step: 12, kind: 'status' } },
    { inputFailure: { step: 6, kind: 'balance' } },
    { inputFailure: { step: 6, kind: 'toString' } },
    { inputFailure: { step: '6', kind: 'status' } },
    { inputFailure: undefined },
    { accepted: true },
    { accepted: null },
    { reason: 'check-exhausted' },
    { checks: { 'invalid-input': true } },
    { reviews: [] },
    { reviews: [{ verdict: 'approved', candidate: sha('another tree') }] },
  ].entries()) {
    const changed = structuredClone(read)
    Object.assign(changed.runs[0], patch)
    const path = join(root, 'sanitized-' + index)
    exportEvidence(changed, path)
    assert.equal(readJson(join(path, 'test-results.json')).tests[0].inputFailure, null)
    for (const file of readdirSync(path)) assert.doesNotMatch(readFileSync(join(path, file), 'utf8'), /secret-marker/)
  }
})

// Mutate only the simulated worker's answer, leaving the graded case and its seed intact.
function faultyAnswer(t, alter) {
  const fx = setup(t)
  for (const part of ['lab.mjs', 'chat.mjs', 'lab', 'lib']) {
    cpSync(join(factory, 'evals', part), join(fx.repo, 'factory/evals', part), { recursive: true })
  }
  const patch = join(fx.repo, 'factory/evals/lab/cases/reservas/reference.patch')
  const reference = readFileSync(patch, 'utf8')
  const fault = alter(reference)
  assert.notEqual(fault, reference)
  writeFileSync(patch, fault)
  const args = [join(fx.repo, 'factory/evals/lab.mjs'), ...fx.args.slice(1)]
  const report = fx.invoke([], 1, args)
  assert.ok(report.comparison)
  assert.equal(report.runs.length, 2)
  for (const run of report.runs) {
    assert.equal(run.visible, true)
    assert.equal(run.reviews[0].verdict, 'approved')
    assert.equal(run.accepted, false)
    assert.equal(run.reason, 'acceptance-failed')
    assert.equal(run.duplicates, 0)
  }
  return report.runs.map(run => Object.keys(run.checks).filter(key => !run.checks[key]))
}

test('two live inventories cannot share state even when each constructor resets the module', t => {
  const failed = faultyAnswer(t, patch => patch.replace('+1,20 @@', '+1,22 @@')
    .replace(' export function createInventory(stock) {', [
      '-export function createInventory(stock) {',
      '+let stock, orders',
      '+export function createInventory(initial) {',
      '+  stock = initial',
    ].join('\n')).replace('+  const orders =', '+  orders ='))
  assert.deepEqual(failed, [['instance-isolation'], ['instance-isolation']])
})

test('a constructor exception in a hidden case rejects the answer and preserves the second arm', t => {
  const failed = faultyAnswer(t, patch => patch.replace('+1,20 @@', '+1,21 @@')
    .replace('+  const orders =', "+  if (stock === 7) throw Error('bad stock')\n+  const orders ="))
  assert.deepEqual(failed, [['opaque-pairs'], ['opaque-pairs']])
})

test('an unserializable response is a bad answer, not an infrastructure failure', () => {
  const checks = grade({
    'service.mjs': 'export function createInventory() { return () => ({ status: 201, remaining: 1n }) }',
    'README.md': '', 'regression.json': '[]',
  })
  assert.equal(checks['instance-isolation'], false)
  assert.equal(checks['invalid-input'], false)
})

test('the PR job publishes one pinned offline pair with an HTML download and a separate evidence archive', () => {
  const workflow = readFileSync(join(factory, '../.github/workflows/learning-lab.yml'), 'utf8')
  assert.doesNotMatch(workflow, /--live|pull_request_target|secrets\.|: write\b|overwrite: true/)
  assert.match(workflow, /permissions:\n  contents: read/)
  assert.match(workflow, /persist-credentials: false/)
  assert.equal(workflow.match(/--fixture reference/g).length, 1)
  assert.match(workflow, /--baseline "\$LAB_BASE" --candidate "\$LAB_HEAD"/)
  assert.equal(workflow.match(/uses: actions\/upload-artifact@[0-9a-f]{40} /g).length, 2)
  assert.match(workflow, /crew-lab-\$GITHUB_RUN_ID-\$GITHUB_RUN_ATTEMPT-\$LAB_HEAD\.html/)
  assert.match(workflow, /archive: false/)
  assert.match(workflow, /steps\.html\.outputs\.artifact-url/)
  assert.match(workflow, /name: crew-lab-.*github\.run_id.*github\.run_attempt.*env\.LAB_HEAD/)
  assert.match(workflow, /artifact-url/)
  assert.match(workflow, /GITHUB_STEP_SUMMARY/)
  const files = workflow.split('          path: |\n')[1].split('          if-no-files-found:')[0]
  assert.deepEqual(files.trim().split('\n').map(line => line.split('/').pop()), ['report.md', 'receipts.json', 'test-results.json'])
})

test('a review that requests changes consumes the budget without creating a second run', t => {
  const { invoke } = setup(t)
  const report = invoke(['--fixture', 'repair', '--attempts', '1'], 1)
  for (const run of report.runs) {
    assert.equal(run.reason, 'review-exhausted')
    assert.equal(run.phase, 'paused')
    assert.equal(run.visible, true)
    assert.equal(run.checks, null)
    assert.equal(run.accepted, false)
    assert.equal(run.attempts.length, 3)
    assert.equal(run.retries, 0)
    assert.equal(run.duplicates, 0)
  }
})

test('review evidence for different bytes leaves acceptance unknown and the second slot unstarted', t => {
  const { invoke, engine, git, commit, args } = setup(t)
  writeFileSync(engine, git('show', 'HEAD:factory/bin/crew.js') + '\n' + [
    'import { readFileSync as readState, writeFileSync as writeState } from "node:fs"',
    'process.on("exit", () => {',
    '  if (process.argv[2] !== "run") return',
    '  const path = ".git/crew-runs/" + JSON.parse(readState(process.argv[3])).id + "/state.json"',
    '  const state = JSON.parse(readState(path))',
    '  state.lastReview.candidate.digest = "different"',
    '  writeState(path, JSON.stringify(state))',
    '})',
  ].join('\n'))
  const flags = [...args]
  flags[flags.indexOf('--baseline') + 1] = commit('Invalidate approval')
  const report = invoke([], 2, flags)
  assert.equal(report.runs[0].accepted, null)
  assert.equal(report.runs[0].reason, 'delivery-unconfirmed')
  assert.equal(report.runs[1].reason, 'not-started')
  assert.equal(report.comparison, null)
})

test('repeats on clean seeds in alternating order with one pinned lesson and bounded native corrections', t => {
  const { invoke, root, out } = setup(t)
  const file = join(root, 'lesson.json')
  const memory = { approved: true, approvedBy: 'operator', evidence: 'owner-review', lesson: 'private-lesson-marker' }
  const bytes = JSON.stringify(memory)
  writeFileSync(file, bytes)
  const flags = ['--approved-memory', file, '--memory-sha256']
  invoke([...flags, sha('stale')], 3)
  writeFileSync(file, JSON.stringify({ ...memory, approved: false }))
  invoke([...flags, sha(readFileSync(file))], 3)
  writeFileSync(file, bytes)
  const report = invoke([...flags, sha(bytes), '--fixture', 'repair', '--repeat', '2'])
  assert.deepEqual(report.config.memory, { mode: 'approved', digest: sha(bytes) })
  assert.deepEqual(report.runs.map(run => run.arm), ['baseline', 'candidate', 'candidate', 'baseline'])
  assert.equal(new Set(report.runs.flatMap(run => run.attempts.map(a => a.session))).size, 20)
  for (const run of report.runs) {
    assert.equal(run.accepted, true)
    assert.equal(run.retries, 1)
    assert.equal(run.duplicates, 0)
    assert.deepEqual(run.reviews.map(review => review.verdict), ['changes-requested', 'approved'])
    assert.notEqual(run.reviews[0].candidate, run.reviews[1].candidate)
  }
  for (const name of readdirSync(out)) assert.ok(!readFileSync(join(out, name), 'utf8').includes(memory.lesson))
})

test('uncertain execution stops the pair, keeps its claim and supports read-only recovery', t => {
  const { invoke, root, engine, commit, out, args, temp } = setup(t)
  const marker = join(root, 'starts')
  writeFileSync(engine, 'import { appendFileSync } from "node:fs"\nappendFileSync(' + JSON.stringify(marker) +
    ', "started")\nsetTimeout(() => {}, 60000)\n')
  const slow = commit('Simulate an interrupted launch')
  const flags = [...args]
  flags[flags.indexOf('--baseline') + 1] = slow
  const report = invoke(['--timeout', '2'], 2, flags)
  assert.equal(report.runs[0].reason, 'timeout')
  assert.equal(report.runs[0].accepted, null)
  assert.equal(report.runs[0].retries, null)
  assert.equal(report.runs[1].reason, 'not-started')
  assert.equal(report.comparison, null)
  const receipt = join(out, report.runs[0].runId + '.json')
  rmSync(receipt)
  const recovered = invoke([], 2, [cli, '--report', out, '--json'])
  assert.equal(recovered.runs[0].reason, 'unconfirmed')
  assert.equal(recovered.comparison, null)
  invoke([], 3, flags)
  assert.equal(readFileSync(marker, 'utf8'), 'started')
  assert.deepEqual(readdirSync(temp), [])
  const view = join(root, 'incomplete-view')
  exportEvidence(recovered, view)
  const html = readFileSync(join(view, 'report.html'), 'utf8')
  assert.match(html, /Resultado incompleto/)
  assert.match(html, /Sin iniciar/)
  assert.match(html, /reserva sin resultado confirmado/)
  writeFileSync(receipt, '{"accepted":true}')
  assert.throws(() => compare(out), /alterado/)
  rmSync(receipt)
  seal(receipt, { ...report.runs[0], manifest: 'another-pair' })
  assert.throws(() => compare(out), /fuera del experimento/)
})

test('rejects moving refs, invalid cases, unsafe output, invalid budgets and inference in CI before dispatch', t => {
  const { invoke, args, marker, out, git, repo } = setup(t)
  const nested = [...args]
  nested[nested.indexOf('--out') + 1] = join(repo, 'receipts')
  invoke([], 3, nested)
  assert.equal(existsSync(join(repo, 'receipts')), false)
  for (const input of ['main', 'HEAD', '1234', git('rev-parse', 'HEAD:factory/package.json')]) {
    const flags = [...args]
    flags[flags.indexOf('--candidate') + 1] = input
    invoke([], 3, flags)
  }
  for (const flags of [['--live'], ['--live', '--fixture', 'repair'], ['--case', '../reservas'],
    ['--timeout', '0'], ['--attempts', '3'], ['--repeat', '11'], ['--approved-memory', 'missing']]) invoke(flags, 3)
  assert.equal(existsSync(out), false)
  assert.equal(existsSync(marker), false)
  assert.equal(totals([{ input: 5, usd: 0 }, { input: null, usd: null }]).usd, null)
  assert.equal(totals([{ input: 5 }, { input: null }]).input, null)
})

test('clean seed has one commit and no upstream, rejects a wrong pin, symlinks and editable checks', t => {
  const fx = setup(t)
  const rev = revision(fx.repo, fx.baseline)
  const box = prepare(item, rev)
  try {
    const git = (...args) => execFileSync('git', args, { cwd: box.repo, env: box.env, encoding: 'utf8' }).trim()
    assert.equal(git('rev-list', '--count', 'HEAD'), '1')
    assert.equal(git('rev-parse', 'HEAD'), item.base)
    assert.equal(git('remote'), '')
    assert.equal(git('status', '--porcelain'), '')
    assert.deepEqual(readdirSync(box.repo).sort(), ['.git', ...readdirSync(join(item.path, 'seed')).sort()])
    assert.ok(!JSON.stringify(box.env).includes('CODEX_HOME'))
  } finally {
    cleanup(box)
  }
  assert.throws(() => prepare({ ...item, base: fx.baseline }, rev), /semilla/)
  assert.throws(() => prepare({ ...item, task: { ...item.task, files: ['verify.mjs'] } }, rev), /checks/)
  const path = join(fx.root, 'case')
  cpSync(item.path, path, { recursive: true })
  symlinkSync(fx.engine, join(path, 'seed/leak'))
  assert.throws(() => prepare({ ...item, path }, rev), /enlaces/)
})

test('text adapter enforces files and call limit with a fake binary and no provider login', t => {
  const fx = setup(t)
  const box = prepare(item, revision(fx.repo, fx.baseline))
  try {
    const path = join(fx.root, 'simulator')
    const fake = '#!' + process.execPath + '\n' + [
      'const fs = require("node:fs")',
      'const args = process.argv.slice(2)',
      'const input = fs.readFileSync(0, "utf8")',
      'for (const option of ["sqlite_home", "log_dir"]) {',
      '  const value = args.find(arg => arg.startsWith(option + "="))',
      '  if (!value || JSON.parse(value.slice(option.length + 1)) !== process.cwd()) process.exit(98)',
      '}',
      'if (!args.includes("--ephemeral") || !args.includes("--ignore-user-config") || !args.includes("read-only") ||',
      '    !args.includes("shell_tool") || !input.includes("service.mjs") || input.includes("opaque-pairs") ||',
      '    process.env.OPENAI_API_KEY || process.env.CREW_SESSION || fs.existsSync("service.mjs")) process.exit(99)',
      'console.log(JSON.stringify({type:"thread.started",thread_id:require("node:crypto").randomUUID()}))',
      'const text = args.includes("--output-schema") ? JSON.stringify({"../escape":"bad"}) : "plan"',
      'console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text}}))',
      'console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:17,output_tokens:8}}))',
    ].join('\n')
    writeFileSync(path, fake, { mode: 0o700 })
    install(box, item, { maxCalls: 3 }, { path, binary: sha(fake), auth: fx.root })
    const call = worker => spawnSync(join(box.bin, 'codex'), ['exec', '--json', '--ephemeral', '--model=' + model,
      '--sandbox', ...(worker ? ['workspace-write', '-c', 'sandbox_workspace_write.network_access=false'] : ['read-only']), '-'],
    { cwd: box.repo, env: box.env, input: worker ? 'Implement the task' : 'Inspect this worktree', encoding: 'utf8' })
    const plan = call(false)
    assert.equal(plan.status, 0, plan.stderr)
    assert.match(plan.stdout, /input_tokens":17/)
    assert.equal(call(true).status, 97)
    assert.equal(readJson(join(box.root, '2.error')).reason, 'invalid-edits')
    assert.equal(readJson(join(box.root, '2.usage')).input, 17)
    assert.equal(call(true).status, 97)
    assert.equal(existsSync(join(box.root, '3.dispatch')), false)
    assert.equal(existsSync(join(box.root, 'escape')), false)
  } finally {
    cleanup(box)
  }
})

test('provider diagnostics preserve observed turn events and separate an alias warning from a fatal error', async t => {
  const fx = setup(t)
  const rev = revision(fx.repo, fx.baseline)
  const path = join(fx.root, 'diagnostic-stub')
  const id = randomUUID()
  const warning = 'WARNING: proceeding, even though we could not create PATH aliases: Read-only file system (os error 30)'
  async function simulate(events, diagnostic = '') {
    const fake = '#!' + process.execPath + '\n' + [
      'require("node:fs").readFileSync(0)',
      'console.error(' + JSON.stringify(warning + '\n' + diagnostic) + ')',
      ...events.map(event => 'console.log(' + JSON.stringify(JSON.stringify(event)) + ')'),
      'process.exitCode = 1',
    ].join('\n')
    writeFileSync(path, fake, { mode: 0o700 })
    const trial = await measure(item, rev, { id: 'lab-' + randomUUID(), ...contract(item, 1) },
      { maxCalls: 3, timeoutSeconds: 30, harness: harness(item) }, { path, binary: sha(fake), auth: fx.root })
    assert.equal(trial.accepted, null)
    assert.equal(trial.attempts.length, 1)
    assert.equal(trial.attempts[0].finishedAt, null)
    assert.equal(trial.attempts[0].provider.aliasWarning, true)
    assert.equal(trial.attempts[0].provider.exitCode, 1)
    assert.ok(Date.parse(trial.attempts[0].provider.returnedAt))
    assert.ok(!JSON.stringify(trial).includes(id))
    assert.doesNotMatch(JSON.stringify(trial), /secret-marker/)
    return trial.attempts[0]
  }
  const unknown = await simulate([], 'ERROR: secret-marker')
  assert.equal(unknown.error, 'provider-exit')
  assert.equal(unknown.provider.turn, 'unconfirmed')
  assert.equal(unknown.session, null)
  assert.equal(unknown.input, null)
  const start = [{ type: 'thread.started', thread_id: id }, { type: 'turn.started' }]
  const failed = await simulate([...start, { type: 'turn.failed', error: { message: '401 Unauthorized secret-marker' } }])
  assert.equal(failed.error, 'authentication')
  assert.equal(failed.provider.turn, 'failed')
  assert.equal(failed.session, sha(id))
  const interrupted = await simulate(start, 'ERROR: Read-only file system (os error 30)')
  assert.equal(interrupted.error, 'provider-filesystem')
  assert.equal(interrupted.provider.turn, 'started')
  const completed = await simulate([...start, { type: 'turn.completed', usage: { input_tokens: 19, output_tokens: 3 } }])
  assert.equal(completed.provider.turn, 'completed')
  assert.equal(completed.input, 19)
  assert.equal(completed.output, 3)
  assert.equal(completed.usd, null)
})
