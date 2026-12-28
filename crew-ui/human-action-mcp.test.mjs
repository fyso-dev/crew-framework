// The proposal tool: every role may propose and nothing more, identity comes only from verified Crew records,
// and the operator reads a bounded, per-task view of the queue that never turns a proposal into proof.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { listHumanActions } from './human-actions.mjs'
import { clean, humanActionDefinition, summarizeActions } from './human-action-mcp.mjs'
import { kinds, maxPreconditions, proposalFields } from './human-action-schema.mjs'
import { createHandler } from './mcp-crew.mjs'
import { area, callerDirectory, crewToolList, humanActionTool, recordSession, stewardToolList, writeJson, writeLaunchRecord } from './operator.mjs'
import { processIdentity } from './processes.mjs'

const cli = join(fileURLToPath(new URL('..', import.meta.url)), 'crew.mjs')
const uuid = '11111111-2222-4333-8444-555555555555'
const other = '99999999-2222-4333-8444-555555555555'
const cleanEnv = () => {
  const env = {...process.env}
  for (const name of ['CREW_SESSION', 'CREW_AGENT', 'CREW_MODEL', 'CREW_STATE_ROOT', 'CREW_CLI', 'CREW_DELEGATING', 'CREW_EVOLVING', 'CREW_LAUNCH_ADAPTERS', 'CREW_REQUIRE_CWD_WITHIN']) delete env[name]
  return env
}

async function project() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'human-mcp-')))
  const workspace = join(root, 'ws')
  await mkdir(join(workspace, '.crew', 'agents'), {recursive:true})
  execFileSync(process.execPath, [cli, 'init'], {cwd:workspace, stdio:'pipe', env:cleanEnv()})
  await writeFile(join(workspace, '.crew', 'agents', 'developer.md'), '# role\n')
  const state = join(workspace, '.crew')
  const verified = async () => (await processIdentity(process.pid)).started
  return {root, workspace, state, close:() => rm(root, {recursive:true, force:true}),
    // Replaces who Crew's own records say this process is. Only one identity exists at a time.
    async reset() { await rm(join(state, 'operator-chat', 'launches'), {recursive:true, force:true}); await rm(callerDirectory(state), {recursive:true, force:true}) },
    async session(ticket, agent = 'developer', sessionId = uuid, adapter = 'generic', extra = {}) {
      await this.reset()
      await writeLaunchRecord(state, {ticket, sessionId, pid:process.pid, started:await verified(), adapter, agent, model:'sonnet', ...extra})
    },
    async operator(sessionId = uuid, extra = {}) {
      await this.reset()
      await writeJson(join(callerDirectory(state), process.pid + '.json'), {kind:'operator', pid:process.pid, started:await verified(), sessionId, ticket:'', ...extra})
    },
    // A running operator thread: its caller record and the queued job that proves its session.
    async jobOperator(sessionId = uuid) {
      await this.operatorJobs(sessionId)
      await this.operator(sessionId, {jobThread:true, scope:'thread'})
    },
    async operatorJobs(sessionId) {
      const job = {id:other, thread:other, scope:'thread', sessionId, status:'done', at:Date.now(), tools:[], text:'queued work'}
      await writeJson(join(area(state), 'jobs.json'), {workspace, jobs:sessionId ? [job] : [], sessions:sessionId ? [sessionId] : []})
    },
    workspace, handler:(options = {}) => createHandler({workspace, state, ...options}),
    queue:() => listHumanActions({workspace, state}),
  }
}

let counter = 0
const proposal = (extra = {}) => ({task:'work', title:'Check the console', why:'The owner must look at it', kind:'manual',
  payload:{instructions:'Look at the console number ' + ++counter}, expectedProof:'The owner records what they saw', expiresAt:'2099-01-01T00:00:00Z', ...extra})
const call = (handle, name, args = {}) => handle({jsonrpc:'2.0', id:1, method:'tools/call', params:{name, arguments:args}}).then(response => response.result)
const names = async handle => (await handle({jsonrpc:'2.0', id:1, method:'tools/list'})).result.tools.map(tool => tool.name)
const data = result => JSON.parse(result.content[0].text)

