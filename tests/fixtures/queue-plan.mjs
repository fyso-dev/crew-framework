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

export function worker(fx,mode='ok',pauseAt=null) {
  const stub = '#!' + process.execPath + '\n' + 'const mode = ' + JSON.stringify(mode) +
    '\nconst pauseAt = ' + JSON.stringify(pauseAt) + '\n' + String.raw`const fs = require('node:fs')
const path = require('node:path')
const root = path.dirname(__dirname)
const file = path.join(root,'calls')
const prompt = fs.readFileSync(0,'utf8')
const {task,attempt,proof,diagnosis,worker} = JSON.parse(prompt.split('Queue data: ').at(-1))
const actor = process.env.CREW_AGENT
const review = !!proof
const sandbox = process.argv[process.argv.indexOf('--sandbox') + 1]
if (sandbox !== (review ? 'read-only' : 'workspace-write') ||
    !process.argv.includes('--ephemeral') || !process.argv.includes('--ignore-user-config') ||
    !process.argv.includes('--skip-git-repo-check') || process.env.FIXTURE_LOG || process.env.UNRELATED_INPUT ||
    process.env.CREW_SESSION === undefined || process.env.CREW_MODEL !== 'fixture' ||
    actor !== (review ? 'reviewer' : worker) || fs.existsSync('unrelated.txt') ||
    fs.existsSync('.crew') || process.cwd() === path.join(root,'work')) process.exit(9)
const log = {id:task.id,actor,attempt,proof,diagnosis,files:fs.readdirSync('.').sort(),runner:Number(process.env.CREW_LOCK_OWNER)}
fs.appendFileSync(file,JSON.stringify(log)+'\n')
const finish = value => {
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(value)}}))
  console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:20,cached_input_tokens:11,output_tokens:4,reasoning_output_tokens:2}}))
}
const raw = fs.readFileSync(task.inputs[0],'utf8')
const dest = task.files[0]
const expected = mode === 'paired' ? raw.trim().toLowerCase().split(/\s+/).join('.')+'\n' :
  mode === 'tool-review' ? 'FAIL 9\n' : (task.context === 'normalize' ? raw.trim().toLowerCase() : String(raw.trim().length)) + '\n'
if (review) {
  const actual = fs.readFileSync(dest,'utf8')
  if (mode === 'review-edit') fs.appendFileSync(dest,'modified')
  if (mode === 'hold-review' || task.id === pauseAt) {
    fs.writeFileSync(path.join(root,'review-started'),'')
    const timer = setInterval(() => {
      if (!fs.existsSync(path.join(root,'release'))) return
      clearInterval(timer)
      if (mode === 'hold-review') process.exit(0)
      finish({attempt,proof,decision:actual === expected ? 'approve' : 'changes'})
    },20)
  } else if (mode === 'blocked-review') finish({attempt,proof,decision:'blocked',reason:'manual-required'})
  else if (mode === 'stale-review') finish({attempt,proof:'old',decision:'approve'})
  else if (actual === expected || (mode === 'format-only' && actual.endsWith('\n'))) finish({attempt,proof,decision:'approve'})
  else finish({attempt,proof,decision:'changes',reason:'content'})
} else if (mode === 'timeout' && !diagnosis) {
  setInterval(() => {},1000)
} else if (mode === 'block' && task.id === 'line') {
  finish({attempt,status:'blocked',reason:'permission-required',retryable:true})
} else {
  // In the equal-skill arm the decision ignores the author's identity.
  // The specialist arm changes only the ability to work without a hint.
  const needsHint = (mode === 'equal' || (mode === 'comparison' && actor === 'backup')) &&
    task.context === 'normalize' && diagnosis?.code !== 'newline-required'
  const fail = mode === 'fail' || needsHint || (mode === 'repair' && task.context === 'normalize' && !diagnosis)
  const wrongCase = mode === 'format-only' || (mode === 'review-changes' && !diagnosis)
  const value = wrongCase && task.context === 'normalize' ? raw.trim()+'\n' :
    mode === 'paired' && diagnosis?.code !== 'join-with-dots' ? expected.replaceAll('.','-') :
    fail ? expected.trimEnd() : expected
  if (mode !== 'empty') fs.writeFileSync(dest,value)
  if (mode === 'input-edit') fs.writeFileSync(task.inputs[0],'changed')
  if (mode === 'extra') fs.writeFileSync('unexpected.txt','unrequested')
  if (mode === 'alias') { fs.unlinkSync(dest); fs.symlinkSync(task.inputs[0],dest) }
  if (mode === 'error') console.log(JSON.stringify({type:'turn.failed'}))
  finish({attempt:mode === 'stale' ? 'other' : attempt,status:'ready'})
}
`
  writeFileSync(join(fx.root,'bin','codex'),stub,{mode:0o700})
}
