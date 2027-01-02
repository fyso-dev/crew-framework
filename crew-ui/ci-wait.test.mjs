import assert from 'node:assert/strict'
import test from 'node:test'
import { ciFailures, isCiWait, parseCiWait, pollCiWait, verifyCiHead } from './ci-wait.mjs'

const now = 1_000_000
const sha = 'a'.repeat(40)
const otherSha = 'b'.repeat(40)
const request = {repo:'Team/tool',pr:42,sha,check:'Tests',minutes:1}
const marker = request => 'CREW_WAIT_CI: ' + JSON.stringify(request)
const wait = {...request,deadlineMs:now + 60_000,nextCheckMs:now}
const board = {type:'PullRequest',ref:'team/Tool#42',head:sha}
const success = {__typename:'CheckRun',name:'Tests',status:'COMPLETED',conclusion:'SUCCESS'}
const open = {state:'OPEN',headRefOid:sha,statusCheckRollup:[success]}
// The pull request answers `gh pr view`, the commit's check runs answer `gh api`.
const reply = (data, runs = []) => async (_,args) => ({stdout:JSON.stringify(
  args[0] === 'api' ? {total_count:runs.length,check_runs:runs} : data)})
const checkRun = (id, status, conclusion, fields = {}) => ({id,name:'Tests',head_sha:sha,status,conclusion,
  started_at:'2026-12-30T16:0' + id + ':00Z',...fields})

test('parses one final wait request and binds it to the PR when present', () => {
  assert.deepEqual(parseCiWait(['CI is in progress.',marker(request)],board,now),wait)
  assert.deepEqual(parseCiWait([marker(request)],undefined,now),wait)
  assert.deepEqual(parseCiWait([marker(request)],{type:'Issue',ref:'team/tool#19'},now),wait)
  const escaped = {...request,check:'Tests: "Linux"'}
  assert.equal(parseCiWait([marker(escaped)],board,now).check,escaped.check)
  for (const mismatch of [{ref:'other/tool#42'},{ref:'team/tool#19'},{head:otherSha},{head:undefined}]) {
    assert.throws(() => parseCiWait([marker(request)],{...board,...mismatch},now),/Invalid CI wait request/)
  }
  assert.equal(parseCiWait([marker(request)],{...board,head:otherSha},now,{allowHeadChange:true}).sha,sha)
  assert.throws(() => parseCiWait([marker(request)],{...board,ref:'other/tool#42'},now,{allowHeadChange:true}))
})

test('rejects ambiguous output, unsupported fields and malformed wait targets', () => {
  const record = marker(request)
  const records = [
    [], [record,record], [record,''], [record,'CREW_RESULT: WAIT_CI'],
    ['CREW_EVIDENCE: {}',record], ['CREW_APPROVAL_REQUEST: {}',record],
    ['  crew_wait_ci : {}',record], ['CREW_WAIT_CI:{}'], ['  '+record],
    [record.replace('"pr":42','"pr":42,"\\u0070r":42')],
    [record.replace('{','{'+' '.repeat(4096))],
    ...[
      {repo:'https://github.com/team/tool'}, {repo:'--flag/tool'}, {repo:'team/..'}, {repo:'team/tool\n'},
      {pr:'42'}, {pr:0}, {pr:42.5}, {pr:2_147_483_648},
      {sha:sha.toUpperCase()}, {sha:sha+'\n'}, {sha:'abc'},
      {check:''}, {check:' Tests'}, {check:'a'.repeat(151)}, {check:'Tests\u0000'},
      {minutes:0}, {minutes:181}, {minutes:1.5}, {minutes:'1'},
      {minutes:{}}, {minutes:undefined}, {session:'other'}, {role:'supervisor'},
    ].map(fields => [marker({...request,...fields})]),
  ]
  for (const lines of records) {
    assert.throws(() => parseCiWait(lines,undefined,now),/Invalid CI wait request/,JSON.stringify(lines).slice(0,250))
  }
  assert.throws(() => parseCiWait([record],undefined,Number.MAX_SAFE_INTEGER),/Invalid CI wait request/)
})

test('validates persisted targets and timing before polling', async () => {
  let calls = 0
  const read = async (...args) => { calls++; return reply(open)(...args) }
  assert.equal(isCiWait({...wait,attemptId:'internal'},board),true)
  assert.equal(isCiWait(wait,{...board,head:otherSha}),false)
  for (const values of [{nextCheckMs:now-1},{nextCheckMs:wait.deadlineMs+1},{deadlineMs:Infinity},{repo:'-unsafe'}]) {
    const invalid = {...wait,...values}
    assert.equal(isCiWait(invalid),false)
    await assert.rejects(pollCiWait(invalid,now,read),/Invalid stored CI wait/)
  }
  assert.deepEqual(await pollCiWait({...wait,nextCheckMs:now+30_000},now,read),
    {status:'pending',nextCheckMs:now+30_000})
  assert.deepEqual(await pollCiWait(wait,wait.deadlineMs,read),{status:'timeout',conclusion:'DEADLINE_EXCEEDED'})
  assert.equal(calls,0)
})

