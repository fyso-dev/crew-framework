// What is left of the removed single project conversation: its old records on disk, which grant nothing.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { recoveryCallerProblem } from './flow-policy.mjs'
import { createHandler } from './mcp-crew.mjs'
import { listJobs } from './operator-jobs.mjs'
import { area, callerDirectory, chatSessions, ownedSessions, recordSession, writeJson } from './operator.mjs'
import { processIdentity } from './processes.mjs'
import { createDispatcher, listJobs as scheduledJobs, resolveCaller } from './scheduler.mjs'
import { startUi } from './server.mjs'

async function fixture(t) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'crew-retired-')))
  t.after(() => rm(workspace, {recursive:true, force:true}))
  const state = join(workspace, '.crew')
  await mkdir(area(state), {recursive:true})
  await mkdir(callerDirectory(state), {recursive:true})
  const sessionId = randomUUID(), ticketSession = randomUUID()
  const record = join(area(state), 'project-chat.json')
  await writeJson(record, {workspace, sessions:[sessionId], current:sessionId, messages:[{id:'1', role:'user', text:'old note', at:''}]})
  await recordSession(state, 'ETP-1', 'chat', ticketSession)
  return {workspace, state, sessionId, ticketSession, record}
}

test('the removed operator-chat route is unknown: nothing is served, run or rewritten', async t => {
  const {workspace, state, record} = await fixture(t)
  const saved = await readFile(record, 'utf8')
  const ran = join(workspace, 'ran')
  const fake = join(workspace, 'claude')
  await writeFile(fake, '#!' + process.execPath + "\nrequire('node:fs').writeFileSync(" + JSON.stringify(ran) + ",'')\n")
  await chmod(fake, 0o700)
  const previous = {...process.env}
  let server
  t.after(async () => {
    if (server) await new Promise(done => server.close(done))
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key]
    Object.assign(process.env, previous)
  })
  Object.assign(process.env, {CREW_CLAUDE_BIN:fake, CREW_UI_PORT:'0', CREW_SCHEDULER:'0', HOME:workspace})
  await writeFile(join(state, 'live.log'), '')
  server = await startUi(join(state, 'live.log'), {etendo:true, mode:'--claude'})
  let origin = ''
  for (let tries = 0; tries < 100 && !origin; tries++) {
    origin = JSON.parse(await readFile(join(state, 'crew-ui.json'), 'utf8').catch(() => 'null'))?.url ?? ''
    if (!origin) await new Promise(done => setTimeout(done, 50))
  }
  origin = new URL(origin).origin
  const headers = {'Content-Type':'text/plain', Origin:origin, 'X-Crew-Request':'operator'}
  const answer = async (path, options) => {
    const response = await fetch(origin + path, options)
    return [response.status, await response.text()]
  }
  for (const options of [{headers}, {method:'POST', headers, body:'hola'}])
    assert.deepEqual(await answer('/operator-chat', options), await answer('/unknown', options))
  await assert.rejects(readFile(ran), {code:'ENOENT'})
  assert.equal(await readFile(record, 'utf8'), saved)
})

test('an operator task scheduled by the removed conversation fails for good and runs nothing', async t => {
  const {workspace, state, sessionId, ticketSession} = await fixture(t)
  const dispatch = createDispatcher({workspace, state})
  for (const [id, ticket] of [[sessionId, ''], [ticketSession, 'ETP-1']])
    await assert.rejects(dispatch({id:randomUUID(), prompt:'resume', target:{kind:'claude-operator', sessionId:id, ticket}}),
      error => /removed single project conversation/.test(error.message) && error.code === undefined)
  assert.deepEqual(await listJobs({workspace, state}), [])
})

test('a session of the removed conversation has no MCP authority and is still refused as an agent session', async t => {
  const {workspace, state, sessionId, ticketSession} = await fixture(t)
  const {started} = await processIdentity(process.pid)
  const schedule = async chatSession => (await createHandler({workspace, state, chatSession})({jsonrpc:'2.0', id:1, method:'tools/call',
    params:{name:'crew_schedule_current', arguments:{at:new Date(Date.now() + 3600000).toISOString(), prompt:'later'}}})).result
  for (const id of [sessionId, ticketSession]) {
    assert.equal((await schedule(id)).isError, true, 'the configured session id is not authority')
    // The record that conversation's turns wrote: no jobThread.
    await writeJson(join(callerDirectory(state), process.pid + '.json'), {kind:'operator', pid:process.pid, started, sessionId:id, ticket:''})
    assert.equal(await resolveCaller({state}), null)
    assert.equal((await schedule(id)).isError, true, 'neither is its caller record')
    // Flow recovery refuses such a caller too, instead of skipping the job checks.
    assert.equal(await recoveryCallerProblem({state, workspace, caller:{kind:'claude-operator', sessionId:id}, task:'ETP-1'}),
      'Verified project caller required')
    await rm(join(callerDirectory(state), process.pid + '.json'))
  }
  assert.deepEqual(await scheduledJobs(state), [])
  assert.deepEqual((await chatSessions(state, workspace, 'ETP-1')).sort(), [sessionId, ticketSession].sort())
  const owned = await ownedSessions(state, workspace)
  assert.ok(!owned.has(sessionId) && !owned.has(ticketSession))
})
