import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { agentRoles } from '../crew-ui/operator.mjs'

const cli = fileURLToPath(new URL('../crew.mjs', import.meta.url))
const recipe = {
  steps: [{op:'include', any:['FAIL','ERROR']}, {op:'unique'}],
  examples: [
    {input:['ok','FAIL private-sample','FAIL private-sample'], output:['FAIL private-sample']},
    {input:['ERROR synthetic','ok'], output:['ERROR synthetic']},
  ],
}
const reserved = [
  {input:['FAIL fresh','FAIL fresh','ok'], output:['FAIL fresh']},
  {input:['nothing to report'], output:[]},
]
function testCandidate(fx, name, examples = reserved) {
  const checked = fx.tool(['test',name], JSON.stringify(examples))
  assert.equal(checked.status,0,checked.stderr)
  const result = JSON.parse(checked.stdout)
  assert.equal(result.stage,'tested')
  assert.match(result.receipt,/^[a-f0-9]{64}$/)
  return result.receipt
}
function approve(fx, name, examples) {
  const result = fx.tool(['approve',name,testCandidate(fx,name,examples)],'',{CREW_AGENT:'operator'})
  assert.equal(result.status,0,result.stderr)
  assert.equal(JSON.parse(result.stdout).active,true)
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'crew-make-tool-'))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const work = join(root,'work')
  const state = join(root,'state')
  const crew = join(state,'.crew')
  const tools = join(crew,'history','tools')
  mkdirSync(work)
  mkdirSync(state)
  const env = {...process.env, CREW_SESSION:'agent-1', CREW_AGENT:'builder', CREW_MODEL:'fixture'}
  delete env.CREW_EVOLVING
  const run = (args, input='', extra={}) => spawnSync(process.execPath,[cli,...args],{
    cwd:work, input, encoding:'utf8', timeout:10000, env:{...env,...extra},
  })
  const init = run(['init','--state-root','../state'])
  assert.equal(init.status,0,init.stderr)
  const tool = (args, input, extra) => run(['tool','--state-root','../state',...args],input,extra)
  const make = (name, spec=recipe) => tool(['make',name,'--spec'],JSON.stringify(spec))
  return {work,state,crew,tools,run,tool,make}
}

test('the default role creates a private tool and reuses it on fresh input from another session', async t => {
  const fx = fixture(t)
  assert.ok((await agentRoles(fx.state)).includes('tool-maker'))
  assert.deepEqual(JSON.parse(fx.tool(['list']).stdout),[])
  const made = fx.make('failures')
  assert.equal(made.status,0,made.stderr)
  const info = JSON.parse(made.stdout)
  assert.equal(info.tests,2)
  assert.equal(info.name,'failures')
  assert.equal(info.active,false)
  assert.equal(info.stage,'candidate')
  assert.notEqual(fx.tool(['run','failures'],'FAIL blocked').status,0)
  approve(fx,'failures')
  const input = 'ok\nFAIL held-out\nFAIL held-out\nERROR second\n'
  const result = fx.run(['tool','run','failures'],input,{CREW_SESSION:'agent-2',CREW_STATE_ROOT:fx.state})
  assert.equal(result.status,0,result.stderr)
  assert.equal(result.stdout,'FAIL held-out\nERROR second\n')
  assert.equal(fx.tool(['run','failures'],'ok\n').stdout,'')
  assert.ok(!existsSync(join(fx.work,'.crew')))
  const shown = JSON.parse(fx.tool(['show','failures']).stdout)
  assert.deepEqual(shown.steps,recipe.steps)
  assert.equal(shown.createdBy,'builder')
  assert.equal(shown.runs,2)
  assert.equal(shown.inputBytes,Buffer.byteLength(input + 'ok\n'))
  assert.equal(shown.outputBytes,Buffer.byteLength(result.stdout))
  for (const file of readdirSync(fx.tools)) {
    const path = join(fx.tools,file)
    assert.equal(statSync(path).mode & 0o777,0o600)
    assert.doesNotMatch(readFileSync(path,'utf8'),/held-out|private-sample|ERROR second/)
  }
  assert.doesNotMatch(readFileSync(join(fx.crew,'live.log'),'utf8'),/held-out|private-sample|ERROR second/)
  assert.notEqual(fx.make('failures').status,0)
  assert.equal(fx.tool(['disable','failures']).status,0)
  assert.equal(JSON.parse(fx.tool(['list']).stdout)[0].active,false)
  assert.notEqual(fx.tool(['run','failures'],input).status,0)
  assert.notEqual(fx.make('failures').status,0)
  assert.equal(JSON.parse(fx.tool(['show','failures']).stdout).runs,2)
})

