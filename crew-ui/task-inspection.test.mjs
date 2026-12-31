import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { inspectionEventLinks, taskInspectionInputs, taskInspectionRequest } from './task-inspection.mjs'
import { startGlobalUi } from './server.mjs'
import {dashboardSource} from './dashboard-source.mjs'

const pull = number => `https://github.com/example/repo/pull/${number}`
const msg = (session,text) => ({session,type:'message',text})
const thread = number => `00000000-0000-4000-8000-${String(number).padStart(12,'0')}`
async function register(workspace, sessions) {
  const area = join(workspace,'.crew','operator-chat')
  await mkdir(area,{recursive:true})
  await writeFile(join(area,'sessions.json'),JSON.stringify(Object.fromEntries(Object.entries(sessions)
    .map(([session, ids]) => [session,{dev:ids.map(thread)}]))),{mode:0o600})
}

test('task inspection uses canonical aliases, queue-only tickets, flow and cached board references', () => {
  const nativeLinks = inspectionEventLinks([msg('ETP-10-review', 'Native text '+pull(2)+'#discussion'), msg('archived',pull(7))])
  assert.deepEqual([...nativeLinks], [['ETP-10-review',[pull(2)]],['archived',[pull(7)]]])
  const indexed = taskInspectionInputs({
    nativeLinks,
    events:[msg('ETP-10-dev',pull(1)),msg('ETP-30',pull(8)),
      msg('ETP-10-dev','https://github.com/example/../pull/9 https://github.com/other/repo/pull/7x')],
    taskKeys:{'ETP-10-dev':'ETP-10','ETP-10-review':'ETP-10'},
    queue:[{ticket:'ETP-10',pullRequests:[pull(1)]},{ticket:'ETP-20',pullRequests:[pull(3),pull(4)]},{ticket:'ETP-30',status:'archived',pullRequests:[pull(8)]}],
    flows:[{task:'ETP-10',board:{itemId:'bound',url:pull(5)}}],
    boardItems:[{id:'bound',prs:[{url:pull(6)}]},{id:'unbound',prs:[{url:pull(99)}]}], hidden:new Set(['archived']),
  })
  assert.deepEqual(indexed, {'ETP-10':[pull(1),pull(2),pull(5),pull(6)],'ETP-20':[pull(3),pull(4)]})
})

test('inspection accepts only a bodyless same-origin POST with exactly one task key', () => {
  const host = '127.0.0.1:55125'
  const headers = {host, origin:'http://' + host, 'sec-fetch-site':'same-origin','x-crew-request':'task-inspection'}
  const pathname = '/task-inspection/delivery?task=ETP-10'
  const request = (changes = {}, fields = {}, distinct = {}) => taskInspectionRequest({
    method:'POST', url:pathname, socket:{remoteAddress:'127.0.0.1'}, headers:{...headers,...fields},
    headersDistinct:{...Object.fromEntries(Object.entries({...headers,...fields}).map(([key,value]) => [key,[value]])),...distinct},...changes,
  },host,'delivery')
  assert.deepEqual(request(),{task:'ETP-10'})
  assert.equal(request({method:'GET'}).status,405)
  assert.equal(request({}, {origin:'https://example.com'}).status,403)
  assert.equal(request({}, {}, {origin:['http://'+host,'http://'+host]}).status,403)
  assert.equal(request({}, {'sec-fetch-site':'cross-site'}).status,403)
  assert.equal(request({}, {'transfer-encoding':'chunked'}).status,400)
  assert.equal(request({}, {'content-length':'12'}).status,400)
  for (const extra of ['&task=ETP-20','&url=https://github.com/example/repo/pull/1','&path=..','%00','\n'])
    assert.equal(request({url:pathname+extra}).status,400)
})

