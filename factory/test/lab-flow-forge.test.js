import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ticket } from '../evals/lab/inventory/case.mjs'
import { acceptanceResult, flowOperations } from '../evals/lab/forge/flow-forge.mjs'

const keys = Object.keys(ticket('T05').acceptance)
const first = ['products', 'regression-suite']
const row = (passing, index = 1) => ({ index, total: 2, visible: true, checksPassed: 2,
  checks: Object.fromEntries(keys.map(key => [key, passing.includes(key)])) })

test('each task must add a functional capability and keep the existing ones, the last one must pass every control', () => {
  assert.deepEqual(acceptanceResult(row(first), []), { passed: first, gained: ['products'] })
  assert.equal(acceptanceResult(row(['regression-suite', 'documentation']), []).reason, 'no-contribution')
  assert.equal(acceptanceResult(row(first, 2), first).reason, 'no-contribution')
  assert.equal(acceptanceResult(row(keys.filter(key => key !== 'products'), 2), first).reason, 'regression')
  assert.equal(acceptanceResult(row(keys.slice(0, -1), 2), first).reason, 'incomplete-final')
  assert.equal(acceptanceResult(row(keys, 2), first).gained.length, 13)
})

test('an incomplete control set or failed public regression suite cannot approve a PR', () => {
  for (const change of [{ visible: false }, { checksPassed: 0 }, { checks: {} },
    { checks: { ...row(keys).checks, extra: true } }, { checks: { ...row(keys).checks, products: 1 } },
    { checks: { ...row(keys).checks, 'regression-suite': false } }]) {
    assert.equal(acceptanceResult({ ...row(keys, 2), ...change }, first).reason, 'checks-failed')
  }
})

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'crew-test-flow-forge-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const ids = [randomUUID(), randomUUID()]
  const seed = 'a'.repeat(40)
  const events = []
  const refs = { commit: seed }
  const state = { valid: true, permitted: true }
  const forge = {
    async task({ index, head, base }) {
      events.push('branch-' + index)
      return {
        async open() { events.push('open-' + index); return { number: index, url: 'http://127.0.0.1:1/crew-lab/delivery/pulls/' + index } },
        async inspect() { return { head, base, state: 'open', merged: false, baseRef: 'main', headRef: 'delivery-' + index } },
        async status(sha, value) { assert.equal(sha, head); events.push(value + '-' + index) },
        async merge(number, sha) {
          assert.equal(number, index)
          assert.equal(sha, head)
          events.push('merge-' + index)
          Object.assign(refs, { commit: head, parents: [base], tree: String(index + 3).repeat(40) })
          return { head, mergeCommit: head, merged: true }
        },
        async proof() { return { ...refs } },
      }
    },
  }
  const ops = flowOperations({ root, project: join(root, 'proyecto'), forge, seed, minTasks: 2, crew: {
    async commitFactoryFlow({ stage, task }) { assert.equal(stage, true); events.push('commit-' + task) },
  } }, {
    authorize: async () => state.permitted,
    verifyCommit: (_, { seedTree }) => { if (refs.commit === seed && !refs.tree) refs.tree = seedTree },
    pendingIntegration: async (_, { index, base, stage }) => {
      const passing = index === 1 ? first : keys
      const snapshot = row(state.valid ? passing : [], index)
      return { ...snapshot, chainId: 'f'.repeat(64), base, head: String(index).repeat(40),
        task: 't' + index, runId: ids[index - 1], tree: String(index + 3).repeat(40),
        ...(stage === 'pr' ? { checks: null, visible: null } : {}) }
    },
  })
  const call = (stage, index = 1) => ops.dispatch({ stage, task: 't' + index, runId: ids[index - 1] })
  return { call, events, state, refs, finish: ops.finish, record: () => JSON.parse(readFileSync(join(root, 'pull-request.json'))) }
}

test('a rejected PR cannot be retried into a merge or lose its rejection during the final audit', async t => {
  const { call, state, events, finish, record } = fixture(t)
  assert.equal((await call('pr')).accepted, true)
  state.valid = false
  assert.equal((await call('acceptance')).accepted, false)
  state.valid = true
  assert.equal((await call('acceptance')).accepted, false)
  assert.equal((await call('integrate')).accepted, false)
  assert.equal((await finish({})).state, 'rejected')
  assert.equal(record().reason, 'checks-failed')
  assert.ok(!events.includes('merge-1'))
})

test('only the flow merge stage integrates a validated task, then its exact commit becomes the next PR base', async t => {
  const { call, events, record } = fixture(t)
  for (const index of [1, 2]) {
    assert.equal((await call('pr', index)).accepted, true)
    assert.equal((await call('acceptance', index)).accepted, true)
    assert.equal(record().tasks.at(-1).state, 'validated')
    assert.ok(!events.includes('merge-' + index))
    assert.equal((await call('integrate', index)).accepted, true)
    assert.equal(record().tasks.at(-1).state, 'merged')
  }
  const [a, b] = record().tasks
  assert.equal(b.base, a.proof.commit)
  assert.deepEqual(events, [1, 2].flatMap(i => ['commit-t', 'branch-', 'open-', 'pending-', 'success-', 'merge-'].map(name => name + i)))
})

test('no merge follows missing validation, regressed evidence, changed main or revoked authorization', async t => {
  for (const fault of ['skip', 'changed', 'main', 'revoked', 'failure']) {
    const { call, events, state, refs } = fixture(t)
    assert.equal((await call('pr')).accepted, true)
    if (fault === 'failure') state.valid = false
    if (fault !== 'skip') assert.equal((await call('acceptance')).accepted, fault !== 'failure')
    if (fault === 'changed') state.valid = false
    if (fault === 'main') refs.commit = 'b'.repeat(40)
    if (fault === 'revoked') state.permitted = false
    assert.equal((await call('integrate')).accepted, false)
    assert.ok(!events.includes('merge-1'))
  }
})
