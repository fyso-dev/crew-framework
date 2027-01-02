// flowPolicy.agentCommands: the command prefixes a flow stage agent may run without approval. Real flows, scheduler,
// launcher and `crew run`; only Dagu's API and the Claude binary are fixtures.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'

import {mockDagu} from '../tests/fixtures/dagu.mjs'
import {waitForLaunchCleanup} from '../tests/fixtures/launch-drain.mjs'

import {parseFlowPolicy} from './flow-policy.mjs'
import {advanceFlows, flowViews, recordBrowserDecisions, retryFlow, startFlow} from './flows.mjs'
import {createAdapterRegistry} from './launch-adapters.mjs'
import {launchProjectSession} from './launch.mjs'
import {createDispatcher, runDue} from './scheduler.mjs'
import {readWorkflow} from './task-status.mjs'
import {linkTask, readTaskLinks} from '../tools/task-links.mjs'

const crewCli = fileURLToPath(new URL('../crew.mjs', import.meta.url))
const codes = ['dev','review','design']
const task = 'sample-42'
const commands = ['node --test','npm test']

test('agentCommands defaults to nothing and leaves a policy without it as it was', () => {
  assert.equal(Object.hasOwn(parseFlowPolicy({},codes),'agentCommands'),false)
  assert.equal(Object.hasOwn(parseFlowPolicy({agentCommands:[]},codes),'agentCommands'),false)
  assert.deepEqual(parseFlowPolicy({agentCommands:commands},codes).agentCommands,commands)
  const many = Array.from({length:20},(_,i) => 'make t' + i)
  for (const accepted of [many,['x'.repeat(100)],['npm run test:unit','./bin/check --ci=1','go test ./...']])
    assert.deepEqual(parseFlowPolicy({agentCommands:accepted},codes).agentCommands,accepted)
})

test('agentCommands holds only plain unique words', () => {
  const invalid = ['node --test',null,{},[1],[''],['x'.repeat(101)],['npm test','npm test'],
    Array.from({length:21},(_,i) => 'make t' + i),['npm  test'],[' npm test'],['npm test '],['npm test\n'],['npm\ttest'],
    ['npm "test"'],["npm 'test'"],['npm *'],['node test?'],['npm (test)'],['npm,test'],['npm test && rm -rf x'],
    ['npm test; ls'],['npm test | tee'],['npm test > out'],['echo $HOME'],['echo `id`'],['npm test\\'],['npm [test]'],['~/bin/x']]
  for (const agentCommands of invalid)
    assert.throws(() => parseFlowPolicy({agentCommands},codes),/flow policy/i,JSON.stringify(agentCommands))
})

const refusedAs = command => assert.throws(() => parseFlowPolicy({agentCommands:[command]},codes),
  error => error.message.includes(command) && /any program/.test(error.message) && error.detail.includes(command),command)
const accepted = command => assert.deepEqual(parseFlowPolicy({agentCommands:[command]},codes).agentCommands,[command],command)

test('agentCommands always refuses a wrapper as the first word, also by path', () => {
  for (const name of ['sudo','env','xargs','eval','exec'])
    for (const command of [name,'/usr/bin/' + name,name + ' npm test','./' + name + ' -i make']) refusedAs(command)
  // An assignment in front does what env does.
  for (const command of ['CI=1 npm test','X=1 bash -c ls']) refusedAs(command)
})

