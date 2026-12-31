import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runState } from '../src/run-state.js'
import { watchRun } from '../src/events.js'
import { recoverRuns } from '../src/supervisor.js'

const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))

function runCli(...args) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.signal, null)
  return result
}

test('--help lists run, status and watch', () => {
  const { status, stdout, stderr } = runCli('--help')
  assert.equal(status, 0, stderr)
  assert.match(stdout, /^\s*run\b/m)
  assert.match(stdout, /^\s*status\b/m)
  assert.match(stdout, /^ +request <proyecto\.json> <id> <objetivo>/m)
  assert.match(stdout, /^ +requests \[id\]/m)
  assert.match(stdout, /^ +patch <id>/m)
  assert.match(stdout, /^ +reject <id>/m)
  assert.match(stdout, /^ +mcp <proyecto\.json>[^\n]*sin permiso para aprobar/m)
  assert.match(stdout, /^\s*watch\b/m)
  assert.match(stdout, /^ +monitor \[--defrag\] +Ver el avance por bloques/m)
  assert.match(stdout, /^ +repair <id> \[--watch\]/m)
  assert.match(stdout, /inbox <proyecto\.json>[^\n]*\n +Lee el JSON una vez al iniciar\. Reiniciá para aplicar cambios\.\n +Sin --once, espera 60 s después de cada pasada/)
  assert.match(stdout, /diff <id>[^\n]*git diff <base>[^\n]*\n +Omite ediciones solo en el índice si el archivo en disco coincide con la base\n +git rm --cached puede hacer que el archivo en disco aparezca como nuevo/)
  assert.match(stdout, /^ +status +Forzar el refresco de los PR elegibles\n +Mostrar la publicación, el evento de fase terminal o el último evento de la ejecución\n +Omite ejecuciones sin publicación ni eventos legibles/m)
  assert.match(stdout, /^ +queue status[^\n]*\n +Intenta recuperar ejecuciones reservadas y fuerza el refresco de sus PR elegibles/m)
  assert.match(stdout, /^ +queue accept <id> <commit> +Aceptar un commit integrado para una tarea local sin entrega\n +Las tareas publicadas requieren un merge de PR verificado/m)
  assert.match(stdout, /watch \[id\][^\n]*\n +Sigue activo durante worker-preparing mientras Crew autoriza el despacho\n +usage todavía no cuenta esa preparación como lanzamiento/)
  assert.match(stdout, /watch <id> --details +Mostrar contenido privado en una ejecución importada del inbox\n +Solo si Crew la reconoce como inbox, la vista habitual abrevia título,\n +plan, indicaciones y mensajes de hallazgos/)
  assert.match(stdout, /resume <id>[^\n]*\n +Si se confirmó un fallo de arranque del worker, corregí el ejecutable y reintentá/)
  assert.match(stdout, /publish <id>[^\n]*\n +delivery\.requiredChecks usa \{pr\} \(número\) y \{baseSha\} \(SHA reservado\) para estados de commit\./)
})

test('repair requires an id and accepts only the watch flag', () => {
  for (const args of [[], ['--watch'], ['example', '--once'], ['example', '--watch', 'other']]) {
    const result = runCli('repair', ...args)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Uso inválido/)
  }
})

test('monitor accepts the defrag alias and prints one frame without a terminal', t => {
  for (const args of [['--other'], ['--defrag', 'extra']]) {
    const result = runCli('monitor', ...args)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Uso inválido/)
  }
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'crew-cli-defrag-')))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q'], { cwd })
  const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))
  for (const args of [[], ['--defrag']]) {
    const stdout = execFileSync(process.execPath, [cli, 'monitor', ...args], { cwd, encoding: 'utf8', timeout: 10_000 })
    assert.match(stdout, /CREW DEFRAG/)
    assert.doesNotMatch(stdout, /\x1b/)
  }
})

test('--version matches package.json', () => {
  const manifest = new URL('../package.json', import.meta.url)
  const { version } = JSON.parse(readFileSync(manifest, 'utf8'))
  const { status, stdout, stderr } = runCli('--version')
  assert.equal(status, 0, stderr)
  assert.equal(stdout.trim(), version)
})

test('an unknown command exits nonzero', () => {
  const { status } = runCli('unknown-command')
  assert.notEqual(status, 0)
})

