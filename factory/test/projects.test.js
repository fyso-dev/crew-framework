import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { writeFakeCli } from '../test-support/fake-cli.js'

const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))

function fixture(t) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'crew-projects-')))
  const bin = join(temp, 'bin')
  const trace = join(temp, 'trace')
  const path = join(temp, 'projects.json')
  const gate = join(temp, 'gate')
  const env = {
    ...process.env, PATH: bin + delimiter + process.env.PATH, PROJECTS_TEST: temp,
    GIT_CONFIG_GLOBAL: join(temp, 'global'), GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: 'file:ssh',
  }
  mkdirSync(bin)
  const git = (root, ...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim()
  git(temp, 'config', '--global', 'user.name', 'Test')
  git(temp, 'config', '--global', 'user.email', 'test@example.test')
  git(temp, 'config', '--global', 'commit.gpgSign', 'false')
  const script = (name, code) => writeFakeCli(join(bin, name), code)
  script('codex', String.raw`
const fs = require('node:fs')
const dir = process.env.PROJECTS_TEST
let prompt = ''
process.stdin.setEncoding('utf8').on('data', text => { prompt += text })
process.stdin.on('end', async () => {
  const role = prompt.startsWith('Review this checked candidate') ? 'reviewer'
    : process.argv.includes('read-only') ? 'planner' : 'worker'
  const base = fs.readFileSync('app.txt', 'utf8').trim().split('\n')[0]
  fs.appendFileSync(dir + '/trace', base + ':' + role + '\n')
  if (role === 'planner' && process.env.PROJECTS_GATE) {
    while (!fs.existsSync(dir + '/gate')) await new Promise(resolve => setTimeout(resolve, 20))
  }
  if (role === 'worker') fs.appendFileSync('app.txt', 'edited ' + base + '\n')
  else {
    const text = role === 'planner' ? 'Private plan marker' : '{"verdict":"approved","findings":[]}'
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }))
  }
  console.log(JSON.stringify({ type: 'turn.completed' }))
})
`)
  script('ssh', String.raw`
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
const match = /^(git-upload-pack|git-receive-pack) '\/?owner\/([ab])\.git'$/.exec(args.at(-1))
if (!match || !args.includes('git@github.com')) process.exit(1)
process.exit(spawnSync(match[1], [process.env.PROJECTS_TEST + '/' + match[2] + '-remote'],
  { stdio: 'inherit' }).status ?? 1)
`)
  script('gh', String.raw`
const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
const dir = process.env.PROJECTS_TEST
const args = process.argv.slice(2)
const emit = value => console.log(JSON.stringify(value))
const endpoint = args.find(arg => arg.startsWith('repos/'))
const isPrView = args[0] === 'pr' && args[1] === 'view'
const name = isPrView
  ? /^github\.com\/owner\/([ab])$/.exec(args[args.indexOf('--repo') + 1] ?? '')?.[1]
  : /owner\/([ab])(?:\/|$)/.exec(endpoint ?? '')?.[1]
if (!name) process.exit(1)
const repository = 'owner/' + name
const file = dir + '/' + name + '-pr'
const pr = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : null
const sha = ref => execFileSync('git', ['-C', dir + '/' + name + '-remote', 'rev-parse', ref], { encoding: 'utf8' }).trim()
if (endpoint?.includes('/issues?')) {
  if (fs.existsSync(dir + '/' + name + '-fail')) {
    console.error('Private command error marker')
    process.exit(42)
  }
  return emit([[{
    number: 1, state: 'open', labels: [{ name: 'crew-ready' }],
    title: 'Private issue marker', body: '## Acceptance criteria\n- Private criterion marker',
    html_url: 'https://github.com/' + repository + '/issues/1',
  }]])
}
if (isPrView && pr) return emit({
  url: pr.html_url, headRefOid: pr.head.sha, headRefName: pr.head.ref, baseRefName: 'main',
  baseRefOid: sha('refs/heads/main'), headRepository: { nameWithOwner: repository },
  isCrossRepository: false, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE',
  mergeCommit: null, mergedBy: null, statusCheckRollup: [],
})
const repo = { full_name: repository }
if (endpoint === 'repos/' + repository) return emit(repo)
if (args.includes('GET')) return emit(pr ? [[pr]] : [[]])
if (!args.includes('POST') || pr) process.exit(1)
const ref = args.find(arg => arg.startsWith('head=')).slice(5)
const created = { number: 1, html_url: 'https://github.com/' + repository + '/pull/1',
  base: { ref: 'main', repo }, head: { ref, repo, sha: sha('refs/heads/' + ref) } }
fs.writeFileSync(file, JSON.stringify(created), { flag: 'wx' })
emit(created)
`)
  const projects = ['a', 'b'].map(name => {
    const root = join(temp, name)
    mkdirSync(root)
    git(root, 'init', '-b', 'main')
    writeFileSync(join(root, 'app.txt'), name + '\n')
    git(root, 'add', 'app.txt')
    git(root, 'commit', '-m', 'Baseline')
    git(root, 'clone', '--bare', '.', join(temp, name + '-remote'))
    git(root, 'remote', 'add', 'origin', 'git@github.com:owner/' + name + '.git')
    return { name, root, inbox: {
      source: { type: 'github', repository: 'owner/' + name, label: 'crew-ready' },
      task: { files: ['app.txt'], checks: [['git', 'diff', '--check']], workflow: { mode: 'auto' } },
    } }
  })
  t.after(() => {
    for (const { root } of projects) {
      for (const record of git(root, 'worktree', 'list', '--porcelain', '-z').split('\0\0').slice(1)) {
        const field = record.split('\0')[0]
        if (field.startsWith('worktree ')) git(root, 'worktree', 'remove', '--force', field.slice(9))
      }
    }
    rmSync(temp, { recursive: true, force: true })
  })
  const crew = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: temp, env, encoding: 'utf8', timeout: 45_000 })
  const save = (entries = projects) => writeFileSync(path, JSON.stringify({ projects: entries }))
  const inbox = () => crew('projects', 'inbox', path, '--once')
  const status = () => JSON.parse(ok(crew('projects', 'status', path, '--json')))
  const logs = () => existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n') : []
  save()
  return { temp, path, gate, env, git, projects, crew, save, inbox, status, logs }
}