test('an interpreter entry names what it runs right after the interpreter', () => {
  for (const name of ['sh','bash','zsh','fish','node','python','python3','python3.12','ruby','perl'])
    for (const command of [name,'/bin/' + name]) refusedAs(command)
  for (const command of ['sh -c','bash -lc','zsh -c ls','fish --command ls','node -e','node -pe','node -p 1','node --eval x',
    'node --eval=x','node --print x','python3 -c pass','ruby -e x','perl -E x','python3 -','bash - x','bash -l',
    'node --no-warnings','python3 -m','bash -o pipefail','node -r ./hook.js','python3 -W ignore','node --test -e x',
    'node --test --print x','node --test --eval=x','node --no-warnings --test'])
    refusedAs(command)
  for (const command of ['node --test','node --test test/unit.test.mjs','node --test --test-concurrency=4',
    'node scripts/check.mjs -p','python3 -m pytest','python3 -m pytest -c pytest.ini','python -m unittest',
    'bash scripts/test.sh','bash scripts/test.sh -e','sh ./run.sh','ruby test/all.rb','perl t/run.pl'])
    accepted(command)
})

test('npx and bunx are accepted with a named tool only', () => {
  for (const command of ['npx','bunx','/usr/bin/npx','npx -c ls','npx --yes','npx --no-install','npx -p x','bunx -y'])
    refusedAs(command)
  for (const command of ['npx vitest','bunx eslint .','npx --no-install tsc --noEmit','npx -y vitest run']) accepted(command)
})

test('a refused command is named where the person reads the workflow error', async t => {
  const state = await mkdtemp(join(tmpdir(),'crew-commands-'))
  t.after(() => rm(state,{recursive:true,force:true}))
  await writeFile(join(state,'workflow.json'),JSON.stringify({flowPolicy:{agentCommands:['bash']}}))
  assert.match((await readWorkflow(state)).taskWorkflowError,/agentCommands.*bash/)
})

async function project(t, {steps = [{status:'dev',agent:'developer'}], agentCommands, interactive = false, name = 'ws'} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(),'crew-commands-')))
  const workspace = join(root,name)
  await mkdir(workspace)
  execFileSync(process.execPath,[crewCli,'init','--state-root',workspace],{cwd:workspace,stdio:'pipe'})
  const state = join(workspace,'.crew')
  await mkdir(join(state,'agents'),{recursive:true})
  for (const role of ['developer','reviewer','designer','supervisor','crew-steward','token-saver','mejora-continua'])
    await writeFile(join(state,'agents',role + '.md'),'# Fixture')
  await mockDagu(t,state)
  const policy = value => writeFile(join(state,'workflow.json'),JSON.stringify({...(interactive ? {roles:{design:'designer'}} : {}),
    flowPolicy:value ? {agentCommands:value} : {}}))
  await policy(agentCommands)
  if (interactive) await recordBrowserDecisions(state,true)
  await writeFile(join(state,'flows.json'),JSON.stringify({delivery:{steps}}))

  const log = join(root,'claude.log'), fake = join(root,'claude-bin')
  await writeFile(fake,`#!${process.execPath}
let input = ''
process.stdin.on('data',chunk => input += chunk).on('end',() => {
  require('fs').appendFileSync(${JSON.stringify(log)},JSON.stringify({argv:process.argv.slice(2),stdin:input,task:process.env.CREW_TASK,stage:process.env.CREW_STAGE})+'\\n')
  console.log('Cannot verify.\\nCREW_RESULT: BLOCKED')
})
`,{mode:0o755})
  await chmod(fake,0o755)
  const env = {...process.env,CREW_CLAUDE_BIN:fake,CLAUDE_CONFIG_DIR:join(root,'claude-config')}
  delete env.CREW_LAUNCH_ADAPTERS
  t.after(async () => {
    await waitForLaunchCleanup(state)
    await rm(root,{recursive:true,force:true})
  })

  const calls = async () => (await readFile(log,'utf8').catch(() => '')).split('\n').filter(Boolean).map(JSON.parse)
  const drain = () => waitForLaunchCleanup(state)
  const dispatch = async (expected = []) => {
    const errors = []
    const actual = createDispatcher({workspace,state,env})
    await runDue({state,workspace,now:() => Date.now()+1000,
      dispatch:job => actual(job).catch(error => { errors.push(error); throw error })})
    assert.deepEqual(errors.map(error => error.message),expected)
    await drain()
  }
  const view = async () => (await flowViews(state))[0]
  const start = () => startFlow({workspace,state,flow:'delivery',task,prompt:'Private task description'})
  const session = async (name, agent, extra = {}) => {
    await launchProjectSession({adapters:createAdapterRegistry({etendo:false,adapters:[]}),workspace,state,session:name,
      agent,model:'sonnet',prompt:'Look around',env,chatIds:[],...extra})
    await drain()
  }
  return {workspace,state,policy,calls,dispatch,start,view,session}
}

