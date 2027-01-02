import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { cli, fixture } from '../test-support/request.js'

// The setup installs dependencies in two places and counts how often it ran.
const install = `
const fs = require('fs')
fs.appendFileSync(process.env.REQUEST_TEST + '/setups', 'x')
for (const dir of ['node_modules/dep', 'pkg/node_modules/dep']) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(dir + '/index.js', 'installed')
}
`
const requireInstalled = 'require("fs").statSync("node_modules/dep/index.js")'

function project(t) {
  const f = fixture(t)
  writeFileSync(join(f.root, '.gitignore'), 'node_modules\n.env\n')
  mkdirSync(join(f.root, 'pkg'))
  writeFileSync(join(f.root, 'pkg/package.json'), '{}\n')
  mkdirSync(join(f.root, 'vendor/node_modules'), { recursive: true })
  writeFileSync(join(f.root, 'vendor/node_modules/kept.js'), 'tracked\n')
  f.git('add', '.gitignore', 'pkg')
  f.git('add', '--force', 'vendor/node_modules/kept.js')
  f.git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Deps')
  const path = join(f.temp, 'task.json')
  writeFileSync(path, JSON.stringify({
    id: 'one', title: 'Edit the catalog', files: ['src/catalogo.js', 'src/new.js', 'src/staged.js'],
    setup: [[process.execPath, '-e', install]], checks: [[process.execPath, '-e', requireInstalled]],
    workflow: { mode: 'auto', criteria: ['The catalog is edited.'], worker: { provider: 'codex', model: 'gpt-6-luna' } },
  }))
  const run = join(f.root, '.git/crew-runs')
  const read = () => JSON.parse(readFileSync(join(run, 'one/state.json'), 'utf8'))
  const succeeded = (...args) => {
    const result = f.crew(...args)
    assert.equal(result.status, 0, result.stdout + result.stderr)
    return result.stdout
  }
  // Starts the run and holds its worker, so it can be looked at while active or paused.
  const active = async () => {
    writeFileSync(join(f.temp, 'hold-worker'), '')
    const child = spawn(process.execPath, [cli, 'run', path], { cwd: f.root, env: f.env, stdio: 'ignore' })
    const ended = new Promise(resolve => child.once('close', resolve))
    t.after(() => { if (child.exitCode === null) child.kill('SIGKILL') })
    await f.until(() => f.agents().some(agent => agent.role === 'worker'))
    // Wrapped: returning the promise itself would make the caller wait for the run to end.
    return { ended }
  }
  const paused = async () => {
    const { ended } = await active()
    succeeded('pause', 'one')
    await ended
    rmSync(join(f.temp, 'hold-worker'))
    assert.equal(read().phase, 'paused')
    return read().workspace.cwd
  }
  return { ...f, path, run, read, succeeded, active, paused }
}

// Every file under a directory with its content, to prove that nothing was written.
const files = directory => readdirSync(directory, { recursive: true }).sort().map(name => {
  const path = join(directory, name)
  return [name, statSync(path).isFile() ? readFileSync(path, 'utf8') : null]
})

