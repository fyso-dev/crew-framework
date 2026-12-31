import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { continueRun } from '../src/events.js'
import { inspectPR } from '../src/pr-status.js'
import { refreshPublications } from '../src/supervisor.js'
import { runState } from '../src/run-state.js'

const parent = 'a'.repeat(40)
const advancedBase = 'b'.repeat(40)
const mergeSha = 'c'.repeat(40)
const pr = {
  url: 'https://github.com/fyso-dev/crew-factory/pull/42',
  number: 42,
  sha: 'd'.repeat(40),
  branch: 'feature/pr-inspection',
  base: 'main',
  repository: 'fyso-dev/crew-factory',
}

const human = { id: 'user-id', is_bot: false, login: 'operator', name: '' }

const open = {
  url: pr.url,
  state: 'OPEN',
  headRefOid: pr.sha,
  baseRefOid: parent,
  headRefName: pr.branch,
  baseRefName: pr.base,
  headRepository: { nameWithOwner: pr.repository },
  isCrossRepository: false,
  isDraft: false,
  mergeable: 'MERGEABLE',
  reviewDecision: 'REVIEW_REQUIRED',
  statusCheckRollup: [],
  mergeCommit: null,
  mergedBy: null,
}

function fakeGh(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'crew-pr-status-'))
  const previousPath = process.env.PATH
  process.env.PATH = previousPath ? root + delimiter + previousPath : root
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
    rmSync(root, { recursive: true, force: true })
  })

  writeFileSync(join(root, 'gh'), `#!/bin/sh
printf '%s\\n' "$PWD" "$GH_PROMPT_DISABLED" "$@" >> calls
if IFS= read -r input; then exit 5; fi
if [ -f fail ]; then
  printf '%s\\n' 'private token from gh stderr' >&2
  exit 1
fi
/bin/cat response
`, { mode: 0o755 })

  return {
    root,
    inspect(changes = {}, requiredChecks = []) {
      this.respond(changes)
      return inspectPR(root, pr, parent, requiredChecks)
    },
    respond(changes = {}) { writeFileSync(join(root, 'response'), JSON.stringify({ ...open, ...changes })); },
  }
}

function checkRun(conclusion, status = 'COMPLETED', name = 'build') {
  return { __typename: 'CheckRun', name, conclusion, status }
}

function statusContext(state, context = 'deploy') {
  return { __typename: 'StatusContext', context, state }
}

test('uses one read-only query with an explicit repository, cwd and prompts disabled', (t) => {
  const gh = fakeGh(t)
  const result = gh.inspect()
  assert.deepEqual(result, {
    status: 'ready', ci: 'none', reason: 'Listo para revisión humana.', url: pr.url,
  })

  const call = readFileSync(join(gh.root, 'calls'), 'utf8').trimEnd().split('\n')
  assert.deepEqual(call.slice(0, 8), [
    gh.root, '1', 'pr', 'view', '42', '--repo', 'github.com/fyso-dev/crew-factory', '--json',
  ])
  assert.equal(call.length, 9)
  assert.deepEqual(new Set(call[8].split(',')), new Set(Object.keys(open)))
})

test('repair facts are opt-in and require a mergeable exact PR', t => {
  const gh = fakeGh(t)
  const statusCheckRollup = [checkRun('FAILURE')]
  assert.equal(gh.inspect({ statusCheckRollup }, ['build']).facts, undefined)
  const inspectRepair = changes => {
    gh.respond({ statusCheckRollup, ...changes })
    return inspectPR(gh.root, pr, parent, ['build'], { repair: true })
  }
  assert.deepEqual(inspectRepair({}).facts, [{ name: 'build', conclusion: 'FAILURE' }])
  const partial = { statusCheckRollup: [...statusCheckRollup, checkRun(null, 'IN_PROGRESS', 'extra')] }
  assert.equal(inspectRepair(partial).waiting, true)
  assert.equal(gh.inspect(partial, ['build']).status, 'blocked')
  for (const changes of [
    { isCrossRepository: true }, { isDraft: true }, { mergeable: 'UNKNOWN' },
    { reviewDecision: 'CHANGES_REQUESTED' }, { baseRefOid: advancedBase }, { state: 'CLOSED' },
  ]) assert.equal(inspectRepair(changes).facts, undefined)
})

