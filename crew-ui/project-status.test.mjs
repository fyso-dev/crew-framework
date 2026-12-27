import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {createHash, randomUUID} from 'node:crypto'
import {lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {runInNewContext} from 'node:vm'
import {parseMarkdown} from './markdown.mjs'
import {projectStatusUrl, publishProjectStatus, readProjectStatus} from './project-status.mjs'
import {startGlobalUi} from './server.mjs'

async function project(t) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-project-status-')))
  const state = join(workspace,'.crew')
  await mkdir(state)
  t.after(() => rm(workspace,{recursive:true,force:true}))
  return {workspace,state}
}

test('project status publishes to private state and serves the latest Markdown at the selected project mount', async t => {
  const first = await project(t)
  const second = await project(t)
  await writeFile(join(first.state,'global-projects.json'),JSON.stringify([second.workspace]),{mode:0o600})
  const port = process.env.CREW_UI_PORT
  process.env.CREW_UI_PORT = '0'
  const server = await startGlobalUi(first.workspace,{dev:true}).finally(() => {
    if (port === undefined) delete process.env.CREW_UI_PORT
    else process.env.CREW_UI_PORT = port
  })
  t.after(() => server.drain())
  const origin = 'http://127.0.0.1:' + server.address().port
  const mount = workspace => '/projects/' + createHash('sha256').update(workspace).digest('hex').slice(0,16) + '/'
  const path = mount(first.workspace)
  const endpoint = origin + path + 'project-status'
  const url = projectStatusUrl(origin,path)
  const empty = {markdown:null,updatedAt:null,audit:{layout:'unknown',lastAttempt:null,localChanges:'unchecked',reportExpired:null}}
  assert.deepEqual(await (await fetch(endpoint)).json(),empty)
  assert.match(await (await fetch(url)).text(),/href="#view=project-status"/)

  assert.deepEqual(await publishProjectStatus(first,{markdown:'# First'},url),{url})
  const savedPath = join(first.state,'operator-chat','project-status.md')
  assert.equal((await lstat(savedPath)).mode & 0o777,0o600)
  const report = await (await fetch(endpoint)).json()
  assert.equal(report.markdown,'# First')
  assert.ok(Number.isFinite(Date.parse(report.updatedAt)))
  await assert.rejects(publishProjectStatus(first,{markdown:'é'.repeat(64 * 1024)},url),/64 KiB/)
  assert.deepEqual(await (await fetch(endpoint)).json(),report)

  assert.deepEqual(await publishProjectStatus(first,{markdown:'# Latest'},url),{url})
  assert.equal((await (await fetch(endpoint)).json()).markdown,'# Latest')
  assert.deepEqual(await (await fetch(origin + mount(second.workspace) + 'project-status')).json(),empty)
  assert.equal((await fetch(endpoint,{headers:{origin:'https://example.org'}})).status,403)
  assert.equal((await fetch(endpoint,{method:'POST'})).status,403)
  await assert.rejects(readProjectStatus({...first,state:second.state}),/Invalid Crew project state/)
  await rm(savedPath)
  await symlink(join(first.state,'global-projects.json'),savedPath)
  assert.equal((await fetch(endpoint)).status,503)
})

test('publication MCP requires an active project-wide operator even when a caller knows the status URL', async t => {
  const {workspace} = await project(t)
  await promisify(execFile)(process.execPath,['--input-type=module','-e',`
    import assert from 'node:assert/strict'
    import {randomUUID} from 'node:crypto'
    import {join} from 'node:path'
    import {createHandler} from './mcp-crew.mjs'
    import {area,callerDirectory,writeJson} from './operator.mjs'
    import {processIdentity} from './processes.mjs'
    import {readProjectStatus} from './project-status.mjs'

    const [workspace,sessionId] = process.argv.slice(1)
    const state = join(workspace,'.crew')
    const pid = process.pid
    const {started} = await processIdentity(pid)
    const job = {id:randomUUID(),thread:randomUUID(),scope:'global',sessionId,pid,started,
      status:'running',spawned:true,scheduled:true,at:Date.now(),text:'Publish report'}
    const save = () => writeJson(join(area(state),'jobs.json'),{workspace,jobs:[job],sessions:[sessionId]})
    const register = scope => writeJson(join(callerDirectory(state),pid+'.json'),
      {kind:'operator',jobThread:true,pid,started,scope,sessionId,ticket:''})
    const url = 'http://127.0.0.1:55124/projects/aabbcc1122334455/#view=project-status'
    const env = {CREW_MCP_OPERATOR_SCOPE:'global',CREW_MCP_PROJECT_STATUS_URL:url}
    const handler = createHandler({workspace,state,chatSession:sessionId,env})
    const name = 'crew_publish_project_status'
    const call = async (handler,markdown) => (await handler({id:1,method:'tools/call',
      params:{name,arguments:{markdown}}})).result

    await save()
    await register('thread')
    assert.equal((await call(handler,'# Thread')).isError,true)
    await register('global')
    const listed = (await handler({id:1,method:'tools/list'})).result.tools
    assert.ok(listed.some(tool => tool.name === name))
    const readonly = createHandler({workspace,state,mode:'readonly',ticket:'ticket-1',chatSession:sessionId,env})
    assert.equal((await call(readonly,'# Readonly')).isError,true)
    const published = await call(handler,'# Scheduled report')
    assert.deepEqual(JSON.parse(published.content[0].text),{url})
    job.status = 'done'
    await save()
    assert.equal((await call(handler,'# Inactive')).isError,true)
    assert.equal((await readProjectStatus({workspace,state})).markdown,'# Scheduled report')
  `,workspace,randomUUID()],{cwd:dirname(fileURLToPath(import.meta.url))})
})

