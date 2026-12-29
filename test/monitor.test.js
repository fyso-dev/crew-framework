import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { promisify } from 'node:util'

import { resolveTask } from '../src/engine.js'
import { readMonitor } from '../src/monitor.js'
import { queueStatus } from '../src/queue.js'
import { runState } from '../src/run-state.js'
import { usageAttempts } from '../src/usage.js'

const monitorPackage = fileURLToPath(new URL('../src/monitor-ui', import.meta.url))
const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))

test('crew monitor opens Factory events and grouped usage from the current Git repository', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'factory-monitor-test-'))
  t.after(() => rmSync(cwd, {recursive:true, force:true}))
  execFileSync('git', ['init', '-q', cwd])
  const directory = join(cwd, '.git', 'crew-runs')
  mkdirSync(directory)
  const history = [
    {type:'planning',stage:'planning',attempt:1},
    {type:'usage',input:100,cached:50,output:25,usd:0},
    {type:'attempt',stage:'executing',attempt:1},
    {type:'verifying',stage:'verifying',attempt:1},
    {type:'attempt',stage:'executing',attempt:2},
  ]
  writeFileSync(join(directory, 'story.jsonl'), history.map(event => JSON.stringify({
    id:'story',time:'2026-12-28T22:00:00Z',...event,
  })).join('\n') + '\n')
  const blood = join(cwd, 'blood')
  const launch = join(cwd, 'launch.txt')
  writeFileSync(blood, `#!/bin/sh
printf '%s\\n' "$PWD" "$@" > "$CREW_TEST_LAUNCH"
cat "$3"
`, {mode:0o700})
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], {
    cwd, env:{...process.env,CREW_BLOOD:blood,CREW_TEST_LAUNCH:launch}, encoding:'utf8',
  })
  assert.match(run('--help'), /monitor +Abrir la cola/)
  const output = run('monitor')
  const [packageDir, command, separator, snapshot, ...extra] = readFileSync(launch, 'utf8').trimEnd().split('\n')
  assert.equal(realpathSync(packageDir), realpathSync(monitorPackage))
  assert.deepEqual([command, separator, ...extra], ['run', '--'])
  assert.equal(dirname(dirname(snapshot)), tmpdir())
  assert.match(basename(dirname(snapshot)), /^crew-factory-monitor-/)
  assert.equal(basename(snapshot), 'snapshot.txt')
  assert.equal(existsSync(snapshot), false)
  assert.match(output, /metrics\t0\t0\tUSD 0.0000\tCola de Factory\t1/)
  assert.match(output, /queue\tstory\tEn ejecución\tImplementación/)
  assert.match(output, /stages\tPlanificación\t• Implementación ×2\tVerificación/)
  assert.match(output, /cost\tstory\t125 tokens registrados\tUSD 0.0000 \(parcial\)/)
  assert.match(output, /section\tcost\tConsumo por tarea\t[^\n]*1 de 1 ejecuciones con datos de tokens incompletos/)
  assert.match(output, /section\tactivity\tstory/)
})

