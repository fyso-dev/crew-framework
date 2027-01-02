// A disposable project whose flow stage runs Crew Factory. Only Dagu's API and the Codex binary are fixtures.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {delimiter, join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'

import {mockDagu} from './dagu.mjs'
import {advanceFlows, decideFactory, flowViews, startFlow} from '../../crew-ui/flows.mjs'
import {createDispatcher, runDue} from '../../crew-ui/scheduler.mjs'

const crewCli = fileURLToPath(new URL('../../crew.mjs',import.meta.url))
export const factory = fileURLToPath(new URL('../../factory/',import.meta.url))
export const task = 'sample-7'
export const dev = {status:'dev',agent:'developer',engine:'factory',instruction:'Keep the format.'}

const fakeCodex = String.raw`#!${process.execPath}
const fs = require('node:fs')
const dir = process.env.FACTORY_TEST
let prompt = ''
process.stdin.setEncoding('utf8').on('data',text => { prompt += text }).on('end',async () => {
  const role = prompt.startsWith('Propose the scope') ? 'scope' : prompt.startsWith('Review this checked candidate') ? 'reviewer'
    : process.argv.includes('read-only') ? 'planner' : 'worker'
  // A request marked [task:name] is another task: it edits a file of its own and has a hold of its own.
  const tag = /\[task:(\w+)\]/.exec(prompt)?.[1]
  const own = tag && 'src/' + tag + '.txt'
  fs.appendFileSync(dir + '/agents.log',JSON.stringify({role,prompt,files:fs.readdirSync('.'),src:fs.readdirSync('src'),list:fs.readFileSync('src/list.txt','utf8'),
    task:tag ?? 'a',cwd:process.cwd(),pid:process.pid,start:Date.now()}) + '\n')
  // Written before the turn is reported: the core may stop an agent as soon as it reads that.
  const ended = () => fs.appendFileSync(dir + '/ends.log',JSON.stringify({pid:process.pid,end:Date.now()}) + '\n')
  while (role === 'worker' && fs.existsSync(dir + (tag ? '/hold-' + tag : '/hold'))) await new Promise(done => setTimeout(done,20))
  if (role === 'reviewer' && fs.existsSync(dir + '/review-refused')) {
    ended()
    console.log(JSON.stringify({type:'turn.failed',error:{message:'unexpected status 401 Unauthorized'}}))
    process.exitCode = 1
    return
  }
  // With nothing-needed, the worker declares that the requirement needs no change.
  const nothing = role === 'worker' && fs.existsSync(dir + '/nothing-needed')
  // With edit-once, a second worker finds its edit done and changes nothing.
  if (role === 'worker' && own) fs.appendFileSync(own,tag + '\n')
  else if (role === 'worker' && !nothing && !(fs.existsSync(dir + '/edit-once') && fs.readFileSync('src/list.txt','utf8').includes('edited'))) {
    fs.appendFileSync('src/list.txt','edited\n')
    fs.appendFileSync('src/new.txt','new\n')
  }
  const text = {scope:JSON.stringify({title:'Update the list',files:own ? [own] : ['src/list.txt','src/new.txt'],criteria:['The list has the item.']}),
    planner:'Edit the list\nCREW_RESULT: OK',worker:nothing ? 'The list already has the item.\nCREW_NO_CHANGE_NEEDED' : 'The service the check needs is down.',
    reviewer:'{"verdict":"approved","findings":[]}'}[role]
  ended()
  if (text) console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}}))
  console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:7,output_tokens:3}}))
})
`