test('a preview writes nothing, and --yes removes only ignored node_modules before a resume repeats the setup', async t => {
  const f = project(t)
  const cwd = await f.paused()
  const at = name => join(cwd, name)
  writeFileSync(at('src/catalogo.js'), 'base\nby hand\n')
  writeFileSync(at('src/new.js'), 'untracked\n')
  writeFileSync(at('src/staged.js'), 'staged\n')
  f.git('-C', cwd, 'add', 'src/staged.js')
  writeFileSync(at('.env'), 'SECRET=1\n')
  // A link to a directory outside the worktree, ignored by the same rule.
  const outside = join(f.temp, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'precious'), 'keep')
  mkdirSync(at('linked'))
  symlinkSync(outside, at('linked/node_modules'))

  const before = { files: files(f.run), diff: f.succeeded('diff', 'one') }
  // Gone from the index, it is still a file of the base. The file itself is not written: resume watches it.
  f.git('-C', cwd, 'rm', '-q', '--cached', 'vendor/node_modules/kept.js')
  const preview = f.succeeded('clean')
  assert.match(preview, /^one · paused\n {2}node_modules · [\d,]+ MB\n {2}pkg\/node_modules · [\d,]+ MB\nTotal:/)
  assert.match(preview, /No se borró nada.*crew-factory clean --yes/)
  assert.doesNotMatch(preview, /vendor|linked/)
  assert.deepEqual(files(f.run), before.files)
  assert.ok(existsSync(at('node_modules/dep/index.js')))
  assert.equal(f.read().setupReady, true)

  assert.match(f.succeeded('clean', 'one', '--yes'), /Se liberaron .* en 2 directorios/)
  assert.equal(existsSync(at('node_modules')), false)
  assert.equal(existsSync(at('pkg/node_modules')), false)
  for (const name of ['src/new.js', 'src/staged.js', '.env', 'vendor/node_modules/kept.js', 'linked/node_modules/precious']) {
    assert.ok(existsSync(at(name)), name)
  }
  assert.ok(existsSync(at('vendor/node_modules/kept.js')))
  // Back in the index, so that the resume finds nothing out of scope.
  f.git('-C', cwd, 'reset', '-q', '--', 'vendor')
  assert.equal(f.succeeded('diff', 'one'), before.diff)
  assert.equal(f.read().setupReady, undefined)

  f.succeeded('resume', 'one')
  assert.equal(readFileSync(join(f.temp, 'setups'), 'utf8'), 'xx')
  assert.equal(f.read().phase, 'review')
})

test('active runs and pending publications keep their dependencies, block worktrees of others do not', async t => {
  const f = project(t)
  const { ended } = await f.active()
  const { cwd, base } = f.read().workspace
  assert.match(f.succeeded('clean', '--yes'), /one · active · omitida/)
  assert.ok(existsSync(join(cwd, 'node_modules')))
  rmSync(join(f.temp, 'hold-worker'))
  assert.equal(await ended, 0)

  const save = change => {
    const state = f.read()
    change(state)
    writeFileSync(join(f.run, 'one/state.json'), JSON.stringify(state))
  }
  save(state => {
    state.task.delivery = {}
    state.publication = { stage: 'failed', status: 'blocked', ci: 'pending' }
  })
  assert.match(f.succeeded('clean', '--yes'), /one · review · omitida: su publicación/)
  assert.ok(existsSync(join(cwd, 'node_modules')))
  save(state => { state.publication = { stage: 'inspected', status: 'ready', ci: 'passed' } })

  const block = join(f.temp, 'block')
  f.git('worktree', 'add', '-qb', 'crew-blocks/one/a-1', block, base)
  mkdirSync(join(block, 'node_modules'))
  writeFileSync(join(block, 'node_modules/x'), 'x')
  const child = join(f.run, 'one/blocks/a-1')
  mkdirSync(child, { recursive: true })
  writeFileSync(join(child, 'state.json'), JSON.stringify({
    phase: 'completed', setupReady: true, workspace: { cwd: block, branch: 'crew-blocks/one/a-1', base },
  }))
  assert.match(f.succeeded('clean', '--yes'), /bloque a-1: node_modules/)
  assert.equal(existsSync(join(block, 'node_modules')), false)
  assert.equal(existsSync(join(cwd, 'node_modules')), false)
  assert.equal(JSON.parse(readFileSync(join(child, 'state.json'), 'utf8')).setupReady, undefined)
  assert.match(f.succeeded('clean'), /No hay dependencias para borrar/)
})

test('clean refuses an unknown run and unknown options', t => {
  const f = fixture(t)
  assert.match(f.crew('clean', 'missing').stderr, /No hay estado/)
  for (const args of [['--force'], ['one', '--force'], ['--yes', 'one']]) {
    assert.match(f.crew('clean', ...args).stderr, /Uso inválido/)
  }
})