test('monitor reads persisted queue rows, preparation and partial costs without changing state', t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-monitor-queue-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q', root])
  const directory = join(root, '.git', 'crew-runs')
  const queue = join(root, '.git', 'crew-queue')
  const task = { id: 'active-run', title: 'Active job', files: ['file.txt'], checks: [['true']] }
  const direct = { ...task, id: 'direct-run' }
  const entry = (id, definition) => ({ id, runId: definition.id, revision: '1', dependsOn: [], task: definition })
  const workspace = { base: 'reserved-base' }
  const records = [
    [join(queue, 'state', 'state.json'), JSON.stringify({
      base: 'missing-base', manifest: { tasks: [
        entry('pending', { ...task, id: 'pending-run' }), entry('active', task), entry('collision', direct),
      ] },
      reserved: { [task.id]: workspace }, accepted: {},
    })],
    [join(directory, task.id, 'state.json'), JSON.stringify({ phase: 'active', task: resolveTask(task), workspace })],
    [join(directory, direct.id, 'state.json'), JSON.stringify({ phase: 'active', task: resolveTask(direct), workspace })],
    [join(directory, direct.id + '.jsonl'), journal(direct.id, [
      { type: 'attempt', attempt: 1 },
      { type: 'activity', message: 'Codex inició la tarea' },
    ])],
    [join(directory, task.id + '.jsonl'), journal(task.id, [
      { type: 'attempt', stage: 'executing', attempt: 1 },
      { type: 'usage', input: 30, output: 10, usd: 0.125 },
      { type: 'usage', input: 20 },
      { type: 'worker-preparing', stage: 'executing', attempt: 2 },
    ])],
    [join(queue, task.id + '.jsonl'), journal(task.id, [{ type: 'queue-active' }])],
    [join(queue, direct.id + '.jsonl'), journal(direct.id, [{ type: 'queue-intervention' }])],
  ]
  for (const [path, data] of records) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, data)
  }

  const output = readMonitor({ root, directory })
  assert.match(output, /queue\tactive\tEn ejecución[\s\S]+queue\tpending\tBloqueada/)
  assert.match(output, /queue\tdirect-run\tEn ejecución\tImplementación[\s\S]+section\tqueue\tCola de Factory/)
  assert.match(output, /queue\tcollision\tRequiere intervención\t—\t—\tSin dato\tEl ID de ejecución ya existe fuera de la cola/)
  assert.match(output, /Preparando intento 2/)
  assert.doesNotMatch(output, /Implementación ×2/)
  assert.match(output, /cost\tactive-run\t60 tokens registrados \(parcial\)\tUSD 0\.1250 \(parcial\)/)
  assert.match(output, /activity\tqueue-active/)
  assert.match(output, /section\tactivity\tdirect-run\t\nactivity\tattempt/)
  assert.match(output, /section\tactivity\tcollision\t\nactivity\tqueue-intervention/)
  for (const [path, data] of records) assert.equal(readFileSync(path, 'utf8'), data)
})

function journal(id, history) {
  return history.map(event => JSON.stringify({ id, time: '2026-12-29T12:00:00Z', ...event })).join('\n') + '\n'
}

test('monitor keeps a ready task visible beside an unreadable reservation', t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-monitor-unreadable-reservation-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q', root])
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
    'commit', '--allow-empty', '--no-gpg-sign', '-qm', 'Fixture'], { cwd: root })
  const directory = join(root, '.git', 'crew-runs')
  const queue = join(root, '.git', 'crew-queue', 'state')
  const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  const tasks = ['corrupt', 'pending', 'dependent'].map(id => ({
    id, runId: id, revision: '1', dependsOn: id === 'dependent' ? ['corrupt'] : [],
    task: { id, title: id, files: ['file.txt'], checks: [['true']] },
  }))
  const task = tasks[0].task
  task.workflow = { criteria: ['Fixture change'] }
  task.delivery = { repository: 'fixture/project', base: 'main', title: 'Fixture PR' }
  mkdirSync(queue, { recursive: true })
  writeFileSync(join(queue, 'state.json'), JSON.stringify({
    base, manifest: { tasks }, reserved: { corrupt: { base } }, accepted: {},
  }))
  mkdirSync(join(directory, 'corrupt'), { recursive: true })
  const statePath = join(directory, 'corrupt', 'state.json')

  function assertIsolatedReservation(error, fixture) {
    const output = readMonitor({ root, directory })
    assert.match(output, /metrics\t3\t/, fixture)
    assert.match(output, /queue\tcorrupt\tRequiere intervención\t—\t—\tSin dato\tNo se pudo leer el estado de la ejecución reservada/, fixture)
    assert.match(output, /queue\tpending\tLista\t/, fixture)
    assert.match(output, /queue\tdependent\tBloqueada\t[^\n]*Dependencias pendientes en la base: corrupt/, fixture)
    assert.throws(() => queueStatus({ root, directory }), error, fixture)
  }

  writeFileSync(statePath, '{invalid JSON')
  assertIsolatedReservation(SyntaxError, 'invalid JSON')

  writeFileSync(statePath, '{}')
  assertIsolatedReservation(TypeError, 'invalid run state shape')

  rmSync(statePath)
  mkdirSync(join(directory, 'corrupt.jsonl'))
  assertIsolatedReservation({ code: 'EISDIR' }, 'unreadable journal without state')

  writeFileSync(statePath, JSON.stringify({
    phase: 'review', task: resolveTask(task), workspace: { base },
    delivery: { pr: { url: 'https://github.com/fixture/project/pull/1' } },
    publication: { stage: 'inspected', status: 'merged', ci: 'passed', humanMergeVerified: true, reason: 'Integrada' },
  }))
  assertIsolatedReservation({ code: 'EISDIR' }, 'unreadable journal with a merged publication')
})

