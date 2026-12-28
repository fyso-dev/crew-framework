// The Jira token is Crew's: it writes the issues. Every process that reads issue text or runs project commands is
// started without it. These tests read the environment each real child process received. The value is a dummy.
import assert from 'node:assert/strict'
import {execFile, execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {existsSync} from 'node:fs'
import {chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {DatabaseSync} from 'node:sqlite'
import {promisify} from 'node:util'
import {fileURLToPath} from 'node:url'

import {mockDagu} from '../tests/fixtures/dagu.mjs'
import {untilLockRecorded, waitForLaunchCleanup} from '../tests/fixtures/launch-drain.mjs'

import {createAgentSummaries} from './agent-summary.mjs'
import {designMessage} from './design-messages.mjs'
import {advanceFlows, startFlow} from './flows.mjs'
import {issueConfig, withoutIssueToken} from './issue-origin.mjs'
import {launchProjectSession, reservedAdapters} from './launch.mjs'
import {createHandler} from './mcp-crew.mjs'
import {runOperatorJobTurn, workspaceId} from './operator.mjs'
import {createSummarizer} from './operator-summary.mjs'
import {git} from './placement.mjs'
import {createDispatcher, runDue} from './scheduler.mjs'
import {createTicketWorktree} from './worktree-action.mjs'

const crewCli = fileURLToPath(new URL('../crew.mjs', import.meta.url))
const dummy = 'dummy-jira-token'
const jira = {provider:'jira', project:'ETP'}

// Appends what it received, then answers as whichever CLI the caller expects.
const recorder = seen => `#!${process.execPath}
const fs = require('fs')
let input = ''
process.stdin.on('data', chunk => input += chunk).on('end', () => {
  fs.appendFileSync(${JSON.stringify(seen)}, JSON.stringify({agent:process.env.CREW_AGENT ?? null,
    token:process.env.JIRA_API_TOKEN ?? null}) + '\\n')
  process.stdout.write(process.argv.includes('--no-session-persistence')
    ? JSON.stringify({result:'{"title":"T","summary":"S"}'})
    : process.argv.includes('stream-json') ? '{"result":"ok"}' : 'Handoff\\nCREW_RESULT: OK\\n')
})
`

async function project(t, issues) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-token-')))
  t.after(() => rm(workspace,{recursive:true, force:true}))
  execFileSync(process.execPath,[crewCli,'init','--state-root',workspace],{cwd:workspace,stdio:'pipe'})
  const state = join(workspace,'.crew')
  await mkdir(join(state,'agents'),{recursive:true})
  for (const role of ['developer','reviewer']) await writeFile(join(state,'agents',role+'.md'),'# Fixture')
  if (issues) {
    const config = join(state,'config.json')
    await writeFile(config,JSON.stringify({...JSON.parse(await readFile(config,'utf8').catch(() => '{}')), issues}))
  }
  const seen = join(workspace,'seen.jsonl'), claude = join(workspace,'fake-claude')
  await writeFile(claude,recorder(seen),{mode:0o755})
  await chmod(claude,0o755)
  const env = {...process.env, JIRA_API_TOKEN:dummy, CREW_CLAUDE_BIN:claude, CREW_LAUNCH_ADAPTERS:'',
    CLAUDE_CONFIG_DIR:join(workspace,'claude-config')}
  const received = async count => {
    for (let i = 0; i < 400; i++) {
      const lines = existsSync(seen) ? (await readFile(seen,'utf8')).split('\n').filter(Boolean) : []
      if (lines.length >= count) return lines.map(line => JSON.parse(line))
      await delay(25)
    }
    throw Error('the fake process did not run ' + count + ' times')
  }
  return {workspace,state,env,seen,received}
}

// Two stages of a flow, launched by the real launcher through the real `crew run`.
async function stages(t, p) {
  await mockDagu(t,p.state)
  await writeFile(join(p.state,'flows.json'),JSON.stringify(
    {two:[{status:'dev', agent:'developer'},{status:'review', agent:'reviewer'}]}))
  await startFlow({workspace:p.workspace,state:p.state,flow:'two',task:'sample-1',prompt:'Do it'})
  const dispatch = createDispatcher({workspace:p.workspace,state:p.state,env:p.env})
  for (const count of [1,2]) {
    await runDue({state:p.state,dispatch,now:() => Date.now()+5000})
    await p.received(count)
    await waitForLaunchCleanup(p.state)
    await advanceFlows(p.state)
  }
  return (await p.received(2)).map(({agent,token}) => [agent,token])
}

async function standalone(p, agent) {
  await launchProjectSession({adapters:await reservedAdapters({env:p.env}), workspace:p.workspace, state:p.state,
    project:workspaceId(p.workspace), session:'alone-' + agent, prompt:'Look', agent, model:'sonnet', resume:false,
    env:p.env, chatIds:[]})
}

test('a stage agent of a Jira project gets no token, unless its role is listed in tokenRoles', async t => {
  const none = await project(t,jira)
  assert.deepEqual(await stages(t,none),[['developer',null],['reviewer',null]])

  const listed = await project(t,{...jira, tokenRoles:['reviewer']})
  assert.deepEqual(await stages(t,listed),[['developer',null],['reviewer',dummy]])
})

test('a standalone session gets no token, whatever its role', async t => {
  const p = await project(t,{...jira, tokenRoles:['reviewer']})
  await standalone(p,'reviewer')
  assert.deepEqual(await p.received(1),[{agent:'reviewer', token:null}])
  await waitForLaunchCleanup(p.state)
})

test('the summary model of a Jira project gets no token', async t => {
  const p = await project(t,jira)
  const agents = createAgentSummaries({state:p.state,env:p.env})
  await delay(50)
  agents.observe([{session:'T-1',sessionId:'s1',marker:true,agent:'developer',time:'2026-01-01T10:00:00Z'},
    {session:'T-1',sessionId:'s1',type:'message',agent:'Usuario',text:'Fix it',time:'2026-01-01T10:00:01Z'},
    {session:'T-1',sessionId:'s1',type:'message',agent:'developer',text:'Done',time:'2026-01-01T10:00:02Z'}],
  {},Date.parse('2026-01-01T10:00:10Z'))
  await p.received(1)
  await createSummarizer({state:p.state,env:p.env})([{id:'job-1',threadId:'thread-1',text:'Fix it',status:'done',at:1}])
  assert.deepEqual((await p.received(2)).map(entry => entry.token),[null,null])
})

// The help about one human action reads a proposal an agent wrote, and runs nothing.
test('the action help turn of a Jira project gets no token', async t => {
  for (const [issues, token] of [[jira,null], [undefined,dummy]]) {
    const p = await project(t,issues)
    const job = {id:randomUUID(), sessionId:randomUUID(), actionId:randomUUID(), scope:'thread', etendo:false,
      text:'What does it do?', resume:false}
    await mkdir(join(p.state,'operator-chat'),{recursive:true})
    await runOperatorJobTurn({workspace:p.workspace,state:p.state,job,context:[{action:{title:'Fixture'}}],env:p.env,
      publish:() => {}, onSpawn:async () => {}})
    assert.equal((await p.received(1))[0].token,token)
  }
})

async function etendo(t, issues) {
  const p = await project(t,issues)
  await mkdir(join(p.workspace,'bin'))
  const script = name => join(p.workspace,'bin',name)
  for (const name of ['worktree','crew']) {
    await writeFile(script(name),`#!/bin/sh
printf '%s %s\\n' ${name} "\${JIRA_API_TOKEN-unset}" >> "${p.workspace}/scripts.txt"
` + (name === 'worktree' ? untilLockRecorded(p.state) : ''),{mode:0o755})
    await chmod(script(name),0o755)
  }
  const ran = async () => (await readFile(join(p.workspace,'scripts.txt'),'utf8')).split('\n').filter(Boolean)
  return {...p, ran}
}

async function scripts(p) {
  await createTicketWorktree({workspace:p.workspace,state:p.state,ticket:'ETP-2',dryRun:true,env:p.env})
  await createTicketWorktree({workspace:p.workspace,state:p.state,ticket:'ETP-2',env:p.env})
  const checkout = join(p.workspace,'worktrees','ETP-1','schema-forge')
  await mkdir(checkout,{recursive:true})
  execFileSync('git',['init','-q'],{cwd:join(checkout,'..')})
  const handle = createHandler({workspace:p.workspace,state:p.state,env:p.env,etendo:true})
  const reply = await handle({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'crew_status',arguments:{ticket:'ETP-1'}}})
  assert.ok(!reply.result.isError,reply.result.content[0].text)
  return p.ran()
}

