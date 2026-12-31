import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { inspectPR, llmlintAdvisories, repairFacts } from '../src/pr-status.js'

const failed = { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' }

test('repair requires conclusive and exclusively required CI failures', () => {
  assert.deepEqual(repairFacts([failed], ['lint'], 1, 'base'), [
    { name: 'lint', conclusion: 'FAILURE' },
  ])
  for (const rollup of [
    [failed, failed],
    [failed, { ...failed, name: 'unrelated' }],
    [failed, { ...failed, name: 'other', status: 'IN_PROGRESS' }],
    [{ ...failed, conclusion: 'STARTUP_FAILURE' }],
    [{ ...failed, conclusion: 'TIMED_OUT' }],
  ]) {
    assert.equal(repairFacts(rollup, ['lint'], 1, 'base'), null)
  }
  assert.equal(repairFacts([failed], ['lint', 'missing'], 1, 'base'), null)
})

test('receipt contract uses only exact revision and policy receipts for Crew llmlint rule ids', t => {
  const root = mkdtempSync(join(tmpdir(), 'crew-repair-rules-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim()
  git('init', '-b', 'main')
  const content = Buffer.from('fixture policy\n')
  const files = ['llmlint.pr.yml', 'llmlint.yml', 'oneharness.toml']
  for (const file of files) writeFileSync(join(root, file), content)
  git('add', ...files)
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Pin policy')
  const parent = git('rev-parse', 'HEAD')
  const pr = { repository: 'a-b/c', number: 1, sha: 'a'.repeat(40) }
  const name = 'Crew llmlint #{pr} · {baseSha}'
  const context = 'Crew llmlint #1 · ' + parent
  const facts = repairFacts([{ __typename: 'StatusContext', context, state: 'FAILURE' }], [name], 1, parent)
  assert.deepEqual(facts, [{ name, conclusion: 'FAILURE' }])
  assert.equal(repairFacts([{ __typename: 'StatusContext', context, state: 'ERROR', conclusion: 'FAILURE' }],
    [name], 1, parent), null)
  assert.equal(repairFacts([{ ...failed, name: context }], [name], 1, parent), null)

  const key = createHash('sha256').update(pr.repository).digest('hex')
  const folder = join(root, '.crew-audit-prs-' + key)
  mkdirSync(folder, { mode: 0o700 })
  const path = join(folder, '1-' + parent + '-' + pr.sha + '.json')
  const policy = createHash('sha256')
    .update(JSON.stringify(files.map(file => [file, content.toString('base64')]))).digest('hex')
  const result = { state: 'failure', totals: 'T1 A0 F1 O0 N0 I0', failed: ['review_scope'],
    locations: { review_scope: [
      { file: 'private.txt', line: 1 },
      { file: 'src/allowed.js', line: 2, message: 'remote text' },
      { file: 'src/allowed.js', line: 2 },
      { file: 'src/allowed.js', line: '3' },
      { file: 'src/allowed.js', line: 1_000_001 },
      { file: '../src/allowed.js', line: 3 },
    ] } }
  const receipt = { posted: true, context, policy, result }
  const write = value => writeFileSync(path, JSON.stringify(value), { mode: 0o600 })
  write(receipt)
  const legacyFolder = join(root, '.crew-audit-prs-a-b-c')
  mkdirSync(legacyFolder, { mode: 0o700 })
  writeFileSync(join(legacyFolder, '1-' + parent + '-' + pr.sha + '.json'),
    JSON.stringify(receipt), { mode: 0o600 })
  const scope = ['src/allowed.js', '../src/allowed.js']
  assert.equal(llmlintAdvisories(root, { ...pr, repository: 'a/b-c' }, parent, facts, scope, root), null)
  assert.deepEqual(llmlintAdvisories(root, pr, parent, facts, scope, root), {
    ids: ['review_scope'], locations: [{ rule: 'review_scope', file: 'src/allowed.js', line: 2 }],
  })
  write({ ...receipt, result: { ...result, locations: {
    review_scope: Array.from({ length: 25 }, (_, index) => ({ file: 'src/allowed.js', line: index + 1 })),
  } } })
  assert.equal(llmlintAdvisories(root, pr, parent, facts, scope, root).locations.length, 20)
  assert.equal(llmlintAdvisories(root, { ...pr, repository: '../another-project' }, parent, facts, scope, root), null)
  assert.equal(llmlintAdvisories(root, { ...pr, sha: 'b'.repeat(40) }, parent, facts, scope, root), null)
  assert.deepEqual(llmlintAdvisories(root, { ...pr, number: 2 }, parent, facts, scope, root), null)
  assert.deepEqual(llmlintAdvisories(root, { ...pr, repository: 'another/repo' }, parent, facts, scope, root), null)
  write({ ...receipt, version: 1, repository: pr.repository })
  assert.deepEqual(llmlintAdvisories(root, pr, parent, facts, scope, root), {
    ids: ['review_scope'], locations: [{ rule: 'review_scope', file: 'src/allowed.js', line: 2 }],
  })
  writeFileSync(path, JSON.stringify(receipt).padEnd(256 * 1024 + 1))
  assert.equal(llmlintAdvisories(root, pr, parent, facts, scope, root), null)
  for (const invalid of [
    { ...receipt, version: 999, repository: pr.repository },
    { ...receipt, version: 1 },
    { ...receipt, result: { ...result, totals: 'T1 A1 F1 O0 N0 I0' } },
    { ...receipt, result: { ...result, totals: 'T1 A0 F1 O0 N0 I0', failed: ['docs_match_implementation'] } },
    { ...receipt, context: context + ' ' }, { ...receipt, posted: false }, { ...receipt, policy: 'unrelated' },
    { ...receipt, repository: 'a/b-c' },
    { ...receipt, result: { ...result, failed: ['remote text'] } },
  ]) {
    write(invalid)
    assert.deepEqual(llmlintAdvisories(root, pr, parent, facts, scope, root), null)
  }
})

test('receipt contract blocks duplicate successful required CI during repair', t => {
  const root = mkdtempSync(join(tmpdir(), 'crew-repair-ci-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const previousPath = process.env.PATH
  process.env.PATH = root + delimiter + previousPath
  t.after(() => { process.env.PATH = previousPath })
  writeFileSync(join(root, 'gh'), '#!/bin/sh\n/bin/cat response\n', { mode: 0o755 })
  const pr = { repository: 'owner/repo', number: 1, branch: 'repair', base: 'main',
    sha: 'a'.repeat(40), url: 'https://github.com/owner/repo/pull/1' }
  const parent = 'b'.repeat(40)
  const response = {
    url: pr.url, headRefOid: pr.sha, baseRefOid: parent, headRefName: pr.branch, baseRefName: pr.base,
    headRepository: { nameWithOwner: pr.repository }, isCrossRepository: false,
    state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', reviewDecision: null,
  }
  const lint = { ...failed, conclusion: 'SUCCESS' }
  const context = 'Crew llmlint #1 · ' + parent
  const audit = { __typename: 'StatusContext', context, state: 'SUCCESS' }
  for (const [check, name] of [[lint, 'lint'], [audit, 'Crew llmlint #{pr} · {baseSha}']]) {
    const write = (statusCheckRollup, overrides = {}) => writeFileSync(join(root, 'response'),
      JSON.stringify({ ...response, statusCheckRollup, ...overrides }))
    write([check, check])
    assert.equal(inspectPR(root, pr, parent, [name]).status, 'ready')
    const ambiguous = inspectPR(root, pr, parent, [name], { repair: true })
    assert.equal(ambiguous.status, 'blocked')
    assert.equal(ambiguous.invalidCI, true)
    assert.equal(ambiguous.open, true)
    assert.equal(inspectPR(root, pr, parent, [name], { validateCI: true }).invalidCI, true)

    write([check])
    assert.equal(inspectPR(root, pr, parent, [name], { repair: true }).status, 'ready')
    assert.equal(inspectPR(root, pr, parent, [name], { validateCI: true }).invalidCI, false)

    const mergeCommit = { oid: 'c'.repeat(40) }
    const merged = { state: 'MERGED', mergeCommit, mergedBy: { login: 'maintainer', is_bot: false } }
    write([check, check], merged)
    for (const options of [{ repair: true }, { validateCI: true }]) {
      const result = inspectPR(root, pr, parent, [name], options)
      assert.equal(result.status, 'merged')
      assert.equal(result.mergeSha, mergeCommit.oid)
      assert.equal(result.ci, 'pending')
      assert.equal(result.invalidCI, true)
    }

    write([check], merged)
    assert.equal(inspectPR(root, pr, parent, [name], { validateCI: true }).ci, 'passed')
    assert.equal(inspectPR(root, pr, parent, [name], { validateCI: true }).invalidCI, false)
  }
})
