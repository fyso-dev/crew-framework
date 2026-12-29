import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { resolveTask } from '../src/engine.js'

const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))
const delivery = { repository: 'owner/repo', base: 'main', title: 'Deliver task', requiredChecks: ['build'] }
const task = {
  id: 'flow', title: 'Implement app', files: ['app.txt'],
  checks: [[process.execPath, '-e', "if (require('fs').readFileSync('app.txt','utf8') !== 'implemented') process.exit(1)"]],
  workflow: { mode: 'auto', criteria: ['Update app'] },
}

function fixture(t) {
  // The CLI resolves its Git directory from the child's physical cwd.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'crew-publication-')))
  const root = join(dir, 'root')
  const remote = join(dir, 'remote')
  const bin = join(dir, 'bin')
  const pr = join(dir, 'pr.json')
  const trace = join(dir, 'trace')
  mkdirSync(root)
  mkdirSync(bin)
  const env = {
    ...process.env, PATH: bin + delimiter + process.env.PATH,
    GIT_CONFIG_GLOBAL: join(dir, 'global'), GIT_CONFIG_NOSYSTEM: '1',
    CREW_FIXTURE: dir,
  }
  const git = (...args) => execFileSync('git', args, {
    cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  t.after(() => {
    for (const field of git('worktree', 'list', '--porcelain', '-z').split('\0')) {
      if (field.startsWith('worktree ') && field.slice(9) !== git('rev-parse', '--show-toplevel')) {
        git('worktree', 'remove', '--force', field.slice(9))
      }
    }
    rmSync(dir, { recursive: true, force: true })
  })
  git('init', '-b', 'main')
  git('config', 'user.name', 'Crew fixture')
  git('config', 'user.email', 'crew@example.test')
  writeFileSync(join(root, 'app.txt'), 'baseline')
  git('add', '.')
  git('commit', '-m', 'Initial')
  git('clone', '--bare', root, remote)
  git('remote', 'add', 'origin', 'git@github.com:owner/repo.git')
  const isolateLocalCommit = sha => {
    assert.match(sha, /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
    assert.equal(git('cat-file', '-t', sha), 'commit')
    const object = join(root, '.git', 'objects', sha.slice(0, 2), sha.slice(2))
    assert.equal(git('rev-parse', '--path-format=absolute', '--git-path', 'objects'), join(root, '.git', 'objects'))
    assert.equal(realpathSync(object), object)
    const isolated = mkdtempSync(join(dir, 'isolated-object-'))
    renameSync(object, join(isolated, sha))
    const result = execFileSync('git', ['cat-file', '--batch-check'], {
      cwd: root, env, encoding: 'utf8', input: sha + '\n', stdio: ['pipe', 'pipe', 'pipe'],
    })
    assert.equal(result, sha + ' missing\n')
    assert.equal(git('-C', remote, 'cat-file', '-t', sha), 'commit')
  }
  const script = (name, code) => writeFileSync(join(bin, name), '#!' + process.execPath + '\n' + code, { mode: 0o700 })
  script('codex', `
    const fs = require('node:fs')
    let prompt = ''
    process.stdin.setEncoding('utf8').on('data', text => { prompt += text })
    process.stdin.on('end', () => {
      fs.appendFileSync(process.env.CREW_FIXTURE + '/trace', 'agent\\n')
      const args = process.argv.slice(2)
      if (args.includes('read-only')) {
        const text = prompt.startsWith('Review this checked candidate')
          ? JSON.stringify({ verdict: 'approved', findings: [] }) : 'Update app.txt.'
        console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }))
      } else if (prompt.includes('Required CI failures confirmed by Crew:')) {
        if (!prompt.includes('[{"name":"build","conclusion":"FAILURE"}]') || prompt.includes('REMOTE_SECRET')) process.exit(1)
        fs.writeFileSync('app.txt', 'repaired')
      } else fs.writeFileSync('app.txt', 'implemented')
      console.log(JSON.stringify({ type: 'turn.completed' }))
    })
  `)
  script('ssh', String.raw`
    const { spawnSync } = require('node:child_process')
    const fs = require('node:fs')
    const args = process.argv.slice(2)
    const match = /^(git-upload-pack|git-receive-pack) '\/?owner\/repo\.git'$/.exec(args.at(-1))
    if (!match || !args.includes('git@github.com')) process.exit(1)
    const dir = process.env.CREW_FIXTURE
    if (match[1] === 'git-receive-pack') fs.appendFileSync(dir + '/pushes', 'push\n')
    process.exit(spawnSync(match[1], [dir + '/remote'], { stdio: 'inherit' }).status ?? 1)
  `)
  script('gh', String.raw`
    const fs = require('node:fs')
    const { execFileSync } = require('node:child_process')
    const dir = process.env.CREW_FIXTURE
    const file = dir + '/pr.json'
    const args = process.argv.slice(2)
    const emit = value => console.log(JSON.stringify(value))
    const repo = { full_name: 'owner/repo' }
    fs.appendFileSync(dir + '/github-calls', 'gh\n')
    const existing = fs.existsSync(file) && JSON.parse(fs.readFileSync(file))
    const remoteSha = ref => execFileSync('git', ['-C', dir + '/remote', 'rev-parse', ref], { encoding: 'utf8' }).trim()
    if (args[0] === 'pr' && args[1] === 'view' && args[2] === '1' && existing) {
      if (fs.existsSync(dir + '/fail-view')) process.exit(1)
      if (fs.existsSync(dir + '/hold-view')) {
        fs.writeFileSync(dir + '/view-started', '')
        const deadline = Date.now() + 12_000
        const sleeper = new Int32Array(new SharedArrayBuffer(4))
        while (!fs.existsSync(dir + '/release-view') && Date.now() < deadline) {
          Atomics.wait(sleeper, 0, 0, 50)
        }
        fs.writeFileSync(dir + '/view-finished', '')
      }
      const merged = fs.existsSync(dir + '/merged')
      const inspection = fs.existsSync(dir + '/inspection.json')
        ? JSON.parse(fs.readFileSync(dir + '/inspection.json')) : {}
      const head = fs.existsSync(dir + '/follow-head') ? remoteSha('refs/heads/' + existing.head.ref) : existing.head.sha
      if (head !== existing.head.sha && fs.existsSync(dir + '/fail-repaired-refresh')) {
        const marker = dir + '/saw-repaired-head'
        if (fs.existsSync(marker)) process.exit(1)
        fs.writeFileSync(marker, '')
      }
      const changeCI = dir + '/change-ci-before-dispatch'
      if (fs.existsSync(changeCI)) {
        if (fs.existsSync(changeCI + '.seen')) {
          inspection.conclusion = 'SUCCESS'
          fs.unlinkSync(changeCI)
        } else fs.writeFileSync(changeCI + '.seen', '')
      }
      const conclusion = fs.existsSync(dir + '/follow-head') && head !== existing.head.sha
        ? (fs.existsSync(dir + '/passed') ? 'SUCCESS' : inspection.newConclusion ?? null)
        : Object.hasOwn(inspection, 'conclusion') ? inspection.conclusion
        : (fs.existsSync(dir + '/passed') ? 'SUCCESS' : null)
      return emit({
        url: existing.html_url, headRefOid: inspection.head ?? head, headRefName: existing.head.ref,
        baseRefName: inspection.base ?? 'main', baseRefOid: inspection.parent ?? remoteSha('refs/heads/main'),
        headRepository: { nameWithOwner: 'owner/repo' }, isCrossRepository: false,
        state: merged ? 'MERGED' : 'OPEN', isDraft: inspection.draft ?? false,
        mergeable: inspection.mergeable ?? 'MERGEABLE', reviewDecision: inspection.reviewDecision ?? null,
        mergeCommit: merged ? { oid: inspection.merge ?? existing.head.sha } : null,
        mergedBy: merged && !Object.hasOwn(inspection, 'mergedBy')
          ? { id: 'user-id', is_bot: false, login: 'operator', name: '' } : inspection.mergedBy,
        statusCheckRollup: inspection.rollup ?? (conclusion || inspection.checkStatus ?
          [{ __typename: 'CheckRun', name: 'build',
            status: inspection.checkStatus ?? 'COMPLETED', conclusion, detailsUrl: 'REMOTE_SECRET' }] : []),
      })
    }
    if (args[0] !== 'api' || !args.includes('github.com') || fs.existsSync(dir + '/view-only')) process.exit(1)
    if (args.includes('repos/owner/repo') && args.includes('GET')) return emit(repo)
    if (!args.includes('repos/owner/repo/pulls') || !args.includes('base=main')) process.exit(1)
    if (args.includes('GET')) return emit(existing ? [[existing]] : [[]])
    if (!args.includes('POST') || existing || fs.existsSync(dir + '/fail-post')) process.exit(1)
    const ref = args.find(arg => arg.startsWith('head=')).slice(5)
    const pr = { number: 1, html_url: 'https://github.com/owner/repo/pull/1',
      base: { ref: 'main', repo }, head: { ref, repo, sha: remoteSha('refs/heads/' + ref) } }
    fs.writeFileSync(file, JSON.stringify(pr))
    emit(pr)
  `)
  const options = { cwd: root, env, encoding: 'utf8', timeout: 45_000 }
  const crew = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], options)
    assert.ifError(result.error)
    return result
  }
  const json = (name, value) => {
    const file = join(dir, name)
    writeFileSync(file, JSON.stringify(value))
    return file
  }
  const runs = join(root, '.git', 'crew-runs')
  const stateFile = id => join(runs, id, 'state.json')
  const historyFile = id => join(runs, id + '.jsonl')
  const interruptStartup = contract => {
    const preload = join(dir, 'interrupt.cjs')
    writeFileSync(preload, `
      const fs = require('node:fs')
      const rename = fs.renameSync
      fs.renameSync = (source, target) => {
        rename(source, target)
        if (target === ${JSON.stringify(stateFile(task.id))}) process.kill(process.pid, 'SIGKILL')
      }
      require('node:module').syncBuiltinESMExports()
    `)
    const result = spawnSync(process.execPath, ['--require', preload, cli, 'run', contract], options)
    assert.ifError(result.error)
    assert.equal(result.signal, 'SIGKILL', result.stderr)
    assert.equal(JSON.parse(readFileSync(stateFile(task.id))).phase, 'starting')
    assert.equal(existsSync(historyFile(task.id)), false)
  }
  const read = name => readFileSync(join(dir, name), 'utf8')
  return {
    crew, json, git, pr, remote, stateFile, historyFile, read, interruptStartup, isolateLocalCommit,
    state: (id = task.id) => JSON.parse(readFileSync(stateFile(id))),
    mark: name => writeFileSync(join(dir, name), ''),
    unmark: name => rmSync(join(dir, name)),
    exists: name => existsSync(join(dir, name)),
    start: (...args) => spawn(process.execPath, [cli, ...args], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] }),
  }
}