test('reads the explicit PR with bounded async options and passes only a successful named check', async () => {
  const invocations = []
  const read = async (...args) => {
    invocations.push(args)
    return reply(open)(...args)
  }
  assert.deepEqual(await pollCiWait(wait,now,read),{status:'passed',conclusion:'SUCCESS'})
  assert.equal(invocations.length,2)
  assert.deepEqual(invocations[1][1],['api','--method','GET','repos/Team/tool/commits/' + sha + '/check-runs',
    '--raw-field','check_name=Tests','--raw-field','per_page=100'])
  const [program,args,options] = invocations[0]
  assert.equal(program,'gh')
  assert.deepEqual(args,['pr','view','42','--repo','Team/tool','--json','headRefOid,state,statusCheckRollup'])
  assert.equal(options.timeout,15_000)
  assert.equal(options.env.GH_HOST,'github.com')
  assert.equal(options.env.GH_PROMPT_DISABLED,'1')
  assert.deepEqual(await pollCiWait(wait,now,reply({...open,statusCheckRollup:[
    {__typename:'StatusContext',context:'Tests',state:'SUCCESS'}
  ]})),{status:'passed',conclusion:'SUCCESS'})
})

test('reports only whitelisted outcomes and classifies stale or closed PRs', async () => {
  const outcomes = [
    [{...open,statusCheckRollup:[{...success,conclusion:'FAILURE'}]},'failed','FAILURE'],
    [{...open,statusCheckRollup:[{context:'Tests',state:'ERROR'}]},'failed','ERROR'],
    [{...open,headRefOid:otherSha},'stale','HEAD_CHANGED'],
    [{...open,state:'CLOSED'},'closed','CLOSED'],
    [{...open,state:'MERGED'},'closed','MERGED'],
  ]
  for (const [data,status,conclusion] of outcomes) {
    assert.deepEqual(await pollCiWait(wait,now,reply(data)),{status,conclusion})
  }
})

test('keeps missing, ambiguous, malformed, and unavailable evidence pending', async () => {
  const unavailable = async () => { throw Error('GitHub rate limited credentials') }
  const checks = [
    null, [], [{...success,name:'Unrelated'}], [{...success,name:'tests'}],
    [{...success,status:'IN_PROGRESS'}], [{...success,conclusion:'UNKNOWN'}],
    [success,{...success,workflowName:'Other workflow'}],
    [success,{context:'Tests',state:'SUCCESS'}],
    [success,null], [{...success,context:'Tests'}],
  ]
  for (const read of [
    ...checks.map(statusCheckRollup => reply({...open,statusCheckRollup})),
    reply({...open,state:'UNKNOWN'}), reply({...open,headRefOid:'unknown'}),
    async () => ({stdout:'bad JSON'}), unavailable,
  ]) {
    assert.deepEqual(await pollCiWait(wait,now,read),{status:'pending',nextCheckMs:now+30_000})
  }
  assert.deepEqual(await pollCiWait(wait,wait.deadlineMs-5_000,unavailable),
    {status:'pending',nextCheckMs:wait.deadlineMs})
})

test('rechecks the exact open PR head at dispatch without reading checks', async () => {
  let args
  const read = async (program,query) => {
    args = query
    return reply({state:'OPEN',headRefOid:sha})(program,query)
  }
  assert.equal(await verifyCiHead(wait,read),'current')
  assert.deepEqual(args,['pr','view','42','--repo','Team/tool','--json','headRefOid,state'])
  assert.equal(await verifyCiHead(wait,reply({...open,headRefOid:otherSha})),'stale')
  assert.equal(await verifyCiHead(wait,reply({state:'MERGED'})),'closed')
  assert.equal(await verifyCiHead(wait,reply({state:'OPEN'})),'unknown')
  args = undefined
  assert.equal(await verifyCiHead({...wait,pr:0},read),'unknown')
  assert.equal(args,undefined)
})

