import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, mkdir, writeFile, rm, cp, symlink, readFile } from 'node:fs/promises'
import { spawnSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { runInNewContext } from 'node:vm'
import { progress } from './progress.mjs'
import { resolveClaude, bindRuns, linkListeners } from './links.mjs'
import {dashboardSource} from './dashboard-source.mjs'

const start = {time:'2026-12-14T10:00:00Z',action:'schema-push',type:'activity',text:'START',session:'ETP-1',agent:'workflow'}
test('legacy matching rejects ambiguous launches and exact binding wins', () => {
  const time = '2026-12-14T10:00:04Z'
  assert.equal(resolveClaude([start],null,'ETP-1',time,'abc'),start)
  assert.equal(resolveClaude([start,start],null,'ETP-1',time,'abc'),null)
  assert.equal(resolveClaude([start],null,'ETP-10',time,'abc'),null)
  const bound = {...start,boundId:'abc',run:'one'}
  assert.equal(resolveClaude([bound,start],null,'other prompt',time,'abc'),bound)
  assert.equal(resolveClaude([bound],'ETP-2','ETP-1',time,'abc'),null)
})
test('overlapping publication, interruption and retry are distinct from independent review', () => {
  const [ticket] = progress([start,{...start,action:'schema-review'}, {...start,action:'schema-base-and-push'},
    {...start,time:'2026-12-14T10:00:05Z',text:'FAIL exit=143 5000ms'}, {...start,time:'2026-12-14T10:00:06Z'}])
  assert.equal(ticket.steps[0].exit,'143')
  assert.equal(ticket.steps[1].overlap.length,0)
  assert.deepEqual(ticket.steps[2].overlap,['schema-push'])
  assert.equal(ticket.steps[3].retry,true)
})
test('simultaneous threads keep their exact conversation links without guessing a run', () => {
  const session = 'fyso-business-661', agent = 'developer'
  const event = (action, seconds, text, requested) => ({
    type:'activity', session, agent, action, time:'2026-12-14T10:00:' + seconds + 'Z', text, requested,
  })
  const inputs = [
    event('listen','00','START'), event('developer-661','01','START executor=process',true),
    event('listen','02','START'), event('developer-661-other','03','START executor=process',true),
    event('developer-661-other','04','END exit=0 1000ms',true), event('listen','05','END exit=0 3000ms'),
    event('developer-661','06','END exit=0 5000ms',true), event('listen','07','END exit=0 7000ms'),
  ]
  const bindings = new Map([['first',0],['second',2]].map(([id,index]) =>
    [id,{id,session,agent,starts:new Set([inputs[index].time])}]))
  const linked = linkListeners(inputs,bindings,new Set([session + '/first',session + '/second']))
  assert.deepEqual(linked.filter(event => event.conversationId).map(event => [event.action,event.conversationId]),
    [['listen','first'],['listen','second']])
  const markers = [...bindings.values()].map(({id,starts}) => ({
    ...event('Sesión','00','Conversación local'), marker:true, time:[...starts][0], sessionId:id, provider:'Codex',
  }))
  const [ticket] = progress([...linked,...markers],{etendo:false})
  assert.deepEqual(ticket.steps.map(({action,conversationId}) => [action,conversationId]),
    [['developer-661',undefined],['developer-661-other',undefined]])
  assert.deepEqual(ticket.conversations.map(({id}) => id),['first','second'])
  const partial = linkListeners(inputs.slice(0,3),bindings,new Set([session + '/first']))
  assert.equal(partial[1].conversationId,undefined)
  const parallel = [inputs[1], {...inputs[1]}, inputs[6]]
  assert.ok(progress(parallel,{etendo:false})[0].steps.every(step => !step.end))
})
test('listener lifecycle does not count as execution progress in either UI mode', () => {
  const listener = {...start,action:'listen'}
  const end = {...listener,text:'END exit=0 1000ms',time:'2026-12-14T10:00:01Z'}
  assert.deepEqual(progress([listener,end]),[])
  assert.deepEqual(progress([listener,end],{etendo:false}),[])
})
test('actual adapter binds Claude and Codex IDs and blocks a concurrent publisher', async t => {
  const root = await mkdtemp(join(tmpdir(),'crew-adapter-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const dir = join(root,'bin/crew-ui')
  const modules = join(root,'.crew/toolchain/node_modules')
  const framework = join(modules,'@fyso-dev/crew-framework')
  await mkdir(framework,{recursive:true})
  await mkdir(dir,{recursive:true})
  for (const file of ['entry.mjs','progress.mjs','improvement.mjs','links.mjs','run-label.mjs','launch.py','guard.py',
    'token-background.mjs','advice.mjs']) {
    await cp(new URL(file,import.meta.url),join(dir,file))
  }
  await cp(new URL('../tools/live-log.mjs',import.meta.url),join(root,'bin/tools/live-log.mjs'))
  const cli = join(root,'crew')
  await symlink(join(dir,'entry.mjs'),cli)
  await writeFile(join(framework,'crew.mjs'),`#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
const [, , , , , , cwd, label, program, ...args] = process.argv
console.log(label)
const result = spawnSync(program, args, {cwd, stdio:'inherit'})
process.exitCode = result.status ?? 1
`,{mode:0o700})
  const claude = join(root,'claude')
  const codex = join(root,'codex')
  const id = '11111111-1111-4111-8111-111111111111'
  await writeFile(claude,'#!/bin/sh\necho "$2"\n',{mode:0o700})
  await writeFile(codex,'#!/bin/sh\necho \'{"type":"thread.started","thread_id":"' + id + '"}\'\n',{mode:0o700})
  const opts = {cwd:root,env:{...process.env,CREW_SESSION:'ETP-1'},encoding:'utf8'}
  const args = ['run','--state-root',root,'--cwd',root]
  const git = (...args) => {
    const result = spawnSync('git',args,opts)
    assert.equal(result.status,0,result.stderr)
  }
  git('init','-q')
  for (const command of [[claude,'-p','test'],[claude,'--resume',id],[codex,'exec','--json']]) {
    const result = spawnSync(cli,[...args,'review',...command],opts)
    assert.equal(result.status,0,result.stderr)
    const [action,value] = result.stdout.trim().split('\n')
    const [event] = await bindRuns([{...start,action}],join(root,'.crew'))
    assert.equal(event.action,'review')
    assert.equal(event.boundId, command[1] === '-p' ? value : id)
  }
  const plan = {id:'test-01',created:Date.now(),status:'trial',key:'workflow/claude-sonnet/development',
    kind:'overlap',before:{hits:2,runs:3,failures:0},tickets:[]}
  const legacy = {...plan,id:'test-02',key:'workflow/claude-sonnet/delivery',before:{hits:2},tickets:[]}
  await writeFile(join(root,'.crew/optimization/improvements.json'),JSON.stringify([plan,legacy]))
  await writeFile(claude,'#!/bin/sh\necho "$2"\necho "$3"\n',{mode:0o700})
  const env = {...opts.env,CREW_AGENT:'workflow',CREW_MODEL:'claude-sonnet'}
  for (const label of ['schema-fix','schema-publish','schema-review']) {
    const result = spawnSync(cli,[...args,label,claude,'--print','test'],{...opts,env})
    assert.equal(result.status,0,result.stderr)
    const [action,,flag] = result.stdout.trim().split('\n')
    const [event] = await bindRuns([{...start,action}],join(root,'.crew'))
    const eligible = label === 'schema-fix'
    assert.equal(flag === '--append-system-prompt',eligible)
    assert.equal(event.experiment,eligible ? plan.id : null)
  }
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','fixture','--allow-empty')
  git('remote','add','origin','git@github.com:fixture/example.git')
  const linked = join(root,'worktrees','ETP-1','linked worktree')
  await mkdir(join(linked,'..'),{recursive:true})
  const independent = join(root,'independent')
  git('worktree','add','-qd',linked)
  git('init','-q',independent)
  git('-C',independent,'remote','add','origin','https://github.com/fixture/example.git')
  const stubGit = join(independent,'git')
  await writeFile(stubGit,'#!/bin/sh\nprintf "%s\\n" "$@"\n',{mode:0o700})
  async function hold(...args) {
    const child = spawn(cli,args,opts)
    const exited = once(child,'exit')
    t.after(()=>child.stdin.end())
    let ready = ''
    for await (const chunk of child.stdout) {
      ready += chunk
      if (ready.includes('ready\n')) break
    }
    assert.match(ready,/ready/)
    return async () => {
      child.stdin.end('done\n')
      assert.equal((await exited)[0],0)
    }
  }
  const releasePublisher = await hold(...args,'schema-hooks-push','sh','-c','echo ready; read line')
  const run = (cwd,label,command=['true'],extra={}) => spawnSync(cli,
    ['run','--state-root',root,'--cwd',cwd,label,...command],{...opts,...extra,timeout:4000})
  const alias = run(linked,'publish-verified-stable-pin')
  const direct = run(independent,'mechanical-step',[stubGit,'-C',linked,'push','origin','HEAD'])
  assert.deepEqual([alias.status,direct.status],[75,75],
    `concurrent attempts reaching the child: ${[alias,direct].filter(result=>result.status === 0).length}/2`)
  assert.equal(run(independent,'schema-hooks-push').status,0)
  assert.equal(run(linked,'schema-hooks-push',['true'],{env:{...opts.env,CREW_SESSION:'ETP-2'}}).status,0)
  assert.equal(run(linked,'schema-ci-watch').status,0)
  assert.equal(run(linked,'schema-review').status,0)
  await releasePublisher()
  const retry = run(linked,'mechanical-step',[stubGit,'push','origin','HEAD'])
  assert.equal(retry.status,0,retry.stderr)
  assert.match(retry.stdout,/push\norigin\nHEAD\n$/)
  assert.doesNotMatch(retry.stdout,/--no-verify/)

  const stubGh = join(independent,'gh')
  await writeFile(stubGh,'#!/bin/sh\ncase "$*" in *--interval*) echo ready; read line ;; esac\n',{mode:0o700})
  const remoteWatch = [stubGh,'pr','checks','42','--repo','Fixture/Example','--watch']
  const releaseWatcher = await hold(...args,'example-ci-watch',...remoteWatch,'--interval','30')
  assert.equal(run(linked,'other-ci-watch').status,75)
  assert.equal(run(linked,'mechanical-step',remoteWatch).status,75)
  assert.equal(run(independent,'mechanical-step',remoteWatch).status,0)
  const unrelatedRemote = [stubGh,'pr','checks','42','-R','Fixture/Other','--watch']
  assert.equal(run(root,'example-ci-watch',unrelatedRemote).status,0)
  assert.equal(run(linked,'publish-verified-stable-pin',['false']).status,1)
  await releaseWatcher()

  const log = await readFile(join(root,'.crew/live.log'),'utf8')
  assert.equal(log.match(/BLOCKED duplicate/g)?.length,4)
  assert.equal(progress([{...start,text:'BLOCKED duplicate'}])[0].blocked.length,1)

  // Run the scheduled entry point with its unrelated role audit stubbed, so
  // this fixture cannot inspect any provider transcripts or touch real state.
  await writeFile(join(dir,'lifecycle.mjs'),'export const refreshRoles = () => ({roles:[]})')
  await writeFile(join(dir,'token-audit.mjs'),'throw new Error("Unexpected audit in delivery fixture")')
  const scan = spawnSync(process.execPath,[join(dir,'token-background.mjs'),root,'scan'],opts)
  assert.equal(scan.status,0,scan.stderr)
  const delivery = JSON.parse(await readFile(join(root,'.crew/optimization/delivery-report.json')))
  assert.equal(delivery.before,null)
  const published = delivery.scopes.find(scope=>scope.operation === 'publish')
  assert.deepEqual(published.after,{started:4,passed:3,failed:1,incomplete:0,blocked:2})
  const watched = delivery.scopes.find(scope=>scope.operation === 'ci')
  assert.deepEqual(watched.after,{started:2,passed:2,failed:0,incomplete:0,blocked:2})
  assert.doesNotMatch(JSON.stringify(delivery),/linked worktree|Fixture|origin|HEAD/)

  const page = dashboardSource
  const render = page.slice(page.indexOf('let optimizationSignature'),page.indexOf('let crewSignature'))
  const output = []
  const box = {append:(...items)=>output.push(...items),replaceChildren:(...items)=>output.splice(0,output.length,...items)}
  runInNewContext(render + '\nrenderOptimization()',{
    all:[],optimization:{delivery,reports:[]},document:{querySelector:()=>box},
    element:(_tag,text)=>({text,append(...items) { this.children = items }}),
  })
  const visible = JSON.stringify(output)
  assert.match(visible,/Acción automática/)
  assert.match(visible,/Antes · Sin línea base comparable/)
  assert.match(visible,/4 duplicados bloqueados/)
  assert.match(visible,/1 fallidas/)
})