test('delivery is opt-in and validates the trusted workflow target', () => {
  const { workflow, ...local } = task
  assert.throws(() => resolveTask({ ...local, delivery }), /requires a workflow/)
  assert.throws(() => resolveTask({ ...task, delivery: { ...delivery, base: 'crew/flow' } }), /base must differ/)
  assert.throws(() => resolveTask({ ...task, delivery: null }), /Invalid delivery/)
  assert.deepEqual(resolveTask({ ...task, delivery }).delivery, delivery)
  assert.equal(resolveTask(task).delivery, undefined)
})

for (const scenario of ['original', 'missing', 'edited checks', 'edited delivery', 'different base', 'local only', 'recorded plan']) {
  test('startup recovery with ' + scenario + ' delivery evidence', t => {
    const f = fixture(t)
    f.interruptStartup(f.json('task.json', scenario === 'local only' ? task : { ...task, delivery }))
    const file = f.stateFile(task.id)
    const evidence = join(dirname(file), 'initial-plan.json')
    const state = f.state()
    if (scenario === 'missing') rmSync(evidence, { force: true })
    if (scenario === 'edited checks') state.task.checks.push([process.execPath, '-e', ''])
    if (scenario === 'edited delivery') state.task.delivery.title = 'Edited title'
    if (scenario === 'different base') {
      f.git('-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-m', 'Different base')
      state.workspace.base = f.git('rev-parse', 'HEAD')
    }
    if (scenario === 'local only') state.task.delivery = delivery
    const history = f.historyFile(task.id)
    const recordedPlan = {
      time: new Date().toISOString(), type: 'plan', id: task.id,
      title: task.title, files: task.files, checks: task.checks, workflow: resolveTask(task).workflow,
    }
    if (scenario === 'recorded plan') writeFileSync(history, JSON.stringify(recordedPlan) + '\n')
    if (scenario !== 'original') writeFileSync(file, JSON.stringify(state))
    const result = f.crew('resume', task.id)
    if (scenario === 'original') {
      assert.equal(result.status, 0, result.stdout + result.stderr)
      assert.equal(f.state().delivery.pr.number, 1)
      f.mark('view-only')
      const refresh = f.crew('publish', task.id)
      assert.equal(refresh.status, 0, refresh.stdout + refresh.stderr)
      assert.equal(f.read('pushes'), 'push\n')
    } else {
      assert.equal(result.status, 1, result.stdout + result.stderr)
      if (['missing', 'local only'].includes(scenario)) {
        assert.match(result.stderr, /workflow original/)
      } else {
        assert.match(result.stdout, /original task delivery authorization/)
      }
      assert.equal(f.exists('github-calls'), false)
      assert.equal(f.exists('pushes'), false)
    }
    const plans = readFileSync(history, 'utf8').trim().split('\n').map(JSON.parse)
      .filter(event => event.type === 'plan')
    assert.equal(plans.length, 1)
    assert.deepEqual(plans[0].delivery, scenario === 'original' ? delivery : undefined)
    if (scenario === 'recorded plan') assert.deepEqual(plans[0], recordedPlan)
  })
}

test('startup recovery rejects supervised workflow mode drift before launching the planner', t => {
  const f = fixture(t)
  const workflow = { ...task.workflow, mode: 'supervised' }
  f.interruptStartup(f.json('task.json', { ...task, delivery, workflow }))
  const state = f.state()
  state.task.workflow.mode = 'auto'
  writeFileSync(f.stateFile(task.id), JSON.stringify(state))

  const result = f.crew('resume', task.id)
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stderr, /workflow original/)
  assert.equal(f.state().workspaceReady, false)
  assert.equal(f.exists('github-calls'), false)
  assert.equal(f.exists('pushes'), false)
})

for (const [mode, legacy] of [['supervised', false], ['auto', false], ['supervised', true]]) {
  test('startup recovery preserves the ' + (legacy ? 'legacy' : 'original') + ' local workflow mode ' + mode, t => {
    const f = fixture(t)
    f.interruptStartup(f.json('task.json', { ...task, workflow: { ...task.workflow, mode } }))
    if (legacy) rmSync(join(dirname(f.stateFile(task.id)), 'initial-plan.json'), { force: true })
    const result = f.crew('resume', task.id)
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.equal(f.state().phase, mode === 'supervised' ? 'awaiting-approval' : 'review')
    assert.equal(f.exists('github-calls'), false)
  })
}