// Values of a variadic flag: everything up to the next flag.
const values = (argv, flag) => {
  const start = argv.indexOf(flag)
  if (start < 0) return []
  const rest = argv.slice(start+1), end = rest.findIndex(item => item.startsWith('--'))
  return rest.slice(0,end < 0 ? rest.length : end)
}
const shell = call => values(call.argv,'--allowedTools').filter(rule => rule.startsWith('Bash'))
const denied = call => values(call.argv,'--disallowedTools')
const instructions = call => values(call.argv,'--append-system-prompt')[0]
const prefixes = ['Bash(node --test:*)','Bash(npm test:*)']
const stateRules = state => ['workflow.json','flows.json','factory.json','flows/**','autopilot.json','autopilot/**'].map(name => 'Edit(/' + join(state,name) + ')')
const bypass = call => {
  assert.equal(values(call.argv,'--permission-mode')[0],'acceptEdits')
  assert.doesNotMatch(call.argv.join(' '),/bypassPermissions|dangerously-skip-permissions/)
}

test('a stage runs the commands the run pinned, and a retry after the file changes takes the current ones', async t => {
  const p = await project(t,{agentCommands:commands})
  await p.start()
  await p.policy(['make check'])
  await p.dispatch()
  await advanceFlows(p.state)
  const blocked = await p.view()
  assert.equal(blocked.status,'blocked')
  await retryFlow({state:p.state,task,attemptId:blocked.attemptId,source:'ui'})
  await p.dispatch()

  const calls = await p.calls()
  assert.equal(calls.length,2)
  // The first launch has the pinned list; the relaunch on the changed policy has the file's.
  assert.deepEqual(calls.map(shell),[prefixes,['Bash(make check:*)']])
  assert.match(instructions(calls[0]),/node --test/)
  assert.match(instructions(calls[0]),/npm test/)
  assert.match(instructions(calls[1]),/make check/)
  assert.doesNotMatch(instructions(calls[1]),/npm test/)
  for (const call of calls) {
    bypass(call)
    assert.ok(values(call.argv,'--allowedTools').includes('mcp__crew__crew_status'))
    assert.deepEqual(denied(call),stateRules(p.state))
    // Neither list swallows what follows it.
    assert.match(values(call.argv,'--session-id')[0],/^[0-9a-f-]{36}$/)
    assert.match(call.stdin,/Private task description/)
  }
})

test('the file rules stay whole for a project path with parentheses and pattern characters', async t => {
  const p = await project(t,{agentCommands:commands,name:'my app (v2) [old]'})
  await p.start()
  await p.dispatch()
  const [call] = await p.calls()
  // The real CLI splits the list after a ")" inside a rule and drops it, so none may hold one.
  const literal = p.state.replace('(v2) [old]','?v2? \\[old\\]')
  assert.deepEqual(denied(call),stateRules(literal))
})

test('a run pinned without the list gets none, whatever the file says later', async t => {
  const p = await project(t)
  await p.start()
  assert.equal(Object.hasOwn(JSON.parse(await readFile(join(p.state,'flows',task+'.json'),'utf8')).policy,'agentCommands'),false)
  await p.policy(commands)
  await p.dispatch()
  const [call] = await p.calls()
  assert.deepEqual(shell(call),[])
  assert.equal(call.argv.includes('--disallowedTools'),false)
  assert.doesNotMatch(instructions(call),/node --test/)
})