test('every role configured in Crew may propose (human_action_propose), and no tool approves, rejects, decides or runs a proposal', async t => {
  const p = await project()
  t.after(p.close)
  const modes = {
    operator:{mode:'operator'}, 'operator in Etendo':{mode:'operator', etendo:true}, steward:{mode:'steward'}, 'steward in Etendo':{mode:'steward', etendo:true},
    readonly:{mode:'readonly', ticket:'work'}, supervisor:{mode:'supervisor', ticket:'sup'}, flow:{mode:'flow', ticket:'work'},
  }
  for (const [label, options] of Object.entries(modes)) {
    const handle = p.handler(options)
    const listed = await names(handle)
    assert.deepEqual(listed.filter(name => name.includes('human')), ['human_action_propose'], label)
    assert.equal(listed.some(name => /approve|reject|decide|confirm|execute/.test(name)), false, label)
    for (const alias of ['human_action_approve', 'human_action_run', 'human_action_reject', 'human_action_decide', 'human_action_confirm', 'human_actions_run', 'crew_actions_run'])
      assert.equal((await call(handle, alias, {id:uuid})).isError, true, label + ' ' + alias)
  }
  assert.deepEqual(await names(p.handler({mode:'flow', ticket:'work'})), ['crew_status', 'human_action_propose'])
  assert.ok((await names(p.handler({mode:'supervisor', ticket:'sup'}))).includes('crew_set_flow_after'), 'supervisors keep their own capability')
  assert.equal((await names(p.handler({mode:'readonly', ticket:'work'}))).includes('crew_start_project_session'), false, 'regular sessions stay read-only')
  assert.deepEqual((await p.queue()), [], 'listing tools stores nothing')
  for (const list of [crewToolList(true), crewToolList(false), stewardToolList(true), stewardToolList(false)])
    assert.equal(list.filter(name => name === humanActionTool).length, 1)
  // The advertised tool is the queue's own schema: same fields, same required set, same kinds and limits.
  const {properties, required} = humanActionDefinition.inputSchema
  assert.deepEqual(Object.keys(properties).sort(), [...proposalFields].sort())
  assert.deepEqual([...required].sort(), proposalFields.filter(field => field !== 'preconditions').sort())
  assert.deepEqual(properties.kind.enum, [...kinds])
  assert.equal(properties.preconditions.maxItems, maxPreconditions)
  assert.deepEqual(properties.preconditions.items.properties.kind.enum, ['git-head', 'command'])
  assert.equal('type' in properties.preconditions.items.properties, false, 'preconditions are identified by kind, not type')
  assert.equal(humanActionDefinition.inputSchema.additionalProperties, false)
})

test('advertised preconditions are accepted by the queue and anything outside the schema is not, with nothing queued by a refusal', async t => {
  const p = await project()
  t.after(p.close)
  await p.jobOperator()
  const handle = p.handler({mode:'operator', chatSession:uuid})
  const sha = 'a'.repeat(40)
  const ok = await call(handle, 'human_action_propose', proposal({preconditions:[{kind:'git-head', cwd:'.', sha}, {kind:'command', argv:['git', 'status'], cwd:'.', expectedStdout:'ok'}]}))
  assert.equal(ok.isError, undefined, ok.content[0].text)
  const many = Array.from({length:maxPreconditions}, (_, index) => ({kind:'git-head', cwd:'.', sha:String(index).repeat(40)}))
  assert.equal((await call(handle, 'human_action_propose', proposal({preconditions:many}))).isError, undefined, 'the schema maximum is accepted')
  for (const preconditions of [[{type:'git-head', cwd:'.', sha}], [...many, {kind:'git-head', cwd:'.', sha}], [{kind:'git-head', cwd:'.'}]])
    assert.equal((await call(handle, 'human_action_propose', proposal({preconditions}))).isError, true, JSON.stringify(preconditions))
  assert.equal((await p.queue()).length, 2)
})

