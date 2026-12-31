import test from 'node:test'
import assert from 'node:assert/strict'
import { reference } from './fixtures/approved-reference.mjs'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { appendFileSync, cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, readdirSync, symlinkSync, linkSync, readlinkSync, realpathSync, unlinkSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter as pathDelimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { setTimeout as delay } from 'node:timers/promises'
import { heartbeatInterval, heartbeatLifetime } from '../tools/run-liveness.mjs'
import { fixture as queueFixture, compare } from './fixtures/evolution-queue.mjs'
import { planned, worker } from './fixtures/queue-plan.mjs'
import {dashboardSource} from '../crew-ui/dashboard-source.mjs'
import { installedCrewFixture } from './fixtures/installed-crew.mjs'

const source = fileURLToPath(new URL('../', import.meta.url))
const read = file => readFileSync(file, 'utf8')

test('the documented release inventory check rejects defective manifests', t => {
  const root = mkdtempSync(join(tmpdir(), 'crew-checksums-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const skill = read(join(source, 'skills/validate-release.md'))
  const example = skill.match(/^## Optional checksum and inventory check\n[\s\S]*?^```sh\n([\s\S]*?)^```$/m)?.[1]
  assert.ok(example, 'The inventory check must include a runnable shell example')

  function manifestRow(file, contents, marker = ' ') {
    writeFileSync(join(root, file), contents)
    return createHash('sha256').update(contents).digest('hex') + ' ' + marker + file
  }

  const tar = manifestRow('release.tar.gz', 'tar fixture')
  const zip = manifestRow('release.zip', 'zip fixture', '*')
  const extra = manifestRow('extra.txt', 'unexpected fixture')
  const badDigest = '0'.repeat(64) + tar.slice(64)
  const cases = [
    { name: 'clean', rows: [tar, zip] },
    { name: 'digest mismatch', rows: [badDigest, zip], error: /Checksum mismatch: release\.tar\.gz/ },
    { name: 'malformed row', rows: [tar, zip, 'invalid row'], error: /Malformed checksum row 3/ },
    { name: 'missing row', rows: [tar], error: /Missing manifest entry: release\.zip/ },
    { name: 'duplicate row', rows: [tar, tar], error: /Duplicate manifest entry: release\.tar\.gz/ },
    { name: 'unexpected row', rows: [tar, zip, extra], error: /Unexpected manifest entry: extra\.txt/ },
  ]
  for (const { name, rows, error } of cases) {
    writeFileSync(join(root, 'SHA256SUMS'), rows.join('\n') + '\n')
    const result = spawnSync('sh', [], { cwd: root, input: example, encoding: 'utf8' })
    assert.ifError(result.error)
    assert.equal(result.status, error ? 1 : 0, `${name}: ${result.stderr}`)
    if (error) assert.match(result.stderr, error, name)
    else assert.equal(result.stdout.trim(), 'Checksums and release inventory verified')
  }
})

function validateReleasePack(pack, folder = source) {
  assert.equal(pack.version, read(join(folder, 'VERSION')).trim())
  const packed = new Set(pack.files.map(file => file.path))
  for (const path of packed) {
    assert.doesNotMatch(path, /(^|\/)\.crew\/|\.log$|\.sqlite(?:-(?:shm|wal|journal))?$/, path)
    assert.doesNotMatch(path, /(^|\/)tests\/|\.test\.[^/]+$/, path)
  }
  // Unreleased entries live outside CHANGELOG.md until the release, so the package carries them too.
  for (const name of readdirSync(join(folder, 'changes'))) assert.ok(packed.has('changes/' + name), `npm package is missing changes/${name}`)
  for (const artifact of [
    'templates/board-pm.md',
    'docs/autopilot.md',
    'docs/board-operations.md',
    'docs/board-source.md',
    'docs/delivery.md',
    'docs/launch-adapters.md',
    'docs/scheduled-tasks.md',
    'docs/human-actions.md',
    'docs/hosted.md',
    'crew-ui/request-boundary.mjs',
    ...['', '-cli', '-guard', '-launch', '-mcp', '-paths', '-preview', '-schema', '-store', '-terminal', '-view']
    .map(part => `crew-ui/human-action${part || 's'}.mjs`),
    'crew-ui/board-operations.mjs',
    'crew-ui/board-source.mjs',
    'crew-ui/board-policy.mjs',
    'crew-ui/board-storage.mjs',
    'crew-ui/board-mcp.mjs',
    'crew-ui/delivery.mjs',
    'crew-ui/delivery-evidence.mjs',
    'crew-ui/repository-plan.mjs',
    'crew-ui/task-inspection.mjs',
    'crew-ui/scheduler.mjs',
    'crew-ui/schedule-recurrence.mjs',
    'crew-ui/dagu.mjs',
    'crew-ui/dagu-local.mjs',
    'crew-ui/dagu-external.mjs',
    'crew-ui/dagu-requests.mjs',
    'crew-ui/dagu-service.mjs',
    'crew-ui/operator-runtime.mjs',
    'crew-ui/flow-recovery.mjs',
    'crew-ui/etendo-flow-proof.mjs',
    'docs/dagu.md',
    'docs/flows.md',
    'docs/operator-chat.md',
    'docs/roles.md',
    'tools/roles-import.mjs',
    'crew-ui/factory-stage.mjs',
    'factory/bin/crew.js',
    'factory/src/request-output.js',
    'factory/package.json',
    'factory/README.md',
    'crew-ui/plan-diagrams.mjs',
    'crew-ui/vendor/mermaid/mermaid.min.js',
    'crew-ui/vendor/mermaid/THIRD-PARTY-LICENSES.txt',
  ]) assert.ok(packed.has(artifact), `npm package is missing ${artifact}`)
  for (const artifact of packed) {
    assert.doesNotMatch(artifact, /^factory\/(?:test|test-support|evals|scripts|addons|\.github)\//)
  }
}

const installedCrew = installedCrewFixture(source, validateReleasePack)

test('the installed package provides both the Framework and bundled Factory commands', t => {
  const { root, prefix, run } = installedCrew(t)
  const workspace = join(root, 'project')
  mkdirSync(workspace)
  execFileSync('git', ['init', '-q', '-b', 'main', workspace], { stdio: 'pipe' })
  const executable = join(prefix, 'bin/crew-factory')
  const env = { ...process.env, CREW_FACTORY_CHECKOUT: join(root, 'missing-checkout') }
  const factory = (args, input) => execFileSync(executable, args, { cwd: root, env, input, encoding: 'utf8' })
  const { version } = JSON.parse(read(join(source, 'factory/package.json')))
  assert.equal(factory(['--version']).trim(), version)
  assert.match(factory(['-C', workspace, 'status']), /Sin ejecuciones/)
  const policy = join(root, 'factory.json')
  writeFileSync(policy, JSON.stringify({ task: { scope: { allow: ['src/**'], protected: ['test/**'] }, checks: [['true']] } }))
  const message = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n'
  const response = JSON.parse(factory(['-C', workspace, 'mcp', policy], message))
  assert.deepEqual(response.result.tools.map(tool => tool.name), ['crew_status', 'crew_start'])
  run(workspace, 'init', 'Check both installed entrypoints')
  assert.match(run(workspace, 'status'), /Check both installed entrypoints|project/)
})

async function openUi(program, args, options, check) {
  const child = spawn(program, args, {...options, stdio:['ignore','pipe','pipe']})
  const closed = once(child, 'close')
  const failed = new AbortController()
  const timeout = setTimeout(() => failed.abort(), 5000)
  let stderr = '', output = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk })
  try {
    const url = await new Promise((resolve, reject) => {
      failed.signal.addEventListener('abort', () => reject(Error('Crew UI startup timed out: ' + stderr)), {once:true})
      child.once('error', reject)
      child.once('close', code => reject(Error('Crew UI exited: ' + code + ' ' + stderr)))
      child.stdout.on('data', () => {
        const address = output.match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0]
        if (address) resolve(address)
      })
    })
    clearTimeout(timeout)
    const request = (path = '', init = {}) => fetch(new URL(path,url), {...init, signal:AbortSignal.timeout(5000)})
    await check(request)
  } finally {
    clearTimeout(timeout)
    child.kill()
    await closed
  }
}

function roleUi(html, data, {hash = '',mode = 'project-transcripts',storage = new Map()} = {}) {
  class Node {
    children = []
    dataset = {}
    attributes = {}
    classList = { toggle() {} }
    constructor(tag) { this.tag = tag }
    append(...children) { this.children.push(...children) }
    replaceChildren(...children) { this.children = children }
    // Where the drawer script puts a block is checked in drawer-ui.test.mjs.
    before() {}
    after() {}
    insertBefore(node, before) {
      this.children = this.children.filter(child => child !== node)
      this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, node)
      node.remove = () => { this.children = this.children.filter(child => child !== node) }
    }
    get options() { return this.children }
    addEventListener() {}
    clientWidth = 1200
    style = {setProperty() {}}
    get childElementCount() { return this.children.filter(child => child instanceof Node).length }
    get firstElementChild() { return this.children[0] }
    get lastElementChild() { return this.children.at(-1) }
    closest() { return this }
    querySelector(query) {
      return descendants(this, child => child.tag === query ||
        (query === '[role=status]' && child.attributes.role === 'status'))[0] ?? null
    }
    querySelectorAll(query) { return query === '[data-thread]' ? descendants(this, child => !!child.dataset.thread) : [] }
    contains(node) { return node === this || descendants(this, child => child === node).length > 0 }
    setAttribute(key,value) { this.attributes[key] = value }
    focus() { document.activeElement = this }
  }
  const nodes = new Map()
  const select = id => {
    if (!nodes.has(id)) nodes.set(id,new Node(id))
    return nodes.get(id)
  }
  const descendants = (node, match) => node.children.flatMap(child =>
    typeof child === 'string' ? [] : [...(match(child) ? [child] : []), ...descendants(child,match)])
  const body = node => [node.textContent,...node.children.map(child => typeof child === 'string' ? child : body(child))].filter(Boolean).join(' ')
  const document = {documentElement:{dataset:{ui:mode}}, querySelector:select,
    querySelectorAll:query => query === '#thread-list [data-thread]' ? select('#thread-list').querySelectorAll('[data-thread]') : [],
    createElementNS:(_namespace,tag) => new Node(tag),
    createElement:tag => new Node(tag), createTextNode:text => text}
  select('#task-handoff').append(new Node('summary'), new Node('div'))
  const noteStatus = new Node('span')
  noteStatus.setAttribute('role','status')
  select('#personal-note').append(new Node('summary'), new Node('textarea'), noteStatus,
    select('#note-retry'), select('#note-delete'))
  select('#crew-build').append(new Node('summary'), new Node('p'))
  select('#runner-version').append(new Node('summary'), new Node('p'))
  select('#activity').checked = true
  const location = new URL('http://fixture/#' + hash)
  const buttons = () => select('#timeline').querySelectorAll('[data-thread]')
  const labels = id => descendants(select(id),node => node.tag === 'strong').map(node => node.textContent)
  const click = button => button.onclick({preventDefault() {}})
  let hashchange
  const local = new Map()
  let snapshot = data
  let notModified = false
  let elapsed = 0
  let answerQuestions = () => ({ok:true,json:async () => ({questions:[]})})
  const requests = []
  let nextId = 0
  const script = html.split('<script>')[1].split('</script>')[0].replace(/\brefresh\(\);\s*$/, '')
  const ui = runInNewContext(script + '\n({refresh, roleLabel})', {
    Option:class extends Node {
      constructor(text, value) { super('option'); this.textContent = text; this.value = value }
    },
    addEventListener() {}, ResizeObserver:class { observe() {} },
    getComputedStyle:() => ({columnGap:'12px', paddingLeft:'0px', paddingRight:'0px'}),
    matchMedia:() => ({matches:false}), screenQuery:() => ({matches:false}), zoomedQuery:query => query, pageZoom:() => 1,
    document, location, URL, URLSearchParams, AbortSignal, setInterval() {}, setTimeout() {}, requestAnimationFrame() {},
    Date:class extends Date { static now() { return super.now() + elapsed } },
    crypto:{randomUUID:() => '00000000-0000-4000-8000-' + String(++nextId).padStart(12,'0')},
    sessionStorage:{getItem:key => storage.get(key),setItem:(key,value) => storage.set(key,value)},
    localStorage:{getItem:key => local.get(key) ?? null,setItem:(key,value) => local.set(key,value),removeItem:key => local.delete(key)},
    history:{replaceState:(_state,_title,url) => { if (url) location.hash = url.hash }, pushState:(_state,_title,url) => { location.hash = url.hash }},
    window:{addEventListener:(event, listener) => { if (event === 'hashchange') hashchange = () => listener({oldURL:'http://fixture/'}) }},
    fetch:async (path,options) => {
      if (path === 'events') return notModified ? {status:304} : {ok:true, json:async () => snapshot, headers:{get:() => null}}
      requests.push({path,options})
      return answerQuestions(path,options)
    },
  })
  return {
    ui, select, document, location, buttons, labels, click, descendants, body, hashchange, requests, storage,
    advance:milliseconds => { elapsed += milliseconds },
    set notModified(value) { notModified = value },
    set snapshot(value) { snapshot = value },
    set answerQuestions(value) { answerQuestions = value },
  }
}

async function checkRoleView(html, data, task, threadId) {
  const fixture = roleUi(html,data,{hash:'view=progress&ticket=' + task})
  const {ui, select, document, location, buttons, labels, click, descendants, body, hashchange} = fixture
  await ui.refresh()
  assert.deepEqual(['developer','reviewer','supervisor','qa','Luna','Usuario'].map(ui.roleLabel),
    ['Desarrollador','Revisor','Supervisor','QA','Luna','Usuario'])
  assert.deepEqual(labels('#progress'),['Revisor','Desarrollador','Revisor','Desarrollador'])
  const reviewLink = descendants(select('#progress'),node => node.tag === 'a').find(node => node.href.includes(threadId('7')))
  assert.ok(reviewLink)
  location.hash = reviewLink.href
  hashchange()
  assert.equal(select('#thread-pane').hidden,false)
  assert.equal(select('#native-heading').textContent,'Revisor')
  // The tool call is a shared card: a group title, then the tool's own name (the role moved to the card's detail line).
  assert.deepEqual(labels('#native-timeline'),['Usuario','Revisor','1 llamada a una herramienta','fixture-tool'])
  assert.match(body(select('#native-timeline')),/Revisor/)
  assert.match(select('#native-subtitle').textContent,/Ejecución 1.*Codex.*Solo lectura/)
  assert.doesNotMatch(select('#native-subtitle').textContent,/00000000/)
  click(select('#thread-back'))
  assert.equal(select('#thread-pane').hidden,true)
  assert.equal(document.activeElement.dataset.thread,threadId('7'))
  assert.equal(select('#narrative-heading').textContent,'Conversación del supervisor')
  assert.deepEqual(labels('#crew-strip'),['Supervisor','Revisor','Desarrollador'])
  assert.deepEqual(buttons().map(node => node.dataset.thread),['6','7','8','9'].map(threadId))
  const rounds = select('#timeline').children
  assert.equal(rounds.length,2)
  assert.deepEqual(rounds.map(group => group.querySelectorAll('[data-thread]').map(node => node.dataset.thread)),
    [['6','7'],['8','9']].map(ids => ids.map(threadId)))
  assert.match(body(rounds[0]),/Primera actualización del supervisor.*developer 6 reply/)
  assert.match(body(rounds[1]),/Segunda actualización del supervisor.*developer 8 reply/)
  assert.match(body(rounds[1]),/La ejecución falló/)
  assert.doesNotMatch(body(select('#timeline')),/Original request|Terminó listen|00000000/)
  // The dashboard now shows complete replies inline, once for each execution.
  for (const round of rounds) assert.equal((body(round).match(/detalle extenso/g) ?? []).length, 20)
  assert.equal((body(select('#timeline')).match(/reviewer 7 reply/g) ?? []).length,1)

  const roleSnapshot = (state) => {
    fixture.snapshot = {...data,progress:data.progress.map(ticket => ticket.session !== task ? ticket : {
      ...ticket, steps:ticket.steps.map(step => step.conversationId !== threadId('8') ? step :
        {...step,end:undefined,exit:undefined,...state}),
    })}
  }
  roleSnapshot({live:true,lastActivity:Date.now()})
  await ui.refresh()
  const liveReply = select('#timeline').children[1]
  const green = node => descendants(node,item => item.className === 'dot live').length
  assert.match(body(liveReply),/En curso/)
  assert.equal(green(liveReply),1)
  assert.equal(green(select('#crew-strip')),1)
  assert.equal(green(select('#timeline').children[0]),0)
  click(buttons()[2])
  assert.equal(green(select('#native-status')),1)
  select('#activity').checked = false
  select('#activity').onchange()
  assert.match(body(select('#native-status')),/En curso/)
  select('#activity').checked = true
  select('#activity').onchange()
  roleSnapshot({lastActivity:Date.now()})
  await ui.refresh()
  assert.match(body(select('#native-status')),/Estado sin confirmar.*Última actividad/)
  assert.equal(green(select('#crew-strip')),0)
  location.hash = '#view=progress&ticket=' + task
  hashchange()
  assert.match(body(select('#progress')),/Estado sin confirmar.*Última actividad/)
  roleSnapshot({live:true})
  await ui.refresh()
  assert.match(body(select('#progress')),/En curso/)
  assert.equal(green(select('#progress')),2)
  fixture.snapshot = data
  await ui.refresh()
  location.hash = '#ticket=' + task
  hashchange()

  const trigger = buttons()[2]
  const directHref = trigger.href
  const row = id => select('#thread-list').querySelectorAll('[data-thread]').find(node => node.dataset.thread === id)
  click(trigger)
  assert.equal(select('#thread-pane').hidden,false)
  assert.equal(document.activeElement,select('#native-heading'))
  click(trigger)
  assert.equal(select('#thread-pane').hidden,true)
  assert.equal(document.activeElement,row(trigger.dataset.thread))
  assert.equal(location.hash,'#ticket=' + task)
  assert.equal(trigger.href,directHref)
  assert.equal(trigger.textContent,'Abrir conversación')

  click(buttons()[1])
  click(trigger)
  assert.equal(select('#native-heading').textContent,'Desarrollador')
  assert.match(select('#native-subtitle').textContent,/Ejecución 2/)
  assert.match(body(select('#native-timeline')),/developer 8 reply/)
  assert.doesNotMatch(body(select('#native-timeline')),/reviewer 7 reply|developer 6 reply/)
  const newer = structuredClone(data.events.find(event => event.marker && event.sessionId === threadId('9')))
  newer.sessionId = '99999999-9999-4999-8999-999999999999'
  newer.time = '2099-01-01T00:00:00Z'
  let snapshot = {...data,events:[...data.events,newer,{...newer,session:'NEW-TASK', sessionId:'88888888-8888-4888-8888-888888888888'}]}
  fixture.snapshot = snapshot
  await ui.refresh()
  assert.equal(select('#native-heading').textContent,'Desarrollador')
  assert.match(body(select('#native-timeline')),/developer 8 reply/)
  assert.match(location.hash,new RegExp('ticket=' + task))
  assert.equal(buttons().length,5)
  const refreshedTrigger = buttons().find(link => link.dataset.thread === threadId('8'))
  assert.ok(refreshedTrigger)
  snapshot = {...snapshot,events:snapshot.events.filter(event => event.sessionId !== threadId('8'))}
  fixture.snapshot = snapshot
  await ui.refresh()
  assert.match(body(select('#native-timeline')),/Esta conversación no está disponible/)
  assert.match(location.hash,new RegExp(threadId('8')))
  click(select('#thread-back'))
  assert.equal(document.activeElement,select('#narrative-heading'))
  const afterClose = {...newer,agent:'reviewer',sessionId:'77777777-7777-4777-8777-777777777777'}
  fixture.snapshot = {...snapshot,events:[...snapshot.events,afterClose]}
  await ui.refresh()
  assert.equal(select('#thread-pane').hidden,true)

  select('#conversation-role').value = 'reviewer'
  select('#conversation-role').onchange()
  assert.deepEqual(buttons().map(node => node.dataset.thread),[threadId('7'),threadId('9'),newer.sessionId,afterClose.sessionId])
  assert.match(body(select('#timeline')),/Primera actualización del supervisor/)
  location.hash = 'ticket=BOARD-003'
  hashchange()
  assert.equal(select('#narrative-heading').textContent,'Conversación de Crew')
  assert.deepEqual(labels('#crew-strip'),['builder'])
  assert.match(body(select('#timeline')),/visible Crew message/)
  assert.equal(buttons()[0].dataset.thread,threadId('1'))
  assert.equal(select('#thread-pane').hidden,true)
}

function ticketChatFixture() {
  const uiFile = name => read(join(source,'crew-ui',name))
  const html = dashboardSource
    .replace('/*__OPERATOR_CHAT__*/',() => uiFile('operator-chat.mjs').replace(/^export /gm,''))
    .replace('/*__MARKDOWN__*/',() => uiFile('markdown.mjs').replace(/^export /gm,''))
    .replace('/*__TICKET_STATUS__*/',() => uiFile('ticket-status.mjs').replace(/^(?:import .*\n|export )/gm,''))
    .replace('/*__COSTS_SUMMARY__*/',() => uiFile('costs-summary.mjs').replace(/^export /gm,''))
    .replace('/*__CONVERSATIONS__*/',() => uiFile('conversations.mjs').replace(/^export /gm,''))
  const thread = number => '00000000-0000-4000-8000-' + String(number).padStart(12,'0')
  const time = minute => new Date(Date.UTC(2026,0,1,0,minute)).toISOString()
  const run = (session,number,agent) => [
    {session,sessionId:thread(number),agent,provider:'Codex',time:time(number),type:'activity',action:'Sesión',marker:true},
    {session,sessionId:thread(number),agent,time:time(number),type:'message',text:session + ' transcript ' + number},
  ]
  const message = (session,text,minute) => ({session,text,time:time(minute),agent:'supervisor',type:'message',action:'say'})
  const data = {events:[...run('ONE',1,'reviewer'),...run('ONE',2,'developer'),...run('TWO',3,'reviewer'),
    ...run('TWO',4,'developer'),...run('TWO',5,'qa'),message('ONE','Answer from ONE',7),message('THREE','Answer from THREE',8)],
  progress:[
    {session:'ONE',steps:[],conversations:[{id:thread(1)},{id:thread(2)}]},
    {session:'TWO',steps:[
      {agent:'developer',action:'build',start:Date.parse(time(4)),exact:true,conversationId:thread(4)},
      {agent:'qa',action:'build',start:Date.parse(time(5)),exact:false,conversationId:thread(5)},
    ],conversations:[{id:thread(3)}]},
  ],usage:{}}
  return {html,data,thread,message}
}

test('the page shows one status per ticket and closes a finished run with its stage result', async () => {
  const {html,thread} = ticketChatFixture()
  const time = minute => new Date(Date.UTC(2026,0,1,0,minute)).toISOString()
  const run = (session,number) => [
    {session,sessionId:thread(number),agent:'developer',time:time(number),type:'activity',action:'Sesión',marker:true},
    {session,sessionId:thread(number),agent:'developer',time:time(number),type:'message',text:session + ' reply'},
  ]
  const step = (number,extra = {}) => ({agent:'developer',action:'build',start:Date.parse(time(number)),
    end:Date.parse(time(number + 1)),exact:true,conversationId:thread(number),overlap:[],...extra})
  const ticket = (session,...steps) => ({session,steps,blocked:[]})
  const flow = (task,number,status,events) => ({task,flow:'demo',status,step:1,steps:[{status:'qa',agent:'developer'}],
    session:task,reason:'',after:[],completionJobs:[],
    timeline:events.map(event => ({event,step:1,session:task,sessionId:thread(number),at:time(number)}))})
  const data = (status,events) => ({
    events:[...run('FLOW',1),...run('TASK',3),...run('PROBABLE',5),...run('OPEN',7)],
    flows:[flow('FLOW',1,status,events),flow('PROBABLE',5,'blocked',['running','blocked'])],
    progress:[ticket('FLOW',step(1)),ticket('FLOW-doc',step(9,{conversationId:thread(9)})),ticket('PROBABLE',step(5,{exact:false})),
      ticket('FLOW-ops',step(11,{exit:'143',failed:true,conversationId:thread(11)})),ticket('OPEN',step(7,{end:undefined}))],
    taskStatuses:{FLOW:'qa',TASK:'blocked',PROBABLE:'qa',OPEN:'qa'},taskKeys:{'FLOW-doc':'FLOW','FLOW-ops':'FLOW'},
    taskStatusLabels:{qa:'En QA',blocked:'Bloqueada'},usage:{},
  })
  const fixture = roleUi(html,data('running',['running']),{hash:'ticket=FLOW'})
  const {ui,select,body,descendants,location,hashchange} = fixture
  const row = key => [...select('#attention-list').children,...select('#sessions').children]
    .find(button => button.dataset.ticket === key)
  const all = (id,match) => descendants(select(id),match)
  const classed = (node,name) => descendants(node,child => child.className?.split(' ').includes(name))
  await ui.refresh()
  assert.match(body(select('#timeline')),/Terminó/)
  assert.doesNotMatch(body(select('#timeline')),/Etapa bloqueada/)

  // The flow records the block later: rows already drawn must follow.
  fixture.snapshot = data('blocked',['running','blocked'])
  await ui.refresh()
  assert.match(body(select('#timeline')),/Terminó · Etapa bloqueada/)
  const blocked = row('FLOW')
  assert.equal(blocked.children[0].className,'dot down')
  assert.deepEqual(classed(blocked,'detail-line').map(body),['Bloqueado 1/1 En QA'])
  assert.equal(blocked.title,'FLOW · Bloqueado\nFlujo demo · 1/1 · En QA')
  const stuck = row('TASK')
  assert.equal(stuck.children[0].className,'dot down')
  // The task stage says the same as the status: it is not repeated.
  assert.deepEqual(classed(stuck,'detail-line').map(body),['Bloqueado'])
  assert.deepEqual(select('#sessions').children.map(button => button.dataset.ticket).filter(key => ['FLOW','TASK','PROBABLE'].includes(key)),[])
  assert.equal(stuck.title,'TASK · Bloqueado')
  const strip = all('#crew-strip',node => node.className === 'pill sm down')
  assert.deepEqual(strip.map(body),['Terminó · Etapa bloqueada'])
  const outside = all('#task-gantt',node => node.dataset.status === 'finished')
  assert.equal(outside.length,1)
  assert.match(body(outside[0]),/Terminó/)
  // Exit 143 is an interruption, not a failure.
  const interrupted = all('#task-gantt',node => node.dataset.status === 'interrupted')
  assert.equal(interrupted.length,1)
  assert.match(body(interrupted[0]),/Interrumpido/)
  assert.doesNotMatch(body(interrupted[0]),/La ejecución falló/)
  assert.deepEqual(classed(interrupted[0],'gantt-piece').map(piece => piece.dataset.tone),['interrupted'])

  location.hash = 'view=progress&ticket=PROBABLE'
  hashchange()
  assert.match(body(select('#progress')),/Terminó/)
  assert.doesNotMatch(body(select('#progress')),/Etapa bloqueada/)
  location.hash = 'view=progress&ticket=OPEN'
  hashchange()
  assert.deepEqual(all('#progress',node => /Estado sin confirmar/.test(node.textContent ?? '') && /pill/.test(node.className ?? ''))
    .map(node => node.className.trim()),['pill','pill sm'])
})

test('the merge action replaces Iniciar, so the header never has two primary buttons', async () => {
  const {html,data} = ticketChatFixture()
  const merged = {task:'ONE',flow:'demo',status:'completed',step:1,steps:[{status:'qa',agent:'developer'}],session:'ONE',reason:'',
    after:[],completionJobs:[],attemptId:'job',board:{type:'PullRequest',status:'synced',ref:'org/repo#1'},
    timeline:[{event:'completed',step:1,jobId:'job',session:'ONE',at:new Date(Date.UTC(2026,0,1)).toISOString()}]}
  const fixture = roleUi(html,{...data,flowPolicy:{strict:true,allowStandalone:true},flowOwned:{ONE:true},flows:[merged],
    taskStatuses:{ONE:'qa'},taskStatusLabels:{qa:'En QA',done:'Listo'},taskTransitions:{qa:['done']}},{hash:'ticket=ONE'})
  fixture.document.documentElement.dataset.operator = 'true'
  await fixture.ui.refresh()
  const merge = fixture.select('#verify-merge'), start = fixture.select('#open-start-session')
  assert.equal(merge.hidden,false)
  assert.equal(start.hidden,true)
  fixture.click(fixture.select('#sessions').children.find(button => button.dataset.ticket === 'TWO'))
  assert.equal(merge.hidden,true)
  assert.equal(start.hidden,false)
})

/** Blocked flows with no events at all; HELD-7 started last, so it lists first. Their task stage is filtered out. */
function heldData(numbers, data) {
  const time = minute => new Date(Date.UTC(2026,0,2,0,minute)).toISOString()
  return {...data,
    flows:numbers.map(number => ({task:'HELD-' + number,flow:'demo',status:'blocked',step:1,steps:[{status:'qa',agent:'developer'}],
      session:'HELD-' + number,reason:'',after:[],completionJobs:[],timeline:[],createdAt:time(number)})),
    taskStatuses:Object.fromEntries(numbers.map(number => ['HELD-' + number,'done'])),
    taskStatusLabels:{qa:'En QA',done:'Listo'}}
}
const sidebar = fixture => {
  const {select,descendants,body} = fixture
  const keys = id => select(id).children.map(button => button.dataset.ticket)
  const find = key => [...select('#attention-list').children,...select('#sessions').children]
    .find(button => button.dataset.ticket === key)
  return {keys,find,attention:() => keys('#attention-list'),rest:() => keys('#sessions'),
    detail:key => descendants(find(key),node => node.className === 'detail-line').map(body)}
}

test('the sidebar lists blocked tickets first, five at a time, whatever the filter says', async () => {
  const {html,data} = ticketChatFixture()
  const fixture = roleUi(html,heldData([1,2,3,4,5,6,7],data))
  const {ui,select,click,location,hashchange,document} = fixture
  const list = sidebar(fixture)
  const held = (...numbers) => numbers.map(number => 'HELD-' + number)
  await ui.refresh()
  assert.equal(select('#attention').hidden,false)
  assert.equal(select('#attention-total').textContent,'7')
  // The button that opens the sidebar on a smaller screen names the same total.
  assert.equal(select('#open-nav').attributes['aria-label'],'Tickets, 7 por atender')
  assert.deepEqual(list.attention(),held(7,6,5,4,3))
  assert.deepEqual(list.detail('HELD-7'),['Bloqueado 1/1 En QA'])
  assert.deepEqual(list.rest().filter(key => key.startsWith('HELD')),[])
  assert.equal(list.rest()[0],'')
  const toggle = select('#attention-all')
  assert.equal(toggle.hidden,false)
  assert.equal(toggle.textContent,'Ver todos (7)')
  assert.equal(toggle.attributes['aria-expanded'],'false')

  click(toggle)
  assert.equal(toggle.textContent,'Ver menos')
  assert.equal(toggle.attributes['aria-expanded'],'true')
  await ui.refresh()
  assert.deepEqual(list.attention(),held(7,6,5,4,3,2,1))
  click(toggle)
  await ui.refresh()
  assert.deepEqual(list.attention(),held(7,6,5,4,3))

  // The selected ticket is never collapsed away, and it is listed once.
  location.hash = 'ticket=HELD-1'
  hashchange()
  assert.deepEqual(list.attention(),held(7,6,5,4,3,1))
  assert.equal(list.find('HELD-1').attributes['aria-current'],'true')
  assert.deepEqual(list.rest().filter(key => key.startsWith('HELD')),[])
  assert.equal(document.activeElement?.dataset.ticket,undefined)
})

test('an unchanged sidebar is not rebuilt and focus stays on its ticket across refreshes', async () => {
  const {html,data} = ticketChatFixture()
  const fixture = roleUi(html,heldData([1,2,3,4,5],data))
  const {ui,select,document} = fixture
  const list = sidebar(fixture)
  await ui.refresh()
  assert.equal(select('#attention-all').hidden,true)
  const before = list.find('HELD-1'), other = list.find('ONE')
  before.focus()
  await ui.refresh()
  assert.equal(list.find('HELD-1'),before)
  assert.equal(list.find('ONE'),other)

  // A newer blocked ticket pushes the focused one past the fifth place: it stays listed and focused.
  fixture.snapshot = heldData([1,2,3,4,5,6],data)
  await ui.refresh()
  assert.notEqual(list.find('HELD-1'),before)
  assert.deepEqual(list.attention(),['HELD-6','HELD-5','HELD-4','HELD-3','HELD-2','HELD-1'])
  assert.equal(document.activeElement,list.find('HELD-1'))

  // Focus follows a ticket that starts to need attention.
  list.find('ONE').focus()
  const blocked = heldData([1,2,3,4,5,6],data)
  fixture.snapshot = {...blocked,taskStatuses:{...blocked.taskStatuses,ONE:'blocked'},
    taskStatusLabels:{...blocked.taskStatusLabels,blocked:'Bloqueada'}}
  await ui.refresh()
  assert.ok(list.attention().includes('ONE'))
  assert.ok(!list.rest().includes('ONE'))
  assert.equal(document.activeElement,list.find('ONE'))
})

test('the attention group is hidden when nothing needs attention', async () => {
  const {html,data} = ticketChatFixture()
  const fixture = roleUi(html,data)
  await fixture.ui.refresh()
  assert.equal(fixture.select('#attention').hidden,true)
  assert.equal(fixture.select('#open-nav').attributes['aria-label'],undefined)
  assert.deepEqual(sidebar(fixture).attention(),[])
  assert.ok(sidebar(fixture).rest().includes('ONE'))
})

test('a ticket known only to the review queue or to a task lock is listed, once', async () => {
  const {html,data} = ticketChatFixture()
  const fixture = roleUi(html,{...data,
    queue:[{ticket:'QUEUED',status:'waiting'},{ticket:'PAUSED',status:'paused'},{ticket:'ONE',status:'waiting'},
      {ticket:'HIDDEN',status:'waiting'}],
    taskLocks:[{ticket:'LOCKED',state:'unknown'},{ticket:'STALE',state:'stale'},{ticket:'',state:'unknown'},
      {ticket:'HIDDEN',state:'unknown'}],
    archived:[{session:'HIDDEN',active:false}]})
  const {ui} = fixture
  const list = sidebar(fixture)
  await ui.refresh()
  assert.deepEqual(list.attention(),['ONE','LOCKED','QUEUED'])
  assert.deepEqual(list.detail('LOCKED'),['Estado incierto'])
  assert.deepEqual(list.detail('QUEUED'),['Requiere intervención'])
  for (const key of ['ONE','LOCKED','QUEUED','PAUSED','STALE','HIDDEN']) assert.ok(!list.rest().includes(key),key)
  assert.equal(list.rest().filter(key => key === '').length,1)
})

test('an archived session or ticket does not come back through its blocked flow', async () => {
  const {html,data} = ticketChatFixture()
  const held = heldData([1,2,3],data)
  const fixture = roleUi(html,{...held,archived:[{session:'HELD-1',active:false}],
    queue:[{ticket:'HELD-2',status:'archived'}]})
  const {ui,location,hashchange} = fixture
  const list = sidebar(fixture)
  await ui.refresh()
  assert.deepEqual(list.attention(),['HELD-3'])
  assert.ok(!list.rest().some(key => key.startsWith('HELD')))

  // Restored, it needs attention again; archived once more, it leaves.
  fixture.snapshot = held
  await ui.refresh()
  assert.deepEqual(list.attention(),['HELD-3','HELD-2','HELD-1'])
  fixture.snapshot = {...held,archived:[{session:'HELD-1',active:false}]}
  await ui.refresh()
  assert.deepEqual(list.attention(),['HELD-3','HELD-2'])
  // Opened by its link, it is listed while selected. One with a task in progress is never hidden.
  location.hash = 'ticket=HELD-1'
  hashchange()
  assert.deepEqual(list.attention(),['HELD-3','HELD-2','HELD-1'])
  fixture.snapshot = {...held,archived:[{session:'HELD-3',active:true}]}
  await ui.refresh()
  assert.ok(list.attention().includes('HELD-3'))
})

test('the filter counts what its list shows and says when those tickets are above', async () => {
  const {html,data} = ticketChatFixture()
  const fixture = roleUi(html,{...heldData([1,2],data),
    taskStatusLabels:{qa:'En QA',dev:'En desarrollo',done:'Listo'},
    taskStatuses:{ONE:'qa',TWO:'done',THREE:'dev','HELD-1':'dev','HELD-2':'qa'}})
  const {ui,select} = fixture
  const list = sidebar(fixture)
  const filter = select('#task-filter'), note = select('#sessions-above')
  const options = () => filter.children.map(option => option.textContent)
  const choose = value => { filter.value = value; filter.onchange() }
  await ui.refresh()
  assert.deepEqual(options(),['Sin finalizar (2)','Todas las tareas (3)','En QA (1)','En desarrollo (1)','Listo (1)'])
  assert.deepEqual(list.rest(),['','THREE','ONE'])
  assert.equal(note.hidden,true)

  // The only unfinished QA tickets left are above: the count and the list agree.
  fixture.snapshot = {...heldData([1,2],data),taskStatusLabels:{qa:'En QA',done:'Listo'},
    taskStatuses:{ONE:'done',TWO:'done',THREE:'done','HELD-1':'qa','HELD-2':'qa'}}
  await ui.refresh()
  assert.equal(options()[0],'Sin finalizar (0)')
  assert.deepEqual(list.rest(),[''])
  assert.equal(note.hidden,false)
  choose('qa')
  assert.equal(note.hidden,false)
  choose('done')
  assert.equal(note.hidden,true)
  assert.deepEqual(list.rest(),['','THREE','TWO','ONE'])
})

test('a row names the local task stage in its tooltip when it differs from the flow step', async () => {
  const {html,data} = ticketChatFixture()
  const fixture = roleUi(html,{...heldData([1,2,3],data),taskStatusLabels:{qa:'En QA',dev:'En desarrollo'},
    taskStatuses:{'HELD-1':'dev','HELD-2':'qa'}})
  const list = sidebar(fixture)
  await fixture.ui.refresh()
  assert.equal(list.find('HELD-1').title,'HELD-1 · Bloqueado\nFlujo demo · 1/1 · En QA\nEstado local: En desarrollo')
  for (const key of ['HELD-2','HELD-3']) assert.doesNotMatch(list.find(key).title,/Estado local/,key)
})

test('project refresh keeps notes local to each task and updates runner warnings', async () => {
  const {html,data} = ticketChatFixture()
  const {ui,select,click,requests} = roleUi(html,data,{hash:'ticket=ONE'})
  const choose = ticket => click(select('#sessions').children.find(button => button.dataset.ticket === ticket))
  const note = select('#personal-note')
  const input = note.querySelector('textarea')
  const warning = select('#runner-version')
  await ui.refresh()
  assert.equal(note.hidden,false)
  assert.equal(warning.hidden,true)
  input.value = 'Private reminder'
  input.oninput()
  assert.equal(note.querySelector('[role=status]').textContent,'Guardada')
  choose('TWO')
  assert.equal(input.value,'')
  data.runnerVersion = {server:{kind:'DEV',revision:'aaaaaaa'},runner:{revision:'bbbbbbb'},
    entry:'entry.mjs',different:['revisión'],unknown:[]}
  await ui.refresh()
  assert.equal(warning.hidden,false)
  assert.match(warning.querySelector('summary').textContent,/aaaaaaa.*bbbbbbb/)
  assert.match(warning.querySelector('p').textContent,/entry\.mjs/)
  choose('ONE')
  assert.equal(input.value,'Private reminder')
  assert.doesNotMatch(JSON.stringify(requests),/Private reminder/)
})

test('the dashboard always names the exact Crew build, also with no runner difference', async () => {
  const {html,data} = ticketChatFixture()
  const {ui,select} = roleUi(html,data)
  const box = select('#crew-build'), revision = 'a'.repeat(40)
  data.crewBuild = {version:'1.2.3',revision,label:'1.2.3+' + revision}
  await ui.refresh()
  assert.equal(select('#runner-version').hidden,true)
  assert.equal(box.querySelector('summary').textContent,'Crew 1.2.3 · aaaaaaaaaa')
  assert.equal(box.querySelector('p').textContent,'1.2.3+' + revision)
  data.crewBuild = {version:'1.2.3',revision:null,label:'1.2.3'}
  await ui.refresh()
  assert.match(box.querySelector('summary').textContent,/commit sin identificar/)
  assert.match(box.querySelector('p').textContent,/No se pudo identificar/)
})

test('project ticket chat keeps the pane open and remembers exact conversations per ticket', async () => {
  const {html,data,thread} = ticketChatFixture()
  const fixture = roleUi(html,data,{hash:'ticket=ONE&session=' + thread(1) + '&live=0'})
  const {ui,select,body,click,location,hashchange,document,storage} = fixture
  await ui.refresh()
  const choose = ticket => click(select('#sessions').children.find(button => button.dataset.ticket === ticket))
  const transcript = () => body(select('#native-timeline'))
  assert.match(transcript(),/ONE transcript 1/)
  choose('TWO')
  assert.equal(select('#thread-pane').hidden,false)
  assert.match(transcript(),/TWO transcript 4/)
  assert.doesNotMatch(transcript(),/ONE transcript|TWO transcript 5/)
  assert.equal(location.hash,'#ticket=TWO&session=' + thread(4) + '&live=0')
  location.hash = 'ticket=THREE'
  hashchange()
  assert.equal(location.hash,'#ticket=THREE&session=supervisor&live=0')
  assert.match(transcript(),/Answer from THREE/)
  assert.doesNotMatch(transcript(),/Answer from ONE|TWO transcript/)
  const reloaded = roleUi(html,data,{hash:location.hash.slice(1),storage})
  await reloaded.ui.refresh()
  assert.equal(reloaded.select('#thread-pane').hidden,false)
  reloaded.click(reloaded.select('#sessions').children.find(button => button.dataset.ticket === 'ONE'))
  assert.match(reloaded.body(reloaded.select('#native-timeline')),/ONE transcript 1/)

  const navigateFromAgent = select('#sessions').children.find(button => button.dataset.ticket === 'ONE')
  navigateFromAgent.focus()
  click(navigateFromAgent)
  assert.equal(document.activeElement.dataset.ticket,'ONE')
  assert.match(transcript(),/ONE transcript 1/)
  select('#thread-pane').onkeydown({key:'Escape',preventDefault() {}})
  choose('TWO')
  assert.equal(select('#thread-pane').hidden,true)
  assert.equal(select('#open-supervisor').hidden,false)
  click(select('#open-supervisor'))
  assert.equal(document.activeElement,select('#native-heading'))
  assert.doesNotMatch(transcript(),/Answer from ONE|Answer from THREE|transcript/)
  click(select('#thread-back'))
  assert.equal(document.activeElement,select('#open-supervisor'))
  assert.equal(fixture.requests.filter(request => request.options.method === 'POST').length,0)
})

test('project supervisor questions scope drafts, delivery, retries and late results to their ticket', async () => {
  const {html,data,thread,message} = ticketChatFixture()
  const fixture = roleUi(html,data,{hash:'ticket=ONE&session=' + thread(1)})
  const {ui,select,body,click,document,requests} = fixture
  const response = questions => ({ok:true,json:async () => ({questions})})
  const waiting = Promise.withResolvers()
  const firstPost = Promise.withResolvers()
  const delivered = {id:'delivered-two',text:'Question for TWO',status:'delivered',createdAt:'2026-01-01'}
  let posts = 0
  fixture.answerQuestions = (path,options) => {
    if (path === 'questions?ticket=ONE') return waiting.promise
    if (path === 'questions?ticket=TWO') return response([delivered])
    const {text,id} = JSON.parse(options.body)
    if (++posts === 1) return firstPost.promise
    return response([{id,text,status:'pending',createdAt:'2026-01-01'}])
  }
  await ui.refresh()
  const choose = ticket => click(select('#sessions').children.find(button => button.dataset.ticket === ticket))
  const draft = select('#supervisor-draft')
  const enter = text => { draft.value = text; draft.oninput() }
  const submit = () => select('#supervisor-form').onsubmit({preventDefault() {}})
  const list = () => body(select('#supervisor-questions'))
  assert.equal(select('#supervisor-form').hidden,false)
  assert.match(select('#native-subtitle').textContent,/Solo lectura/)
  draft.focus()
  enter('a'.repeat(2001))
  await submit()
  assert.equal(posts,0)
  enter('Question for ONE')
  await ui.refresh()
  assert.equal(document.activeElement,draft)
  assert.equal(draft.value,'Question for ONE')
  assert.equal(requests.filter(request => request.path === 'questions?ticket=ONE').length,1)
  const sending = submit()
  await submit()
  assert.equal(posts,1)
  choose('TWO')
  assert.equal(draft.value,'')
  enter('Draft for TWO')
  await ui.refresh()
  assert.match(list(),/Entregada Question for TWO/)
  firstPost.resolve({ok:false})
  await sending
  assert.equal(draft.value,'Draft for TWO')
  assert.doesNotMatch(select('#supervisor-feedback').textContent,/reintentar/)
  choose('ONE')
  assert.equal(draft.value,'Question for ONE')
  assert.match(select('#supervisor-feedback').textContent,/reintentar/)
  assert.doesNotMatch(list(),/Question for TWO/)
  await submit()
  assert.equal(draft.value,'')
  assert.match(list(),/Para el próximo turno Question for ONE/)
  waiting.resolve(response([]))
  await ui.refresh()
  assert.match(list(),/Para el próximo turno Question for ONE/)
  const [original,retry] = requests.filter(request => request.options.method === 'POST')
  assert.equal(original.options.body,retry.options.body)
  assert.deepEqual(JSON.parse(retry.options.body),{
    ticket:'ONE',text:'Question for ONE',id:'00000000-0000-4000-8000-000000000001',
  })
  assert.equal(retry.options.headers['Content-Type'],'application/json')
  assert.equal(retry.options.headers['X-Crew-Request'],'supervisor')

  fixture.answerQuestions = () => response([{id:JSON.parse(retry.options.body).id,text:'Question for ONE',status:'delivered'}])
  fixture.advance(10001)
  fixture.notModified = true
  await ui.refresh()
  await new Promise(setImmediate)
  assert.match(list(),/Entregada Question for ONE/)
  fixture.notModified = false

  click(select('#switch-supervisor'))
  assert.match(body(select('#native-timeline')),/Answer from ONE/)
  assert.doesNotMatch(body(select('#native-timeline')),/Answer from THREE|Question for ONE/)
  fixture.snapshot = {...data,events:[...data.events,message('ONE','New live answer from ONE',9)]}
  draft.focus()
  await ui.refresh()
  assert.equal(document.activeElement,draft)
  assert.match(body(select('#native-timeline')),/New live answer from ONE/)
  choose('TWO')
  assert.equal(draft.value,'Draft for TWO')
  choose('')
  assert.equal(select('#supervisor-form').hidden,true)
  assert.equal(select('#open-supervisor').hidden,true)
  const etendo = roleUi(html,data,{hash:'ticket=ONE&session=' + thread(1),mode:'etendo'})
  await etendo.ui.refresh()
  assert.equal(etendo.select('#thread-pane').hidden,false)
  assert.equal(etendo.select('#supervisor-form').hidden,true)
  assert.equal(etendo.requests.length,0)
})

test('live Crew refresh verifies exact executions and expires a crashed runner without new log lines', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'crew-live-'))
  t.after(() => rmSync(cwd,{recursive:true,force:true}))
  const cli = join(source,'crew.mjs')
  const env = {...process.env,CREW_SESSION:'live-check',CREW_AGENT:'developer',CREW_MODEL:'fixture',CREW_UI_PORT:'0'}
  const options = {cwd,env}
  execFileSync(process.execPath,[cli,'init'],{cwd,env:{...env,CREW_SESSION:'setup'}})
  const log = join(cwd,'.crew','live.log')
  appendFileSync(log,'2026-01-01T00:00:00.000Z  live-check  requested_by=developer  legacy-check  START executor=node model=fixture\n')

  async function hold(code) {
    const program = 'process.stdin.resume(); process.stdin.once("end", () => process.exit(Number(process.argv[1]))); console.log("ready")'
    const child = spawn(process.execPath,[cli,'run','same-check',process.execPath,'-e',program,String(code),'private-argument'],options)
    const exited = once(child,'exit')
    try {
      assert.match(String((await once(child.stdout,'data',{signal:AbortSignal.timeout(5000)}))[0]),/ready/)
    } catch (error) {
      child.stdin.end()
      throw error
    }
    return {child,exited}
  }

  await openUi(process.execPath,[cli,'ui'],options,async request => {
    const first = await hold(7)
    try {
      const second = await hold(0)
      try {
        const runs = join(cwd,'.crew','sessions','runs')
        const steps = data => data.progress.find(ticket => ticket.session === env.CREW_SESSION).steps
        const firstResponse = await request('events')
        const active = await firstResponse.json()
        assert.deepEqual(steps(active).map(step => step.live),[undefined,true,true])
        assert.equal(steps(active)[0].lastActivity,Date.parse('2026-01-01T00:00:00.000Z'))
        assert.doesNotMatch(JSON.stringify(active),/executionId|execution=|private-argument|process\.stdin|sessions\/runs/)
        assert.equal(statSync(runs).mode & 0o777,0o700)
        const files = readdirSync(runs).map(name => join(runs,name))
        assert.equal(files.length,2)
        for (const path of files) {
          const file = statSync(path)
          assert.equal(file.mode & 0o777,0o600)
          assert.equal(file.size,0)
        }
        const beats = files.map(path => statSync(path).mtimeMs)
        const unchanged = read(log)
        await delay(heartbeatInterval * 2)
        assert.ok(files.every((path,index) => statSync(path).mtimeMs > beats[index]))
        assert.equal(read(log),unchanged)
        assert.equal((await request('events',{headers:{'If-None-Match':firstResponse.headers.get('etag')}})).status,304)

        // Exit the newer run first. The older run with the same label stays live.
        second.child.stdin.end()
        assert.equal((await second.exited)[0],0)
        assert.equal(readdirSync(runs).length,1)
        const beforeCrash = await request('events')
        const [,stillLive,ended] = steps(await beforeCrash.json())
        assert.equal(stillLive.live,true)
        assert.equal(ended.exit,'0')
        assert.equal(ended.live,undefined)
        const unchangedAfterCrash = read(log)
        first.child.kill('SIGKILL')
        assert.equal((await first.exited)[1],'SIGKILL')
        first.child.stdin.end()
        const lastBeat = Math.floor(statSync(join(runs,readdirSync(runs)[0])).mtimeMs)
        await delay(Math.max(0,lastBeat + heartbeatLifetime - Date.now()) + 50)
        const expired = await request('events',{headers:{'If-None-Match':beforeCrash.headers.get('etag')}})
        assert.equal(expired.status,200)
        const [,stale] = steps(await expired.json())
        assert.equal(stale.live,undefined)
        assert.equal(stale.end,undefined)
        assert.equal(stale.lastActivity,lastBeat)
        assert.equal(read(log),unchangedAfterCrash)
      } finally {
        second.child.stdin.end()
        await second.exited
      }
    } finally {
      first.child.stdin.end()
      await first.exited
    }
  })
})