test('startup recovery blocks a legacy supervised run with its workflow removed', t => {
  const f = fixture(t)
  f.interruptStartup(f.json('task.json', { ...task, workflow: { ...task.workflow, mode: 'supervised' } }))
  const file = f.stateFile(task.id)
  rmSync(join(dirname(file), 'initial-plan.json'))
  const state = f.state()
  delete state.task.workflow
  writeFileSync(file, JSON.stringify(state))

  for (let attempt = 0; attempt < 2; attempt++) {
    const result = f.crew('resume', task.id)
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.match(result.stderr, /workflow original/)
  }
  assert.equal(f.state().workspaceReady, false)
  assert.equal(f.exists('trace'), false)
})

test('startup recovery rejects supervised-to-auto drift in a local workflow', t => {
  const f = fixture(t)
  f.interruptStartup(f.json('task.json', { ...task, workflow: { ...task.workflow, mode: 'supervised' } }))
  const state = f.state()
  state.task.workflow.mode = 'auto'
  writeFileSync(f.stateFile(task.id), JSON.stringify(state))

  const result = f.crew('resume', task.id)
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stderr, /workflow original/)
  assert.equal(f.state().workspaceReady, false)
})

test('approving a supervised delivery automatically publishes its reviewed candidate', t => {
  const f = fixture(t)
  const contract = f.json('task.json', { ...task, delivery, workflow: { ...task.workflow, mode: 'supervised' } })
  const run = f.crew('run', contract)
  assert.equal(run.status, 0, run.stdout + run.stderr)
  assert.equal(f.state().phase, 'awaiting-approval')
  assert.equal(f.exists('github-calls'), false)
  const approved = f.crew('approve', task.id)
  assert.equal(approved.status, 0, approved.stdout + approved.stderr)
  assert.equal(f.state().lastReview.verdict, 'approved')
  assert.equal(f.state().delivery.pr.number, 1)
  assert.equal(f.read('pushes'), 'push\n')
})

for (const command of ['status', 'watch']) {
  test(command + ' refreshes changed CI for the recorded PR independently', t => {
    const f = fixture(t)
    const run = f.crew('run', f.json('task.json', { ...task, delivery }))
    assert.equal(run.status, 0, run.stdout + run.stderr)
    const state = f.state()
    assert.equal(state.publication.ci, 'pending')
    state.publicationCheckedAt = 0
    writeFileSync(f.stateFile(task.id), JSON.stringify(state))
    f.mark('passed')
    f.mark('view-only')
    const result = command === 'watch' ? f.crew(command, task.id) : f.crew(command)
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /ready.*CI: passed/)
    assert.equal(f.state().publication.ci, 'passed')
    assert.equal(f.read('pushes'), 'push\n')
  })
}

test('automatic publication follows review, watch waits for CI, and publish only refreshes the recorded PR', async t => {
  const f = fixture(t)
  const result = f.crew('run', f.json('task.json', { ...task, delivery }))
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const state = f.state()
  assert.equal(state.outcome.type, 'review')
  assert.equal(state.lastReview.verdict, 'approved')
  assert.deepEqual(state.outcome.candidate, state.lastReview.candidate)
  assert.equal(state.publication.status, 'pending')
  assert.match(f.crew('status').stdout, /pending.*CI: pending.*https:\/\/github.com\/owner\/repo\/pull\/1/)
  const child = f.start('watch', task.id)
  t.after(() => child.kill())
  const closed = once(child, 'close', { signal: AbortSignal.timeout(45_000) })
  closed.catch(() => {})
  let output = ''
  child.stdout.setEncoding('utf8').on('data', data => { output += data })
  for (let i = 0; i < 100 && !output.includes('CI: pending'); i++) await delay(50)
  assert.match(output, /review.*Listo para revisar/)
  assert.match(output, /CI: pending/)
  assert.equal(child.exitCode, null)
  f.mark('passed')
  f.mark('view-only')
  const agents = f.read('trace')
  const published = f.crew('publish', task.id)
  assert.equal(published.status, 0, published.stderr)
  assert.match(published.stdout, /ready.*CI: passed/)
  assert.deepEqual(await closed, [0, null])
  assert.match(output, /ready.*CI: passed/)
  assert.equal(f.read('pushes'), 'push\n')
  assert.equal(f.read('trace'), agents)
  assert.deepEqual(f.state().outcome, state.outcome)
  const summary = f.crew('usage', task.id, '--summary')
  assert.equal(summary.status, 0, summary.stdout + summary.stderr)
  assert.match(summary.stdout, /^PROVEEDOR +MODELO\b/m)
  const detail = f.crew('usage', task.id)
  assert.equal(detail.status, 0, detail.stdout + detail.stderr)
  assert.match(detail.stdout, /^REGISTRADO\b/m)
})

test('publish recovers an interrupted delivery without a second push or new agent work', t => {
  const f = fixture(t)
  f.mark('fail-post')
  const run = f.crew('run', f.json('task.json', { ...task, delivery }))
  assert.equal(run.status, 1, run.stdout + run.stderr)
  const state = f.state()
  assert.equal(state.phase, 'review')
  assert.equal(state.publication.stage, 'failed')
  assert.ok(state.delivery.sha)
  assert.equal(existsSync(f.pr), false)
  // Recreate the durable state left by an exit between push and PR creation.
  state.publication = { ...state.publication, stage: 'publishing', status: 'pending' }
  writeFileSync(f.stateFile(task.id), JSON.stringify(state))
  assert.match(f.crew('status').stdout, /Publicación interrumpida/)
  const agents = f.read('trace')
  f.unmark('fail-post')
  const result = f.crew('publish', task.id)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(f.state().delivery.pr.sha, state.delivery.sha)
  assert.deepEqual(f.state().outcome, state.outcome)
  assert.equal(f.read('pushes'), 'push\n')
  assert.equal(f.read('trace'), agents)
})

test('a failed publication check leaves the approved review intact and prevents remote writes', t => {
  const f = fixture(t)
  const marker = f.json('check-count', 0)
  const check = [process.execPath, '-e', `
    const fs = require('node:fs')
    const count = JSON.parse(fs.readFileSync(process.argv[1]))
    fs.writeFileSync(process.argv[1], JSON.stringify(count + 1))
    process.exit(count ? 1 : 0)
  `, marker]
  const run = f.crew('run', f.json('task.json', { ...task, delivery, checks: [check] }))
  assert.equal(run.status, 1, run.stdout + run.stderr)
  const state = f.state()
  assert.equal(state.outcome.type, 'review')
  assert.equal(state.lastReview.verdict, 'approved')
  assert.equal(state.publication.status, 'blocked')
  assert.match(state.publication.reason, /Delivery check failed/)
  assert.equal(state.delivery, undefined)
  assert.equal(existsSync(f.pr), false)
  assert.throws(() => f.read('pushes'), { code: 'ENOENT' })
})

for (const failSecond of [false, true]) {
  test('publication requires both original checks to pass again' +
    (failSecond ? ' and keeps initial approval if the second fails' : ''), t => {
    const f = fixture(t)
    const trace = f.json('checks.json', [])
    const checks = ['first', 'second'].map(name => [process.execPath, '-e', `
      const fs = require('node:fs')
      const [file, name, fail] = process.argv.slice(1)
      const calls = JSON.parse(fs.readFileSync(file))
      const recheck = calls.includes(name)
      calls.push(name)
      fs.writeFileSync(file, JSON.stringify(calls))
      if (recheck && fail === 'true') process.exit(1)
    `, trace, name, String(failSecond && name === 'second')])
    const run = f.crew('run', f.json('task.json', { ...task, delivery, checks }))
    assert.equal(run.status, failSecond ? 1 : 0, run.stdout + run.stderr)
    assert.deepEqual(JSON.parse(f.read('checks.json')), ['first', 'second', 'first', 'second'])

    const state = f.state()
    assert.equal(state.outcome.type, 'review')
    assert.equal(state.lastReview.verdict, 'approved')
    const events = readFileSync(f.historyFile(task.id), 'utf8').trimEnd().split('\n').map(JSON.parse)
    const verdictIndex = events.findIndex(event => event.type === 'review-verdict')
    const verdict = events[verdictIndex]
    assert.equal(verdict?.verdict, 'approved')
    assert.deepEqual(verdict.candidate, state.outcome.candidate)
    assert.deepEqual(state.lastReview.candidate, verdict.candidate)
    const initialChecks = events.slice(0, verdictIndex).filter(event => event.type === 'checked')
    assert.deepEqual(initialChecks.map(event => event.command), checks)
    for (const event of initialChecks) assert.deepEqual(event.candidate, verdict.candidate)
    assert.equal(events.slice(0, verdictIndex).some(event => event.type === 'delivery-check-passed'), false)
    assert.deepEqual(events.filter(event => event.type === 'delivery-check-passed').map(event => event.check),
      failSecond ? [1] : [1, 2])

    if (failSecond) {
      assert.equal(state.publication.status, 'blocked')
      assert.match(state.publication.reason, /Delivery check failed/)
      assert.equal(state.delivery, undefined)
      assert.equal(f.exists('pushes'), false)
      assert.equal(existsSync(f.pr), false)
    } else {
      assert.equal(f.read('pushes'), 'push\n')
      assert.equal(state.delivery.pr.number, 1)
      assert.equal(existsSync(f.pr), true)
    }
  })
}