test('the proposer is the verified Crew session of the calling process, whatever the arguments say', async t => {
  const p = await project()
  t.after(p.close)
  const cases = [
    ['readonly', {mode:'readonly', ticket:'work'}, 'work', 'developer'],
    ['flow', {mode:'flow', ticket:'work'}, 'work', 'reviewer'],
    ['supervisor', {mode:'supervisor', ticket:'sup'}, 'sup', 'supervisor'],
    ['steward', {mode:'steward'}, 'crew-steward', 'developer'],
    ['Etendo ticket session', {mode:'readonly', ticket:'ETP-1', etendo:true}, 'ETP-1', 'qa', 'etendo'],
    ['Etendo ticket flow stage', {mode:'flow', ticket:'ETP-2', etendo:true}, 'ETP-2', 'reviewer', 'etendo'],
  ]
  for (const [label, options, session, role, adapter] of cases) {
    await p.session(session, role, uuid, adapter)
    const made = await call(p.handler(options), 'human_action_propose', proposal({task:label === 'steward' ? 'other-task' : session}))
    assert.equal(made.isError, undefined, label + ': ' + made.content[0].text)
    const receipt = data(made)
    assert.deepEqual([receipt.queued, receipt.status], [true, 'proposed'])
    const stored = (await p.queue()).find(record => record.id === receipt.id)
    assert.deepEqual(stored.createdBy, {session, role, sessionId:uuid}, label)
  }
  await p.jobOperator()
  const asOperator = await call(p.handler({mode:'operator', chatSession:uuid}), 'human_action_propose', proposal())
  assert.equal(asOperator.isError, undefined, asOperator.content[0].text)
  assert.deepEqual((await p.queue()).find(record => record.id === data(asOperator).id).createdBy, {session:uuid, role:'operator', sessionId:uuid})
})

test('a caller that cannot be verified, or that does not match how the server was configured, cannot propose', async t => {
  const p = await project()
  t.after(p.close)
  const refusals = []
  const refuse = async (label, handle, args = proposal()) => {
    const result = await call(handle, 'human_action_propose', args)
    refusals.push([label, result.isError, result.content[0].text])
  }
  await p.reset()
  await refuse('no record, readonly', p.handler({mode:'readonly', ticket:'work'}))
  await refuse('no record, operator', p.handler({mode:'operator', chatSession:uuid}))
  await refuse('no record, steward', p.handler({mode:'steward'}))
  await p.session('work')
  await refuse('another ticket than the launch record', p.handler({mode:'readonly', ticket:'other'}))
  await refuse('a session claiming to be the operator', p.handler({mode:'operator', chatSession:uuid}))
  await refuse('a session claiming to be a flow of another task', p.handler({mode:'flow', ticket:'elsewhere'}))
  await refuse('not a steward session', p.handler({mode:'steward'}))
  await p.jobOperator(other)
  await refuse('operator record for another conversation', p.handler({mode:'operator', chatSession:uuid}))
  await refuse('operator without a configured conversation', p.handler({mode:'operator'}))
  await refuse('operator record in a session mode', p.handler({mode:'readonly', ticket:'work'}))
  await refuse('operator record in steward mode', p.handler({mode:'steward'}))
  for (const [label, isError, text] of refusals) {
    assert.equal(isError, true, label)
    assert.match(text, /verified Crew session/, label)
  }
  assert.deepEqual(await p.queue(), [])
})

test('a queued or global operator thread proposes only as a proven job session, and a plain chat cannot pose as one', async t => {
  const p = await project()
  t.after(p.close)
  const jobCaller = {jobThread:true, scope:'global'}
  const operator = p.handler({mode:'operator', chatSession:uuid, env:{CREW_MCP_OPERATOR_SCOPE:'global'}})
  const attempt = async label => {
    const result = await call(operator, 'human_action_propose', proposal({title:label}))
    return result.isError ? result.content[0].text : data(result)
  }
  await p.operatorJobs(uuid)
  await p.operator(uuid, jobCaller)
  const proven = await attempt('proven job thread')
  assert.equal(proven.queued, true)
  assert.deepEqual((await p.queue())[0].createdBy, {session:uuid, role:'operator', sessionId:uuid})
  await p.operator(uuid)
  assert.match(await attempt('plain record claiming a job session'), /verified Crew session/)
  await p.operatorJobs(null)
  await p.operator(uuid, jobCaller)
  assert.match(await attempt('job record without a registered job'), /verified Crew session/)
  await p.operator(other, jobCaller)
  assert.match(await attempt('job record of another conversation'), /verified Crew session/)
  assert.equal((await p.queue()).length, 1)
})