test('repair inspection recognizes the exact open head while mergeability is unknown', t => {
  const gh = fakeGh(t)
  gh.respond({ mergeable: 'UNKNOWN', statusCheckRollup: [checkRun('SUCCESS')] })
  const result = inspectPR(gh.root, pr, parent, ['build'], { repair: true })
  assert.equal(result.status, 'pending')
  assert.equal(result.ci, 'passed')
  assert.equal(result.open, true)
  assert.equal(result.facts, undefined)
})

test('repair inspection waits for mergeability before using a required CI failure', t => {
  const gh = fakeGh(t)
  const statusCheckRollup = [checkRun('FAILURE')]
  const inspect = mergeable => {
    gh.respond({ mergeable, statusCheckRollup })
    return inspectPR(gh.root, pr, parent, ['build'], { repair: true })
  }

  const unknown = inspect('UNKNOWN')
  assert.equal(unknown.ci, 'failed')
  assert.equal(unknown.open, true)
  assert.equal(unknown.mergeabilityPending, true)
  assert.equal(unknown.facts, undefined)
  assert.deepEqual(inspect('MERGEABLE').facts, [{ name: 'build', conclusion: 'FAILURE' }])
  const conflicting = inspect('CONFLICTING')
  assert.equal(conflicting.status, 'blocked')
  assert.equal(conflicting.mergeabilityPending, undefined)
  assert.equal(conflicting.facts, undefined)
})

test('rejects invalid arguments before invoking gh', (t) => {
  const { root } = fakeGh(t)
  const invalid = [
    [root, { ...pr, number: '42' }, parent],
    [root, { ...pr, repository: 'owner/repo --help' }, parent],
    [root, { ...pr, url: pr.url + '?extra=1' }, parent],
    [root, { ...pr, sha: 'abcd' }, parent],
    [root, pr, 'invalid'],
    [root, pr, parent, ['']],
    [root, pr, parent, 'build'],
    ['', pr, parent],
  ]
  for (const args of invalid) assert.equal(inspectPR(...args).status, 'blocked')
  assert.throws(() => readFileSync(join(root, 'calls')), { code: 'ENOENT' })
})

test('omits rejected input URLs from the report without invoking gh', (t) => {
  const { root } = fakeGh(t)
  for (const url of [
    pr.url.replace('https://', 'https://user:private-token@'),
    pr.url + '?token=private-token',
    pr.url + '\n',
    pr.url.replace('/42', '/43'),
  ]) {
    assert.deepEqual(inspectPR(root, { ...pr, url }, parent), {
      status: 'blocked',
      ci: 'pending',
      reason: 'Argumentos de inspección inválidos.',
      url: null,
    })
  }
  assert.throws(() => readFileSync(join(root, 'calls')), { code: 'ENOENT' })
})

test('blocks foreign or changed identity even when GitHub reports a merge', (t) => {
  const gh = fakeGh(t)
  const mismatches = [
    { url: pr.url.replace('/42', '/43') },
    { url: pr.url.replace(pr.repository, 'foreign/crew-factory') },
    { url: pr.url.replace('github.com', 'example.org') },
    { headRefOid: advancedBase },
    { headRefOid: pr.sha.toUpperCase() },
    { headRepository: { nameWithOwner: 'foreign/crew-factory' } },
    { headRepository: { name: 'crew-factory' } },
    { isCrossRepository: true },
    { isCrossRepository: undefined },
    { headRefName: 'different-head' },
    { baseRefName: 'different-base' },
  ]
  for (const state of ['OPEN', 'MERGED']) {
    for (const mismatch of mismatches) {
      const result = gh.inspect({ state, mergeCommit: { oid: mergeSha }, mergedBy: human, ...mismatch })
      assert.equal(result.status, 'blocked', JSON.stringify(mismatch))
      assert.equal(result.mergeSha, undefined)
    }
  }
})

