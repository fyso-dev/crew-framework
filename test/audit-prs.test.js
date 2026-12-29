import { spawn, spawnSync, delay, once, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, tmpdir, delimiter, join, fileURLToPath, assert, test, llmlintAdvisories, source, remoteUrl, policies, workflows, workflowContent, command, fixture } from '../test-support/audit-prs.js'

test('exige una sesión ChatGPT antes de iniciar el juez', t => {
  const f = fixture(t)
  const rejected = f.audit({ apiKey: true }, '1')
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr, /suscripción de ChatGPT/)
  const retried = f.audit({ apiKey: true }, '1')
  assert.equal(retried.status, 1)
  assert.match(retried.stdout, /error reintentable/)
  assert.deepEqual(f.statuses().map(status => status.state), ['error'])
  assert.equal(f.judges(), 0)
  assert.equal(f.audit({}, '1').status, 0)
  assert.equal(f.judges(), 1)
  assert.deepEqual(f.statuses().map(status => status.state), ['error', 'success'])
  assert.equal(f.events().filter(event => event.restrictedCodex).length, 1)
})

test('conserva el último veredicto remoto de ese PR y base sin caché local', t => {
  const f = fixture(t)
  assert.equal(f.audit({ mode: 'failure' }, '1').status, 1)
  rmSync(join(f.state, `1-${f.base}-${f.head}.json`))
  assert.equal(f.audit({ apiKey: true }, '2').status, 1)
  const retried = f.audit({ apiKey: true }, '1')
  assert.equal(retried.status, 1)
  assert.match(retried.stdout, /error reintentable/)
  assert.deepEqual(f.statuses().map(status => status.state), ['failure', 'error'])
  assert.equal(f.audit({}, '1').status, 0)
  assert.deepEqual(f.statuses().map(status => status.state), ['failure', 'error', 'success'])
})

test('deduplica entre páginas, procesos y ejecuciones solapadas', t => {
  const f = fixture(t)
  assert.equal(f.audit({ queue: true, overlap: true }).status, 0)
  assert.match(f.audit({}, '1').stdout, /ya registrada/)
  assert.equal(f.judges(), 2)
  assert.deepEqual(f.statuses().map(status => [status.context, status.state]), [
    [`Crew llmlint #1 · ${f.base}`, 'success'], [`Crew llmlint #2 · ${f.base}`, 'success'],
  ])
})

test('audits a conflicting pull request from its common ancestor', t => {
  const f = fixture(t, { conflict: true })
  assert.match(f.mergeConflict, /src\/sample\.js/)
  assert.notEqual(f.base, f.head)
  assert.notEqual(f.base, f.fork)
  assert.equal(f.git('merge-base', f.base, f.head), f.fork)
  assert.match(f.git('diff', `${f.fork}..${f.head}`, '--', 'src/sample.js'), /value = 2/)

  const run = f.audit({}, '1')
  assert.equal(run.status, 0, run.stderr)
  assert.equal(f.judges(), 1)
  assert.equal(f.audit({}, '1').status, 0)
  assert.equal(f.judges(), 1)
  assert.deepEqual(f.statuses().map(status => [status.state, status.context]), [
    ['success', `Crew llmlint #1 · ${f.base}`],
  ])
  assert.match(f.statuses()[0].description, /T1/)
})

for (const stale of ['head', 'base', 'closed']) {
  test(`descarta el resultado cuando cambia ${stale}`, t => {
    const f = fixture(t)
    const run = f.audit({ stale }, '1')
    assert.equal(run.status, 0)
    assert.match(run.stdout, /obsoleto/)
    assert.equal(f.judges(), 1)
    assert.deepEqual(f.statuses(), [])
    assert.equal(f.audit({}, '1').status, 0)
    assert.equal(f.judges(), 2)
    assert.deepEqual(f.statuses().map(status => status.state), ['success'])
  })
}