test('the proposal accepts only the eight agreed fields, so identity, status, result and approver cannot be supplied', async t => {
  const p = await project()
  t.after(p.close)
  await p.session('work')
  const handle = p.handler({mode:'readonly', ticket:'work'})
  const forged = {createdBy:{session:'sup', role:'supervisor'}, session:'sup', role:'operator', agent:'supervisor', status:'approved', result:{exitCode:0}, id:uuid,
    createdAt:'2000-01-01T00:00:00Z', approvedBy:'owner', approved:true, digest:'0'.repeat(64)}
  for (const [name, value] of Object.entries(forged)) {
    const result = await call(handle, 'human_action_propose', {...proposal(), [name]:value})
    assert.equal(result.isError, true, name)
    assert.match(result.content[0].text, /Unexpected proposal fields/, name)
  }
  for (const args of [null, 'text', [], {...proposal(), kind:'run'}, {...proposal(), task:'../x'}, {...proposal(), expiresAt:'2000-01-01T00:00:00Z'}]) {
    assert.equal((await call(handle, 'human_action_propose', args)).isError, true, JSON.stringify(args))
  }
  assert.deepEqual(await p.queue(), [])
})

test('the isolated board reviewer may propose, as the verified review session and role, and only while its review scope verifies', async t => {
  const p = await project()
  t.after(p.close)
  await writeFile(join(p.state, 'agents', 'board-pm.md'), '# Board PM\n')
  await writeFile(join(p.state, 'board-monitor.json'), JSON.stringify({owner:'example', number:3, assignee:'owner'}))
  const revision = 'b'.repeat(64)
  await p.reset()
  await writeLaunchRecord(p.state, {ticket:'board-review', sessionId:uuid, pid:process.pid, started:(await processIdentity(process.pid)).started, adapter:'generic', agent:'board-pm', model:'sonnet',
    resume:false, boardReview:{workspace:p.workspace, jobId:other, revision, sinceRevision:null}})
  await recordSession(p.state, 'board-review', 'dev', uuid)
  const reviewer = p.handler({mode:'board-review', ticket:'board-review', reviewSession:uuid})
  assert.deepEqual(await names(reviewer), ['crew_board_snapshot', 'crew_board_submit_review', 'human_action_propose'])
  const elsewhere = await call(reviewer, 'human_action_propose', proposal({task:'board'}))
  assert.match(elsewhere.content[0].text, /its own task/, 'the reviewer is bound to its own session task')
  const made = await call(reviewer, 'human_action_propose', proposal({task:'board-review'}))
  assert.equal(made.isError, undefined, made.content[0].text)
  assert.deepEqual((await p.queue())[0].createdBy, {session:'board-review', role:'board-pm', sessionId:uuid})
  assert.equal((await call(reviewer, 'crew_start_project_session', {})).isError, true, 'the reviewer keeps its isolation')
  const stranger = p.handler({mode:'board-review', ticket:'board-review', reviewSession:other})
  assert.deepEqual(await names(stranger), [])
  assert.equal((await call(stranger, 'human_action_propose', proposal({task:'board-review', title:'Again'}))).isError, true)
  assert.equal((await p.queue()).length, 1)
})

