import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { chatReplyLabel, chatPanelKey, chatRequestAuthor, chatJobRequest, chatThreadLabel, chatJobThreads, chatJobActions, chatDetails, chatKind, chatMaxLength, chatMessage, chatOptions, chatWidthForKey, chatWidthKey, chatWidthLimits, chatWidthRange, clampChatWidth } from './operator-chat.mjs'

const vendor = name => new URL('./vendor/deep-chat/' + name, import.meta.url)

test('messages are classified by role and mapped to Deep Chat roles', () => {
  assert.deepEqual([{me:true}, {me:false}, {note:true}].map(chatKind), ['me', 'operator', 'note'])
  assert.deepEqual(chatMessage({me:true, text:'a\nb'}), {role:'user', text:'a\nb'})
  assert.deepEqual(chatMessage({me:false, text:'**x**'}), {role:'ai', text:'**x**'})
  assert.deepEqual(chatMessage({note:true, text:'aviso'}), {role:'note', text:'aviso'})
})

test('the widget keeps raw HTML off, bounds the composer and needs no strings-as-code attributes', () => {
  const options = chatOptions()
  assert.equal(options.remarkable.html, false)
  assert.equal(options.textInput.characterLimit, chatMaxLength)
  assert.equal(chatMaxLength, 4000, 'the same bound the server enforces')
  assert.equal(options.displayLoadingBubble, true)
  assert.ok(options.messageStyles.default.note, 'notices have their own style')
  assert.doesNotMatch(JSON.stringify(options), /https?:|url\(/, 'no remote assets')
})

test('the vendored Deep Chat bundle is the pinned, unmodified npm file and carries its licenses', async () => {
  const bundle = await readFile(vendor('deepChat.bundle.js'))
  assert.equal(createHash('sha512').update(bundle).digest('hex').slice(0, 20), '5cbf49c32152574a7d35')
  assert.match(await readFile(vendor('LICENSE'), 'utf8'), /^MIT License[\s\S]*Ovidijus Parsiunas/)
  assert.match(await readFile(vendor('THIRD-PARTY-LICENSES.txt'), 'utf8'), /remarkable[\s\S]*fetch-event-source[\s\S]*speech-to-element/)
  assert.match(await readFile(vendor('README.md'), 'utf8'), /deep-chat@2\.5\.1/)
  assert.equal(bundle.toString().match(/;export\{[^}]*\};?\s*$/g)?.length, 1, 'exactly one trailing export, stripped by the server')
  assert.doesNotMatch(bundle.toString(), /<\/script/i, 'safe to inline')
})

test('the served page hosts the concurrent composer in a labelled pane with status/alert regions', async () => {
  const page = await readFile(new URL('./index.html', import.meta.url), 'utf8')
  assert.match(page, /<aside id="operator-chat" aria-label="Chat del operador" hidden>/)
  assert.match(page, /<span id="operator-ticket">/)
  assert.match(page, /<p id="operator-error" role="alert" hidden>/)
  assert.match(page, /<small id="operator-feedback" role="status">/)
  assert.match(page, /<div id="operator-compose">/)
  assert.match(page, /<textarea rows="2" aria-label="Mensaje para el operador global"/)
  assert.match(page, /<details id="operator-history" hidden>/)
  assert.ok(page.includes('/*__OPERATOR_CHAT__*/') && page.includes('<!--__DEEP_CHAT__-->'))
})

test('chat width is clamped so the main column keeps its room, and bad stored values fall back to the default', () => {
  assert.deepEqual(chatWidthLimits(1600), {min:260, max:640})
  assert.deepEqual(chatWidthLimits(1280), {min:260, max:604}, 'main keeps 360px')
  assert.deepEqual(chatWidthLimits(900), {min:260, max:260}, 'a narrow window never pushes the chat under its minimum')
  assert.equal(clampChatWidth(10, 1600), 260)
  assert.equal(clampChatWidth(5000, 1600), 640)
  assert.equal(clampChatWidth('412', 1600), 412)
  for (const bad of [null, undefined, '', 'abc', NaN, Infinity]) assert.equal(clampChatWidth(bad, 1600), chatWidthRange.def, String(bad))
  assert.equal(chatWidthKey('abc123'), 'crew.operator.width.abc123', 'one preference per project')
})

test('keyboard moves the separator: left widens, right narrows, Home/End jump, Enter resets', () => {
  const at = (key, current = 300, big = false) => chatWidthForKey(key, current, 1600, big)
  assert.equal(at('ArrowLeft'), 324)
  assert.equal(at('ArrowRight'), 276)
  assert.equal(at('ArrowLeft', 300, true), 396)
  assert.equal(at('ArrowRight', 270), 260, 'stops at the minimum')
  assert.equal(at('ArrowLeft', 630), 640, 'stops at the maximum')
  assert.equal(at('Home'), 260)
  assert.equal(at('End'), 640)
  assert.equal(at('Enter', 500), 300)
  assert.equal(at('a'), null)
})

