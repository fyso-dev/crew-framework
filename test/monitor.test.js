import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import { resolveTask } from '../src/engine.js'
import { readMonitor } from '../src/monitor.js'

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
  writeFileSync(blood, '#!/bin/sh\ncat "$3"\n', {mode:0o700})
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], {
    cwd, env:{...process.env,CREW_BLOOD:blood}, encoding:'utf8',
  })
  assert.match(run('--help'), /monitor +Abrir la cola/)
  const output = run('monitor')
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
