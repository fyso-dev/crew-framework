import { existsSync, readFileSync, writeFileSync, join, assert, test, fixture } from '../test-support/audit-prs.js'

const advisoryRules = [
  'docs_match_implementation', 'architecture_covers_main_components', 'vision_status_is_current',
  'user_facing_changes_are_documented', 'plans_match_the_change',
]

test('receipt contract rejects coherent advisory-only evidence missing a planned blocking rule', t => {
  const f = fixture(t)
  const failed = [advisoryRules[0]]
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  assert.equal(f.audit({ failed, omitted: 'blocking_rule' }, '1').status, 1)
  assert.equal(f.audit({ failed, invalidPlan: { agents: [], skipped: [{ rule: 1 }] } }, '1').status, 1)
  assert.deepEqual(f.statuses().map(status => status.state), ['error'])
  assert.equal(existsSync(path), false)
  assert.equal(f.audit({ failed, skipped: 'out_of_scope' }, '1').status, 0)
  assert.equal(f.judges(), 3)
  assert.equal(JSON.parse(readFileSync(path)).result.totals, 'T2 A0 F1 O1 N0 I0')
})

test('receipt contract accepts absent skips and rejects mismatched skipped outcomes', t => {
  const f = fixture(t)
  const failed = [advisoryRules[0]]
  const skipped = 'out_of_scope'
  assert.equal(f.audit({ failed, invalidPlan: { agents: [], skipped: [{ rule: failed[0] }] } }, '1').status, 1)
  assert.equal(f.audit({
    failed, skipped, invalidPlan: { agents: [{ judges: [{ batches: [{ rules: [...failed, skipped] }] }] }] },
  }, '1').status, 1)
  const agents = [{ judges: [{ batches: [{ rules: failed }] }] }]
  assert.equal(f.audit({ failed, invalidPlan: { agents, skipped: null } }, '1').status, 1)
  assert.equal(f.audit({ failed }, '1').status, 0)
  assert.equal(f.judges(), 4)
})

for (const posted of [false, true]) {
  test('receipt contract reevaluates a repository-less v1 receipt with posted=' + posted, t => {
    const f = fixture(t)
    const path = join(f.state, `1-${f.base}-${f.head}.json`)
    assert.equal(f.audit({ postError: !posted }, '1').status, posted ? 0 : 1)
    const receipt = JSON.parse(readFileSync(path))
    assert.equal(receipt.posted, posted)
    delete receipt.repository
    writeFileSync(path, JSON.stringify(receipt))

    const retry = f.audit({ mode: 'failure' }, '1')
    assert.equal(retry.status, 1, retry.stderr)
    assert.equal(f.judges(), 2)
    assert.equal(f.statuses().at(-1).state, 'failure')
    assert.equal(JSON.parse(readFileSync(path)).repository, 'fyso-dev/crew-framework')
  })
}

test('receipt contract reevaluates oversized cache entries and bounds both writes', t => {
  const f = fixture(t)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  const limit = 256 * 1024
  assert.equal(f.audit({}, '1').status, 0)
  const posted = readFileSync(path, 'utf8')
  writeFileSync(path, posted.padEnd(limit + 1))
  const failed = Array.from({ length: 500 }, (_, index) => `blocking_${index}`)
  const violations = Array.from({ length: 20 }, (_, index) => ({ file: 'src/sample.js', line: index + 1 }))
  assert.equal(f.audit({ failed, violations, postError: true }, '1').status, 1)
  const pending = readFileSync(path)
  assert.ok(pending.length <= limit)
  assert.equal(JSON.parse(pending).posted, false)
  assert.deepEqual(JSON.parse(pending).result.failed, failed)
  assert.equal(f.audit({}, '1').status, 1)
  const final = readFileSync(path)
  assert.ok(final.length <= limit)
  assert.equal(JSON.parse(final).posted, true)
  assert.deepEqual(JSON.parse(final).result.failed, failed)
  assert.equal(f.judges(), 2)
  assert.deepEqual(f.statuses().map(status => status.state), ['success', 'failure'])
})

test('rejects malformed advisory violations and retries with a fresh report', t => {
  const f = fixture(t)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  const failed = [advisoryRules[0]]
  const run = f.audit({ failed, violations: { file: 'src/sample.js', line: 1 } }, '1')
  assert.equal(run.status, 1)
  assert.deepEqual(f.statuses().map(status => status.state), ['error'])
  assert.equal(existsSync(path), false)
  const malformedEntry = f.audit({ failed, violations: [null] }, '1')
  assert.equal(malformedEntry.status, 1)
  assert.match(malformedEntry.stderr, /Lista de hallazgos inválida/)
  assert.equal(existsSync(path), false)
  assert.equal(f.audit({ failed }, '1').status, 0)
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(path)).result, 'locations'), false)
  assert.deepEqual(f.statuses().map(status => status.state), ['error', 'success'])
  assert.equal(f.judges(), 3)
})

