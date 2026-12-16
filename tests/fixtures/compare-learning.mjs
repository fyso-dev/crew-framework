// Run from the source checkout. An optional absolute crew binary exercises
// an installed package. Every cell starts from its own isolated project.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { hash } from '../../tools/queue-check.mjs'
import { planned, request, worker } from './queue-plan.mjs'

const cli = process.argv[2]
if (cli && !isAbsolute(cli)) throw Error('Expected the absolute path to the installed crew CLI')
const experiment = randomUUID()
const samples = [
  ['  NORTH  8   ','north  8\n','8\n'],
  ['  ÁRBOL   ','árbol\n','5\n'],
  ['  Doc E  ','doc e\n','5\n'],
]
const variants = ['off','worker','diagnostic','both','draft-only']
const next = {...request,criteria:[
  {...request.criteria[1],inputs:['other.txt'],output:'other-clean.txt'},
  {...request.criteria[0],inputs:['other-clean.txt'],output:'other-total.txt'},
]}
const check = [
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import {existsSync,readFileSync} from 'node:fs'",
  "const file = JSON.parse(process.env.CREW_TASK_FILES)[0]",
  "test('missing-output', () => assert.ok(existsSync(file)))",
  "test('newline-required', () => {",
  "  if (existsSync(file)) assert.ok(readFileSync(file,'utf8').endsWith('\\n'))",
  "})",
].join('\n')

function run(fx,name,files) {
  const start = performance.now()
  const result = fx.invoke(name)
  const elapsedMs = Math.round(performance.now()-start)
  assert.equal(result.status,0,result.stdout+result.stderr)
  for (const [path,content] of Object.entries(files)) assert.equal(fx.get(path),content)
  const rows = fx.audit(name)
  const plan = rows[0].id
  // Only the harness interacts with this fixture. Do not reuse these
  // observations or the synthetic provider's token counters in a live pilot.
  writeFileSync(join(fx.history,name+'.measurements.json'),
    JSON.stringify({plan,through:rows.at(-1).id,coverage:'complete',interventions:[]}))
  const evaluation = fx.plan(name,'pilot')
  assert.equal(evaluation.status,0,evaluation.stdout+evaluation.stderr)
  const pilot = JSON.parse(evaluation.stdout)
  assert.equal(pilot.correct,2)
  assert.equal(pilot.autonomy.strict,2)
  assert.equal(pilot.handoffs.automatic,1)
  assert.equal(pilot.reviews,2)
  assert.equal(pilot.corrections.verified,pilot.retries)
  const first = rows.find(e => e.to === 'working')
  return {...pilot,tokens:null,actualCostUSD:null,elapsedMs,actor:first.worker,
    diagnosis:first.diagnosis?.code ?? null,learning:first.learning}
}

function compare(profile,sample,[input,line,count]) {
  const equal = profile === 'equal'
  for (const draft of [false,true]) {
    for (let i = 0; i < variants.length; i++) {
      const variant = variants[(i+sample+Number(draft))%variants.length]
      const fx = planned(undefined,cli)
      try {
        const seed = {'clean.txt':'mixed case\n','total.txt':'10\n'}
        const holdout = {'other-clean.txt':line,'other-total.txt':count}
        const pin = files => Object.fromEntries(Object.entries(files).map(([key,value]) => [key,hash(value)]))
        const reuse = variant === 'draft-only' ? {mode:'diagnostic',draftOnly:['normalize']} : {mode:variant}
        fx.setup({references:{batch:pin(seed),next:pin(holdout)},reuse})
        writeFileSync(fx.checkPath,check)
        worker(fx,equal ? 'equal' : 'comparison')
        const training = run(fx,'batch',seed)
        assert.equal(training.retries,1)
        fx.put('other.txt',input)
        if (draft) fx.put('other-clean.txt','incomplete')
        fx.save(next,'next')
        const test = run(fx,'next',holdout)
        const preferred = ['worker','both'].includes(variant)
        const diagnostic = ['diagnostic','both'].includes(variant) || (variant === 'draft-only' && draft)
        assert.equal(test.learning.draft,draft)
        assert.equal(test.learning.preferred,preferred)
        assert.equal(test.learning.diagnostic,diagnostic)
        assert.equal(test.preflights,Number(diagnostic))
        const canWorkUnaided = !equal && preferred
        assert.equal(test.retries,Number(!canWorkUnaided && !(draft && diagnostic)))
        assert.equal(test.checks,2 + test.retries + test.preflights)
        assert.equal(test.actor,preferred ? 'cleanup' : 'backup')
        console.log(JSON.stringify({experiment,node:process.version,installed:!!cli,provider:'fixture',profile,
          sample,variant,draft,training,test}))
      } finally { fx.cleanup() }
    }
  }
}

// Alternate the starting condition. Each pair still trains from a fresh state.
for (const [sample,inputs] of samples.entries()) {
  const order = sample % 2 ? ['equal','specialist'] : ['specialist','equal']
  for (const profile of order) compare(profile,sample,inputs)
}
