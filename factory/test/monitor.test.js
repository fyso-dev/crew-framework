import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { resolveTask } from '../src/engine.js'
import { pauseReasons, taskStages } from '../src/monitor.js'
import { runState } from '../src/run-state.js'

const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))

test('task stages associate a simple check with its attempt', () => {
  const history = [
    { type: 'attempt', attempt: 2 },
    { type: 'check', command: ['node', '--test'] },
    { type: 'checked', command: ['node', '--test'] },
  ]

  assert.deepEqual(taskStages(history), { current: 'verifying', attempt: 2 })
})

test('task stages preserve a custom stage and its attempt', () => {
  assert.deepEqual(taskStages([
    { type: 'work', stage: 'validación-extra', attempt: 4 },
  ]), { current: 'validación-extra', attempt: 4 })
})

test('request pause reasons remain available to other interfaces', () => {
  assert.equal(pauseReasons['worker-spawn-failed'], 'No se pudo iniciar el worker')
  assert.equal(pauseReasons['flow-returns-exhausted'], 'El flujo alcanzó el límite de rechazos de una etapa')
})

test('monitor recovers abandoned active and starting runs but preserves live and unreadable state', async t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-monitor-recovery-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q', root])
  const directory = join(root, '.git', 'crew-runs')
  const fixture = (id, phase, fields = {}) => {
    const path = join(directory, id, 'state.json')
    mkdirSync(dirname(path), { recursive: true })
    const state = {
      phase, attempt: 0, task: resolveTask({ id, title: id, files: ['file.txt'], checks: [['true']] }),
      workspace: { cwd: root }, ...fields,
    }
    writeFileSync(path, JSON.stringify(state))
    return path
  }

  const activePath = fixture('abandoned-active', 'active')
  const startingPath = fixture('abandoned-starting', 'starting')
  const livePath = fixture('live-owner', 'active')
  const liveState = readFileSync(livePath, 'utf8')
  const finishedPath = fixture('finished', 'failed', { outcome: { type: 'failed' } })
  const finishedState = readFileSync(finishedPath, 'utf8')
  const guardedPath = fixture('invalid-group', 'active', { group: { socket: '/invalid/socket' } })
  const guardedState = readFileSync(guardedPath, 'utf8')
  const corruptState = '{invalid JSON'
  const corruptStatePath = fixture('bad-state', 'active')
  writeFileSync(corruptStatePath, corruptState)
  const badJournalStatePath = fixture('bad-journal', 'starting')
  const badJournalState = readFileSync(badJournalStatePath, 'utf8')
  const badJournalPath = join(directory, 'bad-journal.jsonl')
  mkdirSync(badJournalPath)

  const { status, stdout, stderr } = await runState(directory, 'live-owner').withOwner(() =>
    spawnSync(process.execPath, [cli, 'monitor'], { cwd: root, encoding: 'utf8', timeout: 10_000 }))

  assert.equal(status, 0, stderr)
  assert.match(stdout, /CREW DEFRAG/)
  for (const id of ['invalid-group', 'bad-state', 'bad-journal']) {
    assert.ok(stderr.includes('No se pudo reconciliar la ejecución ' + id), stderr)
  }
  assert.equal(JSON.parse(readFileSync(activePath, 'utf8')).phase, 'interrupted')
  assert.equal(JSON.parse(readFileSync(startingPath, 'utf8')).phase, 'interrupted')
  assert.equal(readFileSync(livePath, 'utf8'), liveState)
  assert.equal(readFileSync(finishedPath, 'utf8'), finishedState)
  assert.equal(existsSync(join(directory, 'finished.jsonl')), false)
  assert.equal(readFileSync(guardedPath, 'utf8'), guardedState)
  assert.equal(readFileSync(corruptStatePath, 'utf8'), corruptState)
  assert.equal(readFileSync(badJournalStatePath, 'utf8'), badJournalState)
  assert.equal(existsSync(badJournalPath), true)
})

test('monitor leaves a queued publication intact when ownership observes its newer state', t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-monitor-publication-race-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q', root])
  const directory = join(root, '.git', 'crew-runs')
  const statePath = join(directory, 'story', 'state.json')
  mkdirSync(dirname(statePath), { recursive: true })
  const state = {
    phase: 'active', attempt: 1, workspace: { cwd: root },
    task: { ...resolveTask({ id: 'story', title: 'story', files: ['file.txt'], checks: [['true']] }), delivery: {} },
  }
  writeFileSync(statePath, JSON.stringify(state))
  const queued = JSON.stringify({
    ...state, phase: 'review', outcome: { type: 'review' },
    publication: { stage: 'queued', status: 'pending', ci: 'pending' },
  })
  const preload = join(root, 'finish-run.mjs')
  writeFileSync(preload, `
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const read = fs.readFileSync
fs.readFileSync = function (path, ...args) {
  const result = read(path, ...args)
  if (path === ${JSON.stringify(realpathSync(statePath))}) {
    fs.writeFileSync(path, ${JSON.stringify(queued)})
    fs.readFileSync = read
    syncBuiltinESMExports()
  }
  return result
}
syncBuiltinESMExports()
`)

  const output = execFileSync(process.execPath, ['--import', preload, cli, 'monitor'], {
    cwd: root, encoding: 'utf8', timeout: 10_000,
  })

  assert.match(output, /CREW DEFRAG/)
  assert.equal(readFileSync(statePath, 'utf8'), queued)
  assert.equal(existsSync(join(directory, 'story.jsonl')), false)
})
