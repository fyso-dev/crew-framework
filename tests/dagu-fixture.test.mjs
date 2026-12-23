import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {mockDagu} from './fixtures/dagu.mjs'

test('a test with two Dagu simulators leaves the original fetch in place',async t => {
  const original = globalThis.fetch
  await t.test('two projects',async inner => {
    for (let project = 0; project < 2; project++) {
      const state = await mkdtemp(join(tmpdir(),'crew-dagu-fixture-'))
      inner.after(() => rm(state,{recursive:true,force:true}))
      await mockDagu(inner,state)
    }
    assert.notEqual(globalThis.fetch,original)
  })
  assert.equal(globalThis.fetch,original)
})