async function fixture(t, options = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(),'crew-task-inspect-')))
  const workspaces = ['first','second'].map(name => join(root,name))
  const [first, second] = workspaces
  const oldEnv = Object.fromEntries(['CREW_UI_PORT','CREW_SCHEDULER','CREW_THREAD_SUMMARIES','CODEX_HOME'].map(key => [key,process.env[key]]))
  let server
  t.after(async () => {
    if (server) await server.drain()
    for (const [key,value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root,{recursive:true,force:true})
  })
  process.env.CREW_UI_PORT = '0'
  process.env.CREW_SCHEDULER = '0'
  process.env.CREW_THREAD_SUMMARIES = '0'
  process.env.CODEX_HOME = join(root,'codex')
  for (const [index, workspace] of workspaces.entries()) {
    const state = join(workspace,'.crew')
    await mkdir(state,{recursive:true})
    await writeFile(join(state,'live.log'),`2030-01-01T00:00:00Z  TASK-${index + 1}-dev  developer  say  MODEL test MESSAGE Recorded locally\n`)
  }
  await writeFile(join(first,'.crew','global-projects.json'),JSON.stringify([second]),{mode:0o600})
  server = await startGlobalUi(first,{dev:true,...options})
  const origin = `http://127.0.0.1:${server.address().port}`
  const route = workspace => origin + '/projects/' + createHash('sha256').update(workspace).digest('hex').slice(0,16) + '/'
  const getEvents = (workspace,headers) => fetch(route(workspace) + 'events',{headers,signal:AbortSignal.timeout(10000)})
  const post = (workspace,kind,task,headers = {}) => fetch(route(workspace) + `task-inspection/${kind}?task=${task}`,{
    method:'POST',headers:{origin,'sec-fetch-site':'same-origin','x-crew-request':'task-inspection', ...headers},signal:AbortSignal.timeout(10000),
  })
  return {first,second,getEvents,post}
}

test('global inspection routes resolve targets and repository settings inside the selected project', async t => {
  const {first,second,getEvents,post} = await fixture(t)
  const getFeed = async workspace => (await getEvents(workspace)).json()
  await writeFile(join(first,'.crew','repositories.json'),'{')
  assert.deepEqual((await getFeed(first)).taskInspection,{'TASK-1':[]})
  assert.deepEqual((await getFeed(second)).taskInspection,{'TASK-2':[]})
  assert.equal((await post(first,'delivery','TASK-2')).status,404)
  assert.equal((await post(first,'delivery','TASK-1-dev')).status,404)
  assert.equal((await post(first,'delivery','TASK-1',{origin:'https://example.com'})).status,403)
  assert.deepEqual((await (await post(first,'delivery','TASK-1')).json()).pulls,[])
  const invalid = await post(first,'repositories','TASK-1')
  assert.equal(invalid.status,400)
  assert.match((await invalid.json()).error,/repositories\.json/)
  assert.deepEqual((await (await post(second,'repositories','TASK-2')).json()).repositories,[])
})

