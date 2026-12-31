import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runAttempt, runTask } from '../src/engine.js'
import { createWorkspace } from '../src/git.js'

function fixture(t, { sharedDirectory = false, directoryMtime = 1, workflow = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'crew-engine-test-'))
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  const worktrees = []
  t.after(() => {
    for (const cwd of worktrees) git('worktree', 'remove', '--force', cwd)
    rmSync(root, { recursive: true, force: true })
  })
  git('init', '-b', 'main')
  writeFileSync(join(root, 'app.js'), 'original')
  writeFileSync(join(root, 'protected.txt'), 'original')
  git('add', 'app.js', 'protected.txt')
  if (workflow) {
    mkdirSync(join(root, 'inputs'))
    writeFileSync(join(root, 'inputs', 'config.txt'), 'original')
    writeFileSync(join(root, '.gitignore'), 'inputs/build.tmp\n')
    git('add', 'inputs', '.gitignore')
  }
  if (sharedDirectory) {
    mkdirSync(join(root, 'shared', 'nested'), { recursive: true })
    writeFileSync(join(root, 'shared', 'nested', 'protected.txt'), 'original')
    writeFileSync(join(root, 'shared', 'nested', 'allowed.txt'), 'original')
    writeFileSync(join(root, '.gitignore'), 'shared/nested/build.tmp\n')
    git('add', 'shared', '.gitignore')
  }
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgSign=false', 'commit', '-m', 'Baseline')

  const events = []
  function log(event) {
    events.push(event)
    if (event.type === 'workspace') {
      // Only remove a worktree registered with this test's private repository.
      worktrees.push(event.cwd)
      if (sharedDirectory) {
        for (const path of ['shared', 'shared/nested']) {
          utimesSync(join(event.cwd, path), directoryMtime, directoryMtime)
        }
      }
    }
  }

  const task = {
    id: 'sample',
    title: 'Update app',
    files: ['app.js'],
    checks: [[process.execPath, '-e', 'console.log("x".repeat(5000))']]
  }
  const agent = async ({ cwd }) => writeFileSync(join(cwd, 'app.js'), 'updated')
  const run = (overrides = {}) => runTask({ root, task, log, agent, ...overrides })
  return { root, run, task, events, log, git }
}

test('checks isolated changes, bounds output and preserves the candidate on duplicate runs', async t => {
  const { root, run, events } = fixture(t)
  const result = await run()
  assert.equal(result.branch, 'crew/sample')
  assert.deepEqual(result.files, ['app.js'])
  assert.equal(events.find(event => event.type === 'checked').output.length, 4096)
  await assert.rejects(run(), /already exists/)
  assert.equal(readFileSync(join(root, 'app.js'), 'utf8'), 'original')
  assert.equal(readFileSync(join(result.cwd, 'app.js'), 'utf8'), 'updated')
})

test('rejects invalid contracts before creating a worktree', async t => {
  const { run, task, events } = fixture(t)
  for (const invalid of [{ id: '../escape' }, { files: ['../outside'] }, { checks: [] }]) {
    await assert.rejects(run({ task: { ...task, ...invalid } }), /Invalid|Expected/)
  }
  assert.deepEqual(events, [])
})

test('reports and passes the resolved model to the agent', async t => {
  const { run, task, events } = fixture(t)
  const cases = [
    { id: 'default', expectedProvider: 'codex', expectedModel: 'gpt-6.2-sol' },
    { id: 'sol', provider: 'codex', model: 'gpt-6.2-sol', expectedProvider: 'codex', expectedModel: 'gpt-6.2-sol' },
    { id: 'luna', provider: 'codex', model: 'gpt-6-luna', expectedProvider: 'codex', expectedModel: 'gpt-6-luna' },
    { id: 'sonnet', provider: 'claude', expectedProvider: 'claude', expectedModel: 'sonnet' },
    { id: 'opus', provider: 'claude', model: 'opus', expectedProvider: 'claude', expectedModel: 'opus' },
    { id: 'haiku', provider: 'claude', model: 'haiku', expectedProvider: 'claude', expectedModel: 'haiku' },
  ]
  for (const { id, provider, model, expectedProvider, expectedModel } of cases) {
    events.length = 0
    const agent = async ({ cwd, task: resolvedTask }) => {
      assert.equal(resolvedTask.provider, expectedProvider)
      assert.equal(resolvedTask.model, expectedModel)
      writeFileSync(join(cwd, 'app.js'), 'updated')
    }
    await run({ task: { ...task, id, provider, model }, agent })
    assert.equal(events[0].type, 'plan')
    assert.equal(events[0].provider, expectedProvider)
    assert.equal(events[0].model, expectedModel)
    assert.equal(events[1].type, 'workspace')
  }
})