test('a run the pull request rollup leaves out, such as a dispatched one, is read from the commit', async () => {
  const workers = {__typename:'CheckRun',name:'Workers Builds',status:'COMPLETED',conclusion:'SUCCESS'}
  const poll = (rollup,runs) => pollCiWait(wait,now,reply({...open,statusCheckRollup:rollup},runs))
  const passed = {status:'passed',conclusion:'SUCCESS'}, pending = {status:'pending',nextCheckMs:now+30_000}
  assert.deepEqual(await poll([workers],[checkRun(1,'completed','success')]),passed)
  assert.deepEqual(await poll([],[checkRun(1,'completed','failure')]),{status:'failed',conclusion:'FAILURE'})
  for (const status of ['queued','in_progress','waiting'])
    assert.deepEqual(await poll([success],[checkRun(1,'completed','success'),checkRun(2,status,null)]),pending)
  // The latest one decides; a skipped one says nothing when another ran.
  assert.deepEqual(await poll([],[checkRun(2,'completed','failure'),checkRun(1,'completed','success')]),{status:'failed',conclusion:'FAILURE'})
  assert.deepEqual(await poll([],[checkRun(1,'completed','failure'),checkRun(2,'completed','success')]),passed)
  assert.deepEqual(await poll([],[checkRun(1,'completed','success'),checkRun(2,'completed','skipped')]),passed)
  assert.deepEqual(await poll([],[checkRun(1,'completed','skipped')]),{status:'failed',conclusion:'SKIPPED'})
  // Another check name or commit is not evidence.
  assert.deepEqual(await poll([workers],[checkRun(1,'completed','success',{name:'tests'}),
    checkRun(2,'completed','success',{head_sha:otherSha})]),pending)
  // A commit status of the same name: any failure stands.
  const status = state => ({__typename:'StatusContext',context:'Tests',state})
  assert.deepEqual(await poll([status('FAILURE')],[checkRun(1,'completed','success')]),{status:'failed',conclusion:'FAILURE'})
  assert.deepEqual(await poll([status('PENDING')],[checkRun(1,'completed','success')]),pending)
  assert.deepEqual(await poll([status('SUCCESS')],[checkRun(1,'completed','success')]),passed)
})

test('check runs that cannot be read, or not all of them, keep the wait pending', async () => {
  const pending = {status:'pending',nextCheckMs:now+30_000}
  for (const answer of [{},{check_runs:null},{total_count:101,check_runs:[checkRun(1,'completed','success')]},
    {total_count:1,check_runs:[{name:'Tests'}]}])
    assert.deepEqual(await pollCiWait(wait,now,async (_,args) => ({stdout:JSON.stringify(args[0] === 'api' ? answer : open)})),pending)
  assert.deepEqual(await pollCiWait(wait,now,async (_,args) => {
    if (args[0] === 'api') throw Error('rate limited')
    return {stdout:JSON.stringify(open)}
  }),pending)
})

// A wait for every check of the commit: check runs by page, then commit statuses.
const allWait = {repo:'Team/tool',pr:42,sha,all:['Tests'],minutes:1,deadlineMs:now + 60_000,nextCheckMs:now}
const commit = ({runs = [], statuses = [], total = runs.length, head = sha} = {}) => async (_,args) => {
  const path = args[3] ?? ''
  const page = Number(args.at(-1).split('=')[1])
  return {stdout:JSON.stringify(args[0] === 'pr' ? {state:'OPEN',headRefOid:head}
    : path.endsWith('/check-runs') ? {total_count:total,check_runs:runs.slice((page - 1) * 100,page * 100)}
    : {total_count:statuses.length,statuses})}
}
const ran = (name, conclusion, id = 1) => checkRun(id,conclusion ? 'completed' : 'in_progress',conclusion,{name})

test('only Crew\'s own stage may ask for every check of a commit', () => {
  const asked = {repo:'Team/tool',pr:42,sha,all:['Tests'],minutes:1}
  assert.deepEqual(parseCiWait([marker(asked)],undefined,now,{allChecks:true}),
    {...asked,deadlineMs:now + 60_000,nextCheckMs:now})
  assert.throws(() => parseCiWait([marker(asked)],undefined,now),/Invalid CI wait request/)
  for (const fields of [{all:'Tests'},{all:['Tests','Tests']},{all:[' Tests']},{check:'Tests'}])
    assert.throws(() => parseCiWait([marker({...asked,...fields})],undefined,now,{allChecks:true}),/Invalid CI wait request/)
})