test('task diff serves only the selected project and separates merge-base edits from local changes', async t => {
  const {first,second,getEvents,post} = await fixture(t)
  const git = (...args) => execFileSync('git',args,{cwd:first,encoding:'utf8',env:{
    PATH:process.env.PATH,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
  }}).trim()
  const commit = message => git('-c','user.name=Fixture','-c','user.email=fixture@example.com','commit','-qm',message)
  git('init','-q','-b','main')
  await writeFile(join(first,'tracked.txt'),'base\n')
  await writeFile(join(first,'staged.txt'),'base\n')
  await writeFile(join(first,'.env'),'opaque-initial-value\n')
  await writeFile(join(first,'.gitattributes'),'tracked.txt filter=fixture diff=fixture\n')
  git('add','tracked.txt','staged.txt','.env','.gitattributes')
  commit('base')
  git('checkout','-qb','feature/TASK-1')
  await writeFile(join(first,'tracked.txt'),'committed-branch-only\n')
  await writeFile(join(first,'Openbravo.properties'),'bbdd.password=\\\n  opaque-committed-value\n')
  git('add','tracked.txt','Openbravo.properties')
  commit('task changes')
  git('checkout','-q','main')
  await writeFile(join(first,'base-only.txt'),'new base branch only\n')
  git('add','base-only.txt')
  commit('base diverges')
  git('update-ref','refs/remotes/origin/main',git('rev-parse','HEAD'))
  git('checkout','-q','feature/TASK-1')
  git('remote','add','origin','https://private-credential@github.com/team/app.git')
  const head = git('rev-parse','HEAD')
  await writeFile(join(first,'staged.txt'),'staged-only\n')
  git('add','staged.txt')
  const index = await readFile(join(first,'.git','index'))
  await writeFile(join(first,'tracked.txt'),'local-only\nAPI_TOKEN=opaque-secret-value\n')
  await writeFile(join(first,'.env'),'opaque-value-from-env-file\n')
  await writeFile(join(first,'Openbravo.properties'),'bbdd.password=\\\n  opaque-local-value\n')
  await mkdir(join(first,'config'))
  await writeFile(join(first,'config','OPENBRAVO.PROPERTIES'),'untracked-file-contents\n')
  await writeFile(join(first,'untracked.txt'),'untracked-file-contents\n')
  git('config','filter.fixture.clean','touch filter-executed; cat')
  git('config','diff.fixture.textconv','touch textconv-executed')
  git('config','diff.external','touch external-executed')
  await writeFile(join(first,'.crew','repositories.json'),JSON.stringify({repositories:[
    {repo:'team/app',path:'.',base:'main'},
    {repo:'team/missing',path:'missing',base:'main'},
  ]}))
  await getEvents(first)
  assert.equal((await post(first,'diff','TASK-2')).status,404)
  assert.equal((await post(second,'diff','TASK-1')).status,404)
  assert.equal((await post(first,'diff','TASK-1',{origin:'https://example.com'})).status,403)
  assert.equal((await post(first,'diff','TASK-1&base=arbitrary')).status,400)
  const response = await post(first,'diff','TASK-1')
  assert.equal(response.status,200)
  const data = await response.json()
  assert.equal(data.task,'TASK-1')
  assert.ok(Number.isFinite(Date.parse(data.checkedAt)))
  const [app,missing] = data.repositories
  assert.deepEqual([app.id,app.name,app.branch,app.base,app.status],['team/app','app','feature/TASK-1','main','ready'])
  assert.match(app.committed.patch,/^\+committed-branch-only$/m)
  assert.doesNotMatch(app.committed.patch,/base-only|local-only|staged-only/)
  assert.match(app.local.patch,/^\+local-only$/m)
  assert.match(app.local.patch,/^\+staged-only$/m)
  assert.match(app.local.patch,/API_TOKEN=\[oculto\]/)
  assert.ok(app.local.untracked.includes('untracked.txt'))
  assert.doesNotMatch(JSON.stringify(data),/opaque-|untracked-file-contents|private-credential|filter-executed|textconv-executed|external-executed/)
  assert.ok(app.local.untracked.includes('[archivo sensible]'))
  assert.doesNotMatch(JSON.stringify(data),/Openbravo\.properties/i)
  assert.equal(git('rev-parse','HEAD'),head)
  assert.deepEqual(await readFile(join(first,'.git','index')),index)
  assert.equal(missing.status,'missing')
  assert.equal(missing.committed.patch,null)
  assert.equal(missing.local.patch,null)

  await writeFile(join(first,'tracked.txt'),'more local changes\n' + 'long local line\n'.repeat(4000))
  const bounded = await (await post(first,'diff','TASK-1')).json()
  assert.ok(bounded.repositories[0].local.truncated)
  assert.ok(bounded.repositories[0].local.patch.length <= 16 * 1024)
  git('update-ref','-d','refs/remotes/origin/main')
  const unavailable = await (await post(first,'diff','TASK-1')).json()
  assert.equal(unavailable.repositories[0].status,'blocked')
  assert.match(unavailable.repositories[0].reason,/referencia local/)
  assert.equal(unavailable.repositories[0].committed.patch,null)
})