for (const legacy of [false, true]) {
  test('publication worktree rejects a moved checkout using the ' + (legacy ? 'journal' : 'receipt'), t => {
    const f = fixture(t)
    const marker = f.json('check-count', 0)
    const check = [process.execPath, '-e', `
      const fs = require('node:fs')
      const count = JSON.parse(fs.readFileSync(process.argv[1]))
      fs.writeFileSync(process.argv[1], JSON.stringify(count + 1))
      process.exit(count === 1 ? 1 : 0)
    `, marker]
    const run = f.crew('run', f.json('task.json', { ...task, delivery, checks: [check] }))
    assert.equal(run.status, 1, run.stdout + run.stderr)
    const state = f.state()
    assert.equal(state.lastReview.verdict, 'approved')
    assert.match(state.publication.reason, /Delivery check failed/)
    assert.equal(f.read('check-count'), '2')

    const file = f.stateFile(task.id)
    if (legacy) rmSync(join(dirname(file), 'initial-plan.json'))
    const moved = state.workspace.cwd + '-moved'
    f.git('worktree', 'move', state.workspace.cwd, moved)
    state.workspace.cwd = moved
    state.outcome.cwd = moved
    writeFileSync(file, JSON.stringify(state))

    const result = f.crew('publish', task.id)
    assert.equal(f.read('check-count'), '2')
    assert.equal(f.exists('pushes'), false)
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.match(result.stdout + result.stderr, /worktree original/)
  })
}

test('queue runs independent tasks during CI and keeps dependents blocked before merge', t => {
  const f = fixture(t)
  const local = { ...task, workflow: undefined }
  const manifest = f.json('queue.json', { tasks: [
    { id: 'first', revision: 'v1', priority: 10, task: { ...task, id: 'first', delivery } },
    { id: 'dependent', revision: 'v1', dependsOn: ['first'], task: { ...local, id: 'dependent' } },
    { id: 'independent', revision: 'v1', task: { ...local, id: 'independent' } },
  ] })
  const run = f.crew('queue', 'run', manifest, '--once')
  assert.equal(run.status, 0, run.stdout + run.stderr)
  const status = () => {
    const result = f.crew('queue', 'status')
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  assert.match(status(), /first@v1.*pending.*CI: pending.*https:\/\/github.com\/owner\/repo\/pull\/1/)
  assert.match(status(), /^dependent@v1.*blocked/m)
  assert.match(status(), /independent@v1.*review/)
  f.mark('passed')
  assert.match(status(), /first@v1.*ready.*CI: passed/)
  assert.match(status(), /^dependent@v1.*blocked/m)
  f.mark('merged')
  assert.match(status(), /first@v1.*merged.*base local/)
  assert.match(status(), /^dependent@v1.*blocked/m)
  const { head } = JSON.parse(f.read('pr.json'))
  f.git('merge', '--ff-only', head.sha)
  assert.match(status(), /^dependent@v1.*ready/m)
  assert.equal(f.read('pushes'), 'push\n')
})

test('queue requires the approved tree, pinned parents, PR identity, and green CI on the local base', t => {
  const f = fixture(t)
  const manifest = f.json('queue.json', { tasks: [
    { id: 'first', revision: 'v1', task: { ...task, id: 'first', delivery } },
    { id: 'dependent', revision: 'v1', dependsOn: ['first'],
      task: { ...task, id: 'dependent', workflow: undefined } },
  ] })
  const run = f.crew('queue', 'run', manifest, '--once')
  assert.equal(run.status, 0, run.stdout + run.stderr)
  const { head } = JSON.parse(f.read('pr.json'))
  const base = f.git('rev-parse', 'main')
  const tree = f.git('rev-parse', head.sha + '^{tree}')
  const wrongTree = f.git('commit-tree', base + '^{tree}', '-p', base, '-m', 'Wrong tree')
  const wrongFirstParent = f.git('commit-tree', tree, '-p', wrongTree, '-m', 'Wrong first parent')
  const wrongSecondParent = f.git('commit-tree', tree, '-p', base, '-p', wrongTree, '-m', 'Wrong second parent')
  const merge = f.git('commit-tree', tree, '-p', base, '-p', head.sha, '-m', 'Approved merge')
  const runId = head.ref.slice('crew/'.length)
  const status = (inspection, expectedExit = 0) => {
    f.json('inspection.json', { merge, conclusion: 'SUCCESS', ...inspection })
    const refresh = f.crew('publish', runId)
    assert.equal(refresh.status, expectedExit, refresh.stdout + refresh.stderr)
    const result = f.crew('queue', 'status')
    assert.equal(result.status, 0, result.stdout + result.stderr)
    return result.stdout
  }
  const blocked = (inspection, publication, label, expectedExit = 0) => {
    const output = status(inspection, expectedExit)
    assert.match(output, publication, label)
    assert.match(output, /^dependent@v1.*blocked/m, label)
  }
  const greenMerge = /first@v1.*merged.*CI: passed.*base local/
  f.mark('merged')
  blocked({ merge: 'f'.repeat(40) }, greenMerge, 'missing merge object')
  blocked({}, greenMerge, 'merge exists outside the selected base')

  // Put the reported commits on main before checking their individual proofs.
  const tip = f.git('commit-tree', tree, '-p', merge, '-p', wrongFirstParent,
    '-p', wrongSecondParent, '-m', 'Later integration')
  f.git('merge', '--ff-only', tip)
  blocked({ merge: wrongTree }, greenMerge, 'wrong tree')
  blocked({ merge: wrongFirstParent }, greenMerge, 'wrong first parent')
  blocked({ merge: wrongSecondParent }, greenMerge, 'wrong second parent')
  blocked({ head: base }, /first@v1.*blocked.*identidad/, 'wrong PR head', 1)
  blocked({ base: 'other' }, /first@v1.*blocked.*identidad/, 'wrong PR base', 1)
  for (const [inspection, ci, label] of [
    [{ conclusion: null, checkStatus: 'IN_PROGRESS' }, 'pending', 'pending required CI'],
    [{ conclusion: null }, 'pending', 'missing required CI'],
    [{ conclusion: 'FAILURE' }, 'failed', 'failed required CI'],
  ]) {
    const output = status(inspection)
    assert.match(output, new RegExp('^first@v1.*merged.*CI: ' + ci + '.*CI debe estar aprobada', 'm'), label)
    assert.ok(output.includes('crew publish ' + runId + '.'), label)
    assert.match(output, /^dependent@v1.*blocked/m, label)
  }
  blocked({ mergedBy: null }, /first@v1.*blocked.*cuenta humana/, 'missing merge actor', 1)
  blocked({ mergedBy: { login: 'automation[bot]', is_bot: false } },
    /first@v1.*blocked.*cuenta humana/, 'bot login', 1)
  assert.match(status({}), /^dependent@v1.*ready/m)
  assert.equal(f.state(runId).publication.humanMergeVerified, true)
  assert.equal(f.state(runId).publication.mergedBy, undefined)

  const cached = f.state(runId)
  delete cached.publication.humanMergeVerified
  writeFileSync(f.stateFile(runId), JSON.stringify(cached))
  const stale = f.crew('queue', 'status')
  assert.equal(stale.status, 0, stale.stdout + stale.stderr)
  assert.match(stale.stdout, /^dependent@v1.*blocked/m)
  assert.match(stale.stdout, /Falta verificar quién hizo el merge/)
  assert.match(status({}), /^dependent@v1.*ready/m)
  assert.equal(f.state(runId).publication.humanMergeVerified, true)

  assert.match(status({ conclusion: null }), /^dependent@v1.*blocked/m)
  const edited = f.state(runId)
  assert.equal(edited.publication.ci, 'pending')
  edited.publication.ci = 'passed'
  writeFileSync(f.stateFile(runId), JSON.stringify(edited))
  const calls = f.read('github-calls')
  const blockedByInspection = () => {
    const result = f.crew('queue', 'status')
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /^dependent@v1.*blocked/m)
    assert.ok(result.stdout.includes('crew publish ' + runId + '.'))
  }
  blockedByInspection()
  assert.equal(f.read('github-calls'), calls)
  assert.match(status({}), /^dependent@v1.*ready/m)
  assert.deepEqual(f.state(runId).publication, edited.publication)

  const journal = f.historyFile(runId)
  const historical = readFileSync(journal, 'utf8').trimEnd().split('\n')
    .filter(line => JSON.parse(line).type !== 'publication-inspection')
  writeFileSync(journal, historical.join('\n') + '\n')
  blockedByInspection()
  assert.match(status({}), /^dependent@v1.*ready/m)
  assert.deepEqual(f.state(runId).publication, edited.publication)
})