test('monitor renders a dash for a malformed stage in queue and activity rows', t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-monitor-invalid-stage-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, '.git', 'crew-runs')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'story.jsonl'), journal('story', [
    { type: 'verifying', stage: { toString: null }, attempt: 1 },
  ]))

  const output = readMonitor({ root, directory })
  assert.match(output, /queue\tstory\tEn ejecución\t—\t/)
  assert.match(output, /activity\tverifying\t—\tIntento 1\t/)
})

test('monitor counts simple workers only after evidence that the provider ran', t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-monitor-simple-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, '.git', 'crew-runs')
  mkdirSync(directory, { recursive: true })
  const history = [
    { type: 'attempt', attempt: 1 },
    { type: 'failed', message: 'Failed to prepare worktree' },
    { type: 'attempt', attempt: 2 },
    { type: 'workspace' },
    { type: 'activity', message: 'Codex inició la tarea' },
    { type: 'usage', input: 30, output: 10 },
  ]
  const path = join(directory, 'simple.jsonl')
  writeFileSync(path, journal('simple', history))
  const output = readMonitor({ root, directory })
  assert.match(output, /queue\tsimple\tEn ejecución\tImplementación[^\n]+Intento 2/)
  assert.match(output, /stages\t• Implementación\n/)
  assert.doesNotMatch(output, /Implementación ×2/)

  writeFileSync(path, journal('simple', [
    ...history, { type: 'failed' }, { type: 'attempt', attempt: 3 }, { type: 'check' },
  ]))
  assert.match(readMonitor({ root, directory }), /stages\t• Implementación ×2\n/)
})

test('monitor excludes simple preparation failures from session coverage', t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-monitor-preparation-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, '.git', 'crew-runs')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'simple.jsonl'), journal('simple', [
    { type: 'attempt', attempt: 1 },
    { type: 'usage', input: 30, output: 10, usd: 0.125 },
    { type: 'check' },
    { type: 'failed' },
    { type: 'attempt', attempt: 2 },
    { type: 'failed', message: 'Failed to prepare worktree' },
  ]))

  const output = readMonitor({ root, directory })
  assert.match(output, /queue\tsimple\tFalló\tImplementación[^\n]+Intento 2/)
  assert.match(output, /cost\tsimple\t40 tokens registrados\tUSD 0\.1250\n/)
  assert.doesNotMatch(output, /Implementación ×2|total parcial|datos de tokens incompletos/)
})

test('monitor separates active executions that differ from their queue reservations', t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-monitor-reservations-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, '.git', 'crew-runs')
  const queue = join(root, '.git', 'crew-queue', 'state')
  const base = 'reserved-base'
  const tasks = ['wrong-base', 'wrong-task'].map(id => ({
    id: id + '-entry', runId: id, revision: '1', dependsOn: [],
    task: { id, title: 'Reserved task', files: ['file.txt'], checks: [['true']] },
  }))
  mkdirSync(queue, { recursive: true })
  writeFileSync(join(queue, 'state.json'), JSON.stringify({
    base, manifest: { tasks }, reserved: Object.fromEntries(tasks.map(({ runId }) => [runId, { base }])),
    accepted: {},
  }))
  for (const { runId, task } of tasks) {
    const workspace = { base: runId === 'wrong-base' ? 'other-base' : base }
    const actual = resolveTask(runId === 'wrong-task' ? { ...task, title: 'Different task' } : task)
    mkdirSync(join(directory, runId), { recursive: true })
    writeFileSync(join(directory, runId, 'state.json'), JSON.stringify({ phase: 'active', task: actual, workspace }))
    writeFileSync(join(directory, runId + '.jsonl'), journal(runId, [
      { type: 'attempt', stage: 'executing', attempt: 1 },
      { type: 'usage', input: 30, output: 10, usd: 0.125 },
    ]))
  }

  const output = readMonitor({ root, directory })
  const active = output.split('section\tqueue\tCola de Factory')[0]
  for (const { id, runId } of tasks) {
    assert.ok(active.includes('queue\t' + runId + '\tEn ejecución\tImplementación'))
    assert.ok(output.includes('queue\t' + id + '\tRequiere intervención\t—\t—\tSin dato\tLa ejecución no coincide con la reserva'))
    assert.ok(output.includes('section\tactivity\t' + runId + '\t\nactivity\tattempt'))
  }
})