test('rejects unsupported and invalid models before creating a worktree', async t => {
  const { root, run, task, events } = fixture(t)
  const worktrees = () => execFileSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: root, encoding: 'utf8'
  })
  const initialWorktrees = worktrees()
  for (const model of ['gpt-6-astra', 'gpt-6', 'sonnet', '', null, 42]) {
    await assert.rejects(run({ task: { ...task, model } }), /Modelo de Codex inválido/)
  }
  for (const model of ['gpt-6.2-sol', 'fable', '', null]) {
    await assert.rejects(run({ task: { ...task, provider: 'claude', model } }), /Modelo de Claude inválido/)
  }
  for (const provider of ['other', 'constructor', '', null]) {
    await assert.rejects(run({ task: { ...task, provider } }), /Proveedor inválido/)
  }
  assert.deepEqual(events, [])
  assert.equal(worktrees(), initialWorktrees)
})

test('blocks untracked files outside scope before executing checks', async t => {
  const { run, events } = fixture(t)
  const agent = async ({ cwd }) => writeFileSync(join(cwd, 'extra.txt'), 'unexpected')
  await assert.rejects(run({ agent }), /Out of scope: extra.txt/)
  assert.equal(events.some(event => event.type === 'check'), false)
})

test('checks scope again after verification', async t => {
  const { run, task } = fixture(t)
  task.checks = [[process.execPath, '-e', 'require("node:fs").writeFileSync("extra.txt", "")']]
  await assert.rejects(run(), /Out of scope: extra.txt/)
})

test('rejects a successful check that writes and restores an unchanged tracked input', async t => {
  const { run, task, events } = fixture(t, { sharedDirectory: true })
  const input = 'shared/nested/allowed.txt'
  task.files.push(input)
  task.checks = [[process.execPath, '-e', `
    const { readFileSync, writeFileSync } = require('node:fs')
    const input = process.argv[1]
    const original = readFileSync(input)
    setTimeout(() => {
      writeFileSync(input, 'temporary edit')
      writeFileSync(input, original)
    }, 1001 - Date.now() % 1000)
  `, input]]

  await assert.rejects(run(), /Candidate changed during verification/)
  assert.equal(events.filter(event => event.type === 'check').length, 1)
  assert.equal(events.some(event => event.type === 'checked'), false)
  const { cwd } = events.find(event => event.type === 'workspace')
  assert.equal(readFileSync(join(cwd, input), 'utf8'), 'original')
  assert.equal(readFileSync(join(cwd, 'app.js'), 'utf8'), 'updated')
})

test('preserves repair diagnostics when a failed check restores an unchanged tracked input', async t => {
  const { root, task, events, log } = fixture(t, { workflow: true })
  const input = 'inputs/config.txt'
  task.files.push(input)
  task.workflow = { mode: 'auto', criteria: ['Update app.js'] }
  task.checks = [[process.execPath, '-e', `
    const fs = require('node:fs')
    const input = process.argv[1]
    const original = fs.readFileSync(input)
    setTimeout(() => {
      fs.writeFileSync(input, 'temporary edit')
      fs.writeFileSync(input, original)
      console.error('not ok 1 - Input validation failed')
      process.exitCode = 7
    }, 1001 - Date.now() % 1000)
  `, input]]
  const workspace = createWorkspace(root, task.id)
  log({ type: 'workspace', cwd: workspace.cwd })

  const result = await runAttempt({
    task, workspace, log, repairChecks: true,
    agent: async ({ cwd }) => writeFileSync(join(cwd, 'app.js'), 'updated'),
  })
  assert.equal(result.checkFailure.checkNumber, 1)
  assert.equal(result.checkFailure.exitCode, 7)
  assert.match(result.checkFailure.excerpt, /the test runner reported a failing test/)
  assert.deepEqual(result.expected.files, ['app.js'])
  assert.equal(readFileSync(join(workspace.cwd, input), 'utf8'), 'original')
  assert.equal(events.some(event => event.type === 'checked'), false)
})

