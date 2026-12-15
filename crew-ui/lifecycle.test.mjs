import test from 'node:test'
import assert from 'node:assert/strict'
import { classify, capabilityScore } from './lifecycle.mjs'

const now = Date.parse('2026-12-14T17:00:00Z')
function sample(name, sessions = 0) {
  return {name, sessions, starts:0, last:sessions ? new Date(now).toISOString() : null,
    terms:new Set(['review','project','business','rules','coverage'])}
}

test('dormant roles wake on use and recurring roles age back to specialist', () => {
  assert.equal(classify([sample('custom')],now)[0].status,'dormant')
  assert.equal(classify([sample('custom',1)],now)[0].status,'specialist')
  assert.equal(classify([sample('custom',5)],now)[0].status,'active')
  assert.equal(classify([sample('custom',5)],now+91*86400000)[0].status,'specialist')
})

test('similarity flags candidates without absorbing mandatory review or QA', () => {
  const [first,second,alex,qa] = classify(['one','two','alex','qa'].map(name=>sample(name)),now)
  assert.equal(first.overlap,'two')
  assert.equal(second.status,'review')
  for (const role of [alex,qa]) {
    assert.equal(role.status,'specialist')
    assert.equal(role.protected,true)
  }
})

test('a referral to a specialist does not claim its capability', () => {
  assert.equal(capabilityScore('tester-functional','Runs Vitest. JUnit belongs to tester-go.', 'JUnit'),0)
  assert.ok(capabilityScore('tester-go','Runs JUnit tests.', 'JUnit') > 0)
})
