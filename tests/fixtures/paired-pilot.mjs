// Run from the source checkout. The default uses only a controlled provider.
// --live explicitly opts in to at most 15 ephemeral Codex launches. No login,
// permission changes, production queues or fallback to a simulated provider.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomInt, randomUUID } from 'node:crypto'
import { cpSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'
import { hash } from '../../tools/queue-check.mjs'
import { sourceCli } from './evolution-queue.mjs'
import { planned, worker } from './queue-plan.mjs'

const flags = process.argv.slice(2)
const live = flags.includes('--live')
const observe = flags.includes('--observe')
if (flags.length !== Number(live)+Number(observe)) throw Error('Expected [--live] [--observe]')
const model = live ? process.env.CREW_MODEL : 'fixture'
if (live && (!model || /^(fixture|unknown)$/i.test(model))) throw Error('Set CREW_MODEL explicitly for a live comparison')
if (live && spawnSync('codex',['login','status'],{stdio:'ignore',timeout:15000}).status !== 0) {
  throw Error('No active Codex session. No trial started.')
}
const experiment = randomUUID()
const fx = planned()
const agent = live ? process.env.CREW_AGENT ?? 'operator' : 'operator'
const env = {...process.env,CREW_SESSION:process.env.CREW_SESSION ?? experiment,CREW_AGENT:agent,CREW_MODEL:model}
if (!live) {
  env.PATH = [join(fx.root,'bin'),process.env.PATH].join(delimiter)
  // The controlled trial must not depend on the role or guards of the calling session.
  delete env.CREW_EVOLVING
  delete env.CREW_REQUIRE_CWD_WITHIN
}

// Only this controlled input and a draft reach the worker. The validation
// references are fixed before training and stay outside the work directory.
const seed = ['  STONE Bay  ','stone.bay\n']
const holdouts = [['  EAST marina  ','east.marina\n'],['  LAGO   Sur   Azul ','lago.sur.azul\n']]
const request = {objective:'Create a local slug using the project convention.',constraints:{maxTurns:3},
  criteria:[{id:'slug',inputs:['raw.txt'],output:'clean.txt',check:'normalize',
    requirement:'One lowercase line with a final newline. Join words with a single separator. The local test resolves which of dot, underscore or hyphen is required. A passing separator is valid.'}]}
const check = [
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import {readFileSync} from 'node:fs'",
  "const read = key => readFileSync(JSON.parse(process.env[key])[0],'utf8')",
  "test('join-with-dots', () => {",
  "  const words = read('CREW_TASK_INPUTS').trim().toLowerCase().split(/\\s+/)",
  "  assert.equal(read('CREW_TASK_FILES'),words.join('.')+'\\n')",
  "})",
].join('\n')

function command(state,...args) {
  const res = spawnSync(process.execPath,[sourceCli,args[0],'--state-root',state,...args.slice(1)],{
    cwd:fx.work,env,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:live ? 360000 : 60000,
  })
  if (res.error || ![0,2].includes(res.status)) throw Error('CLI failed during '+args[0])
  return res
}

// Optional external observer. The treatment, number of retries and results
// stay private until all observations are made. Only timing fields cross
// this boundary. The observer cannot supply grades, plans or commands.
const input = observe ? createInterface({input:process.stdin,terminal:false}) : null
const lines = input?.[Symbol.asyncIterator]()
const results = []
function emit(row) {
  if (observe) results.push(row)
  else console.log(JSON.stringify(row))
}
async function measure(report,trial) {
  if (!observe) return live ? null : {coverage:'complete',interventions:[]}
  console.error(JSON.stringify({trial,phase:'end',through:report.through}))
  const {value} = await lines.next()
  if (!value) return null
  const reply = JSON.parse(value)
  if (reply?.through !== report.through) return null
  return {coverage:reply.coverage,interventions:reply.interventions}
}

async function run(stage,index,mode,[raw,expected]) {
  const name = stage === 'training' ? 'batch' : 'evaluation'
  fx.put('raw.txt',raw)
  fx.put('clean.txt','unfinished draft\n')
  fx.save(request,name)
  fx.setup({agents:{[agent]:['plan','start','review','complete','block','retry']},
    roles:{author:{capabilities:['normalize'],read:['raw.txt'],write:['clean.txt']}},
    references:{batch:{'clean.txt':hash(seed[1])},[name]:{'clean.txt':hash(expected)}},
    timeoutMs:live ? 90000 : 15000,reuse:{mode}})
  // Fork only the original training state, keeping the same workspace, role,
  // policy and model. No trial may donate a lesson to another trial.
  const state = name === 'batch' ? fx.state : join(fx.root,randomUUID())
  if (state !== fx.state) cpSync(fx.state,state,{recursive:true})
  const trial = randomUUID()
  if (observe) console.error(JSON.stringify({trial,phase:'start',task:'slug'}))
  const start = performance.now()
  const result = command(state,'evolve','--queue',name,'--supervise','3')
  const elapsedMs = Math.round(performance.now()-start)
  const report = JSON.parse(command(state,'plan',name,'report').stdout)
  const step = report.criteria?.[0]
  if (!step) throw Error('Missing plan report at '+stage)
  const correct = result.status === 0 && step.reference === 'matched' && fx.get('clean.txt') === expected
  const directory = join(state,'.crew','history')
  const measurement = await measure(report,trial)
  if (measurement) writeFileSync(join(directory,name+'.measurements.json'),JSON.stringify({
    plan:report.plan.id,through:report.through,...measurement,
  }))
  const pilot = JSON.parse(command(state,'plan',name,'pilot').stdout)
  const row = {experiment,trial,through:report.through,provider:live ? 'codex' : 'fixture',model,stage,index,mode,
    task:step.id,status:report.status,reason:step.reason ?? null,correct,turns:report.turns,retries:report.retries,
    pilotStatus:pilot.status,pilotReason:pilot.reason,interventions:pilot.interventions,
    measurementSource:observe ? 'observer' : live ? 'unobserved' : 'scripted',
    preflights:report.preflights,reviews:report.reviews,checks:report.checks,elapsedMs,
    tokens:live ? report.tokens : null,actualCostUSD:pilot.actualCostUSD,
    interventionStatus:pilot.interventionStatus,humanSecondsPerStart:pilot.humanSecondsPerStart}
  emit(row)
  if (!correct || pilot.correct !== 1) throw Error('Stop on an unverified delivery at '+stage)
  assert.equal(step.worker,'author')
  assert.equal(step.approval.decision,'approve')
  if (!observe) assert.equal(pilot.humanSecondsPerStart,live ? null : 0)
  assert.equal(report.preflights,Number(mode === 'diagnostic'))
  return {row,step}
}

try {
  if (!live) worker(fx,'paired')
  writeFileSync(fx.checkPath,check)
  const first = await run('training',0,'off',seed)
  const source = fx.outcomes().find(o => o.id === first.step.approval.event && o.lesson)
  if (!source) {
    emit({experiment,provider:live ? 'codex' : 'fixture',model,status:'unexposed',reason:'no-verified-training-correction'})
    process.exitCode = 2
  } else {
    const offset = randomInt(2)
    for (const [index,sample] of holdouts.entries()) {
      const order = (index+offset)%2 ? ['off','diagnostic'] : ['diagnostic','off']
      for (const mode of order) {
        const {row,step} = await run('evaluation',index,mode,sample)
        assert.equal(step.lesson,mode === 'off' ? null : source.id)
        if (!live) assert.equal(row.retries,Number(mode === 'off'))
      }
    }
  }
} finally {
  input?.close()
  fx.cleanup()
  for (const row of results) console.log(JSON.stringify(row))
}