test('monitor shows outcomes of undispatched attempts without counting a second worker', t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-monitor-outcome-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, '.git', 'crew-runs')
  mkdirSync(directory, { recursive: true })
  for (const [id, reason] of [['operator-pause', 'operator'], ['spawn-failure', 'worker-spawn-failed']]) {
    writeFileSync(join(directory, id + '.jsonl'), journal(id, [
      { type: 'attempt', stage: 'executing', attempt: 1 },
      { type: 'verifying', stage: 'verifying', attempt: 1 },
      { type: 'worker-preparing', stage: 'executing', attempt: 2 },
      { type: 'paused', stage: 'executing', attempt: 2, reason },
    ]))
  }

  const output = readMonitor({ root, directory })
  assert.match(output, /queue\toperator-pause\tEn pausa\tImplementación[^\n]+Pausa solicitada/)
  assert.match(output, /queue\tspawn-failure\tEn pausa\tImplementación[^\n]+No se pudo iniciar el worker/)
  assert.doesNotMatch(output, /Implementación ×2/)
})

test('monitor marks a task token subtotal partial when an entire session lacks tokens', t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-monitor-coverage-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, '.git', 'crew-runs')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'story.jsonl'), journal('story', [
    { type: 'planning', stage: 'planning', attempt: 1 },
    { type: 'usage', input: 30, output: 10, usd: 0.125 },
    { type: 'attempt', stage: 'executing', attempt: 1 },
  ]))

  const output = readMonitor({ root, directory })
  assert.match(output, /cost\tstory\t40 tokens registrados\tUSD 0\.1250 \(parcial\) · tokens parciales/)
})

test('monitor shows simple checks in verification with the current attempt', t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-monitor-simple-check-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, '.git', 'crew-runs')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'simple.jsonl'), journal('simple', [
    { type: 'plan', provider: 'codex' },
    { type: 'attempt', attempt: 1, provider: 'codex' },
    { type: 'workspace', cwd: root, branch: 'crew/simple' },
    { type: 'check', command: ['true'], candidate: { digest: 'fixture' } },
  ]))

  const output = readMonitor({ root, directory })
  assert.match(output, /queue\tsimple\tEn ejecución\tVerificación[^\n]+Intento 1/)
  assert.match(output, /stages\tImplementación\t• Verificación\n/)
})

test('monitor activity associates simple checks with their preceding attempts', t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-monitor-check-activity-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, '.git', 'crew-runs')
  mkdirSync(directory, { recursive: true })
  const check = { type: 'check', command: ['true'] }
  writeFileSync(join(directory, 'simple.jsonl'), journal('simple', [
    check,
    { type: 'attempt', attempt: 1 },
    check,
    { type: 'attempt', attempt: 2 },
    check,
    { type: 'attempt', attempt: 3 },
  ]))

  const checks = readMonitor({ root, directory }).split('\n')
    .filter(row => row.startsWith('activity\tcheck\t'))
    .map(row => row.split('\t').slice(2, 4))
  assert.deepEqual(checks, [
    ['—', '—'],
    ['Verificación', 'Intento 1'],
    ['Verificación', 'Intento 2'],
  ])
})

test('monitor marks coverage indeterminate after a silent simple attempt', t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-monitor-simple-silent-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, '.git', 'crew-runs')
  mkdirSync(directory, { recursive: true })
  const path = join(directory, 'simple.jsonl')
  const history = [
    { type: 'plan', provider: 'codex' },
    { type: 'attempt', attempt: 1, provider: 'codex' },
    { type: 'failed', message: 'No se pudo crear el worktree: fixture' },
    { type: 'attempt', attempt: 2, provider: 'codex' },
    { type: 'workspace', cwd: root, branch: 'crew/simple' },
    { type: 'usage', input: 30, output: 10, usd: 0.125 },
    { type: 'failed', message: 'No changes to review' },
  ]
  writeFileSync(path, journal('simple', history))
  assert.match(readMonitor({ root, directory }), /cost\tsimple\t40 tokens registrados\tUSD 0\.1250\n/)

  writeFileSync(path, journal('simple', [
    ...history,
    { type: 'attempt', attempt: 3, provider: 'codex' },
    { type: 'failed', message: 'No changes to review' },
  ]))
  const output = readMonitor({ root, directory })
  assert.match(output, /cost\tsimple\t40 tokens registrados\tUSD 0\.1250 \(parcial\) · cobertura de tokens indeterminada/)
  assert.match(output, /1 de 1 ejecuciones con datos de tokens incompletos/)
  assert.match(output, /stages\t• Implementación\n/)
})

