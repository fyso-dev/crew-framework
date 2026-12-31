import { spawn, spawnSync, delay, once, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, tmpdir, delimiter, join, fileURLToPath, assert, test, llmlintAdvisories, source, remoteUrl, policies, workflows, workflowContent, command, fixture } from '../test-support/audit-prs.js'

function abandonedLock(f, pid) {
  const path = join(f.home, '.crew-audit-prs-fyso-dev-crew-framework', 'pass.lock')
  mkdirSync(path, { recursive: true, mode: 0o700 })
  writeFileSync(join(path, 'owner'), 'owner-2147483647-aB123z')
  if (pid) writeFileSync(join(path, 'judge'), String(pid))
}

test('retoma la auditoría si el proceso que dejó el bloqueo ya terminó', t => {
  const f = fixture(t)
  abandonedLock(f)
  assert.equal(f.audit({}, '1').status, 0)
  assert.equal(f.judges(), 1)
})

test('conserva el bloqueo mientras sobrevive el grupo del juez', async t => {
  const f = fixture(t)
  const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true, stdio: 'ignore',
  })
  const exited = once(worker, 'exit')
  await once(worker, 'spawn')
  try {
    abandonedLock(f, worker.pid)
    assert.match(f.audit({}, '1').stdout, /Auditoría ocupada/)
    assert.equal(f.judges(), 0)
  } finally {
    process.kill(-worker.pid, 'SIGKILL')
    await exited
  }
  assert.equal(f.audit({}, '1').status, 0)
  assert.equal(f.judges(), 1)
})

test('solo una ejecución concurrente adquiere el bloqueo de la pasada', async t => {
  const f = fixture(t)
  abandonedLock(f)
  f.configure({ hold: true })
  const attempts = [f.launch(['1']), f.launch(['1'])]
  try {
    const first = await Promise.race(attempts.map(run => run.done))
    assert.equal(first.status, 0, first.stderr)
    assert.match(first.stdout, /Auditoría ocupada/)
  } finally {
    f.release()
    await Promise.all(attempts.map(run => run.done))
  }
  const results = await Promise.all(attempts.map(run => run.done))
  assert.equal(f.events().find(event => event.fakeAssertion)?.fakeAssertion, undefined)
  assert.equal(results.filter(run => /aprobado/.test(run.stdout)).length, 1)
  assert.equal(f.judges(), 1)
  assert.equal(f.statuses().length, 1)
})

async function until(predicate) {
  for (let attempt = 0; attempt < 1200; attempt++) {
    if (predicate()) return
    await delay(25)
  }
  assert.fail('La CLI no produjo el resultado esperado.')
}

test('publica el veredicto pendiente tras reiniciar la CLI sin repetir el juicio', async t => {
  const f = fixture(t)
  f.configure({ hold: true })
  const run = f.launch(['1'])
  let group
  try {
    await until(() => {
      assert.equal(f.events().find(event => event.fakeAssertion)?.fakeAssertion, undefined)
      return f.judges() === 1
    })
    group = Number(readFileSync(join(f.state, 'pass.lock', 'judge'), 'utf8'))
  } finally {
    run.child.kill('SIGKILL')
    await run.done
    f.release()
  }
  await until(() => {
    try {
      process.kill(group, 0)
      return false
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
      return true
    }
  })
  assert.equal(f.statuses().length, 0)
  const retry = f.audit({}, '1')
  assert.equal(retry.status, 0, retry.stderr)
  assert.match(retry.stdout, /aprobado/)
  assert.equal(f.judges(), 1)
  assert.deepEqual(f.statuses().map(status => [status.context, status.state]), [
    [`Crew llmlint #1 · ${f.base}`, 'success'],
  ])
  assert.match(f.audit({}, '1').stdout, /ya registrada/)
  assert.equal(f.judges(), 1)
  assert.equal(f.statuses().length, 1)
})

test('vence el plazo del juez aunque muera el supervisor', async t => {
  const f = fixture(t)
  f.configure({ mode: 'timeout' })
  const run = f.launch(['1'], '15000')
  const judgeFile = join(f.state, 'pass.lock', 'judge')
  let group
  try {
    await until(() => {
      assert.equal(f.events().find(event => event.fakeAssertion)?.fakeAssertion, undefined)
      return f.judges() === 1
    })
    group = Number(readFileSync(judgeFile, 'utf8'))
  } finally {
    run.child.kill('SIGKILL')
    await run.done
  }
  await until(() => {
    try {
      process.kill(group, 0)
      return false
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
      return true
    }
  })
  f.configure({})
  const retry = await f.launch(['1']).done
  assert.equal(retry.status, 0, retry.stderr)
  assert.equal(f.events().find(event => event.fakeAssertion)?.fakeAssertion, undefined)
  assert.equal(f.judges(), 2)
  const [retired] = readdirSync(f.state).filter(name => name.startsWith('retired-'))
  assert(retired)
  assert(!existsSync(join(f.state, retired, 'workspace')))
  assert.deepEqual(f.statuses().map(status => status.state), ['success'])
})

test('omite publicar si cambia la política aprobada durante el juicio', async t => {
  const f = fixture(t)
  f.configure({ hold: true })
  const run = f.launch(['1'])
  try {
    await until(() => {
      assert.equal(f.events().find(event => event.fakeAssertion)?.fakeAssertion, undefined)
      return f.judges() === 1
    })
    const path = join(f.root, 'llmlint.pr.yml')
    writeFileSync(path, readFileSync(path, 'utf8') + '\n# Nueva política aprobada\n')
    f.git('add', 'llmlint.pr.yml')
    f.git('commit', '-m', 'approve changed policy')
  } finally {
    f.release()
    await run.done
  }
  const result = await run.done
  assert.equal(result.status, 1)
  assert.match(result.stderr, /cambió la política aprobada/)
  assert.deepEqual(f.statuses(), [])
  assert.equal(f.judges(), 1)
})

test('watch relee la política de HEAD y coteja la base aunque exista un veredicto', async t => {
  const f = fixture(t)
  f.configure({})
  const watch = f.launch(['--watch'])
  try {
    await until(() => {
      assert.equal(f.events().find(event => event.fakeAssertion)?.fakeAssertion, undefined)
      return f.statuses().some(status => status.state === 'success')
    })
    const path = join(f.root, 'llmlint.pr.yml')
    writeFileSync(path, readFileSync(path, 'utf8') + '\n# Nueva política aprobada\n')
    f.git('add', 'llmlint.pr.yml')
    f.git('commit', '-m', 'approve changed policy')
    await until(() => f.statuses().at(-1)?.state === 'error' &&
      watch.stderr().includes('política de la base difiere'))
    const previousOutput = watch.stdout().length
    f.git('revert', '--no-edit', 'HEAD')
    await until(() => watch.stdout().slice(previousOutput).includes('revisión ya registrada'))
    assert.equal(f.judges(), 1)
    assert.deepEqual(f.statuses().map(status => status.state), ['success', 'error', 'success'])
  } finally {
    watch.child.kill()
    await watch.done
  }
})
