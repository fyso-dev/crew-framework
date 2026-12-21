import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {daguSpec, newDaguRun, validDaguIdentity} from './dagu.mjs'

test('Dagu names fit the native limit and remain bound to one UUID', () => {
  const first = newDaguRun()
  assert.ok(first.name.length < 40)
  assert.ok(validDaguIdentity(first))
  assert.equal(validDaguIdentity({...first,runId:newDaguRun().runId}),false)
  assert.equal(validDaguIdentity({...first,name:'crew-flow-'+first.runId}),false)
})

// Validate the actual name override and run ID as well as the spec. Validation
// of the YAML alone uses the filename and misses invalid inline run names.
test('the native Dagu queue accepts the generated name, run ID and rewind graph offline', {
  skip:process.env.CREW_TEST_DAGU !== '1' && 'Set CREW_TEST_DAGU=1 to exercise the Dagu binary',
}, async t => {
  const home = await mkdtemp(join(tmpdir(),'crew-dagu-spec-'))
  t.after(() => rm(home,{recursive:true,force:true}))
  const dagu = (...args) => execFileSync('dagu',args,{
    cwd:home, encoding:'utf8', stdio:'pipe', timeout:15000,
    env:{PATH:process.env.PATH,HOME:home,DAGU_HOME:home,DAGU_CHECK_UPDATES:'false'},
  })
  const {name,runId} = newDaguRun()
  const spec = daguSpec({steps:[
    {status:'work'}, {status:'review',onRejected:'work'}, {status:'check',onRejected:'work'},
  ]})
  const path = join(home,'flow.yaml')
  await writeFile(path,spec,{mode:0o600})
  dagu('validate',path)
  dagu('dry',path)
  dagu('enqueue','--name',name,'--run-id',runId,path)
  assert.match(dagu('history',name),/queued/i)
})