test('offline npm install serves Crew logs and only explicitly selected project transcripts', async t => {
  const {root, cli, run} = installedCrew(t)
  const workspace = join(realpathSync(root),'Crew project')
  const other = workspace + '-other'
  mkdirSync(workspace)
  mkdirSync(other)
  run(workspace,'init','Fixture purpose')
  run(other,'init','Other purpose')
  const actor = { ...process.env, CREW_SESSION:'BOARD-003', CREW_AGENT:'builder', CREW_MODEL:'fixture' }
  const crew = (cwd,...args) => execFileSync(cli,args,{cwd,env:actor,encoding:'utf8'})
  const threadId = suffix => '00000000-0000-4000-8000-00000000000' + suffix
  const listen = (cwd, suffix, state, extra = []) => execFileSync(cli,['listen','--state-root',state],{
    cwd,env:actor,encoding:'utf8',input:[{type:'thread.started',thread_id:threadId(suffix)}, ...extra]
      .map(event => JSON.stringify(event)).join('\n') + '\n',
  })
  crew(workspace,'say','visible Crew message')
  crew(workspace,'say','IMPROVE Fixture proposal')
  crew(workspace,'run','fixture-check',process.execPath,'-e','')
  for (let i = 0; i < 2; i++) {
    assert.equal(spawnSync(cli,['run','fixture-check',process.execPath,'-e','process.exit(1)'],{cwd:workspace,env:actor}).status,1)
  }
  crew(other,'say','other Crew message')
  writeFileSync(join(workspace,'.crew/agents/builder.md'),'Fixture role')
  writeFileSync(join(other,'.crew/agents/builder.md'),'Other role')

  listen(workspace,'1',workspace,[{type:'turn.completed',usage:{input_tokens:120,output_tokens:14}},
    {type:'turn.completed',usage:{input_tokens:4,output_tokens:2}},
    {type:'turn.completed',usage:{input_tokens:-5,output_tokens:1}}])
  listen(other,'2',other)
  listen(other,'3',workspace)
  const alias = join(workspace,'escape')
  symlinkSync(other,alias,'dir')
  listen(workspace,'5',workspace)
  const binding = join(workspace,'.crew/sessions/codex-links.jsonl')
  assert.equal(statSync(binding).mode & 0o777,0o600)
  assert.deepEqual(Object.keys(JSON.parse(read(binding).split('\n')[0])).sort(),['agent','id','session','started'])
  assert.doesNotMatch(read(join(workspace,'.crew/live.log')),new RegExp(threadId('1')))

  const codex = join(root,'codex')
  const claude = join(root,'claude')
  const day = join(codex,'sessions','2026','12','14')
  mkdirSync(day,{recursive:true})
  const time = new Date().toISOString()
  const rows = records => records.map(item => JSON.stringify({timestamp:time,...item})).join('\n') + '\n'
  for (const [cwd, title, suffix] of [[workspace,'local','1'],[other,'foreign','2'],[other,'shared','3'],
    [workspace,'unbound','4'],[alias,'alias','5']]) {
    const id = threadId(suffix)
    writeFileSync(join(day,'rollout-fixture-' + id + '.jsonl'),rows([
      {type:'session_meta',payload:{id,cwd}},
      {type:'event_msg',payload:{type:'agent_message',message:title + ' Codex transcript'}},
    ]))
    if (!['1','2'].includes(suffix)) continue
    const folder = join(claude,'projects',cwd.replace(/[^a-zA-Z0-9]/g,'-'))
    mkdirSync(folder,{recursive:true})
    writeFileSync(join(folder,id + '.jsonl'),rows([
      {type:'user',cwd,sessionId:id,message:{content:title + ' Claude transcript'}},
    ]))
  }
  writeFileSync(join(claude,'projects',workspace.replace(/[^a-zA-Z0-9]/g,'-'),threadId('4') + '.jsonl'),rows([
    {type:'user',cwd:workspace,sessionId:threadId('4'),message:{content:'unbound Claude transcript'}},
  ]))
  mkdirSync(join(workspace,'.crew/operator-chat'),{recursive:true,mode:0o700})
  writeFileSync(join(workspace,'.crew/operator-chat/sessions.json'),JSON.stringify({'BOARD-003':{chat:[],dev:[threadId('1')]}}),{mode:0o600})
  // Transcript discovery must stay offline. A provider summarizing the
  // synthetic threads can also outlive this fixture and recreate its files.
  const options = {cwd:other,env:{...actor,CREW_UI_PORT:'0',CODEX_HOME:codex,
    CLAUDE_CONFIG_DIR:claude,CREW_THREAD_SUMMARIES:'0',CREW_CLAUDE_BIN:join(root,'no-provider')}}
  const args = ['ui','--state-root',workspace]
  await openUi(cli,args,options,async request => {
    const page = await request()
    assert.equal(page.status,200)
    const html = await page.text()
    assert.match(html,/<title>Crew<\/title>/)
    assert.match(html,/data-ui="project"/)
    assert.doesNotMatch(html,/__MARKDOWN__/)
    const response = await request('events')
    assert.equal(response.status,200)
    assert.equal(response.headers.get('cache-control'),'no-store')
    const events = await response.json()
    assert.ok(events.events.some(event => event.session === 'BOARD-003' && event.text === 'visible Crew message'))
    assert.ok(events.progress.find(item => item.session === 'BOARD-003').steps
      .some(step => step.action === 'fixture-check' && step.exit === '0'))
    assert.doesNotMatch(JSON.stringify(events),/other Crew message|transcript/i)
    assert.deepEqual(events.optimization.turns,[{session:'BOARD-003',turns:2,input:124,output:16}])
    assert.ok(events.optimization.improvements.some(plan => plan.status === 'candidate' && plan.before.failures === 2 &&
      plan.tickets.includes('BOARD-003')))
    assert.equal((await request('events',{headers:{'If-None-Match':response.headers.get('etag')}})).status,304)
    assert.equal((await request('events',{headers:{'Sec-Fetch-Site':'cross-site'}})).status,403)
    const catalog = await (await request('catalog')).json()
    const role = catalog.find(item => item.name === 'builder')
    assert.equal(role.text,'Fixture role')
    assert.equal(role.lifecycle.sessions,1)
    assert.equal(role.lifecycle.starts,3)
    assert.equal(role.lifecycle.passed,1)
    assert.equal(role.lifecycle.failed,2)
  })
  const task = 'fyso-business-661'
  const at = milliseconds => new Date(Date.parse(time) + milliseconds).toISOString()
  const runStart = 'START executor=process model=gpt-6.2-sol'
  const runEnd = 'END exit=0 550ms executor=process model=gpt-6.2-sol'
  const transcriptReply = (agent,suffix) => agent + ' ' + suffix + ' reply ' + 'resultado parcial '.repeat(12) + 'detalle extenso '.repeat(10).trimEnd()
  appendFileSync(join(workspace,'.crew/live.log'), [
    [10,'BOARD','requested_by=developer','board-check',runStart],
    [15,task,'supervisor','say','MODEL fixture MESSAGE Primera actualización del supervisor'],
    [20,task,'developer','listen','START'],
    [30,task,'requested_by=developer','developer-661',runStart],
    [45,task,'requested_by=reviewer','reviewer-661',runStart],
    [55,task,'reviewer','listen','START'],
    [80,task,'reviewer','listen','MODEL gpt-6.2-sol MESSAGE ' + transcriptReply('reviewer','7')],
    [580,task,'requested_by=developer','developer-661',runEnd],
    [590,task,'developer','listen','END exit=0 570ms'],
    [595,task,'requested_by=reviewer','reviewer-661',runEnd],
    [600,task,'reviewer','listen','END exit=0 545ms'],
    [700,'BOARD','requested_by=developer','board-check','END exit=0 690ms executor=process model=gpt-6.2-sol'],
    [710,task,'supervisor','say','MODEL fixture MESSAGE Segunda actualización del supervisor'],
    [720,task,'developer','listen','START'],
    [730,task,'requested_by=developer','developer-661',runStart],
    [740,task,'reviewer','listen','START'],
    [750,task,'requested_by=reviewer','reviewer-661',runStart],
    [1280,task,'requested_by=developer','developer-661',runEnd],
    [1290,task,'developer','listen','END exit=0 570ms'],
    [1300,task,'requested_by=reviewer','reviewer-661','FAIL exit=7 550ms executor=process model=gpt-6.2-sol'],
    [1310,task,'reviewer','listen','END exit=0 570ms'],
  ].map(([offset,...columns]) => [at(offset),...columns].join('  ')).join('\n') + '\n')
  for (const [suffix, agent, start] of [['6','developer',20],['7','reviewer',55],['8','developer',720],['9','reviewer',740]]) {
    const id = threadId(suffix)
    appendFileSync(binding, JSON.stringify({id, session:task, agent, started:at(start)}) + '\n')
    writeFileSync(join(day,'rollout-fixture-' + id + '.jsonl'),rows([
      {type:'session_meta',timestamp:at(start),payload:{id,cwd:workspace}},
      {type:'event_msg',timestamp:at(start+1),payload:{type:'user_message',message:'Original request'}},
      {type:'event_msg',timestamp:at(start+2),payload:{type:'agent_message',message:transcriptReply(agent,suffix)}},
      {type:'response_item',timestamp:at(start+3),payload:{type:'function_call',call_id:'call-' + suffix,name:'fixture-tool',arguments:'{}'}},
    ]))
  }
  for (const [flag, provider, otherProvider] of [['--codex','Codex','Claude'],['--claude','Claude','Codex']]) {
    await openUi(cli,['ui',flag,'--state-root',workspace],options,async request => {
      const response = await request('events')
      assert.equal(response.status,200)
      const data = await response.json()
      const {events,progress} = data
      assert.ok(events.some(event => event.text === 'local ' + provider + ' transcript'))
      assert.ok(events.every(event => !/^(foreign|shared|unbound|alias) /u.test(event.text) && !event.text?.includes(otherProvider + ' transcript')))
      if (flag === '--codex') {
        assert.ok(events.some(event => event.marker && event.session === 'BOARD-003' &&
          event.sessionId === threadId('1') && event.agent === 'builder'))
        assert.equal(events.find(event => event.text === 'local Codex transcript').agent,'builder')
        const custom = progress.find(item => item.session === 'BOARD-003')
        assert.ok(custom.steps.every(step => step.action !== 'listen'))
        assert.ok(custom.conversations.some(conversation =>
          conversation.id === threadId('1') && conversation.agent === 'builder'))
        const ticket = progress.find(item => item.session === task)
        assert.deepEqual(ticket.steps.map(step => [step.agent,step.action,step.conversationId,step.exact]),[
          ['developer','developer-661',threadId('6'),true],
          ['reviewer','reviewer-661',threadId('7'),true],
          ['developer','developer-661',threadId('8'),true],
          ['reviewer','reviewer-661',threadId('9'),true],
        ])
        assert.deepEqual(ticket.conversations,[])
        assert.equal(progress.find(item => item.session === 'BOARD').steps[0].conversationId,undefined)
        for (const [suffix, agent] of [['6','developer'],['7','reviewer'],['8','developer'],['9','reviewer']]) {
          const native = events.filter(event => event.sessionId === threadId(suffix))
          assert.ok(native.some(event => event.marker))
          assert.ok(native.some(event => event.type === 'tool'))
          assert.ok(native.some(event => event.text === 'Original request' && event.agent === 'Usuario'))
          assert.ok(native.every(event => event.session === task && event.provider === 'Codex' &&
            event.agent === (event.text === 'Original request' ? 'Usuario' : agent)))
        }
        assert.ok(events.some(event => event.session === task && event.action === 'listen' && event.text === 'START'))
        assert.ok(events.some(event => event.session === task && event.agent === 'reviewer' && event.text === transcriptReply('reviewer','7')))
        await checkRoleView(await (await request()).text(),data,task,threadId)
      } else {
        const marker = events.find(event => event.marker)
        assert.equal(marker.agent,'Agente')
        assert.equal(marker.provider,'Claude')
      }
    })
  }
  await openUi(cli,[...args,'--codex','--transcript-root',other],options,async request => {
    const {events} = await (await request('events')).json()
    assert.ok(events.some(event => event.text === 'shared Codex transcript' && event.session === 'BOARD-003'))
    assert.ok(!events.some(event => event.sessionId === threadId('2') || event.sessionId === threadId('4')))
  })
  await openUi(cli,['ui','--state-root',other,'--codex'],options,async request => {
    const {events,optimization} = await (await request('events')).json()
    assert.ok(events.some(event => event.text === 'foreign Codex transcript' && event.session === 'BOARD-003'))
    assert.ok(events.filter(event => event.sessionId).every(event => event.sessionId === threadId('2')))
    assert.deepEqual(optimization.turns,[])
    assert.deepEqual(optimization.improvements,[])
    assert.deepEqual(optimization.context, {
      runs:0, raw:0, sent:0, recovered:0, reads:0, rtk:0, native:0, full:0, net:0,
      operation:'diff', command:'crew context diff git diff',
    })
    assert.equal(optimization.coverage.contextRuns,0)
  })
  assert.throws(() => execFileSync(cli,[...args,'--transcript-root',other],{...options,encoding:'utf8',stdio:'pipe'}), {
    stderr:/--transcript-root requires --codex/,
  })
  assert.throws(() => execFileSync(cli,[...args,'--codex','--claude'],{...options,encoding:'utf8',stdio:'pipe'}), {
    stderr:/Choose one of/,
  })
})