test('publish pins every delivery field to the original plan before accessing GitHub', t => {
  const f = fixture(t)
  f.mark('fail-post')
  const run = f.crew('run', f.json('task.json', { ...task, delivery }))
  assert.equal(run.status, 1, run.stdout + run.stderr)
  const state = f.state()
  const calls = f.read('github-calls')
  for (const change of [{ repository: 'other/repo' }, { base: 'other' },
    { title: 'Different title' }, { requiredChecks: [] }]) {
    writeFileSync(f.stateFile(task.id), JSON.stringify({
      ...state, task: { ...state.task, delivery: { ...delivery, ...change } },
    }))
    const result = f.crew('publish', task.id)
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.match(result.stdout, /original task delivery authorization/)
    assert.equal(f.read('github-calls'), calls)
  }
})

test('a locally reviewed task cannot opt into delivery retroactively', t => {
  const f = fixture(t)
  const run = f.crew('run', f.json('task.json', task))
  assert.equal(run.status, 0, run.stdout + run.stderr)
  const local = f.crew('publish', task.id)
  assert.equal(local.status, 1)
  assert.match(local.stderr, /no tiene una entrega revisada/)
  const state = f.state()
  state.task.delivery = delivery
  writeFileSync(f.stateFile(task.id), JSON.stringify(state))
  const result = f.crew('publish', task.id)
  assert.equal(result.status, 1)
  assert.match(result.stdout, /original task delivery authorization/)
  assert.equal(f.exists('github-calls'), false)
})

test('queue schedules a newly eligible task while a GitHub inspection is in flight', async t => {
  const f = fixture(t)
  const local = { ...task, workflow: undefined }
  const manifest = f.json('queue.json', { tasks: [
    { id: 'published', revision: 'v1', priority: 10, task: { ...task, id: 'published', delivery } },
    { id: 'local', revision: 'v1', task: { ...local, id: 'local' } },
    { id: 'next', revision: 'v1', dependsOn: ['local'], task: { ...local, id: 'next' } },
  ] })
  const first = f.crew('queue', 'run', manifest, '--once')
  assert.equal(first.status, 0, first.stdout + first.stderr)
  const id = name => 'queue-' + createHash('sha256').update(JSON.stringify([name, 'v1'])).digest('hex').slice(0, 40)
  const published = f.state(id('published'))
  published.publicationCheckedAt = 0
  writeFileSync(f.stateFile(id('published')), JSON.stringify(published))
  const { workspace } = f.state(id('local'))
  f.git('-C', workspace.cwd, 'add', 'app.txt')
  const tree = f.git('-C', workspace.cwd, 'write-tree')
  const sha = f.git('commit-tree', tree, '-p', workspace.base, '-m', 'Integrate local task')
  f.git('merge', '--ff-only', sha)

  f.mark('hold-view')
  const child = f.start('queue', 'run', manifest)
  child.stdout.resume()
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data })
  const closed = once(child, 'close', { signal: AbortSignal.timeout(45_000) })
  closed.catch(() => {})
  const waitFor = async condition => {
    for (let i = 0; i < 100 && !condition() && child.exitCode === null; i++) await delay(50)
    assert.ok(condition(), stderr)
  }
  try {
    await waitFor(() => f.exists('view-started'))
    let accepted = f.crew('queue', 'accept', 'local', sha)
    for (let i = 0; i < 5 && /otro proceso supervisándola/.test(accepted.stderr); i++) {
      await delay(80)
      accepted = f.crew('queue', 'accept', 'local', sha)
    }
    assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr)
    const next = id('next')
    await waitFor(() => existsSync(f.stateFile(next)) &&
      ['review', 'failed'].includes(f.state(next).phase))
    assert.equal(f.exists('view-finished'), false)
  } finally {
    f.mark('release-view')
    for (let i = 0; i < 100 && !f.exists('view-finished') && child.exitCode === null; i++) await delay(50)
    child.kill()
    await closed
  }
})

test('queue finishes an independent task while the first inspection of a new PR is held', async t => {
  const f = fixture(t)
  const manifest = f.json('queue.json', { tasks: [
    { id: 'published', revision: 'v1', priority: 10, task: { ...task, id: 'published', delivery } },
    { id: 'independent', revision: 'v1', task: { ...task, id: 'independent', workflow: undefined } },
  ] })
  const id = name => 'queue-' + createHash('sha256').update(JSON.stringify([name, 'v1'])).digest('hex').slice(0, 40)
  f.mark('hold-view')
  const child = f.start('queue', 'run', manifest, '--once')
  let output = ''
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', data => { output += data })
  }
  const closed = once(child, 'close')
  const waitFor = async (condition, timeout) => {
    const deadline = Date.now() + timeout
    while (!condition() && child.exitCode === null && Date.now() < deadline) await delay(50)
    assert.ok(condition(), output)
  }
  try {
    await waitFor(() => f.exists('view-started'), 30_000)
    const published = f.state(id('published'))
    assert.equal(published.publication.stage, 'published')
    assert.equal(published.delivery.pr.number, 1)
    const independent = id('independent')
    await waitFor(() => existsSync(f.stateFile(independent)) &&
      f.state(independent).phase === 'review', 8_000)
    assert.equal(f.exists('view-finished'), false)
    f.mark('release-view')
    const [code] = await closed
    assert.equal(code, 0, output)
    assert.equal(f.state(id('published')).publication.stage, 'inspected')
  } finally {
    f.mark('release-view')
    if (child.exitCode === null) child.kill()
    await closed
  }
})

