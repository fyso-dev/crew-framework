import { spawn, spawnSync, delay, once, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, tmpdir, delimiter, join, fileURLToPath, assert, test, llmlintAdvisories, source, remoteUrl, policies, workflows, workflowContent, command, fixture } from '../test-support/audit-prs.js'

test('termina el grupo huérfano del juez fallido y procesa el siguiente PR', t => {
  const f = fixture(t)
  try {
    const run = f.audit({ mode: 'orphan', queue: true })
    assert.equal(run.status, 1)
    assert.match(run.stderr, /no completó la evaluación/)
    assert(f.events().some(event => event.descendant))
    assert.equal(f.judges(), 2)
    assert.deepEqual(f.statuses().map(status => status.state), ['error', 'success'])
  } catch (error) {
    const pid = f.events().find(event => event.descendant)?.descendant
    if (pid) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch (cleanupError) {
        if (cleanupError.code !== 'ESRCH') throw cleanupError
      }
    }
    throw error
  }
})

test('termina el grupo huérfano después de recibir un veredicto válido', async t => {
  const f = fixture(t)
  try {
    const run = f.audit({ mode: 'orphan-success', queue: true })
    assert.equal(run.status, 0, run.stderr)
    assert(f.events().some(event => event.descendant))
    assert.equal(f.judges(), 2)
    assert.deepEqual(f.statuses().map(status => status.state), ['success', 'success'])
    const heartbeat = f.heartbeat()
    await delay(350)
    assert.equal(f.heartbeat(), heartbeat)
  } finally {
    const pid = f.events().find(event => event.descendant)?.descendant
    if (pid) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch (error) {
        if (error.code !== 'ESRCH') throw error
      }
    }
  }
})

test('materializa solo los dos workflows permitidos como datos inertes', t => {
  const f = fixture(t, { workflowInputs: true })
  assert.equal(f.audit({}, '1').status, 0)
  assert.equal(f.judges(), 1)
})

test('conserva solo ubicaciones seguras en el recibo privado al reintentar un fallo', t => {
  const f = fixture(t, { nested: true })
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  const violations = [
    { file: 'src/sample.js', line: 1, message: 'private message' },
    ...['src/../src/sample.js', './src/sample.js', '/src/sample.js', 'src//sample.js',
      '.git/HEAD', 'src/.codex/config.toml', 'src', 'src/missing.js', 'src/\x1b[31m.js']
      .map(file => ({ file, line: 1 })),
    ...[0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER].map(line => ({ file: 'src/sample.js', line })),
    {},
  ]
  const first = f.audit({ mode: 'failure', postError: true, violations }, '1')
  assert.equal(first.status, 1)
  const pending = JSON.parse(readFileSync(path))
  assert.equal(pending.posted, false)
  const repository = 'fyso-dev/crew-framework'
  const pr = { repository, number: 1, sha: f.head }
  const facts = [{ name: 'Crew llmlint #{pr} · {baseSha}', conclusion: 'FAILURE' }]
  const advisories = target => llmlintAdvisories(f.root, target, f.base, facts, ['factory/src/sample.js'], f.home)
  assert.equal(pending.repository, repository)
  assert.equal(advisories(pr), null)
  assert.deepEqual(pending.result.locations, { example_rule: [{ file: 'factory/src/sample.js', line: 1 }] })
  const retry = f.audit({}, '1')
  assert.equal(retry.status, 1)
  const posted = JSON.parse(readFileSync(path))
  assert.equal(posted.posted, true)
  assert.equal(posted.repository, repository)
  assert.deepEqual(advisories(pr), {
    ids: ['example_rule'], locations: [{ rule: 'example_rule', file: 'factory/src/sample.js', line: 1 }],
  })
  assert.equal(advisories({ ...pr, repository: 'fyso/dev-crew-factory' }), null)
  assert.deepEqual(posted.result, pending.result)
  assert.equal(f.judges(), 1)
  assert.equal(f.statuses().length, 1)
  assert.doesNotMatch(JSON.stringify(f.events()) + first.stdout + first.stderr + retry.stdout + retry.stderr,
    /src\/sample\.js|private message|private rationale|missing\.js/)
  assert.doesNotMatch(JSON.stringify(posted), /raw private|private message|private rationale|missing\.js/)

  delete posted.repository
  writeFileSync(path, JSON.stringify(posted))
  assert.equal(advisories(pr), null)
  const reevaluated = f.audit({ mode: 'failure', violations: [violations[0]] }, '1')
  assert.match(reevaluated.stderr, /Se vuelve a evaluar/)
  posted.repository = repository
  assert.deepEqual(JSON.parse(readFileSync(path)), posted)
  assert.deepEqual(advisories(pr), {
    ids: ['example_rule'], locations: [{ rule: 'example_rule', file: 'factory/src/sample.js', line: 1 }],
  })
  assert.equal(f.statuses().length, 1)

  delete posted.result.locations
  writeFileSync(path, JSON.stringify(posted))
  assert.match(f.audit({}, '1').stdout, /ya registrada/)
  assert.equal(f.judges(), 2)
})

test('reintenta una publicación interrumpida sin repetir el juicio', t => {
  const f = fixture(t)
  assert.equal(f.audit({ postError: true }, '1').status, 1)
  assert.equal(f.audit({}, '1').status, 0)
  assert.equal(f.judges(), 1)
  assert.equal(f.statuses().length, 1)
})