test('monitor excludes simple workspace verification failures from coverage', t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-monitor-workspace-failure-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, '.git', 'crew-runs')
  mkdirSync(directory, { recursive: true })
  const path = join(directory, 'simple.jsonl')
  const history = [
    { type: 'plan', provider: 'codex' },
    { type: 'attempt', attempt: 1, provider: 'codex' },
    { type: 'usage', input: 30, output: 10, usd: 0.125 },
    { type: 'failed', message: 'No changes to review' },
  ]
  for (const message of [
    'El worktree registrado cambió de rama o commit base',
    'El worktree registrado no pertenece al repositorio',
    'El worktree de la ejecución no está disponible: ' + root,
  ]) {
    writeFileSync(path, journal('simple', [
      ...history,
      { type: 'attempt', attempt: 2, provider: 'codex' },
      { type: 'failed', message },
    ]))

    const output = readMonitor({ root, directory })
    assert.match(output, /cost\tsimple\t40 tokens registrados\tUSD 0\.1250\n/, message)
    assert.match(output, /stages\t• Implementación\n/, message)
  }
})

test('monitor marks coverage indeterminate after an unconfirmed workflow dispatch', t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-monitor-unconfirmed-dispatch-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, '.git', 'crew-runs')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'story.jsonl'), journal('story', [
    { type: 'worker-preparing', stage: 'executing', attempt: 1 },
    { type: 'attempt', stage: 'executing', attempt: 1 },
    { type: 'usage', input: 30, output: 10, usd: 0.125 },
    { type: 'verifying', stage: 'verifying', attempt: 1 },
    { type: 'worker-preparing', stage: 'executing', attempt: 2 },
    { type: 'paused', stage: 'executing', attempt: 2, reason: 'worker-launch-unconfirmed' },
  ]))

  const output = readMonitor({ root, directory })
  assert.match(output, /queue\tstory\tEn pausa\tImplementación[^\n]+Intento 2/)
  assert.match(output, /stages\t• Implementación\tVerificación\n/)
  assert.match(output, /cost\tstory\t40 tokens registrados\tUSD 0\.1250 \(parcial\) · cobertura de tokens indeterminada/)
  assert.match(output, /1 de 1 ejecuciones con datos de tokens incompletos/)
})

test('monitor preserves coverage uncertainty after recovering an interrupted dispatch', t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-monitor-recovered-dispatch-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, '.git', 'crew-runs')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'story.jsonl'), journal('story', [
    { type: 'attempt', stage: 'executing', attempt: 1 },
    { type: 'usage', input: 30, output: 10, usd: 0.125 },
    { type: 'verifying', stage: 'verifying', attempt: 1 },
    { type: 'worker-preparing', stage: 'executing', attempt: 2 },
    { type: 'interrupted', stage: 'executing', attempt: 2, interruptionOrigin: 'passive-recovery',
      message: 'El despacho del worker quedó sin confirmar. Revisá la ejecución antes de iniciar otra.' },
  ]))

  const output = readMonitor({ root, directory })
  assert.match(output, /queue\tstory\tInterrumpida\tImplementación[^\n]+Intento 2/)
  assert.match(output, /stages\t• Implementación\tVerificación\n/)
  assert.match(output, /cost\tstory\t40 tokens registrados\tUSD 0\.1250 \(parcial\) · cobertura de tokens indeterminada/)
  assert.match(output, /1 de 1 ejecuciones con datos de tokens incompletos/)
})

test('monitor retains a standalone preparation failure outside aggregate coverage', t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-monitor-aggregate-coverage-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, '.git', 'crew-runs')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'tracked.jsonl'), journal('tracked', [
    { type: 'attempt', attempt: 1 },
    { type: 'usage', input: 30, output: 10, usd: 0.125 },
    { type: 'check', command: ['true'] },
    { type: 'review' },
  ]))
  writeFileSync(join(directory, 'prelaunch.jsonl'), journal('prelaunch', [
    { type: 'attempt', attempt: 1 },
    { type: 'failed', message: 'Failed to prepare worktree' },
  ]))

  const output = readMonitor({ root, directory })
  assert.match(output, /queue\tprelaunch\tFalló\tImplementación[^\n]+Intento 1/)
  assert.match(output, /cost\tprelaunch\tSin datos de tokens\tSin dato\n/)
  assert.match(output, /section\tcost\tConsumo por tarea\t1 de 1 ejecuciones con costo informado\n/)
  assert.match(output, /cost\ttracked\t40 tokens registrados\tUSD 0\.1250\n/)
  assert.doesNotMatch(output, /total parcial|datos de tokens incompletos/i)
})