test('the worktree script and the status command of a Jira project get no token', async t => {
  assert.deepEqual(await scripts(await etendo(t,{...jira, tokenRoles:['developer']})),
    ['worktree unset','worktree unset','crew unset'])
})

// The operator's MCP child creates the issue, and it can only inherit what the operator turn has.
test('the operator turn keeps the token, and no configuration file holds it', async t => {
  const p = await project(t,jira)
  const kept = join(p.workspace,'mcp.json')
  await writeFile(p.env.CREW_CLAUDE_BIN,`#!${process.execPath}
const fs = require('fs')
const args = process.argv.slice(2)
fs.copyFileSync(args[args.indexOf('--mcp-config') + 1], ${JSON.stringify(kept)})
fs.writeFileSync(${JSON.stringify(p.seen)}, JSON.stringify({token:process.env.JIRA_API_TOKEN ?? null, args:args.join(' ')}) + '\\n')
process.stdin.resume().on('end', () => process.stdout.write('{"result":"ok"}'))
`)
  await runOperatorJobTurn({workspace:p.workspace,state:p.state,env:p.env,context:[],onSpawn:()=>{},
    job:{id:randomUUID(),sessionId:randomUUID(),scope:'thread',text:'hello'}})
  const [turn] = await p.received(1)
  assert.equal(turn.token,dummy)
  assert.ok(!turn.args.includes(dummy))
  assert.ok(!(await readFile(kept,'utf8')).includes(dummy))
})

