import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { policy, summarize, metricsSummary } from './context.mjs'

test('preserves small results, review context and exact test totals', () => {
  assert.equal(summarize(Buffer.from('small'),'tests','standard',0),null)
  assert.equal(policy('alex','diff',[]),'full')
  const text = 'success\n'.repeat(1000) + '# tests 1000\n# pass 1000\n# fail 0'
  const summary = summarize(Buffer.from(text),'tests','standard',0)
  assert.match(summary.text,/# tests 1000/)
  assert.match(summary.text,/# pass 1000/)
  assert.match(summary.text,/# fail 0/)
})

test('repeated retrieval changes the budget only for equivalent roles and operations', () => {
  const history = [1,2,3].flatMap(id => [
    {kind:'run',id,agent:'dev',operation:'log',raw:1000,sent:100,filter:'rtk-log'},
    {kind:'read',id,sent:50}
  ])
  assert.equal(policy('dev','log',history),'expanded')
  assert.equal(policy('dev','search',history),'standard')
  assert.equal(policy('workflow','log',history),'brief')
  assert.deepEqual(metricsSummary(history),{runs:3,raw:3000,sent:300,recovered:150,reads:3,rtk:3})
})

test('failed command runs once, preserves exit, isolates ticket and recovers exact bytes', t => {
  const root = mkdtempSync(join(tmpdir(),'crew-context-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const bin = join(root,'.crew/toolchain/node_modules/.bin')
  mkdirSync(bin,{recursive:true})
  writeFileSync(join(bin,'crew'),'#!/bin/sh\nshift 6\nexec "$@"\n',{mode:0o700})
  const script = fileURLToPath(new URL('./context.mjs',import.meta.url))
  const call = (...args) => spawnSync(process.execPath,[script,root,...args],{cwd:root,encoding:'utf8'})
  const result = call('ETP-1','context','tests',process.execPath,'-e',
    "require('fs').appendFileSync('calls','1');console.log('start');console.error('ERROR sentinel');console.log('x'.repeat(15000));process.exitCode=17")
  assert.equal(result.status,17)
  assert.match(result.stdout,/ERROR sentinel/)
  const id = result.stdout.match(/show ([0-9a-f]{24})/)[1]
  assert.equal(call('ETP-1','show',id,'1','2').stdout,'start\nERROR sentinel\n')
  assert.equal(call('ETP-1','show',id).stdout,'start\nERROR sentinel\n'+'x'.repeat(15000)+'\n')
  assert.notEqual(call('ETP-2','show',id).status,0)
  assert.notEqual(call('ETP-1','show','../'+id).status,0)
  assert.equal(readFileSync(join(root,'calls'),'utf8'),'1')
})