test('blocks stale open bases, closed PRs, drafts, conflicts and requested changes', (t) => {
  const gh = fakeGh(t)
  for (const changes of [
    { baseRefOid: advancedBase },
    { state: 'CLOSED' },
    { isDraft: true },
    { mergeable: 'CONFLICTING' },
    { reviewDecision: 'CHANGES_REQUESTED' },
  ]) {
    const result = gh.inspect({ statusCheckRollup: [checkRun('SUCCESS')], ...changes })
    assert.equal(result.status, 'blocked', JSON.stringify(changes))
    assert.equal(result.ci, 'passed')
  }
})

test('keeps optional neutral and skipped checks passing alongside required checks', (t) => {
  const gh = fakeGh(t)
  for (const conclusion of ['NEUTRAL', 'SKIPPED']) {
    const result = gh.inspect({
      reviewDecision: 'REVIEW_REQUIRED',
      statusCheckRollup: [checkRun(conclusion, 'COMPLETED', 'optional'), checkRun('SUCCESS'), statusContext('SUCCESS')],
    }, ['build', 'deploy'])
    assert.equal(result.status, 'ready')
    assert.equal(result.ci, 'passed')
  }
})

test('requires actual success for named checks on open and merged PRs', (t) => {
  const gh = fakeGh(t)
  for (const state of ['OPEN', 'MERGED']) {
    for (const conclusion of ['SUCCESS', 'NEUTRAL', 'SKIPPED']) {
      const result = gh.inspect({
        state,
        mergeCommit: state === 'MERGED' ? { oid: mergeSha } : null,
        mergedBy: state === 'MERGED' ? human : null,
        statusCheckRollup: [checkRun(conclusion)],
      }, ['build'])
      assert.equal(result.ci, conclusion === 'SUCCESS' ? 'passed' : 'pending')
      assert.equal(result.status, state === 'MERGED' ? 'merged' : conclusion === 'SUCCESS' ? 'ready' : 'pending')
      if (state === 'MERGED') {
        assert.equal(result.mergeSha, mergeSha)
        assert.equal(result.humanMergeVerified, true)
      }
    }
  }
})

test('requires the exact successful commit status for templated checks', (t) => {
  const gh = fakeGh(t)
  const required = ['Factory tests', 'llmlint rules', 'Crew llmlint #{pr} · {baseSha}']
  const hosted = required.slice(0, 2).map(name => checkRun('SUCCESS', 'COMPLETED', name))
  const exact = `Crew llmlint #42 · ${parent}`
  const inspect = (checks, changes = {}) => gh.inspect({ statusCheckRollup: [...hosted, ...checks], ...changes }, required)

  for (const checks of [
    [],
    [statusContext('SUCCESS', `Crew llmlint #43 · ${parent}`)],
    [statusContext('SUCCESS', `Crew llmlint #42 · ${advancedBase}`)],
    [statusContext('SUCCESS', exact + ' ')],
    [checkRun('SUCCESS', 'COMPLETED', exact)],
    [statusContext('PENDING', exact)],
  ]) {
    const { status, ci } = inspect(checks)
    assert.deepEqual({ status, ci }, { status: 'pending', ci: 'pending' }, JSON.stringify(checks))
  }

  const failed = inspect([statusContext('FAILURE', exact)])
  assert.equal(failed.status, 'blocked')
  assert.equal(failed.ci, 'failed')

  const passed = inspect([statusContext('SUCCESS', exact)])
  assert.equal(passed.status, 'ready')
  assert.equal(passed.ci, 'passed')

  const merged = { state: 'MERGED', baseRefOid: advancedBase, mergeCommit: { oid: mergeSha }, mergedBy: human }
  assert.equal(inspect([statusContext('SUCCESS', `Crew llmlint #42 · ${advancedBase}`)], merged).ci, 'pending')
  const mergedPassed = inspect([statusContext('SUCCESS', exact)], merged)
  assert.equal(mergedPassed.status, 'merged')
  assert.equal(mergedPassed.ci, 'passed')
})

