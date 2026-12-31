import { readFileSync, writeFileSync, join, assert, test, fixture } from '../test-support/audit-prs.js'

const advisoryRules = [
  'docs_match_implementation', 'architecture_covers_main_components', 'vision_status_is_current',
  'user_facing_changes_are_documented', 'plans_match_the_change',
]

test('evaluates again before deduplicating an unversioned receipt', t => {
  const f = fixture(t)
  assert.equal(f.audit({}, '1').status, 0)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  const receipt = JSON.parse(readFileSync(path))
  delete receipt.version
  writeFileSync(path, JSON.stringify(receipt))
  assert.equal(f.audit({ failed: ['docs_match_implementation_extra'] }, '1').status, 1)
  assert.deepEqual(f.statuses().map(status => status.state), ['success', 'failure'])
  assert.equal(f.judges(), 2)
  assert.equal(JSON.parse(readFileSync(path)).policy, receipt.policy)
})

test('reconciles a lost POST response after reevaluating an invalid receipt', t => {
  const f = fixture(t)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  const failed = [advisoryRules[0]]
  assert.equal(f.audit({ failed, lostPostResponse: true }, '1').status, 1)
  const receipt = JSON.parse(readFileSync(path))
  assert.equal(receipt.posted, false)
  const published = f.statuses()
  assert.deepEqual(published.map(status => status.state), ['success'])
  writeFileSync(path, '{')

  const retry = f.audit({ failed }, '1')
  assert.equal(retry.status, 0, retry.stderr)
  assert.equal(f.judges(), 2)
  assert.deepEqual(f.statuses(), published)
  assert.deepEqual(JSON.parse(readFileSync(path)), {
    ...receipt, posted: true, context: published[0].context,
  })
})

test('replaces an unverified previous success with a retryable error', t => {
  const f = fixture(t)
  assert.equal(f.audit({}, '1').status, 0)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  const receipt = JSON.parse(readFileSync(path))
  delete receipt.version
  writeFileSync(path, JSON.stringify(receipt))

  for (const mode of ['malformed', 'crash']) {
    const run = f.audit({ mode }, '1')
    assert.equal(run.status, 1)
    assert.match(run.stdout, /error reintentable/)
    assert.deepEqual(f.statuses().map(status => status.state), ['success', 'error'])
    assert.equal(f.statuses()[1].context, `Crew llmlint #1 · ${f.base}`)
    assert.deepEqual(JSON.parse(readFileSync(path)), receipt)
  }
  assert.equal(f.audit({}, '1').status, 0)
  assert.deepEqual(f.statuses().map(status => status.state), ['success', 'error', 'success'])
})

for (const corruption of ['invalid totals', 'invalid JSON']) {
  test(`blocks a previous success when the receipt has ${corruption} and reevaluation fails`, t => {
    const f = fixture(t)
    assert.equal(f.audit({}, '1').status, 0)
    const path = join(f.state, `1-${f.base}-${f.head}.json`)
    const receipt = JSON.parse(readFileSync(path))
    receipt.result.totals = 'T2 A1 F1 O0 N0 I0'
    const invalid = corruption === 'invalid JSON' ? '{' : JSON.stringify(receipt)
    writeFileSync(path, invalid)

    for (let retry = 0; retry < 2; retry++) {
      const run = f.audit({ mode: 'crash' }, '1')
      assert.equal(run.status, 1)
      assert.match(run.stderr, corruption === 'invalid JSON' ? /JSON inválida/ : /Veredicto local inválido/)
      assert.match(run.stdout, /error reintentable/)
      assert.deepEqual(f.statuses().map(status => status.state), ['success', 'error'])
      assert.equal(f.statuses()[1].context, `Crew llmlint #1 · ${f.base}`)
      assert.equal(readFileSync(path, 'utf8'), invalid)
    }
    assert.equal(f.audit({}, '1').status, 0)
    assert.equal(f.audit({}, '1').status, 0)
    assert.deepEqual(f.statuses().map(status => status.state), ['success', 'error', 'success'])
    assert.equal(f.judges(), 4)
  })
}

test('publica reglas incumplidas con su identidad y sigue procesando la cola', t => {
  const f = fixture(t)
  const fresh = f.audit({ mode: 'failure', queue: true })
  assert.equal(fresh.status, 1)
  const cached = f.audit({}, '1')
  assert.equal(cached.status, 1)
  assert.match(cached.stdout, /reglas incumplidas.*example_rule.*ya registrada/)
  assert.equal(f.statuses().length, 2)
  const [failed, clean] = f.statuses()
  assert.equal(failed.state, 'failure')
  assert.equal(failed.context, `Crew llmlint #1 · ${f.base}`)
  assert.match(failed.description, new RegExp(f.base.slice(0, 12) + '.*T1.*F1.*example_rule'))
  assert.equal(clean.state, 'success')
  assert.equal(f.judges(), 2)
})

for (const mode of ['malformed', 'inconsistent', 'crash', 'timeout', 'overflow']) {
  test(`el error ${mode} es reintentable y la cola continúa`, t => {
    const f = fixture(t)
    const run = f.audit({ mode, queue: true })
    assert.equal(run.status, 1)
    assert.match(run.stderr, /reintentar/)
    if (mode === 'timeout') assert.match(run.stderr, /excedió el tiempo/)
    assert.equal(f.audit({}, '1').status, 0)
    assert.equal(f.judges(), 3)
    assert.deepEqual(f.statuses().map(status => status.state), ['error', 'success', 'success'])
  })
}

test('receipt contract acepta una revisión de scripts, evals y cambios sin reglas aplicables', t => {
  const f = fixture(t, { scopeOnly: true })
  const run = f.audit({ mode: 'uncovered' }, '1')
  assert.equal(run.status, 0, run.stderr)
  assert.equal(f.judges(), 1)
  assert.deepEqual(f.statuses().map(status => status.state), ['success'])
  assert.match(f.statuses()[0].description, /T0 A0 F0/)
})