test('diff shows tracked and untracked worktree edits but omits index-only edits', t => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'crew-cli-diff-')))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const env = { ...process.env, GIT_CONFIG_GLOBAL: join(cwd, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' }
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  git('init', '-b', 'main')
  for (const file of ['tracked.txt', 'staged.txt', 'unindexed.txt']) writeFileSync(join(cwd, file), 'original\n')
  git('add', 'tracked.txt', 'staged.txt', 'unindexed.txt')
  git('-c', 'user.name=Crew Fixture', '-c', 'user.email=crew@example.test',
    'commit', '-m', 'Fixture baseline')
  const base = git('rev-parse', 'HEAD')
  const branch = 'crew/diff-fixture'
  const worktree = join(cwd, 'candidate')
  git('worktree', 'add', '-b', branch, worktree, base)
  writeFileSync(join(worktree, 'tracked.txt'), 'tracked edit\n')
  writeFileSync(join(worktree, 'new.txt'), 'new file content\n')
  writeFileSync(join(worktree, 'staged.txt'), 'index-only edit\n')
  git('-C', worktree, 'add', 'staged.txt')
  writeFileSync(join(worktree, 'staged.txt'), 'original\n')
  assert.match(git('-C', worktree, 'diff', '--cached'), /^\+index-only edit$/m)

  git('-C', worktree, 'rm', '--cached', 'unindexed.txt')

  const state = join(cwd, '.git', 'crew-runs', 'diff-fixture')
  mkdirSync(state, { recursive: true })
  writeFileSync(join(state, 'state.json'), JSON.stringify({ workspace: { cwd: worktree, branch, base } }))
  const result = spawnSync(process.execPath, [cli, 'diff', 'diff-fixture'], { cwd, env, encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^diff --git a\/tracked\.txt b\/tracked\.txt$/m)
  assert.match(result.stdout, /^\+tracked edit$/m)
  assert.match(result.stdout, /^diff --git a\/new\.txt b\/new\.txt$/m)
  assert.match(result.stdout, /^\+new file content$/m)
  assert.match(result.stdout, /^--- \/dev\/null\n\+\+\+ b\/unindexed\.txt\n@@ [^\n]+\n\+original$/m)
  assert.doesNotMatch(result.stdout, /staged\.txt|index-only edit/)
})

test('watch details requires exactly one run ID and the supported flag', () => {
  for (const args of [
    ['--details'], ['--details', 'example'], ['example', 'other'],
    ['example', '--details', 'other'],
  ]) {
    const { status, stderr } = runCli('watch', ...args)
    assert.equal(status, 1)
    assert.match(stderr, /Uso inválido/)
  }
})

test('usage accepts summary and combines an id with summary and watch', { timeout: 10_000 }, async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'crew-cli-usage-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  execFileSync('git', ['init'], { cwd, stdio: 'ignore' })
  const directory = join(cwd, '.git', 'crew-runs')
  mkdirSync(directory)
  for (const [id, provider] of [['example', 'codex'], ['other', 'claude']]) {
    const event = { type: 'attempt', attempt: 1, provider, model: 'fixture' }
    writeFileSync(join(directory, id + '.jsonl'), JSON.stringify(event) + '\n')
  }

  const result = spawnSync(process.execPath, [cli, 'usage', '--summary'], { cwd, encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /PROVEEDOR.*COBERTURA/)
  assert.match(result.stdout, /^codex\s+fixture/m)
  assert.match(result.stdout, /^claude\s+fixture/m)

  const child = spawn(process.execPath, [cli, 'usage', 'example', '--summary', '--watch'], {
    cwd, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const closed = once(child, 'close')
  let stdout = ''
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  child.stdout.setEncoding('utf8').on('data', chunk => {
    stdout += chunk
    if (stdout.includes('USD solo informados')) child.kill('SIGTERM')
  })
  const timeout = setTimeout(() => child.kill('SIGKILL'), 5_000)
  try {
    assert.deepEqual(await closed, [null, 'SIGTERM'], stderr)
    assert.match(stdout, /PROVEEDOR.*COBERTURA/)
    assert.match(stdout, /^codex\s+fixture/m)
    assert.doesNotMatch(stdout, /^claude\s+fixture/m)
  } finally {
    clearTimeout(timeout)
  }
})

test('watch follows worker preparation after approval and resume during Claude auth', { timeout: 25_000 }, async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'crew-cli-watch-'))
  const bin = join(cwd, '.git', 'fixtures')
  const ready = join(bin, 'auth-ready')
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'ignore' })
  t.after(() => {
    try {
      const statePath = join(cwd, '.git', 'crew-runs', 'example', 'state.json')
      if (existsSync(statePath)) {
        const { workspace } = JSON.parse(readFileSync(statePath, 'utf8'))
        if (existsSync(workspace.cwd)) git('worktree', 'remove', '--force', workspace.cwd)
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
  git('init', '-b', 'main')
  mkdirSync(bin)
  writeFileSync(join(cwd, 'app.txt'), 'original')
  git('add', 'app.txt')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false', 'commit', '-m', 'Baseline')
  writeFileSync(join(bin, 'codex'), '#!' + process.execPath + '\n' + `
    process.stdin.resume()
    process.stdin.on('end', () => {
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Update app.txt.' } }))
      console.log(JSON.stringify({ type: 'turn.completed' }))
    })
  `, { mode: 0o700 })
  writeFileSync(join(bin, 'claude'), '#!' + process.execPath + '\n' + `
    if (!process.argv.includes('auth')) process.exit(2)
    require('node:fs').writeFileSync(process.env.CREW_TEST_AUTH_READY, '')
    setInterval(() => {}, 1000)
  `, { mode: 0o700 })
  const task = join(bin, 'task.json')
  writeFileSync(task, JSON.stringify({
    id: 'example', title: 'Update app', files: ['app.txt'], checks: [[process.execPath, '-e', 'process.exit(0)']],
    workflow: { mode: 'supervised', criteria: ['Update app.txt'], worker: { provider: 'claude' } },
  }))
  const options = {
    cwd, encoding: 'utf8',
    env: { ...process.env, PATH: bin + delimiter + process.env.PATH, CREW_TEST_AUTH_READY: ready },
  }
  const crew = (...args) => spawnSync(process.execPath, [cli, ...args], { ...options, timeout: 5000 })
  const plan = crew('run', task)
  assert.equal(plan.status, 0, plan.stdout + plan.stderr)
  for (const command of ['approve', 'resume']) {
    rmSync(ready, { force: true })
    const worker = spawn(process.execPath, [cli, command, 'example'], options)
    const workerClosed = once(worker, 'close')
    let diagnostics = ''
    worker.stderr.on('data', chunk => { diagnostics += chunk })
    let watcher
    try {
      const deadline = Date.now() + 5000
      while (!existsSync(ready) && worker.exitCode === null && Date.now() < deadline) await delay(25)
      assert.ok(existsSync(ready), diagnostics)
      watcher = spawn(process.execPath, [cli, 'watch', 'example'], options)
      const watchClosed = once(watcher, 'close')
      let output = ''
      watcher.stdout.on('data', chunk => { output += chunk })
      const watchDeadline = Date.now() + 5000
      while (!output.includes('worker-preparing') && watcher.exitCode === null && Date.now() < watchDeadline) await delay(25)
      assert.match(output, /worker-preparing.*claude/)
      assert.equal(watcher.exitCode, null)
      assert.doesNotMatch(output, /  attempt  /)
      const paused = crew('pause', 'example')
      assert.equal(paused.status, 0, paused.stderr)
      assert.deepEqual(await workerClosed, [0, null], diagnostics)
      assert.deepEqual(await watchClosed, [0, null])
      assert.match(output, /  paused  /)
    } finally {
      watcher?.kill()
      if (worker.exitCode === null) {
        crew('pause', 'example')
        await workerClosed
      }
    }
  }
})

test('watch waits when persisted state has advanced past historical outcomes', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'crew-watch-phase-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  mkdirSync(join(directory, 'example'))
  const state = join(directory, 'example', 'state.json')
  const log = join(directory, 'example.jsonl')
  const append = type => appendFileSync(log, JSON.stringify({
    id: 'example', type, cwd: directory, time: new Date().toISOString(),
  }) + '\n')
  append('review')
  append('interrupted')
  writeFileSync(state, JSON.stringify({ phase: 'active' }))
  let polls = 0
  await watchRun(directory, 'example', () => {
    if (++polls === 2) {
      writeFileSync(state, JSON.stringify({ phase: 'paused' }))
      append('paused')
    }
  })
  assert.equal(polls, 2)
})

for (const phase of ['review', 'failed']) {
  for (const fixture of ['recorded', 'status first', 'missing']) {
    test('watch CLI recovers ' + phase + ' with ' + fixture + ' outcome', t => {
      const cwd = mkdtempSync(join(tmpdir(), 'crew-cli-watch-recovery-'))
      t.after(() => rmSync(cwd, { recursive: true, force: true }))
      execFileSync('git', ['init'], { cwd, stdio: 'ignore' })
      const directory = join(cwd, '.git', 'crew-runs')
      mkdirSync(join(directory, 'example'), { recursive: true })
      const outcome = { type: phase, cwd, message: 'original' }
      writeFileSync(join(directory, 'example', 'state.json'), JSON.stringify({
        phase, task: { id: 'example' }, outcome,
      }))
      const log = join(directory, 'example.jsonl')
      const missing = fixture === 'missing'
      const entries = [...(missing ? [] : [outcome]), { type: 'attempt' }, { type: 'paused' }]
      const original = entries.map(event => JSON.stringify({
        id: 'example', time: new Date(0).toISOString(), ...event,
      })).join('\n') + '\n'
      writeFileSync(log, original)

      function crew(...args) {
        const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', timeout: 5000 })
        assert.ifError(result.error)
        assert.equal(result.status, 0, result.stderr)
        return result.stdout.trimEnd().split('\n')
      }

      if (fixture === 'status first') crew('status')
      const first = crew('watch', 'example')
      const recovered = readFileSync(log, 'utf8')
      const second = crew('watch', 'example')
      const expected = missing ? ['attempt', 'paused', phase] : [phase]
      for (const output of [first, second]) {
        assert.deepEqual(output.map(line => line.split('  ')[2]), expected)
        assert.ok(output.at(-1).endsWith(phase === 'review' ? 'Listo para revisar · ' + cwd : 'original'))
      }
      assert.equal(readFileSync(log, 'utf8'), recovered)
      if (missing) {
        assert.ok(recovered.startsWith(original))
        const [appended, end] = recovered.slice(original.length).split('\n')
        assert.equal(end, '')
        assert.equal(recovered.trimEnd().split('\n').length, entries.length + 1)
        const { type, message } = JSON.parse(appended)
        assert.deepEqual({ type, message }, { type: phase, message: 'original' })
      } else {
        assert.equal(recovered, original)
      }
    })
  }

  test('watch replays the last terminal matching persisted ' + phase, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'crew-watch-terminal-'))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    mkdirSync(join(directory, 'example'))
    writeFileSync(join(directory, 'example', 'state.json'), JSON.stringify({
      phase, task: {}, outcome: { type: phase },
    }))
    const entries = [phase, 'attempt', phase, 'attempt', 'paused']
    writeFileSync(join(directory, 'example.jsonl'), entries.map((type, index) => JSON.stringify({
      id: 'example', type, cwd: directory, time: new Date(index * 1000).toISOString(),
    })).join('\n') + '\n')
    const output = []
    t.mock.method(console, 'log', line => output.push(line))
    let polls = 0
    await watchRun(directory, 'example', async () => {
      assert.equal(++polls, 1)
      await recoverRuns(directory, 'example')
    })
    assert.deepEqual(output.map(line => line.split('  ')[2]), entries.slice(0, 3))
  })
}

