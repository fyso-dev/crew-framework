import { legacyPackageFixture } from './fixtures/legacy-package.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../crew.mjs', import.meta.url))
const source = dirname(cli)
const baseEnv = { ...process.env }
delete baseEnv.CREW_STATE_ROOT

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "crew-context-'"))
  t.after(() => rmSync(root, { recursive:true, force:true }))
  const state = join(root, 'team state')
  const worktree = join(root, 'worktree')
  const bin = join(root, 'bin')
  const folder = join(state, '.crew/optimization/context')
  for (const path of [state, worktree, bin]) mkdirSync(path)
  const env = { ...baseEnv, CREW_SESSION:'Board.run-7', CREW_AGENT:'Worker', CREW_MODEL:'test-model' }
  const run = (args, options = {}) => spawnSync(process.execPath, [cli, ...args], {
    cwd:worktree, env, encoding:'utf8', maxBuffer:16 * 1024 * 1024, ...options,
  })
  const init = run(['init', '--state-root', state])
  assert.equal(init.status, 0, init.stderr)
  const metrics = () => readFileSync(join(folder, 'metrics.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  return {root, state, worktree, bin, folder, env, run, metrics}
}

test('portable context runs once, preserves failure evidence and recovers exact same-session bytes', t => {
  const {root, state, worktree, bin, folder, env, run, metrics} = fixture(t)
  const launcher = join(root, 'launcher')
  mkdirSync(launcher)
  const lines = 'inicio á\r\nERROR sentinel\r\n' + 'x'.repeat(70000) + '\nfin'
  writeFileSync(join(worktree, 'check.cjs'), `
    const { appendFileSync, writeSync } = require('node:fs')
    appendFileSync('calls', '1')
    writeSync(1, 'inicio á\\r\\n')
    writeSync(2, 'ERROR sentinel\\r\\n')
    writeSync(1, 'x'.repeat(70000) + '\\nfin')
    process.exitCode = 17
  `)
  const captured = run(['context', '--state-root', '../team state', '--cwd', '../worktree',
    'checks', process.execPath, 'check.cjs'], {cwd:launcher, env:{...env, PATH:bin}})
  assert.equal(captured.status, 17, captured.stderr)
  assert.match(captured.stdout, /ERROR sentinel/)
  const [entry] = metrics()
  const {id} = entry
  assert.match(captured.stdout, new RegExp(id))
  assert.equal(entry.raw, Buffer.byteLength(lines))
  assert.equal(entry.sent, Buffer.byteLength(captured.stdout))
  assert.equal(entry.code, 17)
  assert.equal(entry.filter, 'crew-checks')
  assert.equal(readFileSync(join(worktree, 'calls'), 'utf8'), '1')
  assert.equal(existsSync(join(worktree, '.crew')), false)

  const retrieve = (...args) => run(['show', id, ...args], {env:{...env, CREW_STATE_ROOT:state}})
  assert.equal(retrieve().stdout, lines)
  assert.equal(retrieve('1', '2').stdout, 'inicio á\r\nERROR sentinel\r\n')
  assert.equal(retrieve('3', '4').stdout, 'x'.repeat(70000) + '\nfin')
  assert.equal(retrieve('4').stdout, 'fin')
  assert.notEqual(retrieve('2', '1').status, 0)
  assert.notEqual(retrieve('0x2').status, 0)
  assert.deepEqual(metrics().slice(1).map(event => [event.kind, event.ticket, event.sent]), [
    ['read', env.CREW_SESSION, Buffer.byteLength(lines)],
    ['read', env.CREW_SESSION, Buffer.byteLength('inicio á\r\nERROR sentinel\r\n')],
    ['read', env.CREW_SESSION, 70004],
    ['read', env.CREW_SESSION, 3],
  ])
  const privateDir = readdirSync(folder).find(name => name.startsWith('session-'))
  assert.equal(statSync(join(folder, privateDir)).mode & 0o777, 0o700)
  assert.equal(statSync(join(folder, privateDir, id + '.log')).mode & 0o777, 0o600)
  const log = readFileSync(join(state, '.crew/live.log'), 'utf8')
  assert.equal(log.match(/checks  START .*execution=/g)?.length, 1)
  assert.equal(log.match(/checks  FAIL exit=17 .*execution=/g)?.length, 1)
  assert.doesNotMatch(log, /ERROR sentinel|check\.cjs/)
})

test('filtered log and diff use captured stdin and fall back when RTK is unavailable or fails', t => {
  const {state, worktree, bin, env, run, metrics} = fixture(t)
  const filter = join(bin, 'rtk')
  writeFileSync(filter, `#!/bin/sh
    printf '%s\\n' "$*" >> "${worktree}/filters"
    IFS= read -r line
    while IFS= read -r rest; do :; done
    test "$RTK_RECALL" = 0 && test "$RTK_TEE" = 0 || exit 98
    if test "$FILTER_FAIL" = 1; then exit 99; fi
    printf 'RTK read %s\\n' "$line"
  `, {mode:0o700})
  const raw = 'first marker\n' + 'line repeated for fixture\n'.repeat(600)
  writeFileSync(join(worktree, 'sample.txt'), raw)
  writeFileSync(join(bin, 'git'), '#!/bin/sh\n/bin/cat sample.txt\n', {mode:0o700})
  const invoke = (extra, command) => run(['context', '--state-root', state, 'inspect', ...command],
    {env:{...env, PATH:bin, ...extra}})
  assert.match(invoke({}, ['/bin/cat', 'sample.txt']).stdout, /RTK read first marker/)
  assert.match(invoke({}, ['git', '-C', '.', 'diff']).stdout, /RTK read first marker/)
  assert.doesNotMatch(invoke({FILTER_FAIL:'1'}, ['/bin/cat', 'sample.txt']).stdout, /RTK read/)
  const listing = invoke({}, ['git', 'ls-files'])
  assert.match(listing.stdout, /first marker/)
  assert.doesNotMatch(listing.stdout, /RTK read/)
  unlinkSync(filter)
  const missing = invoke({}, ['/bin/cat', 'sample.txt'])
  assert.equal(missing.status, 0, missing.stderr)
  assert.match(missing.stdout, /first marker/)
  assert.equal(readFileSync(join(worktree, 'filters'), 'utf8'), 'log\ndiff -\nlog\n')
  assert.deepEqual(metrics().map(event => [event.filter, event.raw]), [
    ['rtk-log', raw.length], ['rtk-diff', raw.length], ['crew-log', raw.length], ['crew-search', raw.length], ['crew-log', raw.length],
  ])
})

test('context rejects unsafe invocations and cross-session, traversal and linked reads', t => {
  const {state, worktree, folder, env, run, metrics} = fixture(t)
  for (const args of [
    ['printenv'], ['/usr/bin/env'], ['/bin/cat', '.env.local'], ['git', '-C', '.', 'credential', 'fill'],
    ['/bin/sh', '-lc', 'echo should-not-run > marker'],
    [process.execPath, '-e', "require('fs').writeFileSync('marker','1')"],
  ]) {
    const result = run(['context', '--state-root', state, 'unsafe', ...args])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /non-sensitive commands/)
  }
  assert.equal(existsSync(join(worktree, 'marker')), false)
  assert.equal(existsSync(folder), false)
  const capture = ['context', '--state-root', state, 'small', '/bin/echo', 'plain']
  for (const session of ['', '../Board.run-7', 'a\nb']) {
    assert.notEqual(run(capture, {env:{...env, CREW_SESSION:session}}).status, 0)
  }
  assert.equal(run(capture).stdout, 'plain\n')
  const [{id}] = metrics()
  for (const session of ['Board.run-8', 'board.run-7', '']) {
    assert.notEqual(run(['show', '--state-root', state, id], {env:{...env, CREW_SESSION:session}}).status, 0)
  }
  const show = value => run(['show', '--state-root', state, value])
  assert.notEqual(show('../' + id).status, 0)
  const privateDir = join(folder, readdirSync(folder).find(name => name.startsWith('session-')))
  const path = join(privateDir, id + '.log')
  const outside = join(worktree, 'outside')
  writeFileSync(outside, 'outside the session', {mode:0o600})
  unlinkSync(path)
  for (const link of [symlinkSync, linkSync]) {
    link(outside, path)
    const result = show(id)
    assert.notEqual(result.status, 0)
    assert.equal(result.stdout, '')
    unlinkSync(path)
  }
  rmSync(privateDir, {recursive:true})
  symlinkSync(worktree, privateDir)
  assert.notEqual(show(id).status, 0)

  const etendoEnv = {...env, CREW_SESSION:'ETP-17'}
  assert.equal(run(capture, {env:etendoEnv}).stdout, 'plain\n')
  const etendoId = metrics().at(-1).id
  const adapter = join(source, 'crew-ui/context.mjs')
  const etendo = spawnSync(process.execPath, [adapter, state, 'ETP-17', 'show', etendoId], {encoding:'utf8'})
  assert.equal(etendo.status, 0, etendo.stderr)
  assert.equal(etendo.stdout, 'plain\n')
  assert.equal(run(['show', '--state-root', state, etendoId], {env:etendoEnv}).stdout, etendo.stdout)
})