for (const duringDelivery of [false, true]) {
  test(duringDelivery
    ? 'blocks publication when a successful delivery check writes and restores an unchanged tracked input'
    : 'blocks workflow review when a successful check moves and restores an unchanged input directory', t => {
    const { root, task, log, git } = fixture(t, { workflow: true })
    const bin = join(root, '.git', 'fixture-bin')
    mkdirSync(bin)
    const marker = join(bin, 'check-results')
    const review = join(bin, 'review')
    const remoteCall = join(bin, 'remote-call')
    const script = (name, code) => writeFileSync(join(bin, name),
      '#!' + process.execPath + '\n' + code, { mode: 0o700 })
    script('codex', `
      const fs = require('node:fs')
      let prompt = ''
      process.stdin.setEncoding('utf8').on('data', chunk => { prompt += chunk })
      process.stdin.on('end', () => {
        if (process.argv.includes('read-only')) {
          const reviewing = prompt.startsWith('Review this checked candidate')
          if (reviewing) fs.writeFileSync(${JSON.stringify(review)}, '')
          const text = reviewing ? JSON.stringify({ verdict: 'approved', findings: [] }) : 'Update app.js.'
          console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }))
        } else {
          fs.writeFileSync('app.js', 'updated')
          fs.utimesSync('inputs', 1, 1)
        }
        console.log(JSON.stringify({ type: 'turn.completed' }))
      })
    `)
    for (const name of ['ssh', 'gh']) {
      script(name, `require('node:fs').writeFileSync(${JSON.stringify(remoteCall)}, '')
        process.exit(1)`)
    }
    git('remote', 'add', 'origin', 'git@github.com:owner/repo.git')
    const input = 'inputs/config.txt'
    task.files.push(input)
    task.workflow = { mode: 'auto', criteria: ['Update app.js'] }
    task.delivery = { repository: 'owner/repo', base: 'main', title: 'Deliver app update' }
    task.checks = [[process.execPath, '-e', `
      const fs = require('node:fs')
      const assert = require('node:assert/strict')
      const [marker, input] = process.argv.slice(1)
      const original = fs.readFileSync(input)
      const finish = mutation => {
        assert.deepEqual(fs.readFileSync(input), original)
        fs.appendFileSync(marker, mutation + ' restored; exit 0\\n')
        process.exit(0)
      }
      if (${duringDelivery} && !fs.existsSync(marker)) {
        fs.writeFileSync('inputs/build.tmp', 'temporary build output')
        fs.unlinkSync('inputs/build.tmp')
        finish('temporary file')
      }
      setTimeout(() => {
        if (${duringDelivery}) {
          fs.writeFileSync(input, 'temporary edit')
          fs.writeFileSync(input, original)
          finish('file')
        }
        fs.renameSync('inputs', 'inputs-original')
        fs.mkdirSync('inputs')
        fs.writeFileSync(input, 'temporary replacement')
        fs.rmSync('inputs', { recursive: true })
        fs.renameSync('inputs-original', 'inputs')
        finish('directory')
      }, 1001 - Date.now() % 1000)
    `, marker, input]]
    const contract = join(bin, 'task.json')
    writeFileSync(contract, JSON.stringify(task))
    const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))
    const result = spawnSync(process.execPath, [cli, 'run', contract], {
      cwd: root, encoding: 'utf8', timeout: 45_000,
      env: { ...process.env, PATH: bin + delimiter + process.env.PATH, GIT_ALLOW_PROTOCOL: 'file' },
    })
    assert.ifError(result.error)
    const runs = join(root, '.git', 'crew-runs')
    const journal = join(runs, task.id + '.jsonl')
    assert.ok(existsSync(journal), result.stdout + result.stderr)
    const history = readFileSync(journal, 'utf8').trim().split('\n').map(JSON.parse)
    const workspace = history.find(event => event.type === 'workspace')
    assert.ok(workspace, result.stdout + result.stderr)
    log(workspace)
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.equal(readFileSync(join(workspace.cwd, input), 'utf8'), 'original')
    assert.equal(history.filter(event => event.type === 'checked').length, duringDelivery ? 1 : 0)
    assert.equal(history.some(event => event.type === 'delivery-check-passed'), false)
    assert.equal(existsSync(review), duringDelivery)
    assert.equal(existsSync(remoteCall), false)
    const state = JSON.parse(readFileSync(join(runs, task.id, 'state.json'), 'utf8'))
    assert.equal(state.delivery, undefined)
    if (duringDelivery) {
      assert.equal(readFileSync(marker, 'utf8'), 'temporary file restored; exit 0\nfile restored; exit 0\n')
      assert.equal(state.lastReview.verdict, 'approved')
      assert.equal(state.publication.status, 'blocked')
      assert.match(state.publication.reason, /Delivery check failed/)
    } else {
      assert.equal(readFileSync(marker, 'utf8'), 'directory restored; exit 0\n')
      assert.equal(state.lastReview, undefined)
      assert.match(state.outcome.message, /Candidate changed during verification/)
    }
  })
}