test('recupera una publicación aceptada cuya respuesta se perdió', t => {
  const f = fixture(t)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  assert.equal(f.audit({ lostPostResponse: true }, '1').status, 1)
  assert.equal(JSON.parse(readFileSync(path)).posted, false)
  assert.equal(f.statuses().length, 1)

  assert.equal(f.audit({ statusLookupError: true }, '1').status, 1)
  assert.equal(JSON.parse(readFileSync(path)).posted, false)
  const retried = f.audit({}, '1')
  assert.equal(retried.status, 0, retried.stderr)
  assert.equal(JSON.parse(readFileSync(path)).posted, true)
  assert.equal(f.judges(), 1)
  assert.equal(f.statuses().length, 1)
})

test('reintenta la consulta final fallida sin repetir el juicio', t => {
  const f = fixture(t)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  const failedLookup = f.audit({ lookupError: true }, '1')
  assert.equal(failedLookup.status, 1)
  assert.match(failedLookup.stderr, /Falló gh/)
  assert.deepEqual(f.statuses(), [])
  assert.equal(JSON.parse(readFileSync(path)).posted, false)

  const retried = f.audit({}, '1')
  assert.equal(retried.status, 0, retried.stderr)
  assert.equal(f.judges(), 1)
  assert.deepEqual(f.statuses().map(status => status.state), ['success'])
  assert.equal(JSON.parse(readFileSync(path)).posted, true)
})

test('una consulta que devuelve otro PR no autoriza la publicación', t => {
  const f = fixture(t)
  const invalid = f.audit({ wrongPr: true }, '1')
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /Respuesta de PR inválida/)
  assert.deepEqual(f.statuses(), [])
  assert.equal(f.audit({}, '1').status, 0)
  assert.equal(f.judges(), 1)
  assert.deepEqual(f.statuses().map(status => status.context), [`Crew llmlint #1 · ${f.base}`])
})

test('reconcilia un pendiente ausente del listado abierto y vuelve a evaluar si se reabre', t => {
  const f = fixture(t)
  assert.equal(f.audit({ lookupError: true }, '1').status, 1)
  assert.equal(f.audit({ closed: true }).status, 0)
  assert.equal(f.judges(), 1)
  assert.deepEqual(f.statuses(), [])
  assert(!readdirSync(f.state).some(name => name.endsWith('.json')))
  assert.equal(f.audit({}, '1').status, 0)
  assert.equal(f.judges(), 2)
  assert.deepEqual(f.statuses().map(status => status.state), ['success'])
})

for (const missing of ['receipt', 'version', 'policy']) {
  test(`blocks an unverified success on a base-policy mismatch without ${missing}`, async t => {
    const f = fixture(t)
    assert.equal(f.audit({}, '1').status, 0)
    const path = join(f.state, ['1', f.base, f.head].join('-') + '.json')
    const record = JSON.parse(readFileSync(path))
    if (missing === 'receipt') {
      rmSync(path)
    } else {
      delete record[missing]
      writeFileSync(path, JSON.stringify(record))
    }

    const policy = join(f.root, 'llmlint.yml')
    writeFileSync(policy, readFileSync(policy, 'utf8') + '\n# Otra política aprobada\n')
    f.git('add', 'llmlint.yml')
    f.git('commit', '-m', 'approve changed policy')
    const changed = await f.launch(['1']).done
    assert.equal(changed.status, 1, changed.stderr)
    assert.match(changed.stderr, /política de la base difiere/)
    if (missing === 'receipt') assert.equal(existsSync(path), false)
    else assert.deepEqual(JSON.parse(readFileSync(path)), record)
    assert.deepEqual(f.statuses().map(status => [status.state, status.context]), [
      ['success', `Crew llmlint #1 · ${f.base}`],
      ['error', `Crew llmlint #1 · ${f.base}`],
    ])

    f.git('revert', '--no-edit', 'HEAD')
    const restored = await f.launch(['1']).done
    assert.equal(restored.status, 0, restored.stderr)
    assert.match(restored.stdout, /aprobado/)
    assert.doesNotMatch(restored.stdout, /ya registrada/)
    assert.match(JSON.parse(readFileSync(path)).policy, /^[a-f0-9]{64}$/)
    assert.deepEqual(f.statuses().map(status => status.state), ['success', 'error', 'success'])
    assert.equal(f.judges(), 2)
  })
}

test('vuelve a evaluar un pendiente sin huella de política', t => {
  const f = fixture(t)
  assert.equal(f.audit({ lookupError: true, mode: 'failure' }, '1').status, 1)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  const record = JSON.parse(readFileSync(path))
  delete record.policy
  writeFileSync(path, JSON.stringify(record))

  assert.equal(f.audit({}, '1').status, 0)
  assert.equal(f.judges(), 2)
  assert.deepEqual(f.statuses().map(status => status.state), ['success'])
})

test('rechaza argumentos inválidos antes de consultar GitHub', t => {
  const f = fixture(t)
  assert.match(f.audit({}, '-1').stderr, /Uso:/)
  assert.deepEqual(f.events(), [])
})

test('rechaza un enlace del PR antes de iniciar el juez', t => {
  const f = fixture(t, { symlink: true })
  const run = f.audit({}, '1')
  assert.equal(run.status, 1)
  assert.match(run.stderr, /enlaces/)
  assert.equal(f.judges(), 0)
  assert.equal(f.statuses()[0].state, 'error')
})