test('Etendo wrapper survives npm executable replacement in the installed UI layout', async t => {
  const {root,npm,tarball} = installedCrew(t)
  const workspace = join(root,'Etendo workspace')
  const toolchain = join(workspace,'.crew/toolchain')
  const modules = join(toolchain,'node_modules')
  const ui = join(modules,'@fyso-dev/crew-framework/crew-ui')
  const legacy = join(workspace,'bin/crew-ui')
  const cli = join(modules,'.bin/crew')
  const cwd = join(workspace,'worktrees/ETP-1')
  mkdirSync(toolchain,{recursive:true})
  mkdirSync(join(workspace,'bin'),{recursive:true})
  mkdirSync(cwd,{recursive:true})
  npm(toolchain,'install',tarball)
  symlinkSync('../.crew/toolchain/node_modules/@fyso-dev/crew-framework/crew-ui',legacy)
  const env = {...process.env, CREW_SESSION:'ETP-1',CREW_MODEL:'fixture',CREW_UI_PORT:'0'}
  const call = (program,args,from = cwd) => execFileSync(program,args,{cwd:from,env,encoding:'utf8'})
  call(cli,['init','Etendo fixture'],workspace)
  const stock = readlinkSync(cli)
  const install = dir => call(process.execPath,[join(dir,'install-entry.mjs')])
  install(ui)
  install(legacy)
  const wrapped = '../../../../bin/crew-ui/entry.mjs'
  assert.equal(readlinkSync(cli),wrapped)
  unlinkSync(cli)
  symlinkSync(stock,cli)
  install(legacy)
  assert.equal(readlinkSync(cli),wrapped)
  call('git',['init','-q'])
  call(cli,['run','--state-root',workspace,'fixture-publish',process.execPath,'-e',''])
  const delivery = read(join(workspace,'.crew/optimization/delivery-events.jsonl')).trim().split('\n').map(JSON.parse)
  assert.deepEqual(delivery.map(record => [record.ticket,record.operation,record.event]),[
    ['ETP-1','publish','start'],['ETP-1','publish','end'],
  ])
  assert.equal(delivery[1].exit,0)
  call(process.execPath,[join(legacy,'context.mjs'),workspace,'ETP-1','context','fixture',process.execPath,'-e','console.log("context fixture")'])
  const status = call(process.execPath,[join(legacy,'token-background.mjs'),workspace,'status'])
  assert.match(JSON.parse(status).reports,/Etendo workspace/)
  await openUi(process.execPath,[join(legacy,'server.mjs'),join(workspace,'.crew/live.log')],{cwd,env},async request => {
    assert.match(await (await request()).text(),/<title>Crew · Etendo AI<\/title>/)
    const response = await request('events')
    assert.equal(response.status,200)
    const body = await response.json()
    assert.ok(body.progress.find(item => item.session === 'ETP-1').steps.some(step => step.action === 'fixture-publish'))
  })
})