test('blocks an agent that restores a tracked file outside scope before returning', async t => {
  const { run, events } = fixture(t)
  const agent = async ({ cwd }) => {
    const file = join(cwd, 'protected.txt')
    const original = readFileSync(file)
    writeFileSync(file, 'temporary edit')
    writeFileSync(file, original)
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' }), '')
    writeFileSync(join(cwd, 'app.js'), 'updated')
  }
  await assert.rejects(run({ agent }), /Out of scope: protected\.txt/)
  assert.equal(events.some(event => event.type === 'check'), false)
})

test('a failed check stops execution and keeps the workspace available for inspection', async t => {
  const { run, task, events } = fixture(t)
  task.checks.unshift([process.execPath, '-e', 'process.exit(2)'])
  await assert.rejects(run(), /Check failed/)
  assert.equal(events.filter(event => event.type === 'check').length, 1)
  const { cwd } = events.find(event => event.type === 'workspace')
  assert.equal(readFileSync(join(cwd, 'app.js'), 'utf8'), 'updated')
})

test('blocks an agent that renames and restores a protected ancestor synchronously', async t => {
  const { run, task, events } = fixture(t, { sharedDirectory: true })
  task.files.push('shared/nested/allowed.txt')
  const agent = async ({ cwd }) => {
    // Cross a timestamp tick even on filesystems with one-second precision.
    await new Promise(resolve => setTimeout(resolve, 1001 - Date.now() % 1000))
    renameSync(join(cwd, 'shared'), join(cwd, 'moved'))
    renameSync(join(cwd, 'moved'), join(cwd, 'shared'))
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' }), '')
    writeFileSync(join(cwd, 'app.js'), 'updated')
  }
  await assert.rejects(run({ agent }), /Out of scope: shared\/nested\/protected\.txt/)
  assert.equal(events.some(event => event.type === 'check'), false)
})

test('blocks an agent that renames and restores a protected ancestor with a future mtime synchronously', async t => {
  const { run, task, events } = fixture(t, { sharedDirectory: true, directoryMtime: Date.now() / 1000 + 3600 })
  task.files.push('shared/nested/allowed.txt')
  const agent = async ({ cwd }) => {
    // Cross a timestamp tick even on filesystems with one-second precision.
    await new Promise(resolve => setTimeout(resolve, 1001 - Date.now() % 1000))
    renameSync(join(cwd, 'shared'), join(cwd, 'moved'))
    renameSync(join(cwd, 'moved'), join(cwd, 'shared'))
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' }), '')
    writeFileSync(join(cwd, 'app.js'), 'updated')
  }
  await assert.rejects(run({ agent }), /Out of scope: shared\/nested\/protected\.txt/)
  assert.equal(events.some(event => event.type === 'check'), false)
})

test('blocks an agent that renames and restores the worktree root', async t => {
  const { run, events } = fixture(t)
  const agent = async ({ cwd }) => {
    await new Promise(resolve => setTimeout(resolve, 1001 - Date.now() % 1000))
    const moved = cwd + '-moved'
    renameSync(cwd, moved)
    renameSync(moved, cwd)
    writeFileSync(join(cwd, 'app.js'), 'updated')
  }
  await assert.rejects(run({ agent }), /Out of scope: protected\.txt/)
  assert.equal(events.some(event => event.type === 'check'), false)
})

test('allows new paths, atomic replacements and ignored files alongside protected paths', async t => {
  const { run, task } = fixture(t, { sharedDirectory: true })
  task.files = ['root-new.txt', 'shared/nested/allowed.txt', 'shared/nested/new.txt']
  task.checks = [[process.execPath, '-e',
    "require('node:fs').writeFileSync('shared/nested/build.tmp', 'ignored')"]]
  const agent = async ({ cwd }) => {
    writeFileSync(join(cwd, 'root-new.txt'), 'new')
    const directory = join(cwd, 'shared', 'nested')
    const temporary = join(directory, 'replacement.tmp')
    writeFileSync(temporary, 'updated')
    renameSync(temporary, join(directory, 'allowed.txt'))
    writeFileSync(join(directory, 'new.txt'), 'new')
  }
  const result = await run({ agent })
  assert.deepEqual(result.files, task.files)
  assert.equal(readFileSync(join(result.cwd, 'shared', 'nested', 'build.tmp'), 'utf8'), 'ignored')
})