test('published native links support independent inspections and concurrent event requests share one build', async t => {
  const scans = new Map(), checks = []
  const scanning = Promise.withResolvers(), releaseScan = Promise.withResolvers()
  const {first,second,getEvents,post} = await fixture(t,{mode:'--claude',inspectionServices:{
    async claudeEvents(workspace, crew, projects, {owned}) {
      scans.set(workspace,(scans.get(workspace) ?? 0)+1)
      const index = workspace.endsWith('/first') ? 1 : 2
      if (index === 1 && scans.get(workspace) === 2) {
        scanning.resolve()
        await releaseScan.promise
      }
      const events = (index === 1 ? [1,3] : [2]).flatMap(number => {
        const sessionId = thread(number), name = owned.get(sessionId)?.session
        return name ? [{...msg(name,pull(number)),sessionId}] : []
      })
      return {events,usage:{},instructions:{}}
    },
    async inspectDelivery({workspace,task,urls}) {
      checks.push({workspace,task,urls})
      return {task,pulls:[],checkedAt:new Date().toISOString()}
    },
  }})
  const original = {'NATIVE-1-dev':[1],'NATIVE-3-qa':[3]}
  await register(first,original)
  await register(second,{'NATIVE-2-dev':[2]})
  const index = {'TASK-1':[],'NATIVE-1':[pull(1)],'NATIVE-3':[pull(3)]}
  assert.deepEqual((await (await getEvents(first)).json()).taskInspection,index)
  // A cold direct POST still finds native links and selects the provider scope of its own workspace.
  assert.deepEqual((await (await post(second,'delivery','NATIVE-2')).json()).links,[pull(2)])
  assert.equal((await post(first,'delivery','NATIVE-2')).status,404)
  assert.equal(scans.get(first),1)
  assert.equal(scans.get(second),1)

  const poll = getEvents(first)
  const conditional = getEvents(first,{'If-None-Match':'"unseen"'})
  try {
    await Promise.race([scanning.promise,poll.then(() => { throw Error('The events request ended before the provider scan') })])
    const [delivery, repositories] = await Promise.all([post(first,'delivery','NATIVE-1'),post(first,'repositories','NATIVE-1')])
    assert.equal(delivery.status,200)
    assert.equal(repositories.status,200)
    assert.deepEqual((await delivery.json()).links,[pull(1)])
    assert.deepEqual((await repositories.json()).repositories,[])
    assert.equal(scans.get(first),2)
  } finally { releaseScan.resolve() }
  const [firstFeed, secondFeed] = await Promise.all([poll,conditional])
  assert.equal(firstFeed.headers.get('ETag'),secondFeed.headers.get('ETag'))
  assert.deepEqual(JSON.parse(await firstFeed.text()).taskInspection,index)
  await secondFeed.arrayBuffer()
  assert.equal(scans.get(first),2)
  assert.deepEqual(checks,[{workspace:second,task:'NATIVE-2',urls:[pull(2)]},{workspace:first,task:'NATIVE-1',urls:[pull(1)]}])

  await register(first,{...original,'NATIVE-1-dev':[1,4],'NATIVE-99-dev':[99]})
  assert.deepEqual((await (await post(first,'delivery','NATIVE-1')).json()).links,[pull(1)])
  assert.equal((await post(first,'repositories','NATIVE-1')).status,200)

  // The same observed conversation moves into the consulted task, out of it, or disappears.
  for (const changed of [{'NATIVE-1-dev':[1,3]}, {'NATIVE-3-qa':[3],'NATIVE-99-dev':[1]}, {'NATIVE-3-qa':[3]}]) {
    await register(first,changed)
    const invalidated = await post(first,'delivery','NATIVE-1')
    assert.equal(invalidated.status,409)
    assert.match((await invalidated.json()).error,/vínculo de las conversaciones/)
    assert.equal((await post(first,'repositories','NATIVE-1')).status,409)
  }
  assert.equal(scans.get(first),2)
  assert.equal(checks.length,3)
})

test('an Etendo worktree association takes priority over a changed Claude registry', async t => {
  const checks = []
  const {first,getEvents,post} = await fixture(t,{mode:'--claude',etendo:true,inspectionServices:{
    async claudeEvents(workspace) {
      const cwd = join(workspace,'worktrees','ETP-1','modules','repo')
      const sessionId = thread(1), session = 'ETP-1'
      return {events:[{sessionId,session,cwd,marker:true,type:'activity'}, {...msg(session,pull(1)),sessionId}], usage:{}, instructions:{}}
    },
    async inspectDelivery({task,urls}) {
      checks.push(urls)
      return {task,pulls:[],checkedAt:new Date().toISOString()}
    },
  }})
  await register(first,{'ETP-1':[1]})
  assert.deepEqual((await (await getEvents(first)).json()).taskInspection['ETP-1'],[pull(1)])
  await register(first,{'ETP-2':[1]})
  assert.deepEqual((await (await post(first,'delivery','ETP-1')).json()).links,[pull(1)])
  assert.equal((await post(first,'delivery','ETP-2')).status,404)
  assert.deepEqual(checks,[[pull(1)]])
})