export async function project(t,{steps = [dev],flowPolicy = {},checks = [[process.execPath,'-e','']],workflow = {mode:'supervised'},planApproval} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(),'crew-factory-flow-')))
  const workspace = join(root,'ws'), state = join(workspace,'.crew'), bin = join(root,'bin')
  for (const path of [join(workspace,'src'),bin,join(root,'tmp')]) await mkdir(path,{recursive:true})
  const env = {...process.env,PATH:bin + delimiter + process.env.PATH,TMPDIR:join(root,'tmp'),FACTORY_TEST:root,FLOW_TEST:root,HOME:root,
    CLAUDE_CONFIG_DIR:join(root,'claude'),CREW_CLAUDE_BIN:join(root,'missing-claude'),GIT_CONFIG_GLOBAL:join(root,'gitconfig'),GIT_CONFIG_NOSYSTEM:'1'}
  delete env.CREW_LAUNCH_ADAPTERS
  const git = (...args) => execFileSync('git',args,{cwd:workspace,env,encoding:'utf8'}).trim()
  // Like a machine where nobody configured a Git identity.
  await writeFile(env.GIT_CONFIG_GLOBAL,'[user]\n\tuseConfigOnly = true\n')
  await writeFile(join(bin,'codex'),fakeCodex,{mode:0o755})
  await writeFile(join(workspace,'src/list.txt'),'base\n')
  await writeFile(join(workspace,'.gitignore'),'.crew/\n')
  git('init','-q','-b','main')
  git('add','.')
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','Baseline')
  execFileSync(process.execPath,[crewCli,'init','--state-root',workspace],{cwd:workspace,stdio:'pipe'})
  await mkdir(join(state,'agents'),{recursive:true})
  for (const role of ['developer','reviewer','supervisor']) await writeFile(join(state,'agents',role + '.md'),'# Fixture')
  await mockDagu(t,state)
  await writeFile(join(state,'workflow.json'),JSON.stringify({flowPolicy}))
  await writeFile(join(state,'flows.json'),JSON.stringify({delivery:{steps,after:[]}}))
  await writeFile(join(state,'factory.json'),JSON.stringify({planApproval,task:{scope:{allow:['src/**'],deny:[],protected:['test/**']},
    checks,workflow}}))

  const pids = []
  // What a test started on its own and has to end before the stages and the project go.
  const cleanups = []
  const alive = pid => { try { process.kill(pid,0); return true } catch { return false } }
  // A stage starts several processes: the limit is only a safety net for one that never ends.
  const until = async (check,what) => {
    for (const end = Date.now() + 120_000; Date.now() < end; await delay(50)) {
      const value = await check()
      if (value) return value
    }
    await stuck('Timed out',what)
  }
  const view = async (name = task) => (await flowViews(state,{task:name}))[0]
  const stuck = async (why,what,name = task) => {
    const {sessionId} = JSON.parse(await readFile(join(state,'flows',name + '.json'),'utf8'))
    const {status,reason,factory} = await view(name)
    assert.fail(why + ': ' + what +'\n' + JSON.stringify({status,reason,factory}) + '\n' + await readFile(join(state,'operator-chat',name + '-' + sessionId + '.log'),'utf8').catch(() => ''))
  }
  t.after(async () => {
    for (const end of cleanups) await end()
    await rm(join(root,'hold'),{force:true})
    for (const pid of pids) if (alive(pid)) process.kill(-pid,'SIGTERM')
    for (let n = 0; n < 200 && pids.some(alive); n++) await delay(50)
    await rm(root,{recursive:true,force:true,maxRetries:5})
  })
  return {
    root, workspace, state, env, git, view, until, stuck, pids, cleanups, alive,
    core:(...args) => execFileSync(process.execPath,[join(factory,'bin/crew.js'),...args],{cwd:workspace,env,stdio:'pipe'}),
    start:(prompt = 'Add the item to the list',{task:name = task,...options} = {}) =>
      startFlow({workspace,state,flow:'delivery',task:name,prompt,...options}),
    async dispatch() {
      const errors = [], launch = createDispatcher({workspace,state,env})
      await runDue({state,workspace,now:() => Date.now() + 1000,dispatch:async job => {
        try {
          const result = await launch(job)
          pids.push(result.pid)
          return result
        } catch (error) { errors.push(error.message); throw error }
      }})
      assert.deepEqual(errors,[])
    },
    offers:(decision,what = decision,name = task) => until(async () => {
      // Read before the view: a blocked flow whose stage processes had already ended will not change by waiting.
      const ended = !pids.some(alive)
      const run = await view(name)
      if (run.factory?.decisions.includes(decision)) return run
      if (ended && run.status === 'blocked') await stuck('Blocked',what,name)
    },what),
    decide:(run,decision,extra = {}) => decideFactory({state,task:run.task,attemptId:run.attemptId,id:run.factory.id,digest:run.factory.digest,decision,...extra}),
    async settle(name = task) {
      await until(() => !pids.some(alive),'the stage process to end')
      await advanceFlows(state)
      return view(name)
    },
    agents:async () => (await readFile(join(root,'agents.log'),'utf8')).trim().split('\n').map(JSON.parse),
    read:name => readFile(join(workspace,name),'utf8'),
  }
}
