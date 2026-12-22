import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {request as httpRequest} from 'node:http'
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {startGlobalUi} from './server.mjs'
import {crewScript, TerminalUnavailable} from './human-action-terminal.mjs'

// The queue reader and the terminal opener are recording stubs: no real store is read and no terminal is ever opened.
const future = '2030-01-01T00:00:00Z'
const past = '2020-01-01T00:00:00Z'
const uuid = number => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`
const record = (number, extra = {}) => ({
  id:uuid(number), createdAt:'2026-12-01T10:00:00Z', createdBy:{session:'dev-session', role:'developer'}, task:'demo',
  title:'Check the console', why:'Confirm the output.', kind:'command', payload:{argv:['echo', 'ok'], cwd:'.'}, preconditions:[],
  expectedProof:'Exit code 0', expiresAt:future, status:'proposed', result:null, ...extra,
})

async function fixture(t, {records, failList = false, open, projectNames = []} = {}) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'crew-human-http-')))
  const state = join(workspace, '.crew')
  const previous = Object.fromEntries(['CREW_UI_PORT', 'CREW_SCHEDULER', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'].map(key => [key, process.env[key]]))
  let server
  t.after(async () => {
    await server?.drain()
    for (const [key, value] of Object.entries(previous)) value === undefined ? delete process.env[key] : process.env[key] = value
    await rm(workspace, {recursive:true, force:true})
  })
  await mkdir(join(state, 'agents'), {recursive:true})
  await writeFile(join(state, 'agents', 'developer.md'), '# Developer\n')
  await writeFile(join(state, 'live.log'), '')
  const projects = projectNames.map(name => join(workspace,name))
  for (const project of projects) {
    await mkdir(join(project,'.crew'),{recursive:true})
    await writeFile(join(project,'.crew','live.log'),'')
  }
  if (projects.length) await writeFile(join(state,'global-projects.json'),JSON.stringify(projects),{mode:0o600})
  Object.assign(process.env, {CREW_UI_PORT:'0', CREW_SCHEDULER:'0', CLAUDE_CONFIG_DIR:join(workspace, 'claude'), CODEX_HOME:join(workspace, 'codex')})
  const store = records ?? []
  const reads = [], opened = []
  const actions = {
    async listHumanActions(args) { reads.push(['list', args]); if (failList) throw Error('store unavailable'); return store },
    async getHumanAction(args) { reads.push(['get', args]); return store.find(item => item.id === args.id) ?? null },
  }
  const openTerminal = async handoff => {
    opened.push(handoff)
    return open ? open(handoff) : {opened:true}
  }
  server = await startGlobalUi(workspace, {dev:true, mode:'--claude', humanActionServices:{actions, openTerminal}})
  const origin = 'http://127.0.0.1:' + server.address().port
  const projectLink = project => origin + '/projects/' + createHash('sha256').update(project).digest('hex').slice(0,16) + '/'
  const link = projectLink(workspace)
  const call = (path, {method = 'GET', headers = {}, body, project = workspace} = {}) => new Promise((resolve, reject) => {
    const sent = {origin, 'x-crew-request':'human-actions', 'sec-fetch-site':'same-origin', ...(method === 'POST' ? {'content-type':'application/json'} : {}), ...headers}
    for (const key of Object.keys(sent)) if (sent[key] === undefined) delete sent[key]
    const req = httpRequest(new URL(projectLink(project) + path), {method, headers:sent}, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({status:res.statusCode, text, json:() => JSON.parse(text)})
      })
    })
    req.on('error', reject)
    req.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body))
  })
  const post = (body, headers) => call('human-actions/terminal', {method:'POST', body, headers})
  return {workspace, state, store, reads, opened, call, post, link, projects}
}

test('events carry only counts; the list is read on demand and keeps only known fields', async t => {
  const secret = record(1, {why:'SECRET REASON', payload:{argv:['echo', 'SECRET ARGUMENT'], cwd:'.'}, extra:'dropped', internal:{path:'/private'}})
  const done = record(2, {status:'done', result:{exitCode:0, actor:{user:'owner', uid:501, token:'drop'}, at:'2026-12-02T10:00:00Z', stdoutTail:'password=hunter2\nok',
    sessionId:'session:abc-1', note:'Checked by hand', nested:{drop:1}, internal:'drop'}})
  const {call, reads, workspace, state} = await fixture(t, {records:[secret, done, record(3, {id:'not-a-uuid'}), record(4, {status:'weird'})]})
  const events = await call('events', {headers:{'x-crew-request':undefined, origin:undefined, 'sec-fetch-site':undefined}})
  assert.equal(events.status, 200)
  const body = events.json()
  assert.deepEqual(Object.keys(body.humanActions).sort(), ['pending', 'revision', 'total'])
  assert.equal(body.humanActions.pending, 1)
  assert.equal(body.humanActions.total, 2)
  assert.doesNotMatch(events.text, /SECRET|hunter2/)
  assert.doesNotMatch(events.text, /cliPrefix/)

  const list = await call('human-actions')
  assert.equal(list.status, 200)
  const queue = list.json()
  assert.equal(queue.enabled, true)
  assert.equal(queue.revision, body.humanActions.revision)
  assert.deepEqual(queue.actions.map(action => action.id), [uuid(1), uuid(2)])
  assert.equal(queue.actions[0].why, 'SECRET REASON')
  assert.deepEqual(queue.actions[0].payload, {argv:['echo', 'SECRET ARGUMENT'], cwd:'.'})
  assert.deepEqual(Object.keys(queue.actions[0]).sort(), ['createdAt', 'createdBy', 'expectedProof', 'expiresAt', 'id', 'kind', 'payload', 'preconditions', 'result', 'status', 'task', 'title', 'why'])
  assert.deepEqual(queue.actions[1].result, {exitCode:0, actor:{user:'owner', uid:501}, at:'2026-12-02T10:00:00Z', stdoutTail:'password=[oculto]\nok',
    sessionId:'session:abc-1', note:'Checked by hand'})
  assert.ok(reads.every(([, args]) => args.workspace === workspace && args.state === state))
})

test('the protected list supplies only trusted copy arguments for the selected project', {skip:process.platform === 'win32'}, async t => {
  const proposed = record(1, {title:'$(untrusted)', payload:{argv:['/untrusted/node','run','another-action'],cwd:'/untrusted/workspace'},
    cliPrefix:['/untrusted/node','/untrusted/script','actions','--state-root','/untrusted/workspace']})
  const {call, projects:[project, invisible], workspace, store, reads, opened} = await fixture(t, {
    records:[proposed], projectNames:["Crew owner's other project",'hidden\u200bpath']
  })
  const before = JSON.stringify(store)
  const selected = await call('human-actions',{project})
  assert.equal(selected.status,200)
  assert.deepEqual(selected.json().cliPrefix,[process.execPath,crewScript,'actions','--state-root',project])
  assert.deepEqual((await call('human-actions')).json().cliPrefix,[process.execPath,crewScript,'actions','--state-root',workspace])
  assert.equal((await call('human-actions',{project:invisible})).json().cliPrefix,undefined)
  const refused = await call('human-actions',{project,headers:{'sec-fetch-site':'cross-site'}})
  assert.equal(refused.status,403)
  assert.equal(refused.json().cliPrefix,undefined)
  assert.ok(reads.every(([operation]) => operation === 'list'))
  assert.deepEqual(opened,[])
  assert.equal(JSON.stringify(store),before)

  proposed.expiresAt = past
  const expired = (await call('human-actions',{project})).json()
  assert.equal(expired.pending,0)
  assert.equal(expired.actions.length,1)
  assert.equal(expired.cliPrefix,undefined)
})

test('a crew-session keeps only a well-formed pinned target from the record; other kinds and payload look-alikes never pass', async t => {
  const target = {adapter:'etendo', cwd:'/work/project/worktrees/ETP-1', extra:'drop'}
  const session = {session:'ETP-2', agent:'developer', model:'sonnet', prompt:'x', sessionTarget:{adapter:'fake', cwd:'/fake'}}
  const {call} = await fixture(t, {records:[
    record(1, {kind:'crew-session', payload:session, sessionTarget:target}),
    record(2, {kind:'command', sessionTarget:{adapter:'generic', cwd:'/work'}}),
    record(3, {kind:'crew-session', payload:session, sessionTarget:{adapter:'generic', cwd:'relative/dir'}}),
    record(4, {kind:'crew-session', payload:session, sessionTarget:{adapter:'bad adapter;rm', cwd:'/work'}}),
    record(5, {kind:'crew-session', payload:session, sessionTarget:'/work'}),
    record(6, {kind:'crew-session', payload:session}),
    record(7, {kind:'crew-flow', payload:{flow:'f', task:'T-1', prompt:'x'}, sessionTarget:{adapter:'generic', cwd:'/work'}}),
  ]})
  const actions = (await call('human-actions')).json().actions
  assert.deepEqual(actions[0].sessionTarget, {adapter:'etendo', cwd:'/work/project/worktrees/ETP-1'})
  assert.deepEqual(actions[0].payload, session)
  for (const index of [1, 2, 3, 4, 5, 6]) assert.equal('sessionTarget' in actions[index], false, 'record ' + (index + 1))
})

test('result actors are mapped from the store shape and unknown or malformed result fields never pass', async t => {
  const odd = [
    record(1, {status:'done', result:{exitCode:0, actor:{user:'owner', uid:null}, at:'2026-12-02T10:00:00Z', stdoutTail:''}}),
    record(2, {status:'failed', result:{exitCode:999, actor:'root', at:7, stdoutTail:7, reason:{x:1}, sessionId:'bad id;rm', note:5}}),
    record(3, {status:'rejected', result:{exitCode:null, actor:{user:'crew', uid:-4}, at:'2026-12-02T11:00:00Z', stdoutTail:'', reason:'not needed'}}),
    record(4, {status:'done', result:'text'}),
  ]
  const {call} = await fixture(t, {records:odd})
  const results = (await call('human-actions')).json().actions.map(action => action.result)
  assert.deepEqual(results[0], {exitCode:0, actor:{user:'owner', uid:null}, at:'2026-12-02T10:00:00Z', stdoutTail:''})
  assert.deepEqual(results[1], {exitCode:null, actor:{user:'root', uid:null}, at:'', stdoutTail:''})
  assert.deepEqual(results[2], {exitCode:null, actor:{user:'crew', uid:null}, at:'2026-12-02T11:00:00Z', stdoutTail:'', reason:'not needed'})
  assert.equal(results[3], null)
})

test('history is bounded but every proposed, approved and running action is always kept', async t => {
  const finished = Array.from({length:130}, (_, index) => record(1000 + index, {status:'done', task:'old',
    result:{exitCode:0, actor:{user:'owner', uid:1}, at:'2026-12-02T10:00:00Z', stdoutTail:''}}))
  const open = [record(1, {status:'proposed'}), record(2, {status:'approved'}), record(3, {status:'running'}), record(4, {expiresAt:past})]
  // The oldest open actions sit behind more than a hundred finished ones.
  const {call} = await fixture(t, {records:[...finished.slice(0, 60), ...open, ...finished.slice(60)]})
  const events = (await call('events', {headers:{'x-crew-request':undefined, origin:undefined, 'sec-fetch-site':undefined}})).json()
  const queue = (await call('human-actions')).json()
  assert.equal(queue.actions.length, 104)
  assert.equal(queue.omitted, 30)
  for (const item of open) assert.ok(queue.actions.some(action => action.id === item.id), item.id)
  assert.equal(queue.actions.filter(action => action.status === 'done').length, 100)
  assert.deepEqual(queue.actions.filter(action => action.status === 'done').map(action => action.id), finished.slice(0, 100).map(action => action.id))
  assert.equal(events.humanActions.total, 104)
  assert.equal(events.humanActions.revision, queue.revision)
})

test('an unreadable store is reported as unavailable, never as an empty or missing queue', async t => {
  const {call, post, opened} = await fixture(t, {failList:true})
  const events = (await call('events', {headers:{'x-crew-request':undefined, origin:undefined, 'sec-fetch-site':undefined}})).json()
  assert.equal('humanActions' in events, false)
  const list = await call('human-actions')
  assert.equal(list.status, 503)
  assert.deepEqual(list.json(), {error:'No se pudo leer la cola de acciones.'})
  assert.equal((await post({id:uuid(1), decision:'run'})).status, 404)
  assert.equal(opened.length, 0)
})

test('a real browser is never refused for its user agent or ordinary extra headers', async t => {
  const {call, post} = await fixture(t, {records:[record(1)]})
  const browser = {'user-agent':'Mozilla/5.0 (Macintosh) AppleWebKit/605 Chrome/130 Safari/537 Claude Codex mcp', 'x-requested-with':'extension', 'accept-language':'es-AR'}
  assert.equal((await call('human-actions', {headers:browser})).status, 200)
  assert.equal((await post({id:uuid(1), decision:'run'}, browser)).status, 200)
})

test('reads and handoffs accept only the strict same-origin browser request', async t => {
  const {call, post, opened} = await fixture(t, {records:[record(1)]})
  const refused = [
    {'x-crew-request':undefined}, {'x-crew-request':'approval'}, {'x-crew-request':'project-session'},
    {'sec-fetch-site':undefined}, {'sec-fetch-site':'cross-site'}, {'sec-fetch-site':'same-site'}, {'sec-fetch-site':'none'},
    {origin:'https://example.invalid'}, {origin:'http://127.0.0.1:1'},
  ]
  for (const headers of refused) assert.equal((await call('human-actions', {headers})).status, 403, JSON.stringify(headers))
  assert.equal((await call('human-actions', {headers:{origin:undefined}})).status, 200)
  for (const headers of [...refused, {origin:undefined}, {'content-type':'text/plain'}, {'content-type':'application/x-www-form-urlencoded'}, {'content-type':undefined}])
    assert.equal((await post({id:uuid(1), decision:'run'}, headers)).status, 403, JSON.stringify(headers))
  assert.equal(opened.length, 0)
  assert.equal((await call('human-actions', {method:'POST', body:{}})).status, 405)
  assert.equal((await call('human-actions/terminal', {headers:{'content-type':'application/json'}})).status, 405)
  for (const path of ['human-actions/run', 'human-actions/approve', 'human-actions/reject', 'human-actions/' + uuid(1), 'human-actions?task=demo'])
    assert.notEqual((await call(path, {method:'POST', body:{id:uuid(1)}})).status, 200, path)
  assert.equal(opened.length, 0)
})

test('the handoff takes a validated ID and decision only, and never changes or runs the action', async t => {
  const {post, opened, store, reads, workspace, state} = await fixture(t, {records:[record(1), record(2, {kind:'manual', payload:{instructions:'Do it'}}), record(3, {expiresAt:past}),
    record(4, {status:'running'}), record(5, {status:'done'}), record(6, {status:'rejected'})]})
  const before = JSON.stringify(store)
  for (const body of [
    '', 'not json', '[]', 'null', '7', '{}', {id:uuid(1)}, {decision:'run'}, {id:uuid(1), decision:'approve'}, {id:uuid(1), decision:'done'}, {id:uuid(1), decision:'RUN'},
    {id:uuid(1), decision:'run', payload:{argv:['id']}}, {id:uuid(1), decision:'run', by:'owner'}, {id:'A' + uuid(1).slice(1), decision:'run'},
    {id:uuid(1) + '; id', decision:'run'}, {id:['x'], decision:'run'}, {id:1, decision:'run'}, {id:'../' + uuid(1), decision:'run'}, {id:uuid(1), decision:['run']},
  ]) assert.equal((await post(body)).status, 400, JSON.stringify(body))
  assert.equal((await post('x'.repeat(5000))).status, 413)
  assert.equal(opened.length, 0)
  assert.equal((await post({id:uuid(99), decision:'run'})).status, 404)
  for (const number of [3, 4, 5, 6]) assert.equal((await post({id:uuid(number), decision:'run'})).status, 409, 'action ' + number)
  assert.equal(opened.length, 0)

  const ok = await post({id:uuid(1), decision:'reject'})
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json(), {opened:true})
  assert.deepEqual(opened, [{workspace, id:uuid(1), decision:'reject'}])
  assert.deepEqual(Object.keys(opened[0]).sort(), ['decision', 'id', 'workspace'])
  assert.equal(JSON.stringify(store), before)
  assert.ok(reads.filter(([kind]) => kind === 'get').every(([, args]) => args.workspace === workspace && args.state === state &&
    Object.keys(args).sort().join() === 'id,state,workspace'))
  assert.equal((await post({id:uuid(2), decision:'run'})).status, 200)
  assert.deepEqual(opened.at(-1), {workspace, id:uuid(2), decision:'run'})
})

test('a repeated or concurrent handoff is refused and a failure gives the manual command', async t => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  let attempts = 0
  const {post, opened} = await fixture(t, {records:[record(1), record(2), record(3)], open:async () => {
    attempts++
    if (attempts === 1) await gate
    if (attempts === 2) throw new TerminalUnavailable('unsupported', 'No terminal')
    return {opened:true}
  }})
  const first = post({id:uuid(1), decision:'run'})
  while (!opened.length) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal((await post({id:uuid(2), decision:'run'})).status, 429)
  assert.equal((await post({id:uuid(1), decision:'reject'})).status, 429)
  release()
  assert.equal((await first).status, 200)
  assert.equal((await post({id:uuid(1), decision:'run'})).status, 429)

  const failed = await post({id:uuid(3), decision:'run'})
  assert.equal(failed.status, 503)
  assert.deepEqual(failed.json(), {error:'No se pudo abrir una terminal local.', code:'unsupported', manual:`crew actions run ${uuid(3)}`})
  assert.equal((await post({id:uuid(3), decision:'reject'})).status, 200)
})

test('the page ships the click-only terminal flow and no direct decision route', async t => {
  const {link} = await fixture(t)
  const html = await (await fetch(link)).text()
  assert.match(html, /async function requestHumanTerminal\(event, action, decision\) \{\s*if \(!event\.isTrusted/)
  assert.match(html, /id="actions-nav"/)
  const block = html.slice(html.indexOf('// human-actions:start'), html.indexOf('// human-actions:end'))
  assert.ok(block.length > 1000)
  assert.doesNotMatch(block, /innerHTML|insertAdjacentHTML|outerHTML|document\.write|eval\(|new Function/)
  assert.deepEqual([...block.matchAll(/fetch\('([^']+)'/g)].map(match => match[1]).sort(), ['human-actions', 'human-actions/terminal'])
})