for (const scenario of [
  'edited PR and SHA', 'missing supervised approval', 'verified event without worktree', 'modern reservation alone',
  'legacy reservation with commit receipt', 'legacy reservation without commit receipt',
  'edited parent without worktree', 'missing PR with verified receipt', 'missing delivery with verified receipt',
  'conflicting SHA with verified receipt', 'pruned head', 'pruned head with edited parent',
  'pruned head with edited SHA', 'pruned head without recorded review',
  'pruned head with missing PR',
]) {
  test('saved PR refresh with ' + scenario, t => {
    const f = fixture(t)
    const supervised = scenario === 'missing supervised approval'
    const workflow = { ...task.workflow, mode: supervised ? 'supervised' : 'auto' }
    const run = f.crew('run', f.json('task.json', { ...task, delivery, workflow }))
    assert.equal(run.status, 0, run.stdout + run.stderr)
    if (supervised) {
      const approved = f.crew('approve', task.id)
      assert.equal(approved.status, 0, approved.stdout + approved.stderr)
      const path = f.historyFile(task.id)
      const history = readFileSync(path, 'utf8').trim().split('\n').map(JSON.parse)
      writeFileSync(path, history.filter(event => event.type !== 'plan-approved' &&
        !(event.type === 'starting' && event.message === 'Plan aprobado por el operador'))
        .map(event => JSON.stringify(event)).join('\n') + '\n')
    }

    const state = f.state()
    const pruned = scenario.startsWith('pruned head')
    const originalPR = { ...state.delivery.pr }
    if (scenario === 'pruned head with edited SHA') {
      const missingSHA = 'f'.repeat(originalPR.sha.length)
      state.delivery.sha = missingSHA
      state.delivery.pr.sha = missingSHA
      f.json('inspection.json', { head: missingSHA })
      assert.equal(f.git('cat-file', '--batch-all-objects', '--batch-check=%(objectname)')
        .split('\n').includes(missingSHA), false)
    }
    if (scenario === 'edited PR and SHA') {
      const { base, tree } = state.outcome.candidate
      const sha = f.git('commit-tree', tree, '-p', base, '-m', 'Substitute')
      state.delivery.sha = sha
      state.delivery.pr.sha = sha
      const remotePR = JSON.parse(f.read('pr.json'))
      remotePR.head.sha = sha
      writeFileSync(f.pr, JSON.stringify(remotePR))
    }
    const editedParent = scenario === 'edited parent without worktree' ||
      scenario === 'pruned head with edited parent'
    const missingPR = scenario === 'missing PR with verified receipt' || scenario === 'pruned head with missing PR'
    const missingDelivery = scenario === 'missing delivery with verified receipt'
    if (editedParent) {
      const parent = f.git('commit-tree', state.outcome.candidate.tree, '-m', 'Substitute parent')
      f.json('inspection.json', { parent })
      state.workspace.base = parent
      state.outcome.candidate.base = parent
      state.lastReview.candidate.base = parent
      state.delivery.identity.candidate.base = parent
    }
    if (missingPR) delete state.delivery.pr
    if (scenario === 'conflicting SHA with verified receipt') {
      delete state.delivery.pr
      const { base, tree } = state.outcome.candidate
      state.delivery.sha = f.git('commit-tree', tree, '-p', base, '-m', 'Substitute')
    }
    if (missingDelivery) delete state.delivery
    const eventOnly = scenario === 'verified event without worktree'
    const reservationOnly = scenario === 'modern reservation alone'
    const legacy = scenario.startsWith('legacy reservation')
    const legacyReceipt = scenario === 'legacy reservation with commit receipt'
    if (legacy) {
      const metadata = f.git('rev-parse', '--absolute-git-dir')
      const worktree = f.git('-C', state.workspace.cwd, 'rev-parse', '--absolute-git-dir')
      const filename = readdirSync(metadata).find(name => /^crew-delivery-.*\.json$/.test(name))
      renameSync(join(metadata, filename), join(worktree, filename))
    }
    if (reservationOnly || legacy || scenario === 'pruned head without recorded review') {
      const path = f.historyFile(task.id)
      const history = readFileSync(path, 'utf8').trim().split('\n')
      const removed = scenario === 'pruned head without recorded review'
        ? ['review-verdict'] : ['delivery-pr-verified']
      if (legacy && !legacyReceipt) removed.push('delivery-commit-saved')
      writeFileSync(path, history.filter(line => !removed.includes(JSON.parse(line).type)).join('\n') + '\n')
    }
    if (eventOnly || editedParent || missingDelivery || pruned) {
      f.git('worktree', 'remove', '--force', state.workspace.cwd)
      const metadata = f.git('rev-parse', '--absolute-git-dir')
      for (const file of readdirSync(metadata).filter(name => /^crew-delivery-.*\.json$/.test(name))) {
        rmSync(join(metadata, file))
      }
    }
    if (pruned) f.isolateLocalCommit(originalPR.sha)
    state.publicationCheckedAt = 0
    writeFileSync(f.stateFile(task.id), JSON.stringify(state))
    f.mark('view-only')
    f.mark('passed')
    const calls = f.read('github-calls')
    const readOnly = eventOnly || reservationOnly || legacyReceipt || missingPR || missingDelivery ||
      scenario === 'pruned head'
    if (legacyReceipt) {
      const status = f.crew('status')
      assert.equal(status.status, 0, status.stdout + status.stderr)
      assert.match(status.stdout, /CI: passed/)
      assert.equal(f.read('github-calls'), calls + 'gh\n')
    }
    if (!readOnly) {
      const status = f.crew('status')
      assert.equal(status.status, 0, status.stdout + status.stderr)
      assert.match(status.stdout, /blocked.*CI: pending/)
      assert.equal(f.read('github-calls'), calls)
    }
    const refreshed = f.crew('publish', task.id)
    assert.equal(refreshed.status, readOnly ? 0 : 1, refreshed.stdout + refreshed.stderr)
    assert.equal(f.state().publication.ci, readOnly ? 'passed' : 'pending')
    if (missingPR || missingDelivery) assert.deepEqual(f.state().delivery.pr, originalPR)
    assert.equal(f.read('github-calls'), calls + (legacyReceipt ? 'gh\n' : '') + (readOnly ? 'gh\n' : ''))
    assert.equal(f.read('pushes'), 'push\n')
  })
}

test('saved PR refresh recovers verification once and survives a pruned commit', t => {
  const f = fixture(t)
  const run = f.crew('run', f.json('task.json', { ...task, delivery }))
  assert.equal(run.status, 0, run.stdout + run.stderr)
  const state = f.state()
  const path = f.historyFile(task.id)
  const receiptType = 'delivery-pr-verified'
  const history = () => readFileSync(path, 'utf8').trim().split('\n').map(JSON.parse)
  const receipts = () => history().filter(event => event.type === receiptType)
  assert.equal(receipts().length, 1)
  writeFileSync(path, history().filter(event => event.type !== receiptType)
    .map(event => JSON.stringify(event)).join('\n') + '\n')

  f.mark('view-only')
  f.mark('passed')
  const calls = f.read('github-calls')
  f.json('inspection.json', { base: 'other' })
  const rejected = f.crew('publish', task.id)
  assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr)
  assert.match(rejected.stdout, /La identidad del PR no coincide/)
  assert.equal(receipts().length, 0)

  f.json('inspection.json', {})
  const refresh = () => {
    const result = f.crew('publish', task.id)
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.equal(f.state().publication.ci, 'passed')
    const [receipt] = receipts()
    assert.equal(receipts().length, 1)
    for (const [key, value] of Object.entries(state.delivery.pr)) assert.equal(receipt[key], value)
  }
  refresh()
  refresh()
  f.git('worktree', 'remove', '--force', state.workspace.cwd)
  f.isolateLocalCommit(state.delivery.pr.sha)
  refresh()
  assert.equal(f.read('github-calls'), calls + 'gh\n'.repeat(4))
  assert.equal(f.read('pushes'), 'push\n')
})