test('expands repeated tokens independently and keeps unknown tokens literal', (t) => {
  const gh = fakeGh(t)
  const required = ['#{pr}/#{pr} {other}', 'base {baseSha}/{baseSha}']
  const prStatus = statusContext('SUCCESS', '#42/#42 {other}')
  const baseStatus = statusContext('SUCCESS', `base ${parent}/${parent}`)
  assert.equal(gh.inspect({ statusCheckRollup: [prStatus] }, required).ci, 'pending')
  assert.equal(gh.inspect({ statusCheckRollup: [prStatus, baseStatus] }, required).ci, 'passed')
})

test('evaluates every duplicate required check and gives failures precedence', (t) => {
  const gh = fakeGh(t)
  for (const duplicate of [
    checkRun('SKIPPED'), checkRun('NEUTRAL'), checkRun('UNKNOWN'), checkRun(null, 'IN_PROGRESS'),
  ]) {
    const result = gh.inspect({ statusCheckRollup: [checkRun('SUCCESS'), duplicate] }, ['build'])
    assert.equal(result.ci, 'pending')
  }
  const failed = gh.inspect({ statusCheckRollup: [checkRun('SUCCESS'), checkRun('FAILURE')] }, ['build'])
  assert.equal(failed.ci, 'failed')
  assert.equal(failed.status, 'blocked')
})