test('status view builds a stable link and renders the latest report through the Markdown parser', async () => {
  const html = await readFile(new URL('./index.html',import.meta.url),'utf8')
  const start = html.indexOf('function projectStatusView()')
  const end = html.indexOf('\n};',html.indexOf("#project-status-copy').onclick",start))
  const source = html.slice(start,end+3)
  const nodes = new Map()
  const element = (tag,text,css) => ({tag,text,css,children:[],hidden:true,
    replaceChildren(...children) { this.children = children },append(...children) { this.children.push(...children) }})
  const document = {querySelector(selector) {
    if (!nodes.has(selector)) nodes.set(selector,element(selector))
    return nodes.get(selector)
  }}
  const location = new URL('https://example.org/projects/aabbcc1122334455/#view=project-status')
  let copied, status = 200, audit
  const context = {document,element,location,URL,URLSearchParams,parseMarkdown,buildMarkdown:node => node,flowDate:value => value,
    navigator:{clipboard:{writeText:async url => { copied = url }}},
    fetch:async path => {
      assert.equal(path,'project-status')
      return {ok:status === 200,status,json:async () => ({markdown:'# Ready',updatedAt:'2026-12-24T00:00:00.000Z',audit})}
    }}
  runInNewContext(source,context)
  assert.equal(context.projectStatusView(),true)
  await context.loadProjectStatus()
  const report = document.querySelector('#project-status-document')
  assert.deepEqual(report.children,parseMarkdown('# Ready'))
  assert.equal(report.hidden,false)
  const health = document.querySelector('#project-audit')
  const rendered = () => JSON.stringify(health.children)
  assert.match(rendered(),/Sin auditoría registrada/)
  audit = {snapshot:{sha:'a'.repeat(40)},checkedAt:'2026-12-20T12:00:00.000Z',layout:'separate',
    lastAttempt:{checkedAt:'2026-12-20T12:12:00.000Z',state:'dirty',reason:'dirty',sha:'a'.repeat(40),expired:true,message:'Hay cambios sin confirmar.'},
    rows:[{title:'Seguridad',static:'gap',findings:[{id:'policy-empty',level:'gap',message:'PR #109',priority:'P1'}],
      evidence:[],declaration:{kind:'skip',state:'current',on:'2026-12-20'},runtime:{state:'unknown',receipts:[],findings:[]}}],
    proposals:[],coverage:{},batches:[{queue:'queue',plan:'plan',model:'model',through:'last',at:'2026-12-20T09:00:00.000Z',accepted:2,assessed:1,
      perAccepted:{interventions:null,rescues:null,humanSeconds:null,retries:0.5,executionMs:47,costUSD:null}}]}
  await context.loadProjectStatus()
  for (const expected of ['Último intento','Hay cambios sin confirmar','Última auditoría completa','mismo commit',
    'siguen sin verificar','estado privado vinculado','Requiere actualización','PR #109','Excepción','Ejecución sin comprobar','Costo sin dato','Reintentos 0,5'])
    assert.ok(rendered().includes(expected),expected)
  assert.doesNotMatch(rendered(),/Mismo HEAD|HEAD cambió/)
  const zero = {runs:0,completed:0,blocked:0,reviewRejections:0,qaRejections:0,pushBlocks:0,retries:0,duplicates:0,unreadable:0,omitted:0}
  audit.operations = {live:{...zero,runs:12,blocked:9,completed:3},archived:{...zero,runs:65,omitted:1}}
  audit.met = 1
  audit.onWord = 1
  audit.rows[0].state = 'fail'
  audit.rows.push({own:true,ordinal:1,title:'Criterio del proyecto 1',state:'skip',onWord:true,
    static:'gap',findings:[],evidence:[],runtime:{receipts:[],findings:[],state:'unknown'}})
  await context.loadProjectStatus()
  for (const expected of ['Configuración · 1 de 2 cubiertos','Por declaración','No cumple','Criterio del proyecto 1',
    'Actividad del proyecto · 77 ejecuciones','Sin archivar','Archivo','Rechazos de QA','Omitidos','fuera del flujo'])
    assert.ok(rendered().includes(expected),expected)
  audit = {lastAttempt:{state:'unsupported',reason:'linked-worktree',message:'Usa un clon regular.',checkedAt:'2026-12-20T12:15:00.000Z'}}
  await context.loadProjectStatus()
  assert.match(rendered(),/Usa un clon regular/)
  assert.match(rendered(),/Sin informe completo/)
  assert.doesNotMatch(rendered(),/PR #109|Reintentos 0,5/)
  assert.equal(document.querySelector('#project-status-feedback').textContent,'')
  await document.querySelector('#project-status-copy').onclick()
  assert.equal(copied,location.href)
  status = 503
  await context.loadProjectStatus()
  assert.equal(report.hidden,false)
  status = 403
  await context.loadProjectStatus()
  assert.equal(report.hidden,true)
  assert.equal(report.children.length,0)
  assert.equal(health.hidden,true)
  assert.equal(health.children.length,0)
})