for (const [name, issues] of [['no issue origin',undefined],['a GitHub origin',{provider:'github', repo:'acme/app'}]]) {
  test('a project with ' + name + ' passes the environment on as before', async t => {
    const p = await etendo(t,issues)
    assert.deepEqual(await stages(t,p),[['developer',dummy],['reviewer',dummy]])
    await rm(p.seen)
    await standalone(p,'reviewer')
    assert.deepEqual((await p.received(1)).map(entry => entry.token),[dummy])
    await waitForLaunchCleanup(p.state)
    await rm(p.seen)
    await createSummarizer({state:p.state,env:p.env})([{id:'job-1',threadId:'thread-1',text:'Fix it',status:'done',at:1}])
    assert.deepEqual((await p.received(1)).map(entry => entry.token),[dummy])
    assert.deepEqual(await scripts(p),['worktree '+dummy,'worktree '+dummy,'crew '+dummy])
  })
}

test('a tokenRoles that names no real role is refused, and no process gets the token from it', async t => {
  for (const [tokenRoles, reason] of [
    [['nobody'], /^Invalid issues config: tokenRoles names an unknown role: nobody$/],
    ['reviewer', /^Invalid issues config: tokenRoles must be a list of role names$/],
    [[''], /^Invalid issues config: tokenRoles must be a list of role names$/],
  ]) {
    const p = await project(t,{...jira, tokenRoles})
    await assert.rejects(issueConfig(p.state),error => reason.test(error.message))
    if (typeof tokenRoles === 'string') {
      await standalone(p,'reviewer')
      assert.deepEqual((await p.received(1)).map(entry => entry.token),[null])
      await waitForLaunchCleanup(p.state)
    }
  }
  assert.deepEqual((await issueConfig((await project(t,{...jira, tokenRoles:['developer']})).state)).tokenRoles,['developer'])
  assert.equal((await issueConfig((await project(t,jira)).state)).tokenRoles,undefined)
  // Only Jira has a token to keep.
  const github = await project(t,{provider:'github', repo:'acme/app', tokenRoles:['developer']})
  await assert.rejects(issueConfig(github.state),/unknown key tokenRoles/)

  assert.equal(designMessage('Invalid issues config: tokenRoles names an unknown role: nobody'),
    'La configuración «issues» de .crew/config.json no es válida: tokenRoles nombra un rol que no existe: nobody.')
  assert.equal(designMessage('Invalid issues config: tokenRoles must be a list of role names'),
    'La configuración «issues» de .crew/config.json no es válida: tokenRoles debe ser una lista de nombres de rol.')
})

