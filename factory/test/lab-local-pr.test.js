import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { startLocalForge } from '../evals/lab/forge/gitea.mjs'
import { publishLocalPR } from '../evals/lab/forge/local-pr.mjs'
import { verifyDelivery } from '../evals/lab/evidence/delivery.mjs'
import { readSnapshot, trustedSeed } from '../evals/lab/evidence/snapshot.mjs'
import { fixedNames, sourceManifest } from '../evals/lab/evidence/source.mjs'
import { fingerprint, save, sha } from '../evals/lab/isolation.mjs'
import { seal } from '../evals/lab/report.mjs'
import { reference, ticket } from '../evals/lab/inventory/case.mjs'

async function fixture(t, { minTasks, chained, factoryModel, alterOriginal } = {}) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'crew-local-pr-test-')))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const root = join(parent, 'run')
  const project = join(root, 'proyecto')
  const output = join(root, 'informe')
  for (const directory of [root, project, output]) mkdirSync(directory, { mode: 0o700 })
  const env = { PATH: '/usr/bin:/bin', HOME: parent, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  const git = (...args) => execFileSync('git', args, { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main', '--object-format=sha1', '--template=')
  git('config', 'user.name', 'Crew Fixture')
  git('config', 'user.email', 'crew@example.invalid')
  const fixed = readSnapshot(trustedSeed, fixedNames)
  const add = (files, message) => {
    for (const [name, contents] of Object.entries(files)) writeFileSync(join(project, name), contents, { mode: 0o644 })
    git('add', '--', ...Object.keys(files))
    git('commit', '-qm', message)
    return git('rev-parse', 'HEAD')
  }
  const seed = add(fixed, 'Fixture seed')
  const seedTree = git('rev-parse', 'HEAD^{tree}')
  let intermediate
  if (minTasks !== undefined) {
    const commit = add(await reference('T01'), 'First delivery')
    intermediate = { task: 'first', commit, base: seed, tree: git('rev-parse', 'HEAD^{tree}'), gained: ['catalog-products'] }
  }
  const files = await reference('T05')
  const head = add(files, 'Fixture delivery')
  const tree = git('rev-parse', 'HEAD^{tree}')
  const request = 'private original request'
  const crewCommit = 'b'.repeat(40)
  const report = {
    config: { suite: 'inventario', provider: 'operator', native: true, sourceEvidence: sourceManifest(fixed),
      seed, seedTree, request, crewCommit, jobDigest: sha('private job'), published: true, nativeStatus: 'completed',
      requirement: 'inventario/completo', delivery: 'commit', ...(minTasks !== undefined ? { minTasks } : {}),
      ...(factoryModel ? { factoryModel } : {}) },
    complete: true,
    runs: [{
      ticket: 'T05', commit: head, visible: true, accepted: true,
      checks: Object.fromEntries(Object.keys(ticket('T05').acceptance).map(key => [key, true])),
      candidate: { tree, digest: fingerprint({ head, tree }) },
      evidence: {
        files,
        factory: { version: 1, status: 'confirmed', elapsedMs: 123, proof: {
          flowDigest: sha('flow'), attemptDigest: sha('attempt'), stage: 1, tree,
          candidateDigest: sha('candidate'), checkCount: 2, elapsedMs: 100,
        } },
        ...(intermediate ? { taskChain: { status: 'confirmed', minTasks, reason: 'verified', contributingTasks: 2,
          tasks: [intermediate, { task: 'second', base: intermediate.commit, commit: head, tree, gained: ['transfer-replay'] }] } } : {}),
      },
    }],
  }
  if (chained) {
    report.config.chained = true
    report.runs[0].evidence.chainId = sha('original submission')
  }
  alterOriginal?.(report)
  seal(join(output, 'delivery.json'), report)
  save(join(root, 'operator.json'), {
    version: 1, mode: 'operator-live', provider: 'claude', requirement: 'inventario/completo', delivery: 'commit',
    project, report: join(output, 'report.html'), seed, crewCommit, requestDigest: sha(request),
    ...(chained ? { chained: true } : {}),
    ...(factoryModel ? { factoryModel } : {}),
    ...(minTasks !== undefined ? { minTasks } : {}),
  })
  return { root, project, output, report, git, head, tree, seed, seedTree }
}

function double(fixture, { alter, move, noMerge, badProof, failRevalidation } = {}) {
  const { root, report, project, head, seed, tree, seedTree } = fixture
  const merged = 'c'.repeat(40)
  const pr = { number: 1, url: 'http://127.0.0.1:1234/crew-lab/delivery/pulls/1' }
  const log = []
  const stub = {
    async createForge({ directory }) {
      assert.equal(directory, join(root, 'gitea'))
      log.push('forge')
      return {
        async push(input) {
          assert.deepEqual(input, { project, head, seed })
          log.push('push')
        },
        async open({ body }) {
          assert.ok(body.includes(head))
          assert.doesNotMatch(body, /private original request|private diagnostic/)
          assert.equal(body.split('\n').filter(line => line.startsWith('- [')).length, 16)
          if (report.config.minTasks) assert.ok(body.includes('Tarea 2 · ' + head))
          log.push('open')
          return pr
        },
        async inspect() {
          const moved = log.includes('revalidation') && move
          return { state: 'open', merged: false, mergeable: !noMerge, headRef: 'delivery', baseRef: 'main',
            head: moved === 'head' ? 'd'.repeat(40) : head, base: moved === 'base' ? 'e'.repeat(40) : seed }
        },
        async status(sha, state) {
          assert.equal(sha, head)
          log.push(state)
        },
        async merge(number, sha) {
          assert.equal(number, pr.number)
          assert.equal(sha, head)
          assert.equal(log.at(-1), 'success')
          log.push('merge')
          return { merged: true, mergeCommit: merged, head }
        },
        async proof() {
          return log.includes('merge') ? { commit: merged, tree: badProof ? seedTree : tree, parents: [seed, head] } :
            { commit: seed, tree: seedTree, parents: [] }
        },
        detach() { log.push('detach') },
        async close() { log.push('close') },
      }
    },
    async revalidate(directory, out, evaluator) {
      assert.equal(directory, root)
      assert.equal(dirname(out), dirname(root))
      assert.equal(evaluator, verifyDelivery)
      assert.deepEqual(log.slice(-3), ['open', 'pending', 'callback'])
      log.push('revalidation')
      if (failRevalidation) throw Error('private diagnostic')
      const verified = structuredClone(report)
      verified.config.revalidated = true
      alter?.(verified)
      mkdirSync(out, { mode: 0o700 })
      seal(join(out, 'delivery.json'), verified)
      return verified
    },
  }
  const onOpen = opened => {
    assert.deepEqual(opened, { ...pr, seed, head })
    log.push('callback')
  }
  return { stub, log, onOpen }
}

for (const row of [
  { name: 'merges a revalidated exact delivery', merge: true, state: 'merged' },
  { name: 'leaves the validated PR open by default', state: 'validated' },
  { name: 'rejects an original failing control', original: value => { value.runs[0].checks.documentation = false }, reason: 'acceptance-failed' },
  { name: 'rejects a missing revalidated criterion', alter: value => { delete value.runs[0].checks.documentation }, reason: 'acceptance-failed' },
  { name: 'rejects an unrelated Factory proof', alter: value => { value.runs[0].evidence.factory.proof.attemptDigest = sha('different attempt') }, reason: 'factory-unconfirmed' },
  { name: 'merges the same confirmed task chain', minTasks: 2, merge: true, state: 'merged' },
  { name: 'rejects an unrelated chain submission for the same commits', minTasks: 2, chained: true,
    alter: value => { value.runs[0].evidence.chainId = sha('another submission') }, reason: 'task-chain-unconfirmed' },
  { name: 'rejects a missing chain submission on both evaluations', minTasks: 2, chained: true,
    original: value => { delete value.runs[0].evidence.chainId }, reason: 'task-chain-unconfirmed' },
  { name: 'rejects a revalidation that dropped the single-submission condition', minTasks: 2, chained: true,
    alter: value => { delete value.config.chained }, reason: 'delivery-changed' },
  { name: 'rejects a revalidation that changed the configured Factory model', factoryModel: 'deepseek-v4.1-flash',
    alter: value => { value.config.factoryModel = 'deepseek-v4-pro' }, reason: 'delivery-changed' },
  { name: 'rejects a changed task chain', minTasks: 2, alter: value => { value.runs[0].evidence.taskChain.tasks[0].task = 'different' }, reason: 'task-chain-unconfirmed' },
  { name: 'leaves a red PR when the evaluator cannot repeat', failRevalidation: true, reason: 'revalidation-unconfirmed' },
  { name: 'leaves a red PR when delivery moves', move: 'head', reason: 'refs-changed' },
  { name: 'leaves a red PR when main moves', move: 'base', reason: 'refs-changed' },
  { name: 'leaves a red PR for a conflict', noMerge: true, reason: 'mergeability-unconfirmed' },
  { name: 'reports an error if merge results in a different tree', merge: true, state: 'error', badProof: true, reason: 'merge-unverified' },
]) test(row.name, async t => {
  const run = await fixture(t, { minTasks: row.minTasks, chained: row.chained, factoryModel: row.factoryModel, alterOriginal: row.original })
  const { stub, log, onOpen } = double(run, row)
  const result = await publishLocalPR({ ...run, onOpen, ...(row.merge ? { mergeIfValid: true } : {}) }, stub)
  assert.equal(result.state, row.state ?? 'rejected')
  assert.equal(result.reason, row.reason)
  assert.equal(log.at(-1), 'detach')
  assert.equal(log.includes('merge'), row.merge === true)
  if (result.state === 'rejected') assert.equal(log.at(-2), 'failure')
  if (result.state === 'merged') assert.equal(result.proof.tree, run.tree)
  if (result.state === 'error') assert.equal(log.at(-2), 'error')
  if (!row.failRevalidation) assert.equal(dirname(result.revalidation), dirname(run.root))
  const receipt = join(run.root, 'pull-request.json')
  assert.equal(statSync(receipt).mode & 0o777, 0o600)
  const contents = readFileSync(receipt, 'utf8')
  assert.deepEqual(JSON.parse(contents), { version: 1, ...result })
  assert.doesNotMatch(contents, /private original request|private diagnostic/)
  assert.equal(run.git('status', '--porcelain'), '')
  assert.deepEqual(await publishLocalPR(run, stub), { state: 'error', reason: 'publication-exists' })
  assert.equal(readFileSync(receipt, 'utf8'), contents)
})

test('a dirty tree or a report that differs from the original seal never opens a forge', async t => {
  for (const scenario of ['dirty', 'seal']) {
    const run = await fixture(t)
    const { stub, log } = double(run)
    if (scenario === 'dirty') writeFileSync(join(run.project, 'service.mjs'), 'unverified')
    else run.report.runs[0].accepted = false
    assert.deepEqual(await publishLocalPR(run, stub), { state: 'error', reason: 'delivery-unverified' })
    assert.deepEqual(log, [])
  }
})

test('a failure before opening the PR shuts down the forge', async t => {
  const run = await fixture(t)
  const { stub, log } = double(run)
  const create = stub.createForge
  stub.createForge = async options => {
    const forge = await create(options)
    forge.push = async () => { throw Error('private provider error') }
    return forge
  }
  const result = await publishLocalPR(run, stub)
  assert.equal(result.state, 'error')
  assert.equal(result.reason, 'push-unverified')
  assert.deepEqual(log, ['forge', 'close'])
})

const binary = process.env.CREW_LAB_GITEA_BINARY
test('publication integrates the independently accepted tree in a live local Gitea',
  { skip: binary ? false : 'set CREW_LAB_GITEA_BINARY to a local Gitea executable', timeout: 90000 }, async t => {
    const run = await fixture(t)
    let forge
    try {
      const result = await publishLocalPR({ ...run, binary, mergeIfValid: true }, {
        async createForge(options) {
          forge = await startLocalForge(options)
          return forge
        },
        async revalidate(root, out, evaluator) {
          assert.equal(root, run.root)
          assert.equal(evaluator, verifyDelivery)
          const verified = structuredClone(run.report)
          verified.config.revalidated = true
          mkdirSync(out, { mode: 0o700 })
          seal(join(out, 'delivery.json'), verified)
          return verified
        },
      })
      assert.equal(result.state, 'merged', JSON.stringify(result))
      assert.deepEqual(result.proof, {
        commit: (await forge.inspect(result.number)).mergeCommit, tree: run.tree, parents: [run.seed, run.head],
      })
      assert.equal((await fetch(result.url)).status, 200)
    } finally {
      await forge?.close()
    }
  })