function ok(result) {
  assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr)
  return result.stdout
}

function runs(root) {
  const directory = join(root, '.git', 'crew-runs')
  return existsSync(directory) ? readdirSync(directory).filter(id => !id.endsWith('.jsonl')).sort() : []
}

function upstream(f, name) {
  const remote = join(f.temp, name + '-remote')
  const head = f.git(remote, 'rev-parse', 'main')
  const tree = f.git(remote, 'rev-parse', 'main^{tree}')
  const next = f.git(remote, 'commit-tree', tree, '-p', head, '-m', 'Remote advance')
  f.git(remote, 'update-ref', 'refs/heads/main', next, head)
  return next
}

test('serial inbox fast-forwards, preserves independent approvals and reuses the verified PR', t => {
  const f = fixture(t)
  const [a, b] = f.projects
  a.inbox.task.workflow.mode = 'supervised'
  b.inbox.task.delivery = { repository: 'owner/b', base: 'main', title: 'Publish B' }
  f.save()
  const sha = upstream(f, 'b')
  ok(f.inbox())
  assert.equal(f.git(b.root, 'rev-parse', 'HEAD'), sha)
  assert.equal(f.git(a.root, 'status', '--porcelain'), '')
  assert.equal(f.git(b.root, 'status', '--porcelain'), '')
  const snapshot = f.status()
  assert.equal(snapshot.schemaVersion, 1)
  assert.deepEqual(snapshot.errors, [])
  assert.deepEqual(snapshot.rows.map(row => [row.project, row.status, row.prUrl]), [
    ['a', 'awaiting-approval', null], ['b', 'ready', 'https://github.com/owner/b/pull/1'],
  ])
  assert.equal(snapshot.rows[0].runId, runs(a.root)[0])
  assert.equal(snapshot.rows[1].runId, runs(b.root)[0])
  const logs = ['a:planner', 'b:planner', 'b:worker', 'b:reviewer']
  assert.deepEqual(f.logs(), logs)
  ok(f.inbox())
  assert.deepEqual(f.logs(), logs)
  assert.equal(f.status().rows[1].prUrl, snapshot.rows[1].prUrl)
  assert.ok(!JSON.stringify(snapshot).includes('Private'))
  const statePath = join(b.root, '.git', 'crew-runs', snapshot.rows[1].runId, 'state.json')
  const state = JSON.parse(readFileSync(statePath))
  state.delivery.pr.url = 'https://github.com/owner/b/pull/2'
  writeFileSync(statePath, JSON.stringify(state))
  const gitState = readFileSync(statePath, 'utf8')
  assert.equal(f.status().rows[1].prUrl, null)
  assert.equal(readFileSync(statePath, 'utf8'), gitState)
  writeFileSync(statePath, JSON.stringify({ ...state, outcome: { type: 'paused', reason: 'provider-error' } }))
  assert.equal(f.status().rows[1].reason, 'provider-error')
  writeFileSync(statePath, gitState)
  assert.match(ok(f.crew('-C', b.root, 'diff', snapshot.rows[1].runId)), /\+edited b/)
  ok(f.crew('-C', a.root, 'approve', snapshot.rows[0].runId))
  assert.match(ok(f.crew('-C', a.root, 'diff', snapshot.rows[0].runId)), /\+edited a/)
})