test('crew monitor recovers abandoned runs before startup and refresh snapshots', async t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-monitor-recovery-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q', root])
  const directory = join(root, '.git', 'crew-runs')
  function fixture(id, phase, parent = directory, fields = {}) {
    const path = join(parent, id)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'state.json'), JSON.stringify({
      phase, attempt: 0, task: resolveTask({ id, title: id, files: ['file.txt'], checks: [['true']] }),
      workspace: { cwd: root },
      ...(phase === 'failed' && { outcome: { type: 'failed' } }),
      ...fields,
    }))
  }
  fixture('a-unrecoverable', 'active', directory, { group: { socket: '/invalid/socket' } })
  const unrecoverablePath = join(directory, 'a-unrecoverable', 'state.json')
  const unrecoverableState = readFileSync(unrecoverablePath, 'utf8')
  fixture('abandoned', 'active')
  fixture('bad-journal-at-startup', 'active')
  mkdirSync(join(directory, 'bad-journal-at-startup.jsonl'))
  fixture('bad-at-startup', 'active')
  const corruptState = '{invalid JSON'
  const startupStatePath = join(directory, 'bad-at-startup', 'state.json')
  writeFileSync(startupStatePath, corruptState)
  const queueState = join(root, '.git', 'crew-queue', 'state')
  mkdirSync(queueState, { recursive: true })
  writeFileSync(join(queueState, 'state.json'), JSON.stringify({
    base: 'missing-base',
    manifest: { tasks: [{
      id: 'bad-at-startup', runId: 'bad-at-startup', dependsOn: [],
      task: { id: 'bad-at-startup', title: 'bad-at-startup', files: ['file.txt'], checks: [['true']] },
    }] },
    reserved: { 'bad-at-startup': { base: 'missing-base' } },
    accepted: {},
  }))
  fixture('bad-at-refresh', 'active', root)
  writeFileSync(join(root, 'bad-at-refresh', 'state.json'), corruptState)
  fixture('live', 'active')
  fixture('finished', 'failed')
  fixture('after-startup', 'starting', root)
  fixture('bad-journal-at-refresh', 'starting', root)
  mkdirSync(join(root, 'bad-journal-at-refresh.jsonl'))
  const livePath = join(directory, 'live', 'state.json')
  const liveState = readFileSync(livePath, 'utf8')
  assert.match(readMonitor({ root, directory }), /queue\tabandoned\tEn ejecución/)
  assert.equal(runState(directory, 'abandoned').read().phase, 'active')

  const blood = join(root, 'blood')
  writeFileSync(blood, `#!/bin/sh
set -eu
cd "$(dirname "$0")"
printf '%s\\n' "$3" > snapshot-path
cat "$3"
printf '\\n'
mv after-startup bad-at-refresh .git/crew-runs/
mv bad-journal-at-refresh bad-journal-at-refresh.jsonl .git/crew-runs/
for i in 1 2 3 4 5 6 7 8; do
  sleep 1
  if grep -q 'after-startup' "$3"; then
    cat "$3"
    exit 0
  fi
done
exit 1
`, { mode: 0o700 })
  const { stdout, stderr } = await runState(directory, 'live').withOwner(() =>
    promisify(execFile)(process.execPath, [cli, 'monitor'], {
      cwd: root, env: { ...process.env, CREW_BLOOD: blood }, timeout: 15000,
    }))
  assert.equal((stdout.match(/queue\tabandoned\tInterrumpida/g) ?? []).length, 2)
  assert.equal((stdout.match(/queue\ta-unrecoverable\tEn ejecución/g) ?? []).length, 2)
  assert.equal((stderr.match(/No se pudo reconciliar la ejecución a-unrecoverable/g) ?? []).length, 2)
  assert.equal(readFileSync(unrecoverablePath, 'utf8'), unrecoverableState)
  assert.equal((stderr.match(/No se pudo reconciliar la ejecución bad-at-startup/g) ?? []).length, 2)
  assert.match(stderr, /No se pudo reconciliar la ejecución bad-at-refresh/)
  assert.equal((stderr.match(/No se pudo reconciliar la ejecución bad-journal-at-startup/g) ?? []).length, 2)
  assert.match(stderr, /No se pudo reconciliar la ejecución bad-journal-at-refresh/)
  assert.doesNotMatch(stdout, /bad-journal-at-(?:startup|refresh)/)
  assert.equal((stdout.match(/queue\tbad-at-startup\tRequiere intervención/g) ?? []).length, 2)
  assert.doesNotMatch(stdout, /cost\tbad-at-(?:startup|refresh)|queue\tbad-at-refresh/)
  assert.equal(readFileSync(startupStatePath, 'utf8'), corruptState)
  assert.equal(readFileSync(join(directory, 'bad-at-refresh', 'state.json'), 'utf8'), corruptState)
  assert.equal((stdout.match(/queue\tlive\tEn ejecución/g) ?? []).length, 2)
  assert.match(stdout, /queue\tafter-startup\tInterrumpida/)
  assert.equal(runState(directory, 'after-startup').read().phase, 'interrupted')
  assert.equal(readFileSync(livePath, 'utf8'), liveState)
  assert.equal(existsSync(join(directory, 'finished.jsonl')), false)
  assert.equal(existsSync(dirname(readFileSync(join(root, 'snapshot-path'), 'utf8').trim())), false)
})

