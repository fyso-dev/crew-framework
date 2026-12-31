import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { captureCandidate } from '../src/candidate.js'
import { buildCommit, deliver, validateDelivery } from '../src/delivery.js'
import { pushCandidate } from '../src/github.js'
import { createWorkspace } from '../src/git.js'
import { writeFakeCli } from '../test-support/fake-cli.js'

const repository = 'owner/repo'
const branch = 'crew/delivery'
const title = 'Deliver approved changes'

function fixture(t, config = {}) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'crew-delivery-test-')))
  const root = join(directory, 'root')
  const bare = join(directory, 'remote.git')
  const bin = join(directory, 'bin')
  const prs = join(directory, 'prs.json')
  const body = join(directory, 'body')
  const env = {
    PATH: bin + ':' + process.env.PATH,
    GIT_CONFIG_GLOBAL: join(directory, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_SSH_COMMAND: 'unexpected-interactive-ssh',
    CREW_TEST_REMOTE: bare,
    CREW_TEST_PRS: prs,
    CREW_TEST_BODY: body,
  }
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  let workspace
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    if (workspace) rmSync(workspace.cwd, { recursive: true, force: true })
    rmSync(directory, { recursive: true, force: true })
  })

  mkdirSync(root)
  mkdirSync(bin)
  const gitIn = (cwd, ...args) => execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd()
  const git = (...args) => gitIn(root, ...args)
  const remote = (...args) => gitIn(bare, ...args)
  const setPRs = value => writeFileSync(prs, JSON.stringify(value))
  const script = (name, code) => writeFakeCli(join(bin, name), code)
  setPRs([])
  script('ssh', `
    const { spawnSync, execFileSync } = require('node:child_process')
    const { existsSync, readFileSync, writeFileSync } = require('node:fs')
    const args = process.argv.slice(2)
    const remote = process.env.CREW_TEST_REMOTE
    const command = args.at(-1)
    if (!args.includes('-oBatchMode=yes') || !args.includes('-oStrictHostKeyChecking=yes') ||
        process.env.GIT_TERMINAL_PROMPT !== '0' || process.env.GIT_ASKPASS !== 'false' ||
        process.env.SSH_ASKPASS_REQUIRE !== 'never') process.exit(1)
    if (!args.includes('git@github.com') ||
        !/^(git-upload-pack|git-receive-pack) '\\/?owner\\/repo\\.git'$/.test(command)) process.exit(1)
    const service = command.split(' ')[0]
    if (service === 'git-upload-pack' && existsSync(remote + '/mutate-during-base-query')) {
      const app = readFileSync(remote + '/mutate-during-base-query', 'utf8')
      writeFileSync(app, 'changed during base query\\n')
    }
    if (service === 'git-receive-pack') {
      if (existsSync(remote + '/race')) {
        execFileSync('git', ['-C', remote, 'update-ref', 'refs/heads/crew/delivery', 'refs/heads/main'])
      }
      if (existsSync(remote + '/base-race')) {
        const sha = readFileSync(remote + '/base-race', 'utf8')
        execFileSync('git', ['-C', remote, 'update-ref', 'refs/heads/main', sha])
      }
    }
    const { status } = spawnSync(service, [remote], { stdio: 'inherit' })
    process.exit(status ?? 1)
  `)
  script('gh', `
    const { readFileSync, writeFileSync, existsSync } = require('node:fs')
    const { execFileSync } = require('node:child_process')
    const args = process.argv.slice(2)
    const file = process.env.CREW_TEST_PRS
    const body = process.env.CREW_TEST_BODY
    const prs = JSON.parse(readFileSync(file))
    if (args[0] !== 'api' || !args.includes('github.com')) process.exit(1)
    if (args.includes('GET') && args.includes('repos/owner/repo')) {
      const full_name = existsSync(file + '.foreign') ? 'foreign/repo' : 'owner/repo'
      console.log(JSON.stringify({ full_name }))
      process.exit(0)
    }
    if (!args.includes('repos/owner/repo/pulls') || !args.includes('base=main')) process.exit(1)
    if (args.includes('GET')) {
      if (!args.includes('head=owner:crew/delivery') || !args.includes('--paginate') ||
          !args.includes('--slurp') || !args.includes('state=all')) process.exit(1)
      console.log(JSON.stringify(prs.length ? prs.map(pr => [pr]) : [[]]))
    } else if (args.includes('POST') && args.includes('head=crew/delivery') &&
               args.includes('title=Deliver approved changes') && !prs.length) {
      const sha = execFileSync('git', ['-C', process.env.CREW_TEST_REMOTE, 'rev-parse',
        'refs/heads/crew/delivery'], { encoding: 'utf8' }).trim()
      const repo = { full_name: 'owner/repo' }
      const pr = { number: 1, html_url: 'https://github.com/owner/repo/pull/1',
        base: { ref: 'main', repo }, head: { ref: 'crew/delivery', repo, sha } }
      writeFileSync(file, JSON.stringify([pr]))
      writeFileSync(body, args.find(arg => arg.startsWith('body=')).slice(5))
      if (existsSync(file + '.ambiguous')) process.exit(1)
      console.log(JSON.stringify(pr))
    } else process.exit(1)
  `)
  git('init', '-b', 'main')
  git('config', 'user.name', 'Test')
  git('config', 'user.email', 'test@example.com')
  git('config', 'core.autocrlf', 'false')
  writeFileSync(join(root, 'app.txt'), 'original\n')
  writeFileSync(join(root, 'deleted.txt'), 'remove this\n')
  git('add', '.')
  git('commit', '-m', 'Baseline')
  git('clone', '--bare', root, bare)
  git('remote', 'add', 'origin', 'https://github.com/owner/repo.git')
  git('config', 'url.git@github.com:.pushInsteadOf', 'https://github.com/')
  for (const [key, value] of Object.entries(config)) {
    previous[key] = process.env[key]
    process.env[key] = value
  }
  workspace = createWorkspace(root, 'delivery')
  const originalWorkspace = { ...workspace }
  const app = join(workspace.cwd, 'app.txt')
  writeFileSync(app, 'staged\n')
  gitIn(workspace.cwd, 'add', 'app.txt')
  writeFileSync(app, 'working\r\n')
  writeFileSync(join(workspace.cwd, 'run'), Buffer.from([0, 255]), { mode: 0o755 })
  symlinkSync('run', join(workspace.cwd, 'link'))
  rmSync(join(workspace.cwd, 'deleted.txt'))
  const { candidate, files } = captureCandidate(workspace)
  const planFiles = [...files]
  const state = {
    workspace, workerAttempts: 1, phase: 'review',
    task: {
      id: 'delivery', workflow: { mode: 'auto' }, files: [...files],
      checks: [
        [process.execPath, '-e', "process.stdout.write('sensitive check output')"],
        [process.execPath, '-e', "if (require('node:fs').readFileSync('app.txt', 'utf8') !== 'working\\r\\n') process.exit(1)"],
      ],
      delivery: { repository, base: 'main', title },
    },
    outcome: { type: 'review', ...workspace, files, candidate: { ...candidate } },
    lastReview: { verdict: 'approved', attempt: 1, candidate: { ...candidate }, findings: [] },
  }
  const events = []
  const runs = join(root, git('rev-parse', '--git-common-dir'), 'crew-runs')
  mkdirSync(runs)
  function recordApproval() {
    const { attempt, candidate } = state.lastReview
    const records = [
      { type: 'plan', files: planFiles, checks: state.task.checks, workflow: state.task.workflow, delivery: state.task.delivery },
      { type: 'workspace', ...originalWorkspace },
      ...(state.plan ? [{ type: 'workflow-plan', message: state.plan }] : []),
      { type: 'attempt', attempt },
      ...state.task.checks.map(command => ({ type: 'checked', candidate, command })),
      { type: 'reviewing', attempt, candidate },
      { type: 'review-verdict', ...state.lastReview },
    ]
    writeFileSync(join(runs, 'delivery.jsonl'), records.map(event => JSON.stringify(event)).join('\n') + '\n')
  }
  recordApproval()
  let saved
  const options = {
    root, state,
    save() { saved = structuredClone(state) },
    log(event) { events.push(event) },
  }
  const pr = (sha, overrides = {}) => ({
    number: 1, html_url: 'https://github.com/owner/repo/pull/1',
    base: { ref: 'main', repo: { full_name: repository } },
    head: { ref: branch, repo: { full_name: repository }, sha },
    ...overrides,
  })
  return {
    options, state, candidate, workspace, app, git, gitIn, remote, bare, body, prs, events,
    setPRs, pr, recordApproval, saved: () => structuredClone(saved),
    assertNoPush: () => assert.equal(remote('branch', '--list', branch), ''),
  }
}