test('repair refresh blocks duplicate successful CI on a human merge until unique evidence arrives', t => {
  const f = fixture(t)
  const manifest = f.json('queue.json', { tasks: [
    { id: 'first', revision: 'v1', task: {
      ...task, id: 'first', delivery, workflow: { ...task.workflow, maxAttempts: 2 },
      checks: [[process.execPath, '-e',
        "if (!['implemented', 'repaired'].includes(require('fs').readFileSync('app.txt', 'utf8'))) process.exit(1)"]],
    } },
    { id: 'dependent', revision: 'v1', dependsOn: ['first'],
      task: { ...task, id: 'dependent', workflow: undefined } },
  ] })
  const runCrew = (...args) => {
    const result = f.crew(...args)
    assert.equal(result.status, 0, result.stdout + result.stderr)
    return result.stdout
  }
  runCrew('queue', 'run', manifest, '--once')
  const original = JSON.parse(f.read('pr.json'))
  const runId = original.head.ref.slice('crew/'.length)
  f.json('inspection.json', { conclusion: 'FAILURE' })
  f.mark('follow-head')
  runCrew('repair', runId)
  const repaired = f.state(runId)
  assert.equal(repaired.repair, undefined)
  assert.notEqual(repaired.delivery.pr.sha, original.head.sha)
  assert.equal(repaired.delivery.pr.number, original.number)
  assert.equal(repaired.delivery.pr.url, original.html_url)
  assert.equal(repaired.delivery.pr.branch, original.head.ref)
  assert.equal(repaired.publication.status, 'pending')
  assert.equal(repaired.publication.invalidCI, undefined)
  const trace = f.read('trace')
  const head = repaired.delivery.pr.sha
  const base = f.git('rev-parse', 'main')
  const merge = f.git('commit-tree', head + '^{tree}', '-p', base, '-p', head, '-m', 'Approved merge')
  f.git('merge', '--ff-only', merge)
  f.mark('merged')

  const success = { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' }
  f.json('inspection.json', { merge, rollup: [success, success] })
  assert.match(runCrew('queue', 'status'), /^dependent@v1.*blocked/m)
  const ambiguous = f.state(runId).publication
  assert.equal(ambiguous.status, 'merged')
  assert.equal(ambiguous.humanMergeVerified, true)
  assert.equal(ambiguous.ci, 'pending')
  assert.equal(ambiguous.invalidCI, true)

  f.json('inspection.json', { merge, rollup: [success] })
  assert.match(runCrew('queue', 'status'), /^dependent@v1.*ready/m)
  assert.equal(f.state(runId).publication.ci, 'passed')
  assert.equal(f.state(runId).publication.invalidCI, undefined)
  assert.equal(f.read('trace'), trace)
  assert.equal(f.read('pushes'), 'push\npush\n')
  assert.deepEqual(JSON.parse(f.read('pr.json')), original)
})

test('repair distinguishes invalid CI evidence in the published status', t => {
  const f = fixture(t)
  const contract = f.json('repair-task.json', { ...task, delivery })
  assert.equal(f.crew('run', contract).status, 0)
  f.json('inspection.json', { conclusion: 'UNKNOWN' })

  const repair = f.crew('repair', task.id)
  assert.equal(repair.status, 1)
  assert.match(repair.stdout, /La evidencia de CI es inválida o ambigua/)
  assert.equal(f.state().publication.status, 'blocked')
  assert.match(f.crew('status').stdout, /blocked.*La evidencia de CI es inválida o ambigua/)
  assert.equal(f.state().workerAttempts, 1)

  f.mark('fail-view')
  const unavailable = f.crew('publish', task.id)
  assert.equal(unavailable.status, 1)
  assert.match(unavailable.stdout, /No se pudo consultar el PR/)
  assert.equal(f.state().publication.invalidCI, true)
  f.unmark('fail-view')
  assert.match(f.crew('status').stdout, /blocked.*La evidencia de CI es inválida o ambigua/)

  f.json('inspection.json', { checkStatus: 'IN_PROGRESS' })
  assert.match(f.crew('status').stdout, /pending.*Hay controles de CI pendientes/)
  assert.notEqual(f.state().publication.invalidCI, true)
})

test('repair retries after a pre-dispatch CI change without spending an attempt', t => {
  const f = fixture(t)
  const contract = f.json('repair-task.json', {
    ...task, delivery, workflow: { ...task.workflow, maxAttempts: 2 },
    checks: [[process.execPath, '-e',
      "if (!['implemented', 'repaired'].includes(require('fs').readFileSync('app.txt', 'utf8'))) process.exit(1)"]],
  })
  assert.equal(f.crew('run', contract).status, 0)
  const original = f.state().delivery.pr
  const trace = f.read('trace')
  f.json('inspection.json', { conclusion: 'FAILURE' })
  f.mark('change-ci-before-dispatch')
  const blocked = f.crew('repair', task.id)
  assert.equal(blocked.status, 1)
  assert.match(blocked.stdout, /Cambió la evidencia del fallo/)
  assert.equal(f.state().workerAttempts, 1)
  assert.equal(f.read('trace'), trace)
  assert.equal(f.read('pushes'), 'push\n')

  const saved = f.state()
  const statePath = f.stateFile(task.id)
  const { preDispatch, ...unproven } = saved.repair
  assert.equal(preDispatch, true)
  assert.equal(saved.checkpoint, undefined)
  writeFileSync(statePath, JSON.stringify({ ...saved, repair: unproven }))
  const rejected = f.crew('repair', task.id)
  assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr)
  assert.match(rejected.stdout, /despacho de reparación no tiene un resultado verificable/)
  assert.equal(f.read('trace'), trace)
  assert.equal(f.read('pushes'), 'push\n')

  writeFileSync(statePath, JSON.stringify(saved))
  f.mark('follow-head')
  const retried = f.crew('repair', task.id)
  assert.equal(retried.status, 0, retried.stdout + retried.stderr)
  assert.equal(f.state().workerAttempts, 2)
  assert.equal(f.state().delivery.pr.number, original.number)
  assert.notEqual(f.state().delivery.pr.sha, original.sha)
  assert.equal(f.read('trace'), trace + 'agent\nagent\n')
  assert.equal(f.read('pushes'), 'push\npush\n')
})

test('repair retries the reviewed commit after a confirmed pre-push rejection', t => {
  const f = fixture(t)
  const contract = f.json('repair-task.json', {
    ...task, delivery, workflow: { ...task.workflow, maxAttempts: 2 },
    checks: [[process.execPath, '-e',
      "if (!['implemented', 'repaired'].includes(require('fs').readFileSync('app.txt', 'utf8'))) process.exit(1)"]],
  })
  assert.equal(f.crew('run', contract).status, 0)
  const original = f.state().delivery.pr
  f.json('inspection.json', { conclusion: 'FAILURE' })
  const hook = f.git('rev-parse', '--path-format=absolute', '--git-path', 'hooks/pre-push')
  mkdirSync(dirname(hook), { recursive: true })
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o700 })
  const rejected = f.crew('repair', task.id)
  assert.equal(rejected.status, 1)
  assert.match(rejected.stdout, /pre-push hook rejected/)
  const sha = f.state().repair.sha
  const trace = f.read('trace')
  const remoteHead = () => f.git('-C', f.remote, 'rev-parse', 'refs/heads/' + original.branch)
  assert.equal(remoteHead(), original.sha)
  assert.equal(f.state().repair.sending, undefined)
  assert.equal(f.state().workerAttempts, 2)

  writeFileSync(hook, '#!/bin/sh\nexit 0\n')
  f.mark('follow-head')
  const retried = f.crew('repair', task.id)
  assert.equal(retried.status, 0, retried.stdout + retried.stderr)
  assert.equal(remoteHead(), sha)
  assert.deepEqual(f.state().delivery.pr, { ...original, sha })
  assert.equal(f.state().workerAttempts, 2)
  assert.equal(f.read('trace'), trace)
})