test('context keeps Git hooks and signal status on the normal run path', t => {
  const {state, worktree, run, metrics} = fixture(t)
  const git = (...args) => spawnSync('git', args, {cwd:worktree, encoding:'utf8'})
  const init = git('init', '-q')
  assert.equal(init.status, 0, init.stderr)
  mkdirSync(join(worktree, 'hooks'))
  assert.equal(git('config', 'core.hooksPath', 'hooks').status, 0)
  writeFileSync(join(worktree, 'hooks/pre-commit'), '#!/bin/sh\necho hook ran >> hook.calls\necho hook veto >&2\nexit 23\n', {mode:0o700})
  const checked = run(['context', '--state-root', state, 'hook', 'git',
    '-c', 'user.name=Crew', '-c', 'user.email=crew@example.test', 'commit', '--allow-empty', '-m', 'check hook'])
  assert.equal(checked.status, 1, checked.stderr)
  assert.match(checked.stdout, /hook veto/)
  assert.equal(readFileSync(join(worktree, 'hook.calls'), 'utf8'), 'hook ran\n')
  assert.notEqual(git('rev-parse', '--verify', 'HEAD').status, 0)
  writeFileSync(join(worktree, 'stop.cjs'), "process.kill(process.pid, 'SIGTERM')\n")
  assert.equal(run(['context', '--state-root', state, 'signal', process.execPath, 'stop.cjs']).status, 143)
  assert.deepEqual(metrics().map(event => event.code), [1, 143])
})