test('the tool maker cannot start a writable worker or a generic command', t => {
  const fx = fixture(t)
  const restricted = {CREW_AGENT:'tool-maker'}
  for (const command of ['run','context']) {
    const result = fx.run([command,'--state-root','../state','sample',process.execPath,'-e','process.exit(0)'],'',restricted)
    assert.notEqual(result.status,0)
    assert.match(result.stderr,/tool-maker/)
  }
  const run = fx.run(['evolve','--state-root','../state'],'',restricted)
  assert.notEqual(run.status,0)
  assert.match(run.stderr,/tool-maker/)
  assert.equal(fx.tool(['list'],'',restricted).status,0)
})

test('compose strict JSON field selection, grouping and counts without evaluating data', t => {
  const fx = fixture(t)
  const json = (id,status='failed') => JSON.stringify({id,status,private:'discard'})
  const spec = {
    steps:[{op:'where',key:'status',equals:'failed'}, {op:'pick',keys:['id']}, {op:'count'}],
    examples:[
      {input:[json('A'),json('A'),json('B','ok')],output:['2\t{"id":"A"}']},
      {input:[json('C')],output:['1\t{"id":"C"}']},
    ],
  }
  assert.equal(fx.make('by-id',spec).status,0)
  approve(fx,'by-id',[
    {input:[json('D'),json('D')],output:['2\t{"id":"D"}']},
    {input:[json('E','ok')],output:[]},
  ])
  const data = [json('X'),json('Y','ok'),json('X'),json('$(touch unexpected)')].join('\n')
  const result = fx.tool(['run','by-id'],data)
  assert.equal(result.status,0,result.stderr)
  assert.equal(result.stdout,'2\t{"id":"X"}\n1\t{"id":"$(touch unexpected)"}\n')
  assert.ok(!existsSync(join(fx.work,'unexpected')))
  for (const bad of [data + '\nNOT-JSON-private','{"id":"no-status"}','{"status":"failed"}', '{"id":1234567890123456789,"status":"failed"}', '[]']) {
    const error = fx.tool(['run','by-id'],bad)
    assert.notEqual(error.status,0)
    assert.equal(error.stdout,'')
    assert.doesNotMatch(error.stderr,/NOT-JSON-private|discard/)
  }
  assert.equal(JSON.parse(fx.tool(['show','by-id']).stdout).runs,1)
})

test('reject unverified recipes, unexpected execution fields and excessive input without exposing partial data', t => {
  const fx = fixture(t)
  for (const spec of [
    {...recipe, command:'touch unexpected'}, {...recipe,steps:[{op:'exec',program:'touch unexpected'}]},
    {...recipe,steps:[{op:'unique',command:'run'}]}, {...recipe,steps:[]},
    {...recipe,steps:[{op:'pick',keys:['__proto__']}]}, {...recipe,steps:Array(9).fill({op:'unique'})},
    {...recipe,examples:recipe.examples.slice(0,1)}, {...recipe,examples:Array(2).fill(recipe.examples[0])},
    {...recipe,examples:[recipe.examples[0],{input:['ok'],output:['FAIL']}]},
  ]) {
    const result = fx.make('bad',spec)
    assert.notEqual(result.status,0)
    assert.doesNotMatch(result.stderr,/private-sample|touch unexpected/)
  }
  assert.equal(fx.tool(['list']).stdout.trim(),'[]')
  assert.notEqual(fx.make('../named').status,0)
  assert.ok(!existsSync(join(fx.work,'unexpected')))
  assert.equal(fx.make('good').status,0)
  approve(fx,'good')
  const result = fx.tool(['run','good'],'FAIL\n' + 'x'.repeat(2*1024*1024))
  assert.notEqual(result.status,0)
  assert.equal(result.stdout,'')
  assert.equal(JSON.parse(fx.tool(['show','good']).stdout).runs,0)
})