test('validates a trusted target and rejects malformed repository, base and title', () => {
  const target = { repository, base: 'release/v1', title }
  assert.deepEqual(validateDelivery(target), target)
  assert.deepEqual(validateDelivery({ ...target, requiredChecks: ['build', 'test / unit'] }),
    { ...target, requiredChecks: ['build', 'test / unit'] })
  for (const change of [
    { repository: 'https://github.com/owner/repo' }, { repository: 'owner/..' },
    { requiredChecks: 'build' }, { requiredChecks: [''] },
    { requiredChecks: [null] }, { merge: true },
    { base: '../main' }, { base: '-main' }, { title: 'a\nb' }, { title: ' ' },
  ]) assert.throws(() => validateDelivery({ ...target, ...change }), /Invalid delivery/)
})

test('publishes the approved bytes, modes and parent while preserving both indexes and heads', async t => {
  const f = fixture(t)
  writeFileSync(join(f.options.root, 'app.txt'), 'developer change')
  f.git('add', 'app.txt')
  const index = cwd => readFileSync(join(cwd, f.gitIn(cwd, 'rev-parse', '--git-path', 'index')))
  const rootIndex = index(f.options.root)
  const workerIndexPath = f.gitIn(f.workspace.cwd, 'rev-parse', '--path-format=absolute', '--git-path', 'index')
  const workerIndex = readFileSync(workerIndexPath)
  const result = await deliver(f.options)
  assert.deepEqual(result, {
    url: 'https://github.com/owner/repo/pull/1', number: 1,
    sha: f.remote('rev-parse', branch), branch, base: 'main', repository,
  })
  assert.equal(f.remote('rev-parse', 'main'), f.candidate.base)
  assert.equal(f.remote('rev-parse', result.sha + '^'), f.candidate.base)
  assert.equal(f.remote('rev-parse', result.sha + '^{tree}'), f.candidate.tree)
  assert.match(f.remote('ls-tree', result.sha), /100755 blob .*\trun/)
  assert.match(f.remote('ls-tree', result.sha), /120000 blob .*\tlink/)
  assert.equal(f.git('rev-parse', 'HEAD'), f.candidate.base)
  assert.equal(f.gitIn(f.workspace.cwd, 'rev-parse', 'HEAD'), f.candidate.base)
  assert.deepEqual(index(f.options.root), rootIndex)
  assert.deepEqual(readFileSync(workerIndexPath), workerIndex)
  assert.equal(readFileSync(f.app, 'utf8'), 'working\r\n')
  assert.equal(readFileSync(join(f.options.root, 'app.txt'), 'utf8'), 'developer change')
  assert.deepEqual(await deliver(f.options), result)
  assert.deepEqual(f.saved().delivery.pr, result)
  assert.match(readFileSync(f.body, 'utf8'), /Original checks passed: 2/)
  assert.doesNotMatch(readFileSync(f.body, 'utf8') + JSON.stringify(f.events), /sensitive check output/)
})

