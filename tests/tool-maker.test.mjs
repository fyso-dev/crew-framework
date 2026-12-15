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
  assert.equal(info.active,true)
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
  const result = fx.tool(['run','good'],'FAIL\n' + 'x'.repeat(2*1024*1024))
  assert.notEqual(result.status,0)
  assert.equal(result.stdout,'')
  assert.equal(JSON.parse(fx.tool(['show','good']).stdout).runs,0)
})

test('a tool with changed steps or an aliased definition cannot run', t => {
  const fx = fixture(t)
  assert.equal(fx.make('sample').status,0)
  const file = join(fx.tools,'sample.json')
  const spec = JSON.parse(readFileSync(file,'utf8'))
  spec.steps = [{op:'unique'}]
  writeFileSync(file,JSON.stringify(spec))
  assert.notEqual(fx.tool(['run','sample'],'other').status,0)
  symlinkSync(file,join(fx.tools,'alias.json'))
  assert.notEqual(fx.tool(['run','alias'],'other').status,0)
  assert.equal(fx.make('intact').status,0)
  const tools = JSON.parse(fx.tool(['list']).stdout)
  assert.deepEqual(tools.map(tool => [tool.name,tool.active]),[['alias',false],['intact',true],['sample',false]])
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