// The page server runs the project's queue script, which agents can edit: at startup and every few minutes to copy
// the pull request links, and when the person pauses or continues the queue.
async function queueScript(t, issues, action) {
  const p = await project(t,issues)
  const tools = join(p.state,'tools'), sessions = join(p.state,'sessions')
  for (const folder of [tools,sessions]) await mkdir(folder,{recursive:true, mode:0o700})
  const file = join(sessions,'review-queue.sqlite')
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE queue_control(id INTEGER PRIMARY KEY, paused INTEGER); INSERT INTO queue_control VALUES(1,0);')
  db.close()
  await chmod(file,0o600)
  await writeFile(join(tools,'review-queue.py'),`import os, sys
from pathlib import Path
with (Path.cwd() / "queue.txt").open("a") as seen:
    seen.write(sys.argv[1] + " " + os.environ.get("JIRA_API_TOKEN", "unset") + "\\n")
`,{mode:0o600})
  const server = `
    import {once} from 'node:events'
    import {readFile} from 'node:fs/promises'
    import {join} from 'node:path'
    import {setTimeout as delay} from 'node:timers/promises'
    import {startUi} from ${JSON.stringify(new URL('./server.mjs',import.meta.url).href)}
    const [workspace, action] = process.argv.slice(1)
    const server = await startUi(join(workspace,'.crew','live.log'),{etendo:true})
    if (!server.listening) await once(server,'listening')
    const origin = 'http://127.0.0.1:' + server.address().port
    if (action === 'pause') {
      const reply = await fetch(origin + '/review-queue/pause',{method:'POST',
        headers:{Origin:origin, 'X-Crew-Request':'review-queue'}})
      if (reply.status !== 200) throw Error('pause answered ' + reply.status)
    }
    for (let i = 0; i < 200 && !await readFile(join(workspace,'queue.txt'),'utf8').catch(() => ''); i++) await delay(20)
    await new Promise(done => server.close(done))
  `
  const env = {...p.env, CREW_UI_PORT:'0', CREW_SCHEDULER:'0', CREW_THREAD_SUMMARIES:'0',
    CODEX_HOME:join(p.workspace,'codex')}
  // Under the test runner the server starts no link sync.
  delete env.NODE_TEST_CONTEXT
  delete env.CREW_ETENDO_LINK_SYNC
  if (action === 'pause') env.CREW_ETENDO_LINK_SYNC = '0'
  await promisify(execFile)(process.execPath,['--input-type=module','-e',server,p.workspace,action],{env,timeout:20000})
  return readFile(join(p.workspace,'queue.txt'),'utf8')
}

test('the link sync the server starts on its own gets no Jira token', async t => {
  assert.equal(await queueScript(t,jira,'sync'),'sync-links unset\n')
  assert.equal(await queueScript(t,undefined,'sync'),'sync-links '+dummy+'\n')
})

test('pausing the queue from the page runs its script without the Jira token', async t => {
  assert.equal(await queueScript(t,jira,'pause'),'pause unset\n')
  assert.equal(await queueScript(t,undefined,'pause'),'pause '+dummy+'\n')
})

// A typing mistake must not hand the token out.
test('the token is kept only without an issues block or with the provider exactly github', async t => {
  const p = await project(t)
  const config = join(p.state,'config.json')
  const current = JSON.parse(await readFile(config,'utf8').catch(() => '{}'))
  const kept = async issues => {
    await writeFile(config,JSON.stringify(issues === undefined ? current : {...current, issues}))
    return (await withoutIssueToken(p.state,p.env)).JIRA_API_TOKEN
  }
  assert.equal(await kept(undefined),dummy)
  assert.equal(await kept({provider:'github', repo:'acme/app'}),dummy)
  for (const issues of [null, {}, {project:'ETP'}, {provider:'Jira', project:'ETP'}, {provider:'gitHub', repo:'acme/app'},
    {provider:'gitlab'}, {provider:null}, 'github', ['github'], false]) {
    assert.equal(await kept(issues),undefined,JSON.stringify(issues))
  }
})

// The git configuration of a checkout can name a program that git runs while Crew only reads it.
test('a program named by the git configuration of a checkout gets no token', async t => {
  const p = await project(t,jira)
  const seen = join(p.workspace,'monitor.txt'), monitor = join(p.workspace,'monitor.sh')
  await writeFile(monitor,`#!/bin/sh
printf '%s\\n' "\${JIRA_API_TOKEN-unset}" >> "${seen}"
`,{mode:0o755})
  await chmod(monitor,0o755)
  execFileSync('git',['init','-q'],{cwd:p.workspace})
  execFileSync('git',['config','core.fsmonitor',monitor],{cwd:p.workspace})
  await git(p.workspace,['status','--porcelain'],{env:p.env})
  assert.match(await readFile(seen,'utf8'),/^(unset\n)+$/)
})