test('rejects ineligible or changed candidates and failing checks before publication', async t => {
  for (const [name, change, error] of [
    ['missing approval', f => delete f.state.lastReview, /approval/],
    ['stale attempt', f => f.state.workerAttempts++, /approval/],
    ['wrong reviewed tree', f => f.state.lastReview.candidate.tree = f.candidate.base, /approval/],
    ['wrong candidate tree', f => {
      f.state.lastReview.candidate.tree = f.state.outcome.candidate.tree = f.candidate.base
    }, /differs/],
    ['changed index digest', f => f.gitIn(f.workspace.cwd, 'add', 'app.txt'), /differs/],
    ['out of scope', f => f.state.task.files = ['app.txt'], /allowlist/],
    ['failed check', f => {
      f.state.task.checks = [[process.execPath, '-e', 'process.exit(1)']]
      f.recordApproval()
    }, /check failed/],
    ['check changed bytes', f => {
      f.state.task.checks = [[process.execPath, '-e', "require('node:fs').writeFileSync('app.txt', 'changed')"]]
      f.recordApproval()
    }, /Candidate changed/],
  ]) {
    await t.test(name, async sub => {
      const f = fixture(sub)
      change(f)
      await assert.rejects(deliver(f.options), error)
      f.assertNoPush()
      assert.equal(f.saved(), undefined)
    })
  }
})