test('a tool with changed steps or an aliased definition cannot run', t => {
  const fx = fixture(t)
  assert.equal(fx.make('sample').status,0)
  approve(fx,'sample')
  const file = join(fx.tools,'sample.json')
  const spec = JSON.parse(readFileSync(file,'utf8'))
  spec.steps = [{op:'unique'}]
  writeFileSync(file,JSON.stringify(spec))
  assert.notEqual(fx.tool(['run','sample'],'other').status,0)
  symlinkSync(file,join(fx.tools,'alias.json'))
  assert.notEqual(fx.tool(['run','alias'],'other').status,0)
  assert.equal(fx.make('intact').status,0)
  approve(fx,'intact')
  const tools = JSON.parse(fx.tool(['list']).stdout)
  assert.deepEqual(tools.map(tool => [tool.name,tool.active]),[['alias',false],['intact',true],['sample',false]])
})

test('approval uses a fresh suite and an exact receipt, with only approved metadata in the live catalog', async t => {
  const fx = fixture(t)
  const { startUi } = await import('../crew-ui/server.mjs')
  const port = process.env.CREW_UI_PORT
  process.env.CREW_UI_PORT = '0'
  t.after(() => { if (port === undefined) delete process.env.CREW_UI_PORT; else process.env.CREW_UI_PORT = port })
  const server = await startUi(join(fx.crew,'live.log'), {etendo:false})
  t.after(() => server.close())
  if (!server.listening) await new Promise(resolve => server.once('listening', resolve))
  const catalog = async () => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/catalog')
    assert.equal(response.status,200)
    return (await response.json()).filter(item => item.group === 'tools')
  }
  assert.equal(fx.make('brief').status,0)
  assert.deepEqual(await catalog(), [])
  for (const examples of [recipe.examples, [recipe.examples[0],reserved[0]], reserved.slice(0,1)]) {
    assert.notEqual(fx.tool(['test','brief'], JSON.stringify(examples)).status,0)
  }
  const receipt = testCandidate(fx,'brief')
  assert.deepEqual(await catalog(), [])
  for (const action of ['test','approve','disable','rollback','revise']) {
    const args = [action,'brief',...({test:[],disable:[],approve:[receipt],rollback:['1'],revise:['--spec']}[action])]
    assert.notEqual(fx.tool(args,JSON.stringify(recipe),{CREW_EVOLVING:'1'}).status,0)
  }
  assert.notEqual(fx.tool(['approve','brief','0'.repeat(64)]).status,0)
  assert.notEqual(fx.tool(['run','brief'],'FAIL pending').status,0)
  assert.equal(fx.tool(['approve','brief',receipt]).status,0)
  assert.notEqual(fx.tool(['approve','brief',receipt]).status,0)
  const listing = await catalog()
  assert.deepEqual(listing.map(x => [x.name,x.revision]), [['brief',1]])
  assert.doesNotMatch(JSON.stringify(listing), /private-sample|FAIL|ERROR|agent-1|builder|input|session|examplesHash|steps|proof/)
  assert.equal(fx.tool(['disable','brief']).status,0)
  assert.deepEqual(await catalog(), [])
  assert.notEqual(fx.tool(['rollback','brief','1']).status,0)
})

test('a failed revision stays quarantined while a tested replacement can be approved and reverted', t => {
  const fx = fixture(t)
  assert.equal(fx.make('brief').status,0)
  approve(fx,'brief')
  const counts = {
    steps:[{op:'count'}],
    examples:[{input:['a','a'],output:['2\ta']},{input:['b'],output:['1\tb']}],
  }
  const revise = () => fx.tool(['revise','brief','--spec'],JSON.stringify(counts))
  assert.equal(revise().status,0)
  assert.notEqual(fx.tool(['test','brief'], JSON.stringify(reserved)).status,0)
  const inspect = () => JSON.parse(fx.tool(['show','brief']).stdout)
  assert.equal(inspect().stage,'quarantined')
  assert.equal(inspect().activeRevision,1)
  assert.equal(fx.tool(['run','brief'],'ok\nFAIL old').stdout,'FAIL old\n')
  assert.equal(revise().status,0)
  approve(fx,'brief',[{input:['x','x','x'],output:['3\tx']},{input:['y'],output:['1\ty']}])
  assert.equal(fx.tool(['run','brief'],'a\na').stdout,'2\ta\n')
  assert.notEqual(fx.tool(['rollback','brief','2']).status,0)
  assert.equal(fx.tool(['rollback','brief','1']).status,0)
  assert.equal(fx.tool(['run','brief'],'ok\nFAIL old').stdout,'FAIL old\n')
  assert.equal(inspect().activeRevision,1)
  assert.deepEqual(inspect().history.map(h=>h.action), ['make','test','approve','revise','quarantine','revise','test','approve','rollback'])
  assert.equal(inspect().history[2].agent,'operator')
  assert.equal(fx.tool(['disable','brief']).status,0)
  assert.notEqual(fx.tool(['run','brief'],'FAIL old').status,0)
})