test('every task-bound role (session, flow stage, supervisor) proposes only for its own task; the steward and the operator name any task of the project', async t => {
  const p = await project()
  t.after(p.close)
  await p.session('crew-steward')
  assert.equal((await call(p.handler({mode:'steward'}), 'human_action_propose', proposal({task:'anywhere-1'}))).isError, undefined)
  await p.jobOperator()
  assert.equal((await call(p.handler({mode:'operator', chatSession:uuid}), 'human_action_propose', proposal({task:'anywhere-2'}))).isError, undefined)
  for (const [mode, agent] of [['readonly', 'developer'], ['flow', 'reviewer'], ['supervisor', 'supervisor']]) {
    await p.session('work', agent)
    const handle = p.handler({mode, ticket:'work'})
    const refused = await call(handle, 'human_action_propose', proposal({task:'someone-else'}))
    assert.equal(refused.isError, true, mode)
    assert.match(refused.content[0].text, /its own task/)
    assert.equal((await call(handle, 'human_action_propose', proposal({task:'work'}))).isError, undefined, mode)
  }
  assert.equal((await p.queue()).length, 5)
})

test('a stage session is bound to its own name and to the task it belongs to, never to a sibling task', async t => {
  const p = await project()
  t.after(p.close)
  await p.session('sample-42-review')
  const handle = p.handler({mode:'readonly', ticket:'sample-42-review'})
  for (const task of ['sample-42-review', 'sample-42']) assert.equal((await call(handle, 'human_action_propose', proposal({task})) ).isError, undefined, task)
  for (const task of ['sample-43', 'sample-42-dev', 'sample']) assert.equal((await call(handle, 'human_action_propose', proposal({task}))).isError, true, task)
})

test('crew-session and crew-flow proposals keep every field verbatim and reject an invalid launch before it is queued', async t => {
  const p = await project()
  t.after(p.close)
  await p.jobOperator()
  const handle = p.handler({mode:'operator', chatSession:uuid})
  const prompt = 'Review "this"\n\n— ünïcode `$(not run)` $HOME ; && | > file'
  const session = {session:'review-1', agent:'developer', model:'sonnet', prompt}
  const queued = await call(handle, 'human_action_propose', proposal({task:'review-1', kind:'crew-session', payload:session}))
  assert.equal(queued.isError, undefined, queued.content[0].text)
  assert.deepEqual((await p.queue())[0].payload, session)
  for (const payload of [{...session, agent:'nobody'}, {...session, model:'not a model'}, {...session, prompt:'  '}, {...session, extra:1}, {session:'x'}, {...session, session:'../x'}, 'text'])
    assert.equal((await call(handle, 'human_action_propose', proposal({kind:'crew-session', payload}))).isError, true, JSON.stringify(payload))
  for (const payload of [{flow:'missing-flow', task:'t-1', prompt:'go'}, {flow:'f', task:'t-1'}, {flow:'f', task:'t-1', prompt:'go', board:{ref:'a/b#1'}}, {flow:'f', task:'t-1', prompt:'go', extra:1}])
    assert.equal((await call(handle, 'human_action_propose', proposal({kind:'crew-flow', payload}))).isError, true, JSON.stringify(payload))
  assert.equal((await p.queue()).length, 1)
})