for (const trailingPhase of ['paused', 'interrupted', 'awaiting-approval']) {
  test('watch displays a pending publication and stops at ' + trailingPhase, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'crew-watch-publication-'))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    mkdirSync(join(directory, 'example'))
    writeFileSync(join(directory, 'example', 'state.json'), JSON.stringify({
      phase: 'review', task: { delivery: {} },
    }))
    writeFileSync(join(directory, 'example.jsonl'), ['review', trailingPhase].map(type => JSON.stringify({
      id: 'example', type, time: new Date().toISOString(),
    })).join('\n') + '\n')
    const output = []
    t.mock.method(console, 'log', line => output.push(line))
    let polls = 0
    await watchRun(directory, 'example', () => assert.equal(++polls, 1))
    assert.deepEqual(output.map(line => line.split('  ')[2]), ['review', trailingPhase, 'publication'])
    assert.match(output.at(-1), /Publicación pendiente/)
  })
}

test('watch follows a repair supervisor after review until it releases ownership', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'crew-watch-repair-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const store = runState(directory, 'example')
  const { promise: ready, resolve: admit } = Promise.withResolvers()
  const { promise: held, resolve: release } = Promise.withResolvers()
  const owner = store.withOwner(async () => {
    store.save({ phase: 'review', task: { id: 'example', delivery: {} }, repair: { attempt: 2 } })
    appendFileSync(join(directory, 'example.jsonl'), JSON.stringify({
      type: 'review', id: 'example', time: new Date().toISOString(),
    }) + '\n')
    admit()
    await held
  }, { execution: true })
  await ready
  let polls = 0
  try {
    await watchRun(directory, 'example', async () => {
      if (++polls === 2) {
        appendFileSync(join(directory, 'example.jsonl'), JSON.stringify({
          type: 'repair-blocked', id: 'example', time: new Date().toISOString(), message: 'Push rechazado.',
        }) + '\n')
        release()
        await owner
      }
    })
    assert.equal(polls, 2)
  } finally {
    release()
    await owner
  }
})