test('reconciles merged CI on schedule and keeps invalid inspections blocked until recovery', async (t) => {
  const gh = fakeGh(t)
  const root = gh.root
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init', '-b', 'main')
  const id = 'merged-ci'
  const branch = 'crew/' + id
  const tree = git('mktree')
  const base = git('-c', 'user.name=Crew', '-c', 'user.email=crew@example.test', 'commit-tree', tree, '-m', 'Base')
  const sha = git('-c', 'user.name=Crew', '-c', 'user.email=crew@example.test', 'commit-tree', tree, '-p', base, '-m', 'Delivery')
  const mergedPR = { ...pr, branch, sha }
  const target = { repository: pr.repository, base: pr.base, title: 'Deliver', requiredChecks: ['build'] }
  const candidate = { base, tree, digest: 'candidate' }
  const directory = join(git('rev-parse', '--path-format=absolute', '--git-common-dir'), 'crew-runs')
  mkdirSync(join(directory, id), { recursive: true })
  const log = continueRun(directory, id, { display: false })
  log({ type: 'plan', workflow: { mode: 'auto' }, delivery: target })
  log({ type: 'delivery-pr-verified', ...mergedPR })
  const state = {
    phase: 'review', task: { id, workflow: { mode: 'auto' }, delivery: target },
    workspace: { branch, base }, outcome: { type: 'review', candidate },
    lastReview: { verdict: 'approved', candidate, attempt: 1 }, workerAttempts: 1,
    delivery: { pr: mergedPR, sha: mergedPR.sha, identity: { candidate, attempt: 1, target: { ...target, branch } } },
    publication: { stage: 'inspected', status: 'merged', ci: 'pending', url: pr.url, mergeSha },
    publicationCheckedAt: 0,
  }
  const store = runState(directory, id)
  store.save(state)

  let now = 5_000
  t.mock.method(Date, 'now', () => now)
  const refresh = () => refreshPublications({ directory, root, id })
  const calls = () => readFileSync(join(root, 'calls'), 'utf8').split('\n').filter(line => line === 'view').length
  const merged = { state: 'MERGED', headRefName: branch, headRefOid: sha, baseRefOid: base, mergeCommit: { oid: mergeSha }, mergedBy: human }
  assert.equal(store.read().publication.humanMergeVerified, undefined)

  const missingPR = store.read()
  delete missingPR.delivery.pr
  store.save(missingPR)
  gh.respond(merged)
  await refresh()
  assert.deepEqual(store.read().delivery.pr, mergedPR)
  assert.equal(calls(), 1)
  assert.equal(store.read().publication.status, 'merged')
  assert.equal(store.read().publication.ci, 'pending')
  assert.equal(store.read().publication.mergeSha, mergeSha)
  assert.equal(store.read().publication.humanMergeVerified, true)

  gh.respond({ ...merged, statusCheckRollup: [checkRun('FAILURE')] })
  now += 4_999
  await refresh()
  assert.equal(calls(), 1)
  assert.equal(store.read().publication.ci, 'pending')

  now += 1
  await refresh()
  assert.equal(calls(), 2)
  assert.equal(store.read().publication.status, 'merged')
  assert.equal(store.read().publication.ci, 'failed')

  // Only a rerun can change the finished CI of a merged PR.
  gh.respond({ ...merged, headRefOid: advancedBase, statusCheckRollup: [checkRun('SUCCESS')] })
  now += 599_999
  await refresh()
  assert.equal(calls(), 2)

  now += 1
  await refresh()
  assert.equal(calls(), 3)
  assert.equal(store.read().publication.status, 'blocked')
  assert.equal(store.read().publication.mergeSha, undefined)
  assert.equal(store.read().publication.humanMergeVerified, undefined)

  gh.respond(merged)
  now += 4_999
  await refresh()
  assert.equal(calls(), 3)
  assert.equal(store.read().publication.status, 'blocked')

  now += 1
  await refresh()
  assert.equal(calls(), 4)
  assert.equal(store.read().publication.status, 'merged')
  assert.equal(store.read().publication.ci, 'pending')
  assert.equal(store.read().publication.mergeSha, mergeSha)
  assert.equal(store.read().publication.humanMergeVerified, true)

  gh.respond({ ...merged, statusCheckRollup: [checkRun('SUCCESS')] })
  now += 5_000
  await refresh()
  assert.equal(calls(), 5)
  assert.equal(store.read().publication.status, 'merged')
  assert.equal(store.read().publication.ci, 'passed')
  assert.equal(store.read().publication.mergeSha, mergeSha)
  assert.equal(store.read().publication.humanMergeVerified, true)

  now += 5_000
  await refresh()
  assert.equal(calls(), 5)

  store.save({ ...store.read(), publication: { stage: 'inspected', status: 'pending', ci: 'pending' } })
  gh.respond({ ...merged, state: 'CLOSED', mergeCommit: null, mergedBy: null })
  now += 5_000
  await refresh()
  assert.equal(calls(), 6)
  assert.equal(store.read().publication.reason, 'El PR no está abierto.')

  // A closed PR can be reopened.
  gh.respond({ ...merged, state: 'OPEN', mergeCommit: null, mergedBy: null })
  now += 599_999
  await refresh()
  assert.equal(calls(), 6)
  now += 1
  await refresh()
  assert.equal(calls(), 7)
  assert.notEqual(store.read().publication.reason, 'El PR no está abierto.')

  // An explicit request never waits.
  store.save({ ...store.read(), publication: { stage: 'inspected', status: 'blocked', ci: 'failed', reason: 'El PR no está abierto.' } })
  await refreshPublications({ directory, root, id, force: true })
  assert.equal(calls(), 8)
})

test('blocks explicit failures even with missing requirements or incomplete checks', (t) => {
  const gh = fakeGh(t)
  for (const failure of [
    checkRun('FAILURE'), checkRun('TIMED_OUT'), checkRun('CANCELLED'),
    statusContext('FAILURE'), statusContext('ERROR'),
  ]) {
    const result = gh.inspect({
      statusCheckRollup: [failure, checkRun(null, 'IN_PROGRESS')],
    }, ['missing'])
    assert.equal(result.status, 'blocked')
    assert.equal(result.ci, 'failed')
  }
})