test('the operator sees bounded pending proposals for the right project and task, and a proposal never reads as done', async t => {
  const p = await project()
  const unrelated = await project()
  t.after(p.close)
  t.after(unrelated.close)
  await p.jobOperator()
  const operator = p.handler({mode:'operator', chatSession:uuid})
  const secret = 'PAYLOAD-MARKER-' + 'x'.repeat(40)
  const work = data(await call(operator, 'human_action_propose', proposal({task:'work', payload:{instructions:secret}})))
  const elsewhere = data(await call(operator, 'human_action_propose', proposal({task:'elsewhere', title:'Second task'})))
  assert.equal(JSON.stringify(work).includes(secret), false, 'the receipt does not echo the payload')
  assert.match(work.note, /not approved, not run and not done/)

  const overview = data(await call(operator, 'crew_status'))
  assert.deepEqual(overview.humanActions.pending.map(item => item.id).sort(), [work.id, elsewhere.id].sort())
  const scoped = data(await call(operator, 'crew_status', {session:'work'}))
  assert.deepEqual(scoped.humanActions.pending.map(item => item.id), [work.id])
  const snapshot = data(await call(operator, 'ui_snapshot'))
  assert.equal(snapshot.humanActions.pendingCount, 2)
  for (const view of [overview, scoped, snapshot]) {
    const [first] = view.humanActions.pending
    assert.deepEqual(Object.keys(first).sort(), ['createdAt', 'expectedProof', 'expiresAt', 'id', 'kind', 'proposedBy', 'status', 'task', 'title'])
    assert.equal(first.status, 'proposed')
    assert.equal(view.humanActions.activeCount, 0)
    assert.deepEqual(first.proposedBy, {session:uuid, role:'operator'})
    assert.equal(view.humanActions.recent.length, 0)
    assert.match(view.humanActions.note, /never counts as done/)
    assert.equal(JSON.stringify(view).includes(secret), false, 'the payload never reaches the model')
  }
  assert.equal(data(await call(operator, 'crew_status', {session:'untouched'})).humanActions, undefined, 'a task without actions shows nothing')

  // Another project, even with the same task names, never sees these.
  await unrelated.jobOperator()
  assert.equal(data(await call(unrelated.handler({mode:'operator', chatSession:uuid}), 'crew_status')).humanActions, undefined)

  // Only the operator reads the queue; sessions keep their previous status payloads.
  await p.session('work')
  assert.equal(data(await call(p.handler({mode:'readonly', ticket:'work'}), 'crew_status')).humanActions, undefined)
})

test('a crew-session proposal stores the trusted launch target beside the arguments, and nothing else carries one', async t => {
  const p = await project()
  t.after(p.close)
  await p.jobOperator()
  const operator = p.handler({mode:'operator', chatSession:uuid})
  const session = {session:'fresh-session', agent:'developer', model:'sonnet', prompt:'Do the thing'}
  const made = data(await call(operator, 'human_action_propose', proposal({task:'work', kind:'crew-session', payload:session})))
  const [stored] = await p.queue()
  assert.deepEqual(stored.sessionTarget, {adapter:'generic', cwd:p.workspace}, 'the adapter that owns the name and the real directory')
  assert.deepEqual(stored.payload, session, 'the payload is exactly what was proposed')
  assert.equal(made.id, stored.id)
  // A new session name may differ from its task: the operator sees the destination as bounded data.
  const view = data(await call(operator, 'crew_status', {session:'work'})).humanActions
  assert.equal(view.pending[0].targetSession, 'fresh-session')
  assert.equal(view.pending[0].task, 'work')

  // Never from the agent: not beside the arguments, not inside the payload.
  for (const forged of [{...proposal({kind:'crew-session', payload:session}), sessionTarget:{adapter:'x', cwd:'/tmp'}}, proposal({kind:'crew-session', payload:{...session, sessionTarget:{adapter:'x', cwd:'/tmp'}}}),
    proposal({kind:'manual', payload:{instructions:'x'}, sessionTarget:{adapter:'generic', cwd:p.workspace}})])
    assert.equal((await call(operator, 'human_action_propose', forged)).isError, true)
  const manual = data(await call(operator, 'human_action_propose', proposal({kind:'manual', payload:{instructions:'Look at it'}})))
  assert.equal((await p.queue()).find(record => record.id === manual.id).sessionTarget, undefined, 'only crew-session records have a target')
  assert.equal((await p.queue()).length, 2)

  // An Etendo ticket name resolves through the Etendo adapter, which needs its worktree: without one nothing is queued.
  const etendo = p.handler({mode:'operator', chatSession:uuid, etendo:true})
  const ticket = await call(etendo, 'human_action_propose', proposal({kind:'crew-session', payload:{...session, session:'ETP-5'}, title:'Ticket session'}))
  assert.equal(ticket.isError, true)
  assert.equal((await p.queue()).length, 2)
})