test('a supervisor stage gets no commands', async t => {
  const p = await project(t,{steps:[{status:'dev',agent:'supervisor'}],agentCommands:commands})
  await p.start()
  await p.dispatch()
  const [call] = await p.calls()
  assert.deepEqual(shell(call),[])
  assert.equal(call.argv.includes('--disallowedTools'),false)
})

test('an interactive design stage gets no commands', async t => {
  const p = await project(t,{steps:[{status:'design',agent:'designer',interactive:true},{status:'dev',agent:'developer'}],
    agentCommands:commands,interactive:true})
  await p.start()
  await p.dispatch()
  const [call] = await p.calls()
  assert.deepEqual(shell(call),[])
  assert.equal(call.argv.includes('--disallowedTools'),false)
})

test('sessions outside a flow stage get no commands', async t => {
  const p = await project(t,{agentCommands:commands})
  await p.session('notes-1','developer')
  await p.session('review-room','supervisor',{trustedSupervisor:true})
  await p.session('crew-steward','crew-steward')
  // A caller cannot hand the launcher a list of its own.
  await p.session('notes-2','developer',{agentCommands:commands})
  const calls = await p.calls()
  assert.equal(calls.length,4)
  for (const call of calls) {
    bypass(call)
    assert.equal(call.argv.join('\n').includes('npm test'),false)
    assert.equal(call.argv.includes('--disallowedTools'),false)
  }
})

test('a stage gets the task of its link with the stage of the step, not a stale one', async t => {
  const p = await project(t)
  linkTask(p.state,task,{task,stage:'review'})
  await p.start()
  await p.dispatch()
  const [call] = await p.calls()
  assert.deepEqual([call.task,call.stage],[task,'dev'])
  assert.equal(readTaskLinks(p.state).sessions.get(task).stage,'dev')
})

test('a stage does not launch on a session linked to another task after the flow started', async t => {
  const p = await project(t)
  await p.start()
  linkTask(p.state,task,{task:'a/other#9'})
  await p.dispatch(['Session ' + task + ' already belongs to task a/other#9; the flow of ' + task + ' cannot use it'])
  assert.deepEqual(await p.calls(),[])
})

test('a stage of an unlinked flow gets no task or stage', async t => {
  const p = await project(t)
  await p.start()
  await p.dispatch()
  const [call] = await p.calls()
  assert.deepEqual([call.task,call.stage],[undefined,undefined])
  assert.equal(readTaskLinks(p.state).sessions.size,0)
})

/** Runs the one stage of a flow and dispatches its completion job, after `before` had its turn. */
async function complete(t, before = () => {}, errors) {
  const p = await project(t,{agentCommands:commands})
  await writeFile(join(p.state,'flows.json'),JSON.stringify({delivery:{steps:[{status:'dev',agent:'developer'}],after:['token-saver']}}))
  await p.start()
  await p.dispatch()
  const file = join(p.state,'flows',task+'.json')
  const run = JSON.parse(await readFile(file,'utf8'))
  await writeFile(file,JSON.stringify({...run,status:'completed',dagu:{...run.dagu,status:'succeeded',stepId:null},
    completionJobs:[{agent:'token-saver',session:'token-saver',status:'pending'}]}))
  await advanceFlows(p.state)
  before(p)
  await p.dispatch(errors)
  return p.calls()
}

test('a completion job of a flow gets no commands', async t => {
  const calls = await complete(t)
  assert.equal(calls.length,2)
  assert.deepEqual(shell(calls[1]),[])
  assert.equal(calls[1].argv.includes('--disallowedTools'),false)
})

test('a completion job does not launch on a session linked to another task', async t => {
  const calls = await complete(t, p => linkTask(p.state,'token-saver',{task:'a/other#9'}),
    ['Session token-saver already belongs to task a/other#9; the flow of ' + task + ' cannot use it'])
  assert.equal(calls.length,1)
})