test('keeps incomplete, unknown or missing check evidence pending', (t) => {
  const gh = fakeGh(t)
  for (const [rollup, required] of [
    [[], ['build']],
    [[checkRun('SUCCESS')], ['deploy']],
    [[checkRun('SUCCESS', 'IN_PROGRESS')], ['build']],
    [[checkRun(null)], []],
    [[checkRun('UNKNOWN')], []],
    [[statusContext('EXPECTED')], []],
    [[statusContext('PENDING')], []],
    [[statusContext('UNKNOWN')], []],
    [[{ __typename: 'Other', name: 'build', conclusion: 'SUCCESS' }], []],
    [[null], []],
    [null, []],
    [undefined, []],
  ]) {
    const result = gh.inspect({ statusCheckRollup: rollup }, required)
    assert.equal(result.status, 'pending')
    assert.equal(result.ci, 'pending')
  }
})

test('verifies a merge even after base advancement and requires a valid commit SHA', (t) => {
  const gh = fakeGh(t)
  const merged = { state: 'MERGED', baseRefOid: advancedBase, mergedBy: human }
  assert.deepEqual(gh.inspect({ ...merged, mergeCommit: { oid: mergeSha } }), {
    status: 'merged', ci: 'none', reason: 'Merge verificado.', url: pr.url, mergeSha, humanMergeVerified: true,
  })

  for (const mergeCommit of [null, {}, { oid: 'c'.repeat(39) }, { oid: 'z'.repeat(40) }]) {
    const result = gh.inspect({ ...merged, mergeCommit })
    assert.equal(result.status, 'blocked')
    assert.equal(result.mergeSha, undefined)
  }
})

test('blocks merged PRs without a verified human actor', (t) => {
  const gh = fakeGh(t)
  for (const mergedBy of [
    undefined, null, 'operator', [], {}, { login: 'operator' },
    { login: 'operator', is_bot: 'false' }, { is_bot: false },
    { login: ' ', is_bot: false }, { login: 'invalid login', is_bot: false },
    { login: 'automation', is_bot: true }, { login: 'automation[BoT]', is_bot: false },
  ]) {
    assert.deepEqual(gh.inspect({
      state: 'MERGED', mergeCommit: { oid: mergeSha }, mergedBy,
    }), {
      status: 'blocked', ci: 'none', reason: 'GitHub no confirmó que una cuenta humana hizo el merge.', url: pr.url,
    })
  }
})

test('sanitizes malformed JSON and gh execution errors', (t) => {
  const { root } = fakeGh(t)
  writeFileSync(join(root, 'response'), 'private token in malformed JSON')
  for (const fail of [false, true]) {
    if (fail) writeFileSync(join(root, 'fail'), '')
    assert.deepEqual(inspectPR(root, pr, parent), {
      status: 'blocked',
      ci: 'pending',
      reason: 'No se pudo consultar el PR en GitHub.',
      url: pr.url,
    })
  }
})

test('repair distinguishes malformed CI evidence from pending and missing checks', t => {
  const gh = fakeGh(t)
  for (const statusCheckRollup of [
    [checkRun('UNRECOGNIZED')],
    [statusContext('UNRECOGNIZED', 'build')],
    [checkRun(null, 'UNRECOGNIZED')],
    null,
  ]) {
    assert.equal(gh.inspect({ statusCheckRollup }, ['build']).status, 'pending')
    assert.equal(inspectPR(gh.root, pr, parent, ['build'], { repair: true }).status, 'blocked')
  }
  for (const statusCheckRollup of [[], [checkRun(null, 'IN_PROGRESS')]]) {
    gh.respond({ statusCheckRollup })
    assert.equal(inspectPR(gh.root, pr, parent, ['build'], { repair: true }).status, 'pending')
  }
})
