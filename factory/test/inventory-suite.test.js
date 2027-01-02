import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { fingerprint, flatTree, readFiles } from '../evals/lab/isolation.mjs'

const factory = fileURLToPath(new URL('..', import.meta.url))
const cli = join(factory, 'evals/lab.mjs')
const seed = join(factory, 'evals/lab/inventory/project/seed')

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'crew-inventory-test-'))
  const repo = join(root, 'engine')
  const bin = join(root, 'bin')
  const temp = join(root, 'tmp')
  const home = join(root, 'home')
  const marker = join(root, 'unexpected-provider')
  t.after(() => {
    const invoked = existsSync(marker)
    rmSync(root, { recursive: true, force: true })
    assert.equal(invoked, false)
  })
  for (const dir of [repo, bin, temp, home]) mkdirSync(dir)
  const env = { PATH: bin + delimiter + process.env.PATH, HOME: home, TMPDIR: temp, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null', CI: '1', ANTHROPIC_API_KEY: 'credential-marker', CREW_STATE_ROOT: repo }
  for (const tool of ['codex', 'claude']) {
    writeFileSync(join(bin, tool), '#!' + process.execPath + '\nrequire("node:fs").writeFileSync(' +
      JSON.stringify(marker) + ',"called")\nprocess.exit(98)\n', { mode: 0o700 })
  }
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test',
    '-c', 'user.email=test@example.com', ...args], { cwd: repo, env, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main', '--template=')
  mkdirSync(join(repo, 'factory'))
  for (const name of ['bin', 'src', 'package.json']) cpSync(join(factory, name), join(repo, 'factory', name), { recursive: true })
  git('add', 'factory')
  git('commit', '-qm', 'Inventory engine fixture')
  const revision = git('rev-parse', 'HEAD')
  const path = join(repo, '.crew', 'history')
  mkdirSync(path, { recursive: true })
  const poison = join(path, 'tasks.jsonl')
  const poisoned = JSON.stringify({ id: 'external-memory', task: 'reservation stock retry', status: 'resolved',
    evidence: 'independent', agents: { fake: null }, reuses: [],
    lesson: { scope: 'local', text: 'external-memory-marker reservation stock retry' } }) + '\n'
  writeFileSync(poison, poisoned)
  writeFileSync(join(repo, 'factory/bin/crew.js'), 'throw Error("unexpected dirty engine")')
  const out = join(root, 'experiment')
  function invoke(args, code) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: 'utf8', timeout: 120_000 })
    assert.equal(result.status, code, result.error?.message ?? result.stderr + result.stdout)
    if (code === 1) assert.ok(result.stdout, result.stderr)
    assert.doesNotMatch(result.stdout + result.stderr, /credential-marker|external-memory-marker/)
    return result.stdout && JSON.parse(result.stdout)
  }
  return { root, repo, out, revision, poison, poisoned, invoke, bin, env }
}