test('a receipt only promotes the reviewed revision and an invalid audit cannot re-enable a tool', t => {
  const fx = fixture(t)
  assert.equal(fx.make('filter').status,0)
  const first = testCandidate(fx,'filter')
  assert.equal(fx.tool(['revise','filter','--spec'],JSON.stringify(recipe)).status,0)
  const second = testCandidate(fx,'filter')
  assert.notEqual(first,second)
  assert.notEqual(fx.tool(['approve','filter',first]).status,0)
  for (const env of [{CREW_AGENT:'tool-maker'}, {CREW_DELEGATING:'1'}, {CREW_MAKING_TOOL:'1'}]) {
    assert.notEqual(fx.tool(['approve','filter',second],'',env).status,0)
  }
  assert.equal(fx.tool(['approve','filter',second]).status,0)
  const record = join(fx.tools,'filter.3.event')
  writeFileSync(record,readFileSync(record,'utf8') + 'broken')
  assert.notEqual(fx.tool(['run','filter'],'FAIL').status,0)
  assert.equal(JSON.parse(fx.tool(['list']).stdout)[0].active,false)
})

test('a missing final withdrawal or quarantine must never revive an earlier tool approval', t => {
  for (const action of ['disable','evaluate']) {
    const fx = fixture(t)
    const made = JSON.parse(fx.make('brief').stdout)
    approve(fx,'brief')
    assert.equal(fx.tool(['run','brief',made.proof],'FAIL initial').status,0)
    if (action === 'disable') assert.equal(fx.tool(['disable','brief']).status,0)
    else {
      const cases = [
        {input:['FAIL repeated','FAIL repeated'],output:['FAIL repeated','FAIL repeated']},
        {input:['ok new'],output:[]},
      ]
      const lost = fx.tool(['evaluate','brief',made.proof],JSON.stringify({cases}))
      assert.notEqual(lost.status,0)
      assert.equal(JSON.parse(lost.stdout).assessment.quality,false)
    }
    const path = join(fx.tools,'brief.3.event')
    const decision = readFileSync(path)
    assert.notEqual(fx.tool(['run','brief'],'FAIL retired').status,0)
    rmSync(path)
    assert.notEqual(fx.tool(['run','brief',made.proof],'FAIL retired').status,0,action)
    assert.equal(JSON.parse(fx.tool(['list']).stdout)[0].active,false)
    assert.notEqual(fx.tool(['revise','brief','--spec'],JSON.stringify(recipe)).status,0)
    writeFileSync(path,decision)
    const restored = JSON.parse(fx.tool(['show','brief']).stdout)
    assert.equal(restored.active,false)
    assert.equal(restored.runs,1)
  }
})

test('a missing approval seal or interrupted next decision leaves the tool unavailable', t => {
  const fx = fixture(t)
  const made = JSON.parse(fx.make('verified').stdout)
  approve(fx,'verified')
  const seal = join(fx.tools,'verified.2.event.seal')
  const proof = readFileSync(seal)
  rmSync(seal)
  assert.notEqual(fx.tool(['run','verified',made.proof],'FAIL unsealed').status,0)
  writeFileSync(seal,proof)
  assert.equal(fx.tool(['run','verified',made.proof],'FAIL restored').status,0)
  writeFileSync(join(fx.tools,'verified.3.event.seal'),'pending')
  assert.notEqual(fx.tool(['run','verified',made.proof],'FAIL pending').status,0)
  assert.equal(JSON.parse(fx.tool(['list']).stdout)[0].active,false)
})