test('rejects a replacement check before it can execute', async t => {
  const f = fixture(t)
  const marker = join(f.workspace.cwd, 'replacement-ran')
  f.state.task.checks = [[process.execPath, '-e',
    "require('node:fs').writeFileSync(process.argv[1], '')", marker]]
  await assert.rejects(deliver(f.options), /original task checks/)
  assert.throws(() => readFileSync(marker), { code: 'ENOENT' })
  f.assertNoPush()
  assert.equal(f.saved(), undefined)
})

test('rejects an expanded allowlist before checks or publication', async t => {
  const f = fixture(t)
  const marker = join(f.workspace.cwd, 'check-ran')
  f.state.task.checks = [[process.execPath, '-e',
    "require('node:fs').writeFileSync(process.argv[1], '')", marker]]
  f.recordApproval()
  f.state.task.files.push('extra.txt')

  await assert.rejects(deliver(f.options), /allowlist/)
  assert.throws(() => readFileSync(marker), { code: 'ENOENT' })
  f.assertNoPush()
  assert.deepEqual(JSON.parse(readFileSync(f.prs)), [])
  assert.equal(f.saved(), undefined)
})

test('a rejected remote leaves a later approved candidate eligible for delivery', async t => {
  const f = fixture(t)
  f.remote('update-ref', '-d', 'refs/heads/main')
  await assert.rejects(deliver(f.options), /Remote base differs/)
  assert.equal(f.saved(), undefined)
  f.remote('update-ref', 'refs/heads/main', f.candidate.base)
  writeFileSync(join(f.workspace.cwd, 'run'), 'new approved bytes')
  const { candidate, files } = captureCandidate(f.workspace)
  f.state.workerAttempts++
  Object.assign(f.state.outcome, { candidate, files })
  Object.assign(f.state.lastReview, { attempt: f.state.workerAttempts, candidate })
  f.recordApproval()
  const result = await deliver(f.options)
  assert.equal(f.remote('rev-parse', result.sha + '^{tree}'), candidate.tree)
})

test('rejects the wrong origin, base and preexisting head', async t => {
  for (const [name, change, error] of [
    ['wrong push origin', f => f.git('remote', 'set-url', '--push', 'origin', 'git@github.com:other/repo.git'), /destination/],
    ['missing remote base', f => f.remote('update-ref', '-d', 'refs/heads/main'), /Remote base/],
    ['unexpected head', f => f.remote('update-ref', 'refs/heads/' + branch, f.candidate.base), /Unexpected remote head/],
  ]) {
    await t.test(name, async sub => {
      const f = fixture(sub)
      change(f)
      await assert.rejects(deliver(f.options), error)
      assert.equal(f.saved(), undefined)
    })
  }
})

test('rejects an API repository mismatch before pushing', async t => {
  const f = fixture(t)
  writeFileSync(f.prs + '.foreign', '')
  await assert.rejects(deliver(f.options), /repository does not match/)
  f.assertNoPush()
})

test('rejects a branch that appears during push even when it permits a fast-forward', async t => {
  const f = fixture(t)
  writeFileSync(join(f.bare, 'race'), '')
  await assert.rejects(deliver(f.options), /Unexpected remote head/)
  assert.equal(f.remote('rev-parse', branch), f.candidate.base)
})