test('every check of a commit is green only after two polls agree, and nothing unknown is green', async () => {
  const pending = {status:'pending',nextCheckMs:now+30_000}
  const green = {runs:[ran('Tests','success'),ran('Docs','skipped',2)]}
  const first = await pollCiWait(allWait,now,commit(green))
  assert.equal(first.status,'pending')
  assert.deepEqual(await pollCiWait({...allWait,seen:first.seen},now,commit(green)),{status:'passed',conclusion:'SUCCESS'})
  // A check that appears late starts the count again.
  const late = await pollCiWait({...allWait,seen:first.seen},now,commit({runs:[...green.runs,ran('Lint','success',3)]}))
  assert.equal(late.status,'pending')
  assert.notEqual(late.seen,first.seen)
  for (const [answer,waiting] of [
    [{},['ningún control publicado','Tests']],
    [{runs:[ran('Tests','success'),ran('Lint',null,2)]},['Lint']],
    [{runs:[ran('Lint','success')]},['Tests']],
    [{runs:[ran('Tests','skipped')]},['Tests']],
    [{runs:[ran('Tests','success')],statuses:[{context:'deploy',state:'pending'}]},['deploy']],
  ]) assert.deepEqual(await pollCiWait(allWait,now,commit(answer)),{...pending,waiting},JSON.stringify(answer))
  // A partial page, or an answer that cannot be read, says nothing.
  assert.deepEqual(await pollCiWait(allWait,now,commit({...green,total:3})),pending)
  assert.deepEqual(await pollCiWait(allWait,now,async (_,args) => {
    if (args[0] === 'api') throw Error('rate limited')
    return commit()(_,args)
  }),pending)
  const many = Array.from({length:101},(_,n) => ran('Job ' + n,n === 100 ? 'failure' : 'success',n + 1))
  const failed = {status:'failed',conclusion:'FAILURE'}
  assert.deepEqual(await pollCiWait(allWait,now,commit({runs:many})),failed)
  assert.deepEqual(await pollCiWait(allWait,now,commit({runs:green.runs,statuses:[{context:'deploy',state:'error'}]})),failed)
  // A rerun decides by its latest result.
  assert.equal((await pollCiWait(allWait,now,commit({runs:[ran('Tests','failure',1),ran('Tests','success',2)]}))).status,'pending')
  assert.deepEqual(await pollCiWait(allWait,now,commit({...green,head:otherSha})),{status:'stale',conclusion:'HEAD_CHANGED'})
  assert.deepEqual(await pollCiWait(allWait,allWait.deadlineMs,commit(green)),{status:'timeout',conclusion:'DEADLINE_EXCEEDED'})
})

const from = (app, suite) => ({app:{id:app},check_suite:{id:suite}})
const run = (id, conclusion, app, suite) => checkRun(id,'completed',conclusion,from(app,suite))

test('a check of another app or suite with the same name cannot hide a failure', async () => {
  for (const [app,suite] of [[2,20],[1,20]]) {
    const failure = run(1,'failure',1,10), success = run(2,'success',app,suite)
    const early = run(1,'success',1,10), late = run(2,'failure',app,suite)
    for (const runs of [[failure,success],[success,failure],[early,late]])
      assert.deepEqual(await pollCiWait(allWait,now,commit({runs})),{status:'failed',conclusion:'FAILURE'})
  }
  // A rerun stays in its suite. A new suite of a known name starts the count again.
  const rerun = {runs:[run(1,'failure',1,10),run(2,'success',1,10)]}
  const first = await pollCiWait(allWait,now,commit(rerun))
  assert.equal((await pollCiWait({...allWait,seen:first.seen},now,commit(rerun))).status,'passed')
  const added = {runs:[...rerun.runs,run(3,'success',2,20)]}
  assert.equal((await pollCiWait({...allWait,seen:first.seen},now,commit(added))).status,'pending')
})

test('a base failure covers only as many failures of the same app as it has', async () => {
  const base = 'b'.repeat(40)
  const failures = async (head, onBase) => ciFailures(allWait,async (_,args) => {
    const path = args[3] ?? ''
    const runs = path.includes(base) ? onBase.map(row => ({...row,head_sha:base})) : head
    return {stdout:args[0] === 'pr' ? JSON.stringify({baseRefName:'main'})
      : path.endsWith('/branches/main') ? JSON.stringify({commit:{sha:base}})
      : path.endsWith('/check-runs') ? JSON.stringify({total_count:runs.length,check_runs:runs})
      : path.endsWith('/status') ? JSON.stringify({total_count:0,statuses:[]}) : ''}
  })
  const head = [run(1,'failure',1,10),run(2,'success',2,20)]
  for (const onBase of [[run(3,'failure',2,30)],[run(3,'success',1,30),run(4,'failure',2,40)],[]]) {
    const found = await failures(head,onBase)
    assert.deepEqual([found.failed.map(check => check.name),found.inherited],[['Tests'],[]])
  }
  assert.deepEqual(await failures(head,[run(3,'failure',1,30)]),{failed:[],inherited:['Tests']})
  const both = [run(1,'failure',1,10),run(2,'failure',1,20)]
  assert.equal((await failures(both,[run(3,'failure',1,30)])).failed.length,1)
})

test('a moved head is never passed by the runs of the old commit', async () => {
  let calls = 0
  const read = async (...args) => { calls++; return reply({...open,headRefOid:otherSha},[checkRun(1,'completed','success')])(...args) }
  assert.deepEqual(await pollCiWait(wait,now,read),{status:'stale',conclusion:'HEAD_CHANGED'})
  assert.equal(calls,1)
})