function assistant(t) {
  const fx = fixture(t)
  const bin = join(fx.state,'bin')
  const trace = join(fx.state,'trace')
  mkdirSync(bin)
  const executable = '#!' + process.execPath + '\n' + [
    "const fs = require('node:fs')",
    "const env = process.env",
    "const prompt = fs.readFileSync(0,'utf8')",
    "const emit = data => console.log(JSON.stringify(data))",
    "const args = process.argv.slice(2)",
    "fs.appendFileSync(env.TRACE, JSON.stringify({role:env.CREW_AGENT, user:env.CREW_SESSION, args, prompt, cwd:process.cwd(), entries:fs.readdirSync('.')})+'\\n')",
    "emit({type:'item.completed',item:{type:'agent_message',text:env.RECIPE}})",
    "if (env.FAILURE) emit({type:'error',message:'private-error'})",
    "emit({type:'turn.completed',usage:{input_tokens:45,output_tokens:30}})",
  ].join('\n')
  writeFileSync(join(bin,'codex'),executable,{mode:0o700})
  const goal = 'Keep failures once, including ERROR lines. $(touch unexpected)'
  const env = {PATH:bin + ':' + process.env.PATH, TRACE:trace, RECIPE:JSON.stringify(recipe)}
  const design = (name,extra={}) => fx.tool(['make',name,goal],'',{...env,...extra})
  const calls = () => existsSync(trace) ? readFileSync(trace,'utf8').trim().split('\n').map(JSON.parse) : []
  return {...fx,design,calls,goal,env}
}

test('a plain-language request uses the selected specialist once, then the tested tool runs offline', t => {
  const fx = assistant(t)
  writeFileSync(join(fx.crew,'agents/tool-maker.md'),'Project-specific compact diagnostics')
  writeFileSync(join(fx.work,'unrelated'),'private-project-text')
  const made = fx.design('brief')
  assert.equal(made.status,0,made.stderr)
  assert.equal(JSON.parse(made.stdout).tests,2)
  const [call] = fx.calls()
  assert.equal(call.role,'tool-maker')
  assert.equal(call.user,'agent-1')
  assert.equal(call.args[call.args.indexOf('--sandbox')+1],'read-only')
  assert.equal(call.args[call.args.indexOf('-m')+1],'fixture')
  assert.ok(call.args.includes('--ephemeral') && call.args.includes('--ignore-user-config'))
  assert.ok(call.args.includes('--skip-git-repo-check'))
  assert.ok(!call.args.some(arg => arg.includes(fx.goal)))
  assert.ok(call.prompt.includes(fx.goal) && call.prompt.includes('Project-specific compact diagnostics'))
  assert.doesNotMatch(call.prompt,/private-project-text/)
  assert.deepEqual(call.entries,[])
  assert.ok(!existsSync(call.cwd))
  assert.ok(!existsSync(join(fx.work,'unexpected')))
  approve(fx,'brief')
  for (const line of ['FAIL first','ERROR second']) {
    const result = fx.tool(['run','brief'],['ok',line,line].join('\n'),fx.env)
    assert.equal(result.status,0,result.stderr)
    assert.equal(result.stdout,line + '\n')
  }
  const report = JSON.parse(fx.tool(['show','brief']).stdout)
  assert.equal(report.runs,2)
  assert.equal(report.generation.agent,'tool-maker')
  assert.equal(report.generation.usage.input_tokens,45)
  assert.equal(report.generation.usage.output_tokens,30)
  assert.notEqual(fx.design('brief').status,0)
  assert.equal(fx.calls().length,1)
  for (const path of [join(fx.tools,'brief.json'),join(fx.crew,'live.log')]) {
    assert.doesNotMatch(readFileSync(path,'utf8'),/private-sample|unexpected|compact diagnostics/)
  }
})

test('invalid or failed model output cannot install a tool, even after a completion event', t => {
  const fx = assistant(t)
  for (const extra of [
    {FAILURE:'yes'}, {RECIPE:'{"command":"touch unexpected"}'}, {RECIPE:'private-bad-output'},
    {RECIPE:JSON.stringify({...recipe,examples:[recipe.examples[0],{input:['FAIL X'],output:[]}]})},
  ]) {
    const result = fx.design('rejected',extra)
    assert.notEqual(result.status,0)
    assert.doesNotMatch(result.stderr,/private-error|private-bad-output|unexpected/)
    assert.equal(result.stdout,'')
  }
  assert.equal(fx.calls().length,4)
  assert.notEqual(fx.design('denied',{CREW_EVOLVING:'1'}).status,0)
  assert.notEqual(fx.design('denied',{CREW_DELEGATING:'1'}).status,0)
  assert.equal(fx.calls().length,4)
  assert.deepEqual(JSON.parse(fx.tool(['list']).stdout),[])
})