test('same manual ID is scoped by -C and status joins by project and run ID', t => {
  const f = fixture(t)
  const [a, b] = f.projects
  for (const project of [a, b]) {
    writeFileSync(join(project.root, 'task.json'), JSON.stringify({
      ...project.inbox.task, id: 'same', title: 'Private manual marker',
      workflow: { mode: 'supervised', criteria: ['Private manual criterion'] },
    }))
    ok(f.crew('-C', project.root, 'run', 'task.json'))
  }
  assert.deepEqual(f.status().rows.map(row => [row.project, row.taskId, row.runId, row.status]), [
    ['a', 'same', 'same', 'awaiting-approval'], ['b', 'same', 'same', 'awaiting-approval'],
  ])
  ok(f.crew('-C', a.root, 'approve', 'same'))
  assert.match(ok(f.crew('-C', a.root, 'diff', 'same')), /\+edited a/)
  assert.doesNotMatch(ok(f.crew('-C', b.root, 'diff', 'same')), /edited/)
  const pause = f.crew('-C', b.root, 'pause', 'same')
  assert.equal(pause.status, 1)
  assert.match(pause.stderr, /activa/)
  assert.deepEqual(f.status().rows.map(row => row.status), ['review', 'awaiting-approval'])
})

test('config is checked as a whole before the first project can launch', t => {
  const f = fixture(t)
  const [a, b] = f.projects
  const linked = join(f.temp, 'linked')
  f.git(a.root, 'worktree', 'add', '--detach', linked)
  for (const invalid of [
    { ...b, name: a.name },
    { ...b, root: 'relative' },
    { ...b, root: linked },
    { ...b, inbox: { ...b.inbox, source: { type: 'jira', project: 'X', status: 'Ready', command: [] } } },
    { ...b, inbox: { ...b.inbox, task: { ...b.inbox.task, files: [] } } },
    { ...b, inbox: { ...b.inbox, task: { ...b.inbox.task,
      delivery: { repository: 'owner/a', base: 'main', title: 'Mismatch' },
    } } },
  ]) {
    f.save([a, invalid])
    const result = f.inbox()
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.deepEqual(runs(a.root), [])
    assert.deepEqual(f.logs(), [])
  }
})

test('per-project failures are isolated and reported without raw command errors', t => {
  const f = fixture(t)
  const [a, b] = f.projects
  const fail = pattern => {
    const result = f.inbox()
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.match(result.stderr, pattern)
    assert.doesNotMatch(result.stderr, /Private/)
    assert.deepEqual(runs(a.root), [])
    assert.equal(runs(b.root).length, 1)
  }
  f.save([{ ...a, root: join(f.temp, 'absent') }, b])
  fail(/a: El checkout no existe/)
  assert.deepEqual(f.status().projects.map(project => project.project), ['a', 'b'])
  assert.equal(f.status().errors[0].project, 'a')
  f.save()
  writeFileSync(join(a.root, 'private'), 'local data')
  fail(/a: El checkout tiene cambios/)
  assert.equal(readFileSync(join(a.root, 'private'), 'utf8'), 'local data')
  rmSync(join(a.root, 'private'))
  f.git(a.root, 'switch', '-c', 'other')
  fail(/a: El checkout debe estar/)
  f.git(a.root, 'switch', 'main')
  f.git(a.root, 'commit', '--allow-empty', '-m', 'Local commit')
  const head = f.git(a.root, 'rev-parse', 'HEAD')
  fail(/a: La rama base está adelantada/)
  upstream(f, 'a')
  fail(/a: La rama base está adelantada o divergió/)
  assert.equal(f.git(a.root, 'rev-parse', 'HEAD'), head)
  f.git(a.root, 'remote', 'set-url', 'origin', join(f.temp, 'absent-remote'))
  fail(/a: No se pudo traer/)
  f.git(a.root, 'remote', 'set-url', 'origin', 'git@github.com:owner/a.git')
  const synced = f.git(join(f.temp, 'a-remote'), 'rev-parse', 'main')
  f.git(a.root, 'switch', '-c', 'saved-local')
  f.git(a.root, 'branch', '-f', 'main', synced)
  f.git(a.root, 'switch', 'main')
  writeFileSync(join(f.temp, 'a-fail'), '')
  fail(/a: Falló la pasada del inbox/)
  assert.deepEqual(f.logs(), ['b:planner', 'b:worker', 'b:reviewer'])
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  test(signal + ' stops new project launches and restart reuses the reservation', async t => {
    const f = fixture(t)
    f.projects[0].inbox.task.workflow.mode = 'supervised'
    f.save()
    const child = spawn(process.execPath, [cli, 'projects', 'inbox', f.path],
      { cwd: f.temp, env: { ...f.env, PROJECTS_GATE: '1' }, stdio: ['ignore', 'ignore', 'pipe'] })
    const closed = once(child, 'close')
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
    try {
      for (let attempt = 0; !f.logs().length && child.exitCode === null && attempt < 1500; attempt++) await delay(20)
      assert.deepEqual(f.logs(), ['a:planner'], stderr)
      child.kill(signal)
      writeFileSync(f.gate, '')
      assert.deepEqual(await closed, [0, null], stderr)
      assert.deepEqual(f.logs(), ['a:planner'])
      assert.equal(runs(f.projects[1].root).length, 0)
      assert.equal(f.status().rows[0].status, 'awaiting-approval')
      ok(f.inbox())
      assert.deepEqual(f.logs(), ['a:planner', 'b:planner', 'b:worker', 'b:reviewer'])
    } finally {
      writeFileSync(f.gate, '')
      if (child.exitCode === null) child.kill()
      await closed
    }
  })
}