test('inventory starts without business code, forks the same accepted delivery and recalls only suite history', async t => {
  const { ticket } = await import('../evals/lab/inventory/case.mjs')
  const fx = setup(t)
  const args = ['--suite', 'inventario', '--revision', fx.revision, '--repo', fx.repo, '--out', fx.out, '--json']
  const initial = readFiles(seed, readdirSync(seed).sort())
  assert.ok(ticket('T01').task.files.every(file => !Object.hasOwn(initial, file)))
  assert.ok(!Object.hasOwn(initial, 'service.mjs') && !Object.hasOwn(initial, 'README.md'))
  fx.invoke([...args, '--live'], 3)
  fx.invoke([...args, '--live', '--provider', 'claude'], 3)
  fx.invoke([...args, '--attempts', '2'], 3)
  assert.equal(existsSync(fx.out), false)
  const link = join(fx.root, 'observer')
  const open = join(fx.bin, process.platform === 'darwin' ? 'open' : 'xdg-open')
  writeFileSync(open, '#!' + process.execPath + '\nrequire("node:fs").writeFileSync(' +
    JSON.stringify(link) + ', process.argv[2])\nfetch(new URL("/events", process.argv[2]))\n', { mode: 0o700 })
  const report = fx.invoke([...args, '--fixture', 'memory-miss', '--ui'], 1)
  const runs = report.runs
  const url = new URL(readFileSync(link, 'utf8'))
  assert.equal(url.hash, '#ticket=' + runs[0].runId)
  const feed = await (await fetch(new URL('/events', url))).json()
  assert.deepEqual(feed.flows.map(flow => flow.task), runs.map(run => run.runId))
  assert.equal(feed.currentTask, runs.at(-1).runId)
  assert.match(feed.taskRefs[runs[3].runId], /T04 · Sin memoria/)
  assert.match(feed.taskRefs[runs[4].runId], /T04 · Con memoria/)
  assert.equal(feed.reportReady, true)
  assert.equal(await (await fetch(new URL('/report.html', url))).text(),
    readFileSync(join(fx.out, 'informe', 'report.html'), 'utf8'))
  assert.equal(report.complete, true)
  assert.equal(report.config.provider, 'fixture')
  assert.deepEqual(runs.map(run => [run.ticket, run.memory, run.accepted]), [
    ['T01', 'off', true], ['T02', 'off', true], ['T03', 'off', true],
    ['T04', 'off', false], ['T04', 'on', true], ['T05', 'on', true],
  ])
  assert.equal(runs[3].reason, 'acceptance-failed')
  assert.ok(runs.every(run => run.commit === fx.revision && run.visible === true && run.retries === 0 && run.duplicates === 0))
  assert.ok(runs.every(run => run.attempts.length === 3 && run.reviews[0].verdict === 'approved'))
  assert.equal(new Set(runs.map(run => run.runId)).size, 6)
  assert.equal(new Set(runs.map(run => run.worktree)).size, 6)
  assert.equal(new Set(runs.flatMap(run => run.attempts.map(row => row.session))).size, 18)
  assert.equal(runs[0].seedTree, flatTree(initial))
  assert.deepEqual(report.config.initialFiles, Object.keys(initial))
  const parents = [null, 0, 1, 2, 2, 4]
  for (const [index, run] of runs.entries()) {
    const parent = runs[parents[index]]
    assert.equal(run.parentRunId, parent?.runId ?? null)
    if (parent) assert.equal(run.seedTree, parent.candidate.tree)
    assert.equal(run.recall, index >= 4)
    assert.deepEqual(run.attempts.map(row => row.context.lesson), [index >= 4 ? report.config.lessonDigest : null, null, null])
  }
  assert.equal(runs[3].seed, runs[4].seed)
  assert.equal(runs[3].attempts[0].context.prompt, runs[4].attempts[0].context.prompt)
  assert.notEqual(runs[3].attempts[0].context.input, runs[4].attempts[0].context.input)
  for (const run of runs.slice(4)) {
    assert.equal(run.historyDigest, runs[2].historyStored)
    assert.equal(run.lessonSource, runs[2].runId)
    assert.equal(run.lessonEvidence, runs[2].candidate.digest)
  }
  assert.equal(runs[4].recallDigest, runs[5].recallDigest)
  assert.equal(readFileSync(fx.poison, 'utf8'), fx.poisoned)
  assert.ok(readdirSync(fx.out).every(file => !file.startsWith('.crew-inventory-history-')))
  assert.deepEqual(readFiles(seed, readdirSync(seed).sort()), initial)
  assert.ok(existsSync(join(fx.out, 'informe', 'report.html')))
  assert.deepEqual(fx.invoke(['--report', fx.out, '--json'], 1), report)
  fx.invoke(args, 3)
  assert.ok(runs.every(run => run.evidence.available && !Object.hasOwn(run.evidence, 'files')))
  assert.ok(runs.every(run => run.evidence.agentTools === null &&
    run.evidence.validations.every(validation => !Object.hasOwn(validation, 'trace'))))

  const negativeFile = join(fx.out, runs[3].runId + '.json')
  const { sha256: negativeSeal, ...negativeReceipt } = JSON.parse(readFileSync(negativeFile))
  assert.equal(negativeSeal, fingerprint(negativeReceipt))
  assert.equal(negativeReceipt.accepted, false)
  assert.equal(negativeReceipt.evidence.origin, 'captured')
  assert.equal(negativeReceipt.evidence.validations[1].status, 'failed')
  assert.equal(flatTree({ ...initial, ...negativeReceipt.evidence.files }), negativeReceipt.candidate.tree)
  const invalidSource = { ...negativeReceipt, evidence: { ...negativeReceipt.evidence, files: {
    ...negativeReceipt.evidence.files, 'service.mjs': negativeReceipt.evidence.files['service.mjs'] + '\n// changed copy\n',
  } } }
  writeFileSync(negativeFile, JSON.stringify({ ...invalidSource, sha256: fingerprint(invalidSource) }))
  const rejectedExport = join(fx.root, 'unsafe-export')
  fx.invoke(['--report', fx.out, '--export', rejectedExport, '--json'], 3)
  assert.equal(existsSync(rejectedExport), false)
  writeFileSync(negativeFile, JSON.stringify({ ...negativeReceipt, sha256: negativeSeal }))

  const old = join(fx.root, 'old-receipts')
  const sources = join(fx.root, 'snapshots')
  const target = join(fx.root, 'backfill')
  mkdirSync(old)
  mkdirSync(sources)
  const { sha256: _manifestSeal, ...newManifest } = JSON.parse(readFileSync(join(fx.out, 'manifest.json')))
  const { sourceEvidence, ...legacyConfig } = newManifest.config
  const legacyManifest = { ...newManifest, config: legacyConfig }
  const manifest = fingerprint(legacyManifest)
  writeFileSync(join(old, 'manifest.json'), JSON.stringify({ ...legacyManifest, sha256: manifest }))
  for (const run of runs.slice(0, 2)) {
    const resultName = run.runId + '.json'
    const claimName = run.runId + '.claim.json'
    const { sha256: _resultSeal, evidence, ...result } = JSON.parse(readFileSync(join(fx.out, resultName)))
    const { sha256: _claimSeal, ...claim } = JSON.parse(readFileSync(join(fx.out, claimName)))
    for (const [name, row] of [[resultName, result], [claimName, claim]]) {
      const legacy = { ...row, manifest }
      writeFileSync(join(old, name), JSON.stringify({ ...legacy, sha256: fingerprint(legacy) }))
    }
    const source = join(sources, run.ticket)
    mkdirSync(source)
    for (const [name, content] of Object.entries({ ...initial, ...evidence.files })) writeFileSync(join(source, name), content)
  }
  const snapshots = readFiles(old, readdirSync(old).sort())
  const oldReport = fx.invoke(['--report', old, '--json'], 2)
  assert.equal(oldReport.complete, false)
  assert.ok(oldReport.runs.every(run => !Object.hasOwn(run, 'evidence')))
  const helper = join(factory, 'evals/lab/evidence/backfill.mjs')
  const backfill = spawnSync(process.execPath, [helper, '--report', old, '--sources', sources, '--export', target],
    { env: fx.env, cwd: fx.root, encoding: 'utf8', timeout: 45_000 })
  assert.equal(backfill.status, 0, backfill.stderr)
  assert.deepEqual(readFiles(old, readdirSync(old).sort()), snapshots)
  assert.match(readFileSync(join(target, 'report.html'), 'utf8'), /Revalidaci[oó]n|revalidada/i)

  const receipt = join(fx.out, runs[4].runId + '.json')
  const { sha256, ...original } = JSON.parse(readFileSync(receipt))
  assert.equal(fingerprint(original), sha256)
  const altered = { ...original, attempts: original.attempts.map((attempt, i) =>
    i ? attempt : { ...attempt, session: runs[3].attempts[0].session }) }
  writeFileSync(receipt, JSON.stringify({ ...altered, sha256: fingerprint(altered) }))
  fx.invoke(['--report', fx.out, '--json'], 3)
})