test('rejects a base that advances before receive-pack advertises refs', async t => {
  const f = fixture(t)
  const advanced = f.remote('-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'Advance main')
  writeFileSync(join(f.bare, 'base-race'), advanced)
  await assert.rejects(deliver(f.options), {
    message: 'La base remota no coincide con el commit padre fijado o no se pudo verificar',
  })
  assert.equal(f.remote('rev-parse', 'main'), advanced)
  f.assertNoPush()
  assert.deepEqual(JSON.parse(readFileSync(f.prs)), [])
})

test('preserves a configured executable pre-push hook and honors rejection', async t => {
  const f = fixture(t)
  const hooks = join(f.options.root, 'custom hooks')
  mkdirSync(hooks)
  f.git('config', 'core.hooksPath', 'custom hooks')
  const hook = join(hooks, 'pre-push')
  const install = status => writeFileSync(hook, `#!/bin/sh
printf '%s\n' "$@" > hook-args
cat > hook-input
exit ${status}
`, { mode: 0o700 })

  install(1)
  await assert.rejects(deliver(f.options), /Configured pre-push hook rejected delivery/)
  f.assertNoPush()
  const { sha } = f.saved().delivery
  const origin = 'git@github.com:owner/repo.git'
  assert.equal(readFileSync(join(f.options.root, 'hook-args'), 'utf8'), origin + '\n' + origin + '\n')
  assert.equal(readFileSync(join(f.options.root, 'hook-input'), 'utf8'),
    [sha, sha, 'refs/heads/' + branch, '0'.repeat(sha.length)].join(' ') + '\n')
  install(0)
  assert.equal((await deliver(f.options)).sha, sha)
})

test('rejects a successful pre-push hook that changes the approved worktree before sending the ref', async t => {
  const f = fixture(t)
  const hooks = join(f.options.root, 'custom hooks')
  mkdirSync(hooks)
  f.git('config', 'core.hooksPath', 'custom hooks')
  writeFileSync(join(hooks, 'pre-push'), `#!/bin/sh
cat > /dev/null || exit 1
printf '%s\\n' changed > "${f.app}" || exit 1
exit 0
`, { mode: 0o700 })

  await assert.rejects(deliver(f.options), /El candidato aprobado no pasó la verificación previa al envío/)
  assert.equal(readFileSync(f.app, 'utf8'), 'changed\n')
  f.assertNoPush()
  assert.deepEqual(JSON.parse(readFileSync(f.prs)), [])
})

test('rejects a candidate mutation during the post-hook remote base query', async t => {
  const f = fixture(t)
  const hooks = join(f.bare, 'delivery-hooks')
  mkdirSync(hooks)
  f.git('config', 'core.hooksPath', hooks)
  const marker = join(f.bare, 'mutate-during-base-query')
  writeFileSync(join(hooks, 'pre-push'), `#!/bin/sh
cat > /dev/null || exit 1
printf '%s' "${f.app}" > "${marker}"
`, { mode: 0o700 })

  const error = await deliver(f.options).catch(error => error)
  assert.equal(readFileSync(f.app, 'utf8'), 'changed during base query\n')
  f.assertNoPush()
  assert.deepEqual(JSON.parse(readFileSync(f.prs)), [])
  assert.match(error?.message ?? '', /El candidato aprobado no pasó la verificación previa al envío/)
})

test('verifies hook mutations with the operator Git configuration', async t => {
  const f = fixture(t, {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.excludesFile',
    GIT_CONFIG_VALUE_0: '/dev/null',
  })
  const excludes = join(f.bare, 'excludes')
  writeFileSync(excludes, 'hook-added.txt\n')
  f.git('config', 'core.excludesFile', excludes)
  const hooks = join(f.bare, 'delivery-hooks')
  mkdirSync(hooks)
  f.git('config', 'core.hooksPath', hooks)
  const added = join(f.state.workspace.cwd, 'hook-added.txt')
  writeFileSync(join(hooks, 'pre-push'), `#!/bin/sh
cat > /dev/null || exit 1
printf '%s\\n' added > "${added}"
`, { mode: 0o700 })

  await assert.rejects(deliver(f.options), /El candidato aprobado no pasó la verificación previa al envío/)
  assert.equal(readFileSync(added, 'utf8'), 'added\n')
  f.assertNoPush()
  assert.deepEqual(JSON.parse(readFileSync(f.prs)), [])
})

for (const [capture, ordinal] of [[1, 'first'], [2, 'second']]) {
  test(`rejects a base that advances during the ${ordinal} post-hook candidate capture`, async t => {
    const f = fixture(t)
    const advanced = f.remote('-c', 'user.name=Test', '-c', 'user.email=test@example.com',
      'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'Advance main')
    const hooks = join(f.bare, 'delivery-hooks')
    mkdirSync(hooks)
    f.git('config', 'core.hooksPath', hooks)
    const marker = join(f.bare, 'hook-completed')
    writeFileSync(join(hooks, 'pre-push'), `#!/bin/sh
cat > /dev/null || exit 1
printf '%s' '${capture}' > "${marker}"
`, { mode: 0o700 })
    const bin = process.env.PATH.split(':')[0]
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
    writeFileSync(join(bin, 'git'), `#!/bin/sh
if [ "$1" = ls-files ] && [ "$2" = --others ] && [ -f "${marker}" ]; then
  remaining=$(cat "${marker}") || exit 1
  if [ "$remaining" = 1 ]; then
    "${realGit}" -C "${f.bare}" update-ref refs/heads/main "${advanced}" || exit 1
    rm "${marker}" || exit 1
  else
    printf '%s' "$((remaining - 1))" > "${marker}" || exit 1
  fi
fi
exec "${realGit}" "$@"
`, { mode: 0o700 })

    const error = await deliver(f.options).catch(error => error)
    assert.equal(f.remote('rev-parse', 'main'), advanced)
    f.assertNoPush()
    assert.deepEqual(JSON.parse(readFileSync(f.prs)), [])
    assert.equal(error?.message, 'La base remota no coincide con el commit padre fijado o no se pudo verificar')
  })
}

test('concurrent callers with separate state snapshots reserve the same commit', async t => {
  const f = fixture(t)
  const state = structuredClone(f.state)
  let release
  const blocked = new Promise(resolve => { release = resolve })
  let begin
  const saving = new Promise(resolve => { begin = resolve })
  const first = deliver({ ...f.options, async save() {
    begin()
    await blocked
    f.options.save()
  } })
  await Promise.race([saving, first])
  try {
    // An independently built commit would now have a different SHA.
    f.git('config', 'user.name', 'Concurrent caller')
    const result = await deliver({ ...f.options, state, save() {} })
    assert.equal(result.sha, f.state.delivery.sha)
    assert.equal(result.sha, f.remote('rev-parse', branch))
    assert.equal(JSON.parse(readFileSync(f.prs)).length, 1)
  } finally {
    release()
    await first
  }
  assert.deepEqual(f.saved().delivery.pr, state.delivery.pr)
})

test('rejects duplicate and foreign PRs after a successful push', async t => {
  const f = fixture(t)
  const stopAfterPush = { ...f.options, log(event) {
    if (event.type === 'delivery-head-verified') throw new Error('simulated exit after push')
  } }
  await assert.rejects(deliver(stopAfterPush), /simulated exit/)
  const state = f.saved()
  const { sha } = state.delivery
  const pr = f.pr(sha)
  f.setPRs([pr, { ...pr, number: 2 }])
  await assert.rejects(deliver({ ...f.options, state }), /Multiple GitHub PRs/)
  f.setPRs([f.pr(sha, { head: { ...pr.head, repo: { full_name: 'owner/fork' } } })])
  await assert.rejects(deliver({ ...f.options, state }), /does not match/)
  f.setPRs([f.pr(sha, { head: { ...pr.head, sha: f.candidate.base } })])
  await assert.rejects(deliver({ ...f.options, state }), /does not match/)
})

test('recovers the pushed SHA and reconciles an ambiguous create before local PR progress is saved', async t => {
  const f = fixture(t)
  await assert.rejects(deliver({ ...f.options, log(event) {
    if (event.type === 'delivery-head-verified') throw new Error('simulated exit after push')
  } }), /simulated exit/)
  const state = f.saved()
  const { sha } = state.delivery
  assert.equal(f.remote('rev-parse', branch), sha)
  writeFileSync(f.prs + '.ambiguous', '')
  await assert.rejects(deliver({ ...f.options, state, save() {
    assert.equal(state.delivery.pr.number, 1)
    throw new Error('simulated exit before PR save')
  } }), /simulated exit before PR save/)
  // GitHub already created the PR. A human may have merged it while Crew
  // was down, advancing the base and deleting the published head.
  f.remote('update-ref', 'refs/heads/main', sha)
  f.remote('update-ref', '-d', 'refs/heads/' + branch)
  const retry = f.saved()
  f.git('worktree', 'remove', '--force', f.workspace.cwd)
  const result = await deliver({ ...f.options, state: retry, save() {} })
  assert.deepEqual(result, { url: 'https://github.com/owner/repo/pull/1', number: 1,
    sha, branch, base: 'main', repository })
  assert.deepEqual(retry.delivery.pr, result)
  assert.equal(JSON.parse(readFileSync(f.prs)).length, 1)
})

test('rejects an expanded allowlist before reconciling a PR with a saved SHA', async t => {
  const f = fixture(t)
  const published = await deliver(f.options)
  const state = f.saved()
  delete state.delivery.pr
  state.task.files.push('extra.txt')
  const events = [...f.events]

  await assert.rejects(deliver({ ...f.options, state, save() {
    assert.fail('Unexpected PR reconciliation')
  } }), /allowlist/)
  assert.equal(state.delivery.pr, undefined)
  assert.deepEqual(f.events, events)
  assert.equal(f.remote('rev-parse', branch), published.sha)
})

test('publication requires recorded operator approval for a supervised plan', async t => {
  const f = fixture(t)
  f.state.task.workflow.mode = 'supervised'
  f.state.plan = 'Update the approved files'
  f.state.planApproved = true
  f.recordApproval()

  await assert.rejects(deliver(f.options), /operator approval/)
  f.state.task.workflow.mode = 'auto'
  await assert.rejects(deliver(f.options), /workflow original/)
  assert.deepEqual(f.events, [])
  f.assertNoPush()
})

for (const scenario of ['substitute commit', 'missing reservation']) {
  test('rejects a saved SHA on reconciliation with ' + scenario, async t => {
    const f = fixture(t)
    await deliver(f.options)
    const state = f.saved()
    delete state.delivery.pr
    if (scenario === 'substitute commit') {
      state.delivery.sha = f.git('commit-tree', f.candidate.tree, '-p', f.candidate.base, '-m', 'Substitute')
      f.setPRs([f.pr(state.delivery.sha)])
    } else {
      for (const directory of [f.workspace.cwd, f.options.root]) {
        const metadata = f.gitIn(directory, 'rev-parse', '--absolute-git-dir')
        for (const file of readdirSync(metadata).filter(name => /^crew-delivery-.*\.json$/.test(name))) {
          rmSync(join(metadata, file))
        }
      }
    }
    const originalEvents = [...f.events]
    await assert.rejects(deliver({ ...f.options, state, save() {
      assert.fail('Unexpected PR reconciliation')
    } }), /reservation/)
    assert.deepEqual(f.events, originalEvents)
  })
}

for (const recorded of [false, true]) {
  test('legacy reservation recovery ' + (recorded ? 'accepts a commit receipt' : 'rejects saved progress alone'), async t => {
    const f = fixture(t)
    const published = await deliver(f.options)
    const state = f.saved()
    delete state.delivery.pr
    const metadata = f.git('rev-parse', '--absolute-git-dir')
    const legacy = f.gitIn(f.workspace.cwd, 'rev-parse', '--absolute-git-dir')
    const filename = readdirSync(metadata).find(name => /^crew-delivery-.*\.json$/.test(name))
    const path = join(legacy, filename)
    renameSync(join(metadata, filename), path)

    if (recorded) {
      appendFileSync(join(metadata, 'crew-runs', 'delivery.jsonl'),
        JSON.stringify({ type: 'delivery-commit-saved', sha: published.sha }) + '\n')
      assert.deepEqual(await deliver({ ...f.options, state, save() {} }), published)
    } else {
      const sha = f.git('commit-tree', f.candidate.tree, '-p', f.candidate.base, '-m', 'Substitute')
      state.delivery.sha = sha
      writeFileSync(path, JSON.stringify({ identity: state.delivery.identity, sha }))
      f.setPRs([f.pr(sha)])
      await assert.rejects(deliver({ ...f.options, state, save() {
        assert.fail('Unexpected PR reconciliation')
      } }), /reserva/)
      assert.equal(state.delivery.pr, undefined)
    }
    assert.equal(f.remote('rev-parse', branch), published.sha)
  })
}

test('a repair push rejects a rewound advertised head even if the update is fast-forward', async t => {
  const f = fixture(t)
  const previous = await deliver(f.options)
  writeFileSync(f.app, 'repaired\n')
  const { candidate, files } = captureCandidate(f.workspace)
  const sha = buildCommit(f.options.root, f.workspace, candidate, files, title, previous.sha)
  writeFileSync(join(f.bare, 'race'), '')
  assert.throws(() => pushCandidate(f.options.root, previous, candidate.base, sha, '', previous.sha), /Git operation failed/)
  assert.equal(f.remote('rev-parse', branch), candidate.base)
})