test('keeps only sanitized advisory report evidence across publication recovery', t => {
  const f = fixture(t)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  const rawPath = path + '.raw'
  const violations = [
    { file: 'src/sample.js', line: 1, message: 'private advisory message' },
    { file: 'src/missing.js', line: 1 },
    { file: './src/sample.js', line: 1 },
    { file: 'src/sample.js', line: '1' },
    {},
  ]
  const first = f.audit({ failed: [advisoryRules[0]], violations, lostPostResponse: true }, '1')
  assert.equal(first.status, 1)
  assert.equal(existsSync(rawPath), false)
  const pending = readFileSync(path, 'utf8')
  const evidence = {
    state: 'success',
    totals: 'T1 A0 F1 O0 N0 I0',
    failed: [advisoryRules[0]],
    locations: { [advisoryRules[0]]: [{ file: 'src/sample.js', line: 1 }] },
  }
  assert.equal(JSON.parse(pending).posted, false)
  assert.deepEqual(JSON.parse(pending).result, evidence)
  const retry = f.audit({}, '1')
  assert.equal(retry.status, 0, retry.stderr)
  assert.equal(existsSync(rawPath), false)
  const posted = readFileSync(path, 'utf8')
  assert.equal(JSON.parse(posted).posted, true)
  assert.deepEqual(JSON.parse(posted).result, evidence)
  assert.equal(f.judges(), 1)
  assert.equal(f.statuses().length, 1)
  for (const output of [pending, posted, JSON.stringify(f.events()), JSON.stringify(f.statuses()),
    first.stdout, first.stderr, retry.stdout, retry.stderr]) {
    assert.doesNotMatch(output, /private advisory|missing\.js/)
  }
})

for (const [posted, field] of [[false, 'message'], [false, 'raw'], [true, 'raw']]) {
  test(`reevaluates a ${posted ? 'published' : 'pending'} receipt with private advisory report field ${field}`, t => {
    const f = fixture(t)
    const path = join(f.state, `1-${f.base}-${f.head}.json`)
    const failed = [advisoryRules[0]]
    assert.equal(f.audit({ failed, lostPostResponse: !posted }, '1').status, posted ? 0 : 1)
    const receipt = JSON.parse(readFileSync(path))
    assert.equal(receipt.posted, posted)
    receipt.result[field] = 'private receipt payload'
    writeFileSync(path, JSON.stringify(receipt))

    const retry = f.audit({ failed }, '1')
    assert.equal(retry.status, 0, retry.stderr)
    assert.equal(f.judges(), 2)
    assert.equal(f.statuses().length, 1)
    const recovered = JSON.parse(readFileSync(path))
    assert.equal(recovered.posted, true)
    assert.deepEqual(recovered.result, { state: 'success', totals: 'T1 A0 F1 O0 N0 I0', failed })
    assert.doesNotMatch(retry.stdout + retry.stderr + JSON.stringify(f.events()), /private receipt payload/)
  })
}

for (const corruption of ['foreign pending', 'foreign posted', 'legacy with private report']) {
  test(`reevaluates a recibo privado with ${corruption}`, t => {
    const f = fixture(t)
    const path = join(f.state, `1-${f.base}-${f.head}.json`)
    const lostPostResponse = corruption === 'foreign pending'
    assert.equal(f.audit({ lostPostResponse }, '1').status, lostPostResponse ? 1 : 0)
    const receipt = JSON.parse(readFileSync(path))
    if (corruption.startsWith('foreign')) receipt.repository = 'other/project'
    else {
      delete receipt.repository
      receipt.raw = 'private receipt payload'
    }
    writeFileSync(path, JSON.stringify(receipt))

    const retry = f.audit({}, '1')
    assert.equal(retry.status, 0, retry.stderr)
    assert.equal(f.judges(), 2)
    assert.equal(f.statuses().length, 1)
    const recovered = JSON.parse(readFileSync(path))
    assert.equal(recovered.repository, 'fyso-dev/crew-framework')
    assert.equal(recovered.posted, true)
    assert.equal(Object.hasOwn(recovered, 'raw'), false)
  })
}