test('inspection refreshes local links and withholds a GitHub result after links or scope change', async t => {
  const started = Promise.withResolvers(), releaseCheck = Promise.withResolvers()
  const checked = []
  const {first,getEvents,post} = await fixture(t,{mode:'--claude',inspectionServices:{
    async claudeEvents() { return {events:[msg('TASK-1-qa',pull(1))],usage:{},instructions:{}} },
    async inspectDelivery({task,urls}) {
      checked.push(urls)
      if (checked.length === 1) {
        started.resolve()
        await releaseCheck.promise
      }
      return {task,pulls:[],checkedAt:new Date().toISOString()}
    },
  }})
  assert.deepEqual((await (await getEvents(first)).json()).taskInspection,{'TASK-1':[pull(1)]})
  const log = join(first,'.crew','live.log')
  const local = number => `2030-01-01T00:00:00Z  TASK-1-dev  developer  say  MODEL test MESSAGE Linked ${pull(number)}\n`
  await writeFile(log,local(2))
  const pending = post(first,'delivery','TASK-1')
  try {
    await Promise.race([started.promise,pending.then(() => { throw Error('The inspection ended before checking its links') })])
    assert.deepEqual(checked,[[pull(1),pull(2)]])
    await writeFile(log,local(3))
  } finally { releaseCheck.resolve() }
  const changed = await pending
  assert.equal(changed.status,409)
  assert.match((await changed.json()).error,/cambiaron durante la consulta/)
  assert.deepEqual((await (await post(first,'delivery','TASK-1')).json()).links,[pull(1),pull(3)])

  const area = join(first,'.crew','operator-chat')
  await mkdir(area,{recursive:true})
  await writeFile(join(area,'archive.json'),JSON.stringify({version:1,sessions:{'TASK-1':'2030-01-01T00:00:00Z'}}),{mode:0o600})
  assert.equal((await post(first,'delivery','TASK-1')).status,404)
  assert.equal((await post(first,'repositories','TASK-1')).status,404)
  assert.deepEqual(checked,[[pull(1),pull(2)],[pull(1),pull(3)]])
})

test('a delivery dialog ignores replies after its links or task change', async () => {
  const page = dashboardSource
  const source = page.slice(page.indexOf('// task-inspection:start'),page.indexOf('// task-inspection:end'))
  const nodes = new Map()
  const element = (tag, text = '') => ({tag,textContent:text,children:[],
    replaceChildren(...items) { this.children = items }, append(...items) { this.children.push(...items) },
    showModal() { this.open = true }, close() { this.open = false; this.onclose() },
  })
  const node = id => {
    if (!nodes.has(id)) nodes.set(id,element(id))
    return nodes.get(id)
  }
  const requests = []
  const ctx = {document:{querySelector:node},element, taskKey:key => key, etendo:true, ticketMenu:{open:false}, roleLabel:name => name,
    AbortController, AbortSignal, fetch:(path,options) => new Promise(resolve => { requests.push({path,options,resolve}) }),
  }
  runInNewContext(source+`
    globalThis.renderTask = (task, urls) => {
      taskInspection = {[task]:urls};
      repoPlans = {etendo:true};
      renderTaskInspection(task);
    };
    globalThis.load = refreshTaskInspection;
  `,ctx)
  ctx.renderTask('ETP-10',[pull(1)])
  assert.equal(requests.length,0)
  node('#inspect-delivery').onclick()
  assert.equal(requests[0].path,'task-inspection/delivery?task=ETP-10')
  assert.equal(requests[0].options.method,'POST')
  assert.equal(requests[0].options.body,undefined)
  ctx.renderTask('ETP-10',[pull(2)])
  assert.equal(requests[0].options.signal.aborted,true)
  const result = (task, url) => ({ok:true,json:async () => ({task,links:[url],pulls:[],checkedAt:'2030-01-01T00:00:00Z'})})
  requests[0].resolve(result('ETP-10',pull(1)))
  const loading = ctx.load()
  ctx.renderTask('ETP-20',[pull(3)])
  assert.equal(node('#task-inspection').open,false)
  requests[1].resolve(result('ETP-10',pull(2)))
  await loading
  assert.deepEqual(node('#task-inspection-result').children,[])
})
