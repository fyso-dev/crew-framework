import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { taskInspectionInputs, taskInspectionRequest } from './task-inspection.mjs'
import { startGlobalUi } from './server.mjs'

const pull = number => `https://github.com/example/repo/pull/${number}`
const msg = (session,text) => ({session,type:'message',text})

test('task inspection uses canonical aliases, queue-only tickets, flow and cached board references', () => {
  const indexed = taskInspectionInputs({
    events:[msg('ETP-10-dev',pull(1)),msg('ETP-10-review',pull(2)+'#discussion'),msg('archived',pull(7)),msg('ETP-30',pull(8)),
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

test('global inspection routes resolve targets and repository settings inside the selected project', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(),'crew-task-inspect-')))
  const workspaces = ['first','second'].map(name => join(root,name))
  const [first, second] = workspaces
  const oldPort = process.env.CREW_UI_PORT
  let server
  t.after(async () => {
    if (server) await server.drain()
    if (oldPort === undefined) delete process.env.CREW_UI_PORT
    else process.env.CREW_UI_PORT = oldPort
    await rm(root,{recursive:true,force:true})
  })
  process.env.CREW_UI_PORT = '0'
  for (const [index, workspace] of workspaces.entries()) {
    const state = join(workspace,'.crew')
    await mkdir(state,{recursive:true})
    await writeFile(join(state,'live.log'),`2030-01-01T00:00:00Z  TASK-${index + 1}-dev  developer  say  MODEL test MESSAGE Recorded locally\n`)
  }
  await writeFile(join(first,'.crew','global-projects.json'),JSON.stringify([second]),{mode:0o600})
  await writeFile(join(first,'.crew','repositories.json'),'{')
  server = await startGlobalUi(first,{dev:true})
  const origin = `http://127.0.0.1:${server.address().port}`
  const route = workspace => origin + '/projects/' + createHash('sha256').update(workspace).digest('hex').slice(0,16) + '/'
  const getFeed = async workspace => (await fetch(route(workspace) + 'events')).json()
  const post = (workspace,kind,task,headers = {}) => fetch(route(workspace) + `task-inspection/${kind}?task=${task}`,{
    method:'POST',headers:{origin,'sec-fetch-site':'same-origin','x-crew-request':'task-inspection', ...headers},
  })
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

test('a delivery dialog ignores replies after its links or task change', async () => {
  const page = await readFile(new URL('./index.html',import.meta.url),'utf8')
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