test('a packed release isolates project histories and carries a reviewed core change to another team', t => {
  const { root, prefix, run, install } = installedCrew(t)
  const first = join(root, 'crew-dev')
  const second = join(root, 'crew-qa')
  for (const cwd of [first, second]) {
    mkdirSync(cwd)
    run(cwd, 'init', 'Verify Crew releases')
    assert.match(read(join(cwd, '.crew/agents/tool-maker.md')), /^description: .*repetitive.*tokens/m)
    assert.ok(JSON.parse(run(cwd, 'status')).compatible)
    for (const folder of ['agents','skills','history','knowledge']) assert.ok(existsSync(join(cwd, '.crew', folder)))
  }
  const task = { id: 'A1', task: 'private-task', status: 'resolved', evidence: 'private-path',
    agents: { Luna: null }, lesson: { scope: 'candidate', text: 'private-text' }, reuses: [] }
  const history = join(first, '.crew/history/tasks.jsonl')
  const original = JSON.stringify(task) + '\n'
  writeFileSync(history, original)
  assert.match(run(first, 'report'), /private-task/)
  assert.doesNotMatch(run(second, 'report'), /private-task/)
  assert.match(run(second, 'report', '--state-root', '../crew-dev'), /private-task/)
  const codeCwd = run(first, 'run', '--state-root', '.', '--cwd', '../crew-qa', 'cwd',
    process.execPath, '-e', 'console.log(require("node:path").basename(process.cwd()))')
  assert.equal(codeCwd.trim(), 'crew-qa')
  const summary = 'Check the release archive for local history before installation.'
  writeFileSync(join(first, 'summary.md'), summary)
  const proposalPath = run(first, 'contribute', 'A1', 'summary.md').trim()
  assert.equal(proposalPath, '.crew/proposals/A1.md')
  const proposal = read(join(first, proposalPath))
  assert.match(proposal, /Required before sharing/)
  assert.doesNotMatch(proposal, /private-task|private-path|private-text/)
  const proposedSummary = proposal.match(/^# Contribution proposal\s*\n+([\s\S]*?)\n\n## Required before sharing/m)?.[1]?.trim()
  assert.equal(proposedSummary, summary)
  // Simulate an accepted change in an isolated copy of the package, never in the source checkout.
  const candidate = join(prefix, 'lib/node_modules/@fyso-dev/crew-framework')
  const manifest = JSON.parse(read(join(candidate, 'package.json')))
  const next = manifest.version.split('.')
  next[2] = String(Number(next[2]) + 1)
  manifest.version = next.join('.')
  writeFileSync(join(candidate, 'VERSION'), manifest.version)
  writeFileSync(join(candidate, 'package.json'), JSON.stringify(manifest))
  const rule = join(candidate, 'core/learning.md')
  writeFileSync(rule, read(rule) + '\n' + proposedSummary + '\n')
  install(candidate)
  assert.equal(JSON.parse(run(second, 'status')).compatible, false)
  assert.throws(() => run(second, 'report'))
  run(second, 'update')
  assert.equal(JSON.parse(run(second, 'status')).framework, manifest.version)
  assert.ok(read(rule).includes(proposedSummary))
  assert.doesNotMatch(read(rule), /private-text/)
  assert.equal(read(history), original)
  assert.equal(JSON.parse(run(first, 'status')).compatible, false)
  run(second, 'update', '--state-root', '../crew-dev')
  assert.equal(JSON.parse(run(first, 'status')).framework, manifest.version)
  assert.equal(read(history), original)
})

test('the installed crew executable verifies two local tasks and reuses only a reviewed lesson', t => {
  const {cli} = installedCrew(t)
  const fx = queueFixture(t, cli)
  const cold = compare(fx, 'first')
  const warm = compare(fx, 'second')
  assert.deepEqual([cold.launches, warm.launches, cold.retries, warm.retries], [1, 1, 1, 0])
  assert.deepEqual([cold.reviews, warm.reviews], [2, 2])
  t.diagnostic(JSON.stringify({ cold, warm }))
})

test('the installed CLI builds and resumes a plan with a verified per-criterion report', t => {
  const {cli} = installedCrew(t)
  const fx = planned(t,cli)
  const pin = bytes => createHash('sha256').update(bytes).digest('hex')
  fx.setup({references:{batch:{'clean.txt':pin('mixed case\n'),'total.txt':pin('10\n')}},reuse:{mode:'both'}})
  worker(fx,'repair')
  const plan = fx.plan()
  assert.equal(plan.status,0,plan.stdout + plan.stderr)
  const version = JSON.parse(plan.stdout)
  assert.equal(version.steps[0].id,'line')
  assert.equal(fx.invoke('batch','ok',2).status,2)
  assert.ok(!existsSync(join(fx.work,'clean.txt')))
  assert.equal(fx.invoke('batch','ok',3).status,0)
  const result = fx.plan('batch','report')
  assert.equal(result.status,0,result.stdout + result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.plan.id,version.id)
  assert.equal(report.accepted,2)
  assert.equal(fx.plan('batch','pilot').status,2)
  writeFileSync(join(fx.history,'batch.measurements.json'),JSON.stringify({
    plan:report.plan.id,through:report.through,coverage:'complete',interventions:[],
  }))
  const pilot = fx.plan('batch','pilot')
  assert.equal(pilot.status,0,pilot.stdout+pilot.stderr)
  const verified = JSON.parse(pilot.stdout)
  assert.equal(verified.correct,2)
  assert.equal(verified.handoffs.automatic,1)
  assert.equal(verified.corrections.verified,1)
  assert.equal(report.turns,5)
  assert.equal(report.retries,1)
  assert.equal(fx.calls().length,5)
  assert.equal(fx.get('total.txt'),'10\n')
})

test('installed evolve recovers an opted-in candidate without launching a second turn', t => {
  const { root, cli, run } = installedCrew(t)
  const bin = join(root, 'stub')
  mkdirSync(bin)
  writeFileSync(join(bin, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs')
const env = process.env
fs.appendFileSync(env.CALLS, 'called\\n')
fs.writeFileSync(env.PROMPT, fs.readFileSync(0))
if (env.SUMMARY_FILE) fs.writeFileSync(env.SUMMARY_FILE, env.SUMMARY_TEXT)
console.log(JSON.stringify({type: 'item.completed', item: {type: 'agent_message', text: env.OUTCOME}}))
console.log(JSON.stringify({type: 'turn.completed'}))
`, { mode: 0o755 })
  for (const status of ['verified', 'complete']) {
    const state = join(root, 'state-' + status)
    const cwd = join(root, 'workspace-' + status)
    mkdirSync(state)
    mkdirSync(cwd)
    run(cwd, 'init', '--state-root', state, 'Verify proposal recovery')
    const privateState = join(state, '.crew')
    writeFileSync(join(privateState, 'goal.md'), 'Verify proposal recovery')
    reference(state, cwd)
    const expected = status === 'complete' ? 0 : 2
    const tasks = join(privateState, 'history/tasks.jsonl')
    const calls = join(root, status + '-calls')
    const prompt = join(root, status + '-prompt')
    const destination = join(cwd, 'chosen summary.md')
    const candidate = { status, outcome: 'RAW_TASK', evidence: 'RAW_EVIDENCE', next: 'Review',
      blocker: null, lesson: { scope: 'candidate', text: 'RAW_LESSON' } }
    const unsafeText = 'UNSAFE_SUMMARY fixture@example.test'
    const evolve = (args, extra = {}) => spawnSync(cli, ['evolve', '--state-root', state, ...args], {
      cwd, encoding: 'utf8',
      env: { ...process.env, PATH: bin + pathDelimiter + process.env.PATH, CREW_SESSION: 'proposal-test',
        CREW_AGENT: 'Stub', CREW_MODEL: 'fixture', CREW_EVOLVING: '', CALLS: calls, PROMPT: prompt,
        OUTCOME: JSON.stringify(candidate), ...extra },
    })
    const option = ['--contribute', 'chosen summary.md']
    const privateAlias = join(cwd, 'state-alias')
    symlinkSync(privateState, privateAlias)
    for (const unsafe of [join(root, 'outside.md'), 'state-alias/summary.md', 'state-alias/../summary.md']) {
      assert.equal(evolve(['--contribute', unsafe]).status, 1)
    }
    assert.equal(existsSync(calls), false)
    const failed = evolve(option, { SUMMARY_FILE: destination, SUMMARY_TEXT: unsafeText })
    assert.equal(failed.status, 1)
    assert.match(failed.stderr, /proposal.*pending/i)
    assert.doesNotMatch(failed.stdout + failed.stderr, /RAW_|UNSAFE_SUMMARY|fixture@example/)
    assert.ok(read(prompt).includes(JSON.stringify('chosen summary.md')))
    assert.doesNotMatch(read(prompt), /UNSAFE_SUMMARY|RAW_EVIDENCE|RAW_LESSON/)
    const originalHistory = read(tasks)
    const record = JSON.parse(originalHistory)
    assert.equal(record.status, status === 'verified' ? 'checkpoint' : 'resolved')
    assert.equal(record.evolution.contribute, true)
    const proposals = join(privateState, 'proposals')
    assert.equal(existsSync(proposals), false)
    if (status === 'complete') {
      assert.equal(evolve([]).status, 0)
      assert.equal(existsSync(proposals), false)
    }
    writeFileSync(destination, 'Prepared summary for independent review.')
    const recovery = evolve(option)
    assert.equal(recovery.status, expected, recovery.stderr)
    const draft = join(proposals, record.id + '.md')
    const draftContent = read(draft)
    assert.match(draftContent, /Prepared summary for independent review/)
    assert.match(draftContent, /Required before sharing/)
    assert.doesNotMatch(draftContent + read(join(privateState, 'live.log')), /RAW_|UNSAFE_SUMMARY/)
    assert.equal(evolve(option).status, expected)
    const outsideLink = join(cwd, 'draft-alias')
    linkSync(draft, outsideLink)
    assert.equal(evolve(option).status, 1, 'An unrelated hard link cannot be reused')
    assert.equal(read(outsideLink), draftContent)
    rmSync(outsideLink)
    const interruptedStage = join(proposals, '.draft-' + record.id + '-interrupted')
    mkdirSync(interruptedStage, { mode: 0o700 })
    linkSync(draft, join(interruptedStage, 'proposal.md'))
    assert.equal(evolve(option).status, expected, 'An interrupted private install can be recovered')
    assert.equal(existsSync(interruptedStage), false)
    assert.throws(() => run(cwd, 'contribute', '--state-root', state, record.id, destination), /already exists/)
    writeFileSync(destination, 'A different summary')
    assert.equal(evolve(option).status, 1)
    assert.equal(read(draft), draftContent)
    assert.deepEqual(readdirSync(proposals), [record.id + '.md'])
    assert.equal(read(calls), 'called\n')
    assert.equal(read(tasks), originalHistory)
    if (status === 'verified') {
      const next = { ...candidate, status: 'complete', evidence: 'Fresh check', lesson: null }
      assert.equal(evolve([], { OUTCOME: JSON.stringify(next) }).status, 0)
      assert.equal(read(calls), 'called\ncalled\n')
      assert.deepEqual(readdirSync(proposals), [record.id + '.md'])
    }
    const freshName = 'fresh summary.md'
    const freshDestination = join(cwd, freshName)
    assert.equal(existsSync(freshDestination), false)
    const fresh = evolve(['--contribute', freshName], { CREW_SESSION: 'other-session',
      SUMMARY_FILE: freshDestination, SUMMARY_TEXT: 'A safe summary prepared during the turn.' })
    assert.equal(fresh.status, expected, fresh.stderr)
    assert.ok(read(prompt).includes(JSON.stringify(freshName)))
    assert.equal(read(freshDestination), 'A safe summary prepared during the turn.')
    const freshRecord = JSON.parse(read(tasks).trimEnd().split('\n').at(-1))
    assert.match(read(join(proposals, freshRecord.id + '.md')), /A safe summary prepared during the turn/)
    assert.equal(readdirSync(proposals).length, 2)
    assert.equal(evolve([], { CREW_SESSION: 'ordinary' }).status, expected)
    assert.equal(readdirSync(proposals).length, 2)
    for (const [session, result] of [
      ['local-only', { ...candidate, lesson: { scope: 'local', text: 'Local lesson' } }],
      ['blocked', { ...candidate, status: 'blocked', blocker: 'test-blocker', lesson: null }],
    ]) {
      assert.equal(evolve(option, { CREW_SESSION: session, OUTCOME: JSON.stringify(result) }).status,
        session === 'blocked' ? 2 : expected)
      assert.equal(readdirSync(proposals).length, 2)
    }
    writeFileSync(join(privateState, 'goal.md'), 'Verify a different goal')
    reference(state, cwd)
    assert.equal(evolve(option).status, expected)
    assert.equal(readdirSync(proposals).length, 3)
    const hardlink = join(cwd, 'history-alias')
    linkSync(tasks, hardlink)
    assert.equal(evolve(['--contribute', 'history-alias']).status, 1)
  }
})

test('the installed crew ships the human action queue and its owner CLI refuses a decision without a terminal', t => {
  const { root, cli } = installedCrew(t)
  const cwd = join(root,'owner')
  mkdirSync(cwd)
  execFileSync(cli,['init'],{cwd,encoding:'utf8',stdio:'pipe'})
  // The option follows the command, exactly as the dashboard's terminal handoff writes it. Nothing is proposed or run.
  const owner = (...args) => spawnSync(cli,['actions','--state-root','.',...args],{cwd,encoding:'utf8',input:''})
  const listed = owner('list','--json')
  assert.equal(listed.status,0,listed.stderr)
  assert.deepEqual(JSON.parse(listed.stdout),[])
  const refused = owner('run','00000000-0000-4000-8000-000000000001')
  assert.equal(refused.status,2,refused.stderr)
  assert.match(refused.stderr,/Refused/)
})

test('the installed tool maker keeps tested recipes local and reuses them without a model', t => {
  const { root, cli, run } = installedCrew(t)
  const cwd = join(root,'operator')
  mkdirSync(cwd)
  run(cwd,'init')
  // A parent crew run exports its own CREW_STATE_ROOT. Pin the test project.
  const tool = (args, input) => execFileSync(cli,['tool','--state-root','.',...args],{cwd,input,encoding:'utf8'})
  const recipe = {
    steps:[{op:'include',any:['FAIL ']},{op:'unique'},{op:'sort'}],
    examples:[{input:['ok','FAIL B','FAIL A','FAIL A'],output:['FAIL A','FAIL B']},
      {input:['normal'],output:[]}],
  }
  const made = JSON.parse(tool(['make','failures','--spec'],JSON.stringify(recipe)))
  assert.equal(made.tests,2)
  assert.equal(made.active,false)
  const tested = JSON.parse(tool(['test','failures'],JSON.stringify([
    {input:['FAIL Q','ok','FAIL Q'],output:['FAIL Q']},{input:['none'],output:[]},
  ])))
  assert.equal(JSON.parse(tool(['approve','failures',tested.receipt])).active,true)
  for (const id of ['X','Y']) {
    const text = ('ok\nFAIL ' + id + '\n').repeat(100)
    assert.equal(tool(['run','failures'],text),'FAIL ' + id + '\n')
  }
  assert.ok(existsSync(join(cwd,'.crew/history/tools/failures.json')))
  const report = JSON.parse(tool(['show','failures']))
  assert.equal(report.runs,2)
  assert.ok(report.outputBytes < report.inputBytes / 100)
  assert.equal(JSON.parse(tool(['disable','failures'])).active,false)
})

test('a fresh source checkout can initialize and run with its tracked framework pin', t => {
  const checkout = mkdtempSync(join(tmpdir(), 'crew-source-'))
  t.after(() => rmSync(checkout, { recursive: true, force: true }))
  for (const entry of ['crew.mjs', 'VERSION', 'core', 'tools']) {
    cpSync(join(source, entry), join(checkout, entry), { recursive: true })
  }
  mkdirSync(join(checkout, '.crew'))
  cpSync(join(source, '.crew/config.json'), join(checkout, '.crew/config.json'))
  const run = (...args) => execFileSync(process.execPath, ['crew.mjs', ...args], {
    cwd: checkout, encoding: 'utf8', stdio: 'pipe',
  })
  run('init')
  const status = JSON.parse(run('status'))
  assert.equal(status.framework, read(join(checkout, 'VERSION')).trim())
  assert.equal(status.compatible, true)
  assert.equal(run('run', 'smoke', process.execPath, '-e', 'console.log("ready")'), 'ready\n')
})
