import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fixture } from './evolution-queue.mjs'

export const roles = {
  cleanup:{capabilities:['normalize'],read:['raw.txt','other.txt'],write:['clean.txt','other-clean.txt']},
  backup:{capabilities:['normalize'],read:['raw.txt','other.txt'],write:['clean.txt','other-clean.txt']},
  counter:{capabilities:['count'],read:['clean.txt','other-clean.txt'],write:['total.txt','other-total.txt']},
}

export const request = {
  objective:'Prepare an exact lowercase sample and its character count.',
  constraints:{maxTurns:10},
  criteria:[
    {id:'total',requirement:'Return the character count of the normalized line.',check:'count',inputs:['clean.txt'],output:'total.txt'},
    {id:'line',requirement:'Trim and lowercase the source as one line.',check:'normalize',inputs:['raw.txt'],output:'clean.txt'},
  ],
}

export function planned(t,cli) {
  const fx = fixture(t,cli)
  const actions = [...fx.actions,'plan','revise','substitute']
  const setup = extra => fx.policy({checks:['normalize','count'],agents:{operator:actions},roles,...extra})
  const save = (value=request,name='batch') => writeFileSync(join(fx.history,name+'.request.json'), JSON.stringify(value))
  const plan = (name='batch',...args) => fx.run('plan','--state-root','../state',name,...args)
  const put = (name,value) => writeFileSync(join(fx.work,name),value)
  const get = name => readFileSync(join(fx.work,name),'utf8')
  put('raw.txt','  MIXED CASE   ')
  put('other.txt','  SÉRIE B   ')
  put('unrelated.txt','leave alone')
  writeFileSync(join(fx.state,'.crew','skills','count.test.mjs'),String.raw`import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
const read = key => readFileSync(JSON.parse(process.env[key])[0],'utf8')
test('correct-count', () => {
  assert.equal(read('CREW_TASK_FILES'),String(read('CREW_TASK_INPUTS').trim().length)+'\n')
})
`)
  setup()
  save()
  return {...fx,actions,setup,save,plan,get,put}
}