test('crew monitor removes the snapshot when Blood cannot start', async t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-monitor-launch-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q', root])
  const temp = join(root, 'temp')
  mkdirSync(temp)
  await assert.rejects(promisify(execFile)(process.execPath, [cli, 'monitor'], {
    cwd: root, env: { ...process.env, TMPDIR: temp, CREW_BLOOD: join(root, 'missing-blood') }, timeout: 15000,
  }), error => {
    assert.equal(error.code, 1)
    assert.match(error.stderr, /Instalá Blood 0\.0\.26/)
    return true
  })
  assert.deepEqual(readdirSync(temp), [])
})

test('crew monitor leaves a publication queued if the run finishes before ownership', async t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-monitor-publication-race-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q', root])
  const directory = join(root, '.git', 'crew-runs')
  const statePath = join(directory, 'story', 'state.json')
  mkdirSync(dirname(statePath), { recursive: true })
  const state = {
    phase: 'active', attempt: 1, workspace: { cwd: root },
    task: {
      ...resolveTask({ id: 'story', title: 'story', files: ['file.txt'], checks: [['true']] }),
      delivery: {},
    },
  }
  writeFileSync(statePath, JSON.stringify(state))
  const queued = JSON.stringify({
    ...state, phase: 'review', outcome: { type: 'review' },
    publication: { stage: 'queued', status: 'pending', ci: 'pending' },
  })
  const preload = join(root, 'finish-run.mjs')
  // Return the active state once, with the terminal state already on disk.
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
  const blood = join(root, 'blood')
  writeFileSync(blood, '#!/bin/sh\ncat "$3"\n', { mode: 0o700 })
  await promisify(execFile)(process.execPath, ['--import', preload, cli, 'monitor'], {
    cwd: root, env: { ...process.env, CREW_BLOOD: blood }, timeout: 15000,
  })
  assert.equal(readFileSync(statePath, 'utf8'), queued)
  assert.equal(existsSync(join(directory, 'story.jsonl')), false)
})

test('monitor renders a dash for malformed attempts in queue and activity rows', t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-monitor-invalid-attempt-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, '.git', 'crew-runs')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'story.jsonl'), journal('story', [
    { type: 'attempt', attempt: { toString: null } },
    { type: 'check', command: ['node'] },
    { type: 'verifying', stage: 'verifying', attempt: { toString: null } },
  ]))
  const rows = readMonitor({ root, directory }).split('\n').map(row => row.split('\t'))
  assert.deepEqual(rows.filter(row => row[0] === 'activity').map(row => [row[1], row[3]]), [
    ['attempt', '—'], ['check', '—'], ['verifying', '—'],
  ])
  const queue = rows.find(row => row[0] === 'queue' && row[1] === 'story')
  assert.ok(queue)
  assert.doesNotMatch(queue[6], /Intento/)
})