test('the target comes only from the trusted registry: a custom adapter is resolved and contained, and a restricted session without the registry fails closed', async t => {
  const p = await project()
  t.after(p.close)
  await mkdir(join(p.workspace, 'sub'), {recursive:true})
  const sub = join(await realpath(p.workspace), 'sub')
  const outside = await mkdtemp(join(tmpdir(), 'human-escape-'))
  t.after(() => rm(outside, {recursive:true, force:true}))
  const hooks = []
  const adapter = {id:'moving', claims:name => name.startsWith('mv-'), validateScope() {},
    target:async ({scope}) => ({root:p.workspace, cwd:scope === 'mv-escape' ? outside : sub}),
    resume:async () => { hooks.push('resume') }, prepare:async () => { hooks.push('prepare'); return {flags:[]} }, preflight:async () => { hooks.push('preflight') }, invocation() { hooks.push('invocation') }}
  await p.jobOperator()
  const operator = p.handler({mode:'operator', chatSession:uuid, adapters:[adapter]})
  const session = name => ({session:name, agent:'developer', model:'sonnet', prompt:'Work in the adapter directory'})
  assert.equal((await call(operator, 'human_action_propose', proposal({kind:'crew-session', payload:session('mv-1')}))).isError, undefined)
  assert.deepEqual((await p.queue())[0].sessionTarget, {adapter:'moving', cwd:sub})
  const escaped = await call(operator, 'human_action_propose', proposal({kind:'crew-session', payload:session('mv-escape')}))
  assert.equal(escaped.isError, true)
  assert.match(escaped.content[0].text, /outside the project/)
  assert.deepEqual(hooks, [], 'proposing runs no preflight, prepare, resume or invocation')

  // Restricted sessions never load adapter modules. Told that custom adapters exist, they can only vouch for their own name.
  const own = {resume:false, cwd:sub, root:p.workspace}
  await p.session('mv-1', 'developer', uuid, 'moving', own)
  const restricted = p.handler({mode:'readonly', ticket:'mv-1', customAdapters:true})
  const mine = await call(restricted, 'human_action_propose', proposal({task:'mv-1', kind:'crew-session', payload:session('mv-1'), title:'Own name'}))
  assert.equal(mine.isError, undefined, mine.content[0].text)
  assert.deepEqual((await p.queue())[0].sessionTarget, {adapter:'moving', cwd:sub}, 'from the verified launch record of this very session')
  for (const name of ['mv-2', 'fresh']) {
    const refused = await call(restricted, 'human_action_propose', proposal({task:'mv-1', kind:'crew-session', payload:session(name), title:'Other ' + name}))
    assert.equal(refused.isError, true, name)
    assert.match(refused.content[0].text, /cannot verify the custom launch adapters/)
  }
  await p.session('mv-1', 'developer', uuid, 'moving', {...own, resume:true})
  assert.equal((await call(restricted, 'human_action_propose', proposal({task:'mv-1', kind:'crew-session', payload:session('mv-1'), title:'Resumed record'}))).isError, true, 'a resumed record is not proof of where a new launch lands')
  // Without custom adapters the built-in registry is complete, so a restricted session resolves the generic route itself.
  const plain = p.handler({mode:'readonly', ticket:'mv-1'})
  const fresh = await call(plain, 'human_action_propose', proposal({task:'mv-1', kind:'crew-session', payload:session('fresh'), title:'Plain project'}))
  assert.equal(fresh.isError, undefined, fresh.content[0].text)
  assert.deepEqual((await p.queue())[0].sessionTarget, {adapter:'generic', cwd:p.workspace})
  assert.deepEqual(hooks, [])
})