test('repairs required CI on the original PR and reconciles a delayed head without another push', async t => {
  const f = fixture(t)
  const contract = f.json('repair-task.json', {
    ...task, delivery, workflow: { ...task.workflow, maxAttempts: 3 },
    checks: [[process.execPath, '-e',
      "if (!['implemented', 'repaired'].includes(require('fs').readFileSync('app.txt', 'utf8'))) process.exit(1)"]],
  })
  const run = f.crew('run', contract)
  assert.equal(run.status, 0, run.stdout + run.stderr)
  const original = f.state().delivery.pr
  const firstTrace = f.read('trace')
  const pending = f.crew('repair', task.id)
  assert.equal(pending.status, 0, pending.stdout + pending.stderr)
  for (const inspection of [
    { conclusion: 'TIMED_OUT' },
    { conclusion: 'FAILURE', mergeable: 'UNKNOWN' },
    { conclusion: 'FAILURE', reviewDecision: 'CHANGES_REQUESTED' },
    { conclusion: 'FAILURE', head: 'a'.repeat(40) },
    { conclusion: 'FAILURE', parent: 'b'.repeat(40) },
  ]) {
    f.json('inspection.json', inspection)
    assert.equal(f.crew('repair', task.id).status, 1)
  }
  f.json('inspection.json', { conclusion: 'FAILURE' })
  assert.equal(f.crew('publish', task.id).status, 1)
  assert.equal(f.crew('status').status, 0)
  assert.equal(f.read('trace'), firstTrace)
  assert.equal(f.read('pushes'), 'push\n')

  // The update reaches the remote, but the first inspection still sees the old head.
  const interrupted = f.crew('repair', task.id)
  assert.equal(interrupted.status, 1, interrupted.stdout + interrupted.stderr)
  assert.match(interrupted.stdout, /GitHub aún no confirma/)
  const reserved = f.state().repair
  assert.equal(reserved.pr.sha, original.sha)
  assert.equal(f.state().workerAttempts, 2)
  assert.equal(f.git('rev-parse', reserved.sha + '^'), original.sha)
  assert.equal(f.read('pushes'), 'push\npush\n')
  assert.equal(f.crew('resume', task.id).status, 1)
  assert.equal(f.crew('repair', task.id).status, 1)
  assert.equal(f.read('trace'), firstTrace + 'agent\nagent\n')
  assert.equal(f.read('pushes'), 'push\npush\n')

  f.mark('follow-head')
  const watcher = f.start('repair', task.id, '--watch')
  t.after(() => watcher.kill())
  let output = ''
  watcher.stdout.on('data', chunk => { output += chunk })
  watcher.stderr.on('data', chunk => { output += chunk })
  const stopped = once(watcher, 'close')
  const waitFor = async (message, cursor = 0) => {
    const deadline = Date.now() + 15_000
    while (watcher.exitCode === null && !output.slice(cursor).includes(message) && Date.now() < deadline) {
      await delay(50)
    }
    assert.ok(output.slice(cursor).includes(message), output)
    assert.equal(watcher.exitCode, null)
  }
  await waitFor('Hay controles de CI pendientes')
  assert.deepEqual(f.state().delivery.pr, { ...original, sha: reserved.sha })
  assert.equal(f.state().publication.ci, 'pending')
  f.json('inspection.json', { mergeable: 'UNKNOWN', newConclusion: 'FAILURE' })
  await waitFor('Falló la CI requerida y GitHub aún no confirmó si hay conflictos')
  assert.equal(f.state().publication.ci, 'failed')
  assert.equal(f.read('pushes'), 'push\npush\n')
  assert.equal(f.read('trace'), firstTrace + 'agent\nagent\n')
  const cursor = output.length
  f.json('inspection.json', { mergeable: 'UNKNOWN' })
  f.mark('passed')
  await waitFor('GitHub aún no confirmó si hay conflictos', cursor)
  assert.equal(f.state().publication.ci, 'passed')
  f.json('inspection.json', {})
  const [code] = await stopped
  assert.equal(code, 0, output)
  assert.match(output, /Listo para revisión humana/)
  assert.equal(f.crew('publish', task.id).status, 0)
  assert.equal(f.state().publication.ci, 'passed')
  assert.equal(f.read('pushes'), 'push\npush\n')
  assert.equal(f.read('trace'), firstTrace + 'agent\nagent\n')

  f.unmark('passed')
  f.json('inspection.json', { newConclusion: 'FAILURE' })
  const unchanged = f.crew('repair', task.id, '--watch')
  assert.equal(unchanged.status, 1, unchanged.stdout + unchanged.stderr)
  assert.match(unchanged.stdout, /árbol ya entregado/)
  assert.equal(f.state().workerAttempts, 3)
  assert.equal(f.crew('repair', task.id).status, 1)
  assert.equal(f.read('pushes'), 'push\npush\n')
  assert.equal(f.read('trace'), firstTrace + 'agent\nagent\nagent\nagent\n')
})

test('repair watch waits for its push and reconciles a human merge before recording the repaired PR', async t => {
  const f = fixture(t)
  const contract = f.json('repair-task.json', {
    ...task, delivery, workflow: { ...task.workflow, maxAttempts: 2 },
    checks: [[process.execPath, '-e',
      "if (!['implemented', 'repaired'].includes(require('fs').readFileSync('app.txt', 'utf8'))) process.exit(1)"]],
  })
  const run = f.crew('run', contract)
  assert.equal(run.status, 0, run.stdout + run.stderr)
  const original = f.state().delivery.pr
  f.json('inspection.json', { conclusion: 'FAILURE' })
  const watcher = f.start('repair', task.id, '--watch')
  t.after(() => watcher.kill())
  let output = ''
  watcher.stdout.on('data', chunk => { output += chunk })
  watcher.stderr.on('data', chunk => { output += chunk })
  const stopped = once(watcher, 'close')
  const deadline = Date.now() + 15_000
  while (watcher.exitCode === null && !output.includes('GitHub aún no confirma') && Date.now() < deadline) {
    await delay(50)
  }
  assert.match(output, /GitHub aún no confirma/)
  assert.equal(watcher.exitCode, null, output)
  assert.equal(f.read('pushes'), 'push\npush\n')
  const reserved = f.state().repair
  const trace = f.read('trace')
  f.mark('merged')
  f.mark('passed')
  f.mark('follow-head')
  const [code] = await stopped
  assert.equal(code, 0, output)
  assert.deepEqual(f.state().delivery.pr, { ...original, sha: reserved.sha })
  assert.equal(f.state().publication.status, 'merged')
  assert.equal(f.state().publication.ci, 'passed')
  assert.equal(f.read('pushes'), 'push\npush\n')
  assert.equal(f.read('trace'), trace)
})

test('one-shot repair reports intervention when the post-push refresh fails', t => {
  const f = fixture(t)
  const contract = f.json('repair-task.json', {
    ...task, delivery, workflow: { ...task.workflow, maxAttempts: 3 },
    checks: [[process.execPath, '-e',
      "if (!['implemented', 'repaired'].includes(require('fs').readFileSync('app.txt', 'utf8'))) process.exit(1)"]],
  })
  const run = f.crew('run', contract)
  assert.equal(run.status, 0, run.stdout + run.stderr)
  const original = f.state().delivery.pr
  f.mark('follow-head')
  f.mark('fail-repaired-refresh')
  f.json('inspection.json', { conclusion: 'FAILURE', newConclusion: 'SUCCESS' })

  const result = f.crew('repair', task.id)
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stdout, /Se requiere intervención/)
  assert.equal(f.state().publication.status, 'blocked')
  assert.equal(f.state().delivery.pr.number, original.number)
  assert.notEqual(f.state().delivery.pr.sha, original.sha)
  assert.equal(f.read('pushes'), 'push\npush\n')
})