test('installed crew run supplies the entry point and state to a board agent in an external worktree', t => {
  const {root, state, worktree, bin, env, metrics} = fixture(t)
  const npm = (cwd, ...args) => {
    const result = spawnSync('npm', [...args, '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd, env:{...env, npm_config_cache:join(root, 'cache')}, encoding:'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  const [pack] = JSON.parse(npm(legacyPackageFixture(root), 'pack', '--json', '--pack-destination', root))
  const prefix = join(root, 'install')
  npm(root, 'install', '--global', '--prefix', prefix, join(root, pack.filename))
  const installed = join(prefix, 'bin/crew')
  writeFileSync(join(bin, 'codex'), `#!/bin/sh
    test "$CREW_STATE_ROOT" = "$EXPECTED_STATE" || exit 21
    test "$CREW_SESSION" = Board.run-7 || exit 22
    printf '%s\\n' "$CREW_CLI"
    node "$CREW_CLI" context agent-check /bin/cat sample.txt
  `, {mode:0o700})
  writeFileSync(join(worktree, 'sample.txt'), 'running in the external worktree\n')
  const workerEnv = {...env, CREW_AGENT:'supervisor', PATH:bin + delimiter + env.PATH, EXPECTED_STATE:state}
  const result = spawnSync(installed, ['run', '--state-root', state, '--cwd', worktree,
    'board-agent', 'codex', 'exec', '--json', 'check'], {cwd:root, env:workerEnv, encoding:'utf8'})
  assert.equal(result.status, 0, result.stderr)
  const [entry, output] = result.stdout.trim().split('\n')
  assert.equal(entry, realpathSync(installed))
  assert.equal(output, 'running in the external worktree')
  const [{id}] = metrics()
  const recovered = spawnSync(installed, ['show', '--state-root', state, id], {
    cwd:worktree, env, encoding:'utf8',
  })
  assert.equal(recovered.status, 0, recovered.stderr)
  assert.equal(recovered.stdout, output + '\n')
})
