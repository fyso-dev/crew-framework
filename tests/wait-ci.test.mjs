import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { readTaskLinks } from '../tools/task-links.mjs'

const tool = fileURLToPath(new URL('../tools/wait-ci.mjs', import.meta.url))
const cli = fileURLToPath(new URL('../crew.mjs', import.meta.url))
const sha = 'a'.repeat(40)
const base = ['schedule', '/unused', '/unused', 'owner/repo', '12', sha, 'CI']
const run = (args, env = {}) => spawnSync(process.execPath, [tool, ...args], {
  encoding: 'utf8', env: {PATH: process.env.PATH, CREW_AGENT: 'supervisor', CREW_SESSION: 'ticket-1', ...env},
})

test('a detached CI watcher releases the selected relative state lock on startup failure in another worktree', async t => {
  const root = mkdtempSync(join(tmpdir(), 'crew-ci-relative-'))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  for (const name of ['state', 'work']) mkdirSync(join(root, name))
  const env = {CREW_AGENT:'supervisor', CREW_SESSION:'fixture', PATH:root}
  const init = spawnSync(process.execPath, [cli, 'init', '--state-root', 'state'], {cwd:root, env, encoding:'utf8'})
  assert.equal(init.status, 0, init.stderr)
  writeFileSync(join(root, 'gh'), '#!' + process.execPath + '\nconsole.log(JSON.stringify({headRefOid:"' + sha + '"}))\n', {mode:0o700})
  // A local log failure stops the watcher before its timer or a follow-up can start.
  const log = join(root, 'state/.crew/live.log')
  rmSync(log)
  mkdirSync(log)
  const result = spawnSync(process.execPath, [tool, 'schedule', 'state', 'work', 'owner/repo', '12', sha, 'CI'],
    {cwd:root, env, encoding:'utf8'})
  assert.equal(result.status, 0, result.stderr)
  const lock = join(root, 'state/.crew/ci-timers/fixture.lock')
  for (let i = 0; i < 100 && existsSync(lock); i++) await delay(25)
  assert.equal(existsSync(lock), false)
  assert.equal(existsSync(join(root, 'work/.crew')), false)
})

test('a CI watcher reports in the linked session without naming the task', async t => {
  const root = mkdtempSync(join(tmpdir(), 'crew-ci-linked-'))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const env = {CREW_AGENT:'supervisor', CREW_SESSION:'watched', CREW_TASK:'owner/repo#12', CREW_STAGE:'review', PATH:root}
  const init = spawnSync(process.execPath, [cli, 'init'], {cwd:root, env, encoding:'utf8'})
  assert.equal(init.status, 0, init.stderr)
  const child = spawn(process.execPath, [tool, 'watch', root, root, 'owner/repo', '12', sha, 'CI', '1'], {cwd:root, env, stdio:'ignore'})
  const closed = new Promise(done => child.once('close', done))
  t.after(async () => { child.kill('SIGKILL'); await closed })
  const log = () => readFileSync(join(root, '.crew/live.log'), 'utf8')
  for (let i = 0; i < 200 && !log().includes('Esperando CI'); i++) await delay(25)
  const row = log().split('\n').find(line => line.includes('Esperando CI'))
  assert.match(row, /^\S+  watched  /)
  assert.equal(row.includes('owner/repo#12'), false)
  assert.deepEqual(readTaskLinks(join(root, '.crew')).sessions.get('watched'), {task:'owner/repo#12', key:'repo-12', stage:'review'})
})

test('wait-ci rejects invalid input before touching GitHub or state', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'crew-wait-ci-'))
  t.after(() => rmSync(cwd, {recursive: true, force: true}))
  const cases = {
    'non-supervisor agent': [base, {CREW_AGENT: 'worker'}],
    'missing session': [base, {CREW_SESSION: ''}],
    'bad repository': [[...base.slice(0, 3), 'owner', ...base.slice(4)], {}],
    'bad PR number': [[...base.slice(0, 4), '0', ...base.slice(5)], {}],
    'short SHA': [[...base.slice(0, 5), 'abc123', 'CI'], {}],
    'empty check': [[...base.slice(0, 6), ' '], {}],
    'multiline check': [[...base.slice(0, 6), 'a\nb'], {}],
    'timeout above limit': [[...base, '181'], {}],
    'unknown mode': [['run', ...base.slice(1)], {}],
  }
  for (const [name, [args, env]] of Object.entries(cases)) {
    const result = run(args, env)
    assert.notEqual(result.status, 0, name)
    assert.match(result.stderr, /Usage: CREW_AGENT=supervisor/, name)
  }
})
