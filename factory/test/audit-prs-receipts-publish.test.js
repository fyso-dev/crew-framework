import { readFileSync, writeFileSync, join, assert, test, fixture } from '../test-support/audit-prs.js'

const advisoryRules = [
  'docs_match_implementation', 'architecture_covers_main_components', 'vision_status_is_current',
  'user_facing_changes_are_documented', 'plans_match_the_change',
]

test('publishes all five advisory findings and recovers a lost response without judging again', t => {
  const f = fixture(t)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  assert.equal(f.audit({ failed: advisoryRules, lostPostResponse: true,
    violations: [{ file: 'src/sample.js', line: 1 }] }, '1').status, 1)
  const pending = JSON.parse(readFileSync(path))
  assert.equal(pending.posted, false)
  assert.match(pending.policy, /^[a-f0-9]{64}$/)
  assert.deepEqual(pending.result.failed, advisoryRules)
  assert.equal(pending.result.totals, 'T5 A0 F5 O0 N0 I0')
  assert.deepEqual(pending.result.locations.docs_match_implementation, [{ file: 'src/sample.js', line: 1 }])
  const [posted] = f.statuses()
  assert.equal(posted.state, 'success')
  assert.equal(posted.context, `Crew llmlint #1 · ${f.base}`)
  assert.match(posted.description, /5 avisos/)
  const retry = f.audit({}, '1')
  assert.equal(retry.status, 0, retry.stderr)
  assert.match(retry.stdout, /5 avisos.*ya registrada/)
  assert.equal(f.audit({}, '1').status, 0)
  assert.equal(f.judges(), 1)
  assert.equal(f.statuses().length, 1)
})

test('shows blocking IDs first even when advisory IDs come first in the report', t => {
  const f = fixture(t)
  const safety = 'task_work_is_isolated'
  const unknown = 'docs_match_implementation_extra'
  const run = f.audit({ failed: [...advisoryRules, safety, unknown] }, '1')
  assert.equal(run.status, 1)
  const [posted] = f.statuses()
  assert.equal(posted.state, 'failure')
  for (const output of [run.stdout, posted.description]) {
    assert.match(output, /5 avisos.*task_work_is_isolated,docs_match_implementation_extra/)
  }
  assert(posted.description.length <= 140)
})

for (const [label, posted, locations] of [
  ['pending with an absolute path', false, { docs_match_implementation: [{ file: '/src/sample.js', line: 1 }] }],
  ['published with line zero', true, { docs_match_implementation: [{ file: 'src/sample.js', line: 0 }] }],
  ['published with an unknown rule', true, { other_rule: [{ file: 'src/sample.js', line: 1 }] }],
  ['published with too many locations', true, {
    docs_match_implementation: Array.from({ length: 21 }, () => ({ file: 'src/sample.js', line: 1 })),
  }],
]) {
  test(`reevaluates an invalid receipt ${label}`, t => {
    const f = fixture(t)
    const path = join(f.state, `1-${f.base}-${f.head}.json`)
    assert.equal(f.audit({ failed: [advisoryRules[0]], postError: !posted }, '1').status, posted ? 0 : 1)
    const receipt = JSON.parse(readFileSync(path))
    assert.equal(receipt.posted, posted)
    receipt.result.locations = locations
    writeFileSync(path, JSON.stringify(receipt))

    const retry = f.audit({ mode: 'failure' }, '1')
    assert.equal(retry.status, 1, retry.stderr)
    assert.equal(f.judges(), 2)
    assert.equal(f.statuses().at(-1).state, 'failure')
    assert.equal(JSON.parse(readFileSync(path)).result.locations, undefined)
  })
}

test('reevaluates a published receipt with a mismatched context', t => {
  const f = fixture(t)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  assert.equal(f.audit({ failed: [advisoryRules[0]] }, '1').status, 0)
  const receipt = JSON.parse(readFileSync(path))
  receipt.context = `Crew llmlint #2 · ${f.base}`
  writeFileSync(path, JSON.stringify(receipt))

  const retry = f.audit({ mode: 'failure' }, '1')
  assert.equal(retry.status, 1, retry.stderr)
  assert.equal(f.judges(), 2)
  assert.deepEqual(f.statuses().map(status => status.state), ['success', 'failure'])
})

test('receipt contract replaces a published success backed by a pending receipt from a different policy', async t => {
  const f = fixture(t)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  assert.equal(f.audit({ failed: advisoryRules, lostPostResponse: true }, '1').status, 1)
  const receipt = JSON.parse(readFileSync(path))
  assert.equal(receipt.posted, false)
  const published = f.statuses()
  assert.deepEqual(published.map(status => status.state), ['success'])

  const policy = join(f.root, 'llmlint.yml')
  writeFileSync(policy, readFileSync(policy, 'utf8') + '\n# Another approved policy\n')
  f.git('add', 'llmlint.yml')
  f.git('commit', '-m', 'approve changed policy')
  f.configure({})
  const retry = await f.launch(['1']).done
  assert.equal(retry.status, 1, retry.stderr)
  assert.match(retry.stderr, /política de la base difiere/)
  assert.match(retry.stdout, /error reintentable/)
  assert.deepEqual(f.statuses().map(status => status.state), ['success', 'error'])
  assert.deepEqual(JSON.parse(readFileSync(path)), receipt)
})

test('receipt contract preserves a pending local verdict that cannot fit as posted', t => {
  const f = fixture(t)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  assert.equal(f.audit({ postError: true }, '1').status, 1)
  const receipt = JSON.parse(readFileSync(path))
  assert.equal(receipt.posted, false)
  const failed = Array.from({ length: 3160 }, (_, index) => `blocking_${index}`.padEnd(80, '_'))
  receipt.result = { state: 'failure', totals: 'T3160 A0 F3160 O0 N0 I0', failed }
  const limit = 256 * 1024
  let excess = Buffer.byteLength(JSON.stringify(receipt)) - limit
  for (let index = 0; excess > 0; index++) {
    const trim = Math.min(excess, 60)
    failed[index] = failed[index].slice(0, -trim)
    excess -= trim
  }
  const pending = JSON.stringify(receipt)
  assert.equal(Buffer.byteLength(pending), limit)
  assert.ok(Buffer.byteLength(JSON.stringify({
    ...receipt, posted: true, context: `Crew llmlint #1 · ${f.base}`,
  })) > limit)
  writeFileSync(path, pending)

  const retry = f.audit({}, '1')
  assert.equal(retry.status, 1)
  assert.match(retry.stderr, /Se puede reintentar/)
  assert.match(retry.stdout, /se conservó el veredicto local/)
  assert.deepEqual(f.statuses(), [])
  assert.equal(readFileSync(path, 'utf8'), pending)
})