test('the summary separates proposals that await the owner from active ones and names a destination that differs from the task', () => {
  const now = Date.parse('2030-06-01T00:00:00Z')
  const record = (index, status, extra = {}) => ({id:`00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, task:'work', title:'T', kind:'manual', status,
    createdAt:'2030-05-31T00:00:00Z', expiresAt:'2031-01-01T00:00:00Z', createdBy:{session:'s', role:'developer'}, expectedProof:'P', payload:{instructions:'x'}, result:null, ...extra})
  const view = summarizeActions([record(1, 'proposed'), record(2, 'approved'), record(3, 'running'), record(4, 'proposed', {kind:'crew-session', payload:{session:'fresh-name', agent:'a', model:'m', prompt:'p'}}),
    record(5, 'proposed', {kind:'crew-flow', payload:{flow:'f', task:'work', prompt:'p'}}), record(6, 'proposed', {kind:'crew-flow', payload:{flow:'f', task:'other-task', prompt:'p'}}),
    record(7, 'proposed', {kind:'crew-session', payload:{session:'work', agent:'a', model:'m', prompt:'p'}})], {now})
  assert.deepEqual([view.pendingCount, view.activeCount], [5, 2])
  assert.deepEqual(view.active.map(item => item.status).sort(), ['approved', 'running'])
  assert.ok(view.pending.every(item => item.status === 'proposed'))
  const by = index => view.pending.find(item => item.id.endsWith(String(index).padStart(12, '0')))
  assert.equal(by(4).targetSession, 'fresh-name')
  assert.equal(by(6).targetTask, 'other-task')
  for (const same of [1, 5, 7]) assert.deepEqual(Object.keys(by(same)).filter(key => key.startsWith('target')), [], 'a destination equal to the task adds nothing')
  assert.equal(JSON.stringify(view).includes('"payload"'), false)
})

test('summaries are bounded, redacted and free of invisible characters whatever the stored text holds', () => {
  const now = Date.parse('2030-06-01T00:00:00Z')
  const record = (index, status, extra = {}) => ({id:`00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, task:index % 2 ? 'odd' : 'even', title:'T'.repeat(500),
    kind:'command', status, createdAt:'2030-05-31T00:00:00Z', expiresAt:'2031-01-01T00:00:00Z', createdBy:{session:'s', role:'developer'},
    expectedProof:'P'.repeat(900), payload:{argv:['rm', '-rf', 'PAYLOAD'], cwd:'.'}, preconditions:[{kind:'command', argv:['x']}], result:null, ...extra})
  const records = Array.from({length:30}, (_, index) => record(index, 'proposed'))
  const view = summarizeActions(records, {now})
  assert.equal(view.pendingCount, 30)
  assert.equal(view.pending.length, 10)
  assert.ok(view.pending.every(item => item.title.length <= 120 && item.expectedProof.length <= 200))
  assert.equal(JSON.stringify(view).includes('PAYLOAD'), false)
  assert.deepEqual(summarizeActions(records, {tasks:new Set(['odd']), now}).pending.map(item => item.task), Array(10).fill('odd'))
  assert.equal(summarizeActions(records, {tasks:new Set(['none']), now}), null)
  assert.equal(summarizeActions([], {now}), null)

  const finished = [
    record(1, 'done', {result:{exitCode:0, stdoutTail:'ok\nAuthorization: Bearer abcdefghijklmnop\npassword=s3cretvalue', at:'2030-05-31T01:00:00Z', actor:{user:'owner', uid:1}, sessionId:'11111111-2222-4333-8444-555555555555'}}),
    record(2, 'failed', {result:{exitCode:2, stdoutTail:'', at:'2030-05-31T02:00:00Z', actor:{user:'owner', uid:1}, reason:'x'.repeat(900)}}),
    record(3, 'rejected', {result:{exitCode:null, stdoutTail:'', at:'2020-01-01T00:00:00Z', actor:{user:'owner', uid:1}}, createdAt:'2020-01-01T00:00:00Z'}),
    record(4, 'surprising'), null, 'text',
  ]
  const outcome = summarizeActions(finished, {now})
  assert.deepEqual(outcome.recent.map(item => item.status), ['done', 'failed'], 'old and unknown outcomes are not offered as results')
  const [done, failed] = outcome.recent
  assert.equal(JSON.stringify(outcome).includes('abcdefghijklmnop'), false)
  assert.equal(JSON.stringify(outcome).includes('s3cretvalue'), false)
  assert.equal(done.outcome.exitCode, 0)
  assert.equal(done.outcome.sessionId, '11111111-2222-4333-8444-555555555555')
  assert.equal(failed.outcome.reason.length, 160)
  assert.equal(clean('a\u202eb\u200bc\u001b[2Jd\n\te\u{e0041}', 50), 'a b c d e')
  assert.equal(clean(undefined, 5), '')
})