test('evaluate a pinned tool on new pairs and include setup and re-reads in net savings', t => {
  const fx = fixture(t)
  const {proof} = JSON.parse(fx.make('brief').stdout)
  approve(fx,'brief')
  const cases = [1,2,3,4].map(n => ({
    input:['ok','FAIL new-'+n,'FAIL new-'+n],output:['FAIL new-'+n],
    baselineTokens:250, toolTokens:50, rereadTokens:20,
  }))
  const evaluate = (input,key=proof,env={}) => fx.tool(['evaluate','brief',key],JSON.stringify(input),env)
  const sample = {setupTokens:700,cases}
  for (const row of [recipe.examples[0],reserved[0],cases[0],{...cases[1],toolTokens:-1}]) {
    assert.notEqual(evaluate({...sample,cases:[cases[0],row]}).status,0)
  }
  assert.notEqual(evaluate(sample,'stale').status,0)
  assert.notEqual(evaluate(sample,proof,{CREW_EVOLVING:'1'}).status,0)
  const result = evaluate(sample)
  assert.equal(result.status,0,result.stderr)
  const {assessment:m} = JSON.parse(result.stdout)
  assert.equal(m.source,'operator-paired')
  assert.equal(m.quality,true)
  assert.equal(m.accepted,4)
  assert.equal(m.usageTokens,280)
  assert.equal(m.rereadTokens,80)
  assert.equal(m.netTokens,20)
  assert.equal(m.netPercent,2)
  assert.equal(m.firstPositiveUse,4)
  assert.equal(m.projectedPositiveUse,4)
  assert.equal(m.recommendation,'keep')
  assert.ok(m.inputBytes > m.outputBytes && m.durationMs >= 0)
  const shown = JSON.parse(fx.tool(['show','brief']).stdout)
  assert.deepEqual(shown.assessment,m)
  assert.equal(shown.history.filter(e => e.action==='evaluate').length,1)
  assert.equal(shown.runs,0)
  assert.ok(!shown.inputs && !shown.holdoutInputs)
  for (const file of readdirSync(fx.tools)) {
    assert.doesNotMatch(readFileSync(join(fx.tools,file),'utf8'),/new-1|FAIL fresh/)
  }
  const even = JSON.parse(evaluate({...sample,setupTokens:720}).stdout).assessment
  assert.equal(even.netTokens,0)
  assert.equal(even.firstPositiveUse,null)
  assert.equal(even.projectedPositiveUse,5)
  assert.equal(even.recommendation,'revise-or-retire')
  const worse = JSON.parse(evaluate({cases:cases.map(c => ({...c,baselineTokens:0})),setupTokens:0}).stdout).assessment
  assert.equal(worse.netTokens,-280)
  assert.equal(worse.netPercent,null)
  assert.equal(worse.projectedPositiveUse,null)
  const missing = JSON.parse(evaluate({...sample,cases:[cases[0],{...cases[1],rereadTokens:undefined}]}).stdout).assessment
  assert.equal(missing.source,'unmeasured')
  assert.equal(missing.recommendation,'measure')
  assert.equal(missing.netTokens,null)
  assert.equal(missing.netPercent,null)
  assert.equal(missing.firstPositiveUse,null)
})

test('evaluate quarantines lossy results and never counts them as savings', t => {
  const fx = fixture(t)
  const {proof} = JSON.parse(fx.make('brief').stdout)
  approve(fx,'brief')
  const pairs = [['ok'],['FAIL twice','FAIL twice']].map((input,i) => ({
    input,output:i ? input : [],baselineTokens:300,toolTokens:20,rereadTokens:0,
  }))
  const result = fx.tool(['evaluate','brief',proof],JSON.stringify({setupTokens:1,cases:pairs}))
  assert.notEqual(result.status,0)
  const shown = JSON.parse(fx.tool(['show','brief']).stdout)
  assert.equal(shown.stage,'quarantined')
  assert.equal(shown.active,false)
  assert.equal(shown.assessment.quality,false)
  assert.equal(shown.assessment.accepted,1)
  assert.equal(shown.assessment.netTokens,null)
  assert.equal(shown.assessment.recommendation,'quarantine')
  assert.notEqual(fx.tool(['run','brief'],'FAIL hidden').status,0)
  assert.notEqual(fx.tool(['rollback','brief','1']).status,0)
})