test('details only list recorded facts and say so when one is missing', () => {
  const rows = Object.fromEntries(chatDetails({project:'demo', cwd:'/p/demo', ticket:'ETP-1', session:'s', sessions:2, messages:[{me:true}, {me:false}, {me:false}]}))
  assert.deepEqual(rows, {Proyecto:'demo', Directorio:'/p/demo', Contexto:'Ticket ETP-1', 'Sesión actual':'s', 'Sesiones de Claude':'2', 'Mensajes guardados':'1 tuyos · 2 del operador'})
  const empty = Object.fromEntries(chatDetails({}))
  assert.equal(empty.Directorio, 'sin dato'); assert.equal(empty['Sesiones de Claude'], 'sin dato'); assert.equal(empty['Sesión actual'], 'Aún no hay sesión')
  assert.doesNotMatch(JSON.stringify(chatDetails({})), /token|coste|cost/i, 'nothing invented about usage')
})

test('the page has a keyboard separator and a collapsed details panel, hidden on narrow layouts', async () => {
  const page = await readFile(new URL('./index.html', import.meta.url), 'utf8')
  assert.match(page, /<div id="operator-resizer" role="separator" aria-orientation="vertical"[^>]*tabindex="0"/)
  assert.match(page, /<details id="operator-details"><summary>Detalles<\/summary>/)
  assert.doesNotMatch(page, /<details id="operator-details" open/)
  assert.match(page, /@media\(max-width:850px\) \{.*:is\(#nav-resizer,#operator-resizer,#conversation-resizer\) \{ display:none; \}/)
  assert.match(page, /grid-template-columns:var\(--nav-w,220px\) minmax\(0,1fr\) var\(--operator-w,300px\)/)
})

test('concurrent threads keep distinct requests, attach replies, and deduplicate polled updates', () => {
  const root = {id:'one',text:'hello',status:'running'}
  const other = {id:'two',text:'hello',status:'queued'}
  const child = {id:'child',parentId:'one',text:'more'}
  const nested = {id:'next',parentId:'child',text:'more'}
  const done = {...root,status:'done',answer:'result'}
  assert.deepEqual(chatJobThreads([root,other,child,nested,done]),[[done,child,nested],[other]])
  assert.deepEqual(chatJobThreads([child,other,nested]),[[child,nested],[other]])
  assert.deepEqual(chatJobActions('queued'),['prioritize','cancel'])
  assert.deepEqual(chatJobActions('running'),['cancel'])
  for (const status of ['failed','cancelled','done']) assert.deepEqual(chatJobActions(status),[])
})

test('operator composer stays available while queued work runs and rejects stale responses',async () => {
  const page = await readFile(new URL('./index.html',import.meta.url),'utf8')
  const script = page.slice(page.indexOf('const operatorHeaders'),page.indexOf('const supervisorForm'))
  assert.match(script,/started !== epoch/)
  assert.match(script,/fetch\('operator-job'/)
  assert.match(script,/draft\.value = '';\s+draft\.focus\(\);\s+try \{\s+const job = await writeJob/)
  assert.match(script,/chatJobRequest\(text,key,parentId\)/)
  assert.match(script,/taskKey\(selected\)/)
  assert.match(script,/taskChat\.append\(log,form\)/)
  assert.match(script,/panel\.form\.hidden = !global && key !== target/)
  assert.match(script,/panels\.get\('global'\)\.form\.cloneNode\(true\)/)
  assert.match(script,/chatPanelKey\(job\) === key/)
  assert.match(script,/if \(panels\.has\(key\)\) return panels\.get\(key\)/)
  assert.doesNotMatch(script,/draft\.disabled|innerHTML|insertAdjacentHTML/)
  assert.match(script,/chatJobActions\(job.status\)/)
  assert.match(script,/jobViews\.get\(job.id\)/)
  assert.match(script,/'X-Crew-Request':'operator'/)
  assert.match(page,/#operator-chat > #operator-widget \{ grid-row:3; \}/)
})

test('operator long poll preserves jobs across deltas, consumes actions first and retries from the last applied cursor', async () => {
  const {runInNewContext} = await import('node:vm')
  const page = await readFile(new URL('./index.html',import.meta.url),'utf8')
  const code = page.slice(page.indexOf("let cursor = '', reading"), page.indexOf('async function writeJob(body)'))
  const jobs = new Map(), seen = [], calls = [], history = [], delays = []
  const doc = {hidden:false}
  let response
  const loop = runInNewContext(`
    let epoch=0, writes=0, loaded=false, serverDetails
    const panels=new Map(),target='',activePanel=()=>({log:{}}),jobViews=new Map(), error={}, operatorHeaders={}
    const paintHistory = thread => history.push(thread.session)
    const pull = async () => seen.push(cursor)
    const paintJobs = () => {}, paintDetails = () => {}, atBottom = () => false, scrollToEnd = () => {}, updateJump = () => {}
    let openThread = '', settleUntil = 0
    ${code}
    ;({sync,pauseUpdates,scheduleUpdates,write:()=>epoch++})
  `,{document:doc,jobs,seen,history,URLSearchParams,AbortSignal,AbortController,
    setTimeout:(_,ms)=>delays.push(ms),clearTimeout(){},
    fetch:async url=>{calls.push(url); return response}})
  const update = async data => {
    response = {ok:true,status:200,json:async()=>data}
    await loop.sync()
  }
  await update({reset:true,cursor:'a+b',thread:{session:'one'},jobs:[{id:'a'},{id:'b'}]})
  await update({cursor:'second',actionsPending:true,jobs:[{id:'b',status:'done'}]})
  assert.deepEqual(calls,['operator-updates','operator-updates?cursor=a%2Bb'])
  assert.deepEqual(seen,['a+b'])
  assert.deepEqual([...jobs.keys()],['a','b'])
  assert.equal(jobs.get('b').status,'done')
  response = {ok:true,status:204}
  await loop.sync()
  assert.deepEqual(history,['one'])
  response = {ok:true,status:200,json:async()=>{loop.write();return {cursor:'stale',removed:['b']}}}
  await loop.sync()
  await update({cursor:'third',removed:['a']})
  assert.equal(calls.at(-1),'operator-updates?cursor=second')
  assert.deepEqual([...jobs.keys()],['b'])
  await update({reset:true,cursor:'new',thread:{session:'two'},jobs:[]})
  assert.equal(jobs.size,0)
  assert.deepEqual(history,['one','two'])
  response = {ok:false}
  await loop.sync()
  await loop.sync()
  assert.deepEqual(delays.slice(-2),[1000,2000])
  doc.hidden = true
  const count = calls.length
  await loop.sync()
  assert.equal(calls.length,count)
})

test('global requests and independent roots use explicit scope, replies inherit and keep stable IDs', () => {
  const id = '12345678-0000-4000-8000-123456789012'
  const root = {id:'root',threadId:id,text:'one',scope:'global'}
  const reply = {...root,id:'reply',parentId:'expired',text:'two'}
  assert.deepEqual(chatJobThreads([root,reply]),[[root,reply]])
  assert.equal(chatThreadLabel(reply),'Global · #12345678')
  assert.equal(chatThreadLabel({...reply,scope:undefined}),'Independiente · #12345678')
  assert.deepEqual(chatJobRequest('a','global'),{text:'a',scope:'global'})
  assert.deepEqual(chatJobRequest('b','thread'),{text:'b',scope:'thread'})
  assert.deepEqual(chatJobRequest('c',id,reply.id),{text:'c',parentId:'reply'})
  assert.throws(() => chatJobRequest('d',id),/no está disponible/)
})


test('global, canonical tasks and historical threads have separate panels and send targets', () => {
  const old = {id:'job',threadId:'abc12345'}
  const task = {...old,scope:'thread',task:'global'}
  assert.equal(chatPanelKey(old),old.threadId)
  assert.equal(chatPanelKey(task),'task:global')
  assert.equal(chatPanelKey({...task,scope:'global'}),'global')
  assert.equal(chatRequestAuthor(old),'Tú')
  assert.equal(chatRequestAuthor({...task,delegated:true}),'Operador global')
  assert.equal(chatRequestAuthor({...task,scheduled:true}),'Programado')
  assert.deepEqual(chatJobRequest('a',chatPanelKey(task)),{text:'a',scope:'thread',task:'global'})
  assert.deepEqual(chatJobRequest('b',chatPanelKey(task),'job'),{text:'b',parentId:'job'})
  assert.deepEqual(chatJobRequest('c','global','globalJob'),{text:'c',parentId:'globalJob'})
})

test('inline replies quote the chosen message and preserve the primary composer across updates',async () => {
  const page = await readFile(new URL('./index.html',import.meta.url),'utf8')
  const request = {text:'Informe',answer:'Dos\npendientes'}
  assert.equal(chatReplyLabel(request),'En respuesta a Operador · «Dos pendientes»')
  assert.equal(chatReplyLabel({text:'Informe'}),'En respuesta a tu mensaje · «Informe»')
  assert.match(page,/const form = panel\.form\.cloneNode\(true\)/)
  assert.match(page,/replying:job\.id,close/)
  assert.match(page,/jobViews\.get\(job\.id\)\.node\.append\(form\)/)
  assert.match(page,/content\.replaceChildren\(\)/)
  assert.match(page,/actionButton\('Cancelar',close\)/)
  assert.match(page,/hover:hover/)
  assert.match(page,/any-pointer:coarse/)
})