test('monitor keeps runs and events with malformed timestamps visible', t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-monitor-invalid-time-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, '.git', 'crew-runs')
  mkdirSync(directory, { recursive: true })
  const fixtures = [
    ['number-time', { type: 'paused', time: 123 }],
    ['object-time', { type: 'interrupted', time: { toString: null } }],
    ['healthy', { type: 'failed' }],
  ]
  for (const [id, event] of fixtures) writeFileSync(join(directory, id + '.jsonl'), journal(id, [event]))

  const rows = readMonitor({ root, directory }).split('\n').map(row => row.split('\t'))
  const queue = rows.filter(row => row[0] === 'queue')
  const activity = rows.filter(row => row[0] === 'activity')
  assert.equal(queue[0][1], 'healthy')
  assert.notEqual(queue[0][4], '—')
  assert.equal(activity[0][1], 'failed')
  assert.notEqual(activity[0][4], '—')
  assert.deepEqual(queue.slice(1).map(row => [row[1], row[4]]), [['number-time', '—'], ['object-time', '—']])
  assert.deepEqual(activity.slice(1).map(row => [row[1], row[4]]), [['paused', '—'], ['interrupted', '—']])
})

test('monitor keeps usage from attempts with malformed provider or model labels', t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-monitor-invalid-label-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, '.git', 'crew-runs')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'story.jsonl'), journal('story', [
    { type: 'attempt', stage: 'executing', attempt: 1, provider: { toString: null }, model: 42 },
    { type: 'usage', input: 10, output: 5, usd: 0.1 },
    { type: 'attempt', stage: 'executing', attempt: 2, provider: 'codex', model: { toString: null } },
  ]))
  assert.match(readMonitor({ root, directory }), /cost\tstory\t15 tokens registrados\tUSD 0\.1000 \(parcial\)/)
  assert.deepEqual(usageAttempts(directory, 'story').map(({ provider, model, agent }) => [provider, model, agent]), [
    ['—', '—', '—'],
    ['codex', '—', 'codex'],
  ])
})

test('monitor activity exposes only safe details from supported events', t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-monitor-details-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, '.git', 'crew-runs')
  mkdirSync(directory, { recursive: true })
  const secret = 'secret-value\t\n\u2028'.repeat(50)
  writeFileSync(join(directory, 'story.jsonl'), journal('story', [
    { type: 'attempt', attempt: 1 },
    { type: 'activity', message: 'Codex aplicó cambios: ' + secret },
    { type: 'activity', message: { secret } },
    { type: 'check', command: ['node', '-e', secret] },
    { type: 'checked', command: ['node'], output: secret },
    { type: 'check', command: [secret] },
    { type: 'checked', command: 'node' },
    { type: 'check-failed', checkNumber: 2, exitCode: 1, message: secret },
    { type: 'check-failed', checkNumber: secret, exitCode: {} },
    { type: 'failed', message: 'Check failed: node (1)\n' + secret },
    { type: 'failed', message: { secret } },
    { type: 'workflow-plan', message: secret },
    { type: 'steered', instruction: secret },
  ]))
  const output = readMonitor({ root, directory })
  const rows = output.split('\n').filter(row => row.startsWith('activity\t')).map(row => row.split('\t'))
  assert.ok(rows.every(row => row.length === 7 && row[6].length <= 120))
  assert.doesNotMatch(output, /secret-value|\u2028/)
  assert.deepEqual(rows.slice(1).map(row => row[6]), [
    'Codex aplicó cambios', '—', 'Control con node', 'Control exitoso con node',
    'Control', 'Control exitoso', 'Control 2 falló (código 1)', 'Control fallido',
    'Falló un control de la ejecución', 'Falló la ejecución', '—', '—',
  ])
})

test('monitor skips complete journal records without a string event type', t => {
  const root = mkdtempSync(join(tmpdir(), 'factory-monitor-invalid-event-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, '.git', 'crew-runs')
  const queue = join(root, '.git', 'crew-queue')
  mkdirSync(directory, { recursive: true })
  mkdirSync(queue, { recursive: true })
  writeFileSync(join(directory, 'story.jsonl'), journal('story', [
    { type: 'attempt', attempt: 1 },
    { type: 42, stage: 'reviewing' },
    { type: 'check', command: ['node'] },
    {},
  ]) + 'null\n')
  writeFileSync(join(queue, 'story.jsonl'), journal('story', [
    { type: 'queue-active' },
    { type: {} },
  ]))

  const output = readMonitor({ root, directory })
  assert.match(output, /queue\tstory\tEn ejecución\tVerificación/)
  const activity = output.split('\n').filter(row => row.startsWith('activity\t'))
  assert.deepEqual(activity.map(row => row.split('\t')[1]), ['attempt', 'check', 'queue-active'])
})
