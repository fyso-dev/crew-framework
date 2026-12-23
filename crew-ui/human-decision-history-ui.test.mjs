import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const html = readFileSync(new URL('./index.html',import.meta.url),'utf8')
const source = html.split('// human-decision-history:start')[1].split('// human-decision-history:end')[0]
const ids = [1,2,3,4,5].map(number => '00000000-0000-4000-8000-' + String(number).padStart(12,'0'))
const [id, priorId, sessionId, otherId, threadId] = ids
const row = (fields = {}) => ({
  id,task:'TASK-7',title:'Revisar comprobante',kind:'manual',
  at:'2026-12-21T16:00:00Z',decision:'approved',status:'done',
  createdBy:{session:'TASK-7',role:'reviewer'},actor:{user:'Owner'},note:'Comprobante verificado',
  ...fields,
})
const settle = () => new Promise(resolve => setImmediate(resolve))
const element = (tag,text = '',classes = '') => ({
  tag,textContent:text,classes,children:[],dataset:{},
  append(...items) { this.children.push(...items) },
})
const textOf = node => typeof node === 'string' ? node : node.textContent + node.children.map(textOf).join('')
function fixture() {
  const requests = [], timers = new Map(), nodes = new Map()
  let timer = 0
  const ctx = {
    AbortController,URLSearchParams,element,showExact:String,flowDate:value => value,taskKey:value => value,
    humanActionScope:/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/,
    humanActionId:/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/,
    humanActions:{total:10,revision:'initial'},chosenSession:'',showThread() {},
    fetch(url,options) { return new Promise(resolve => requests.push({url,options,resolve})) },
    setTimeout(callback) { timers.set(++timer,callback); return timer },
    clearTimeout(id) { timers.delete(id) },
    document:{querySelector(key) {
      if (!nodes.has(key)) nodes.set(key,element(key))
      return nodes.get(key)
    }},
    sync(node,rows,map,empty,render) { node.children = Array.from(rows,render) },
  }
  const api = runInNewContext(source + '\n;({readHumanDecisions,legacyNativeDecisions,mergeHumanDecisions,renderHumanDecision,renderTaskDecisions,nativeDecisionNotices})',ctx)
  const reply = (index,decisions,ok = true) => requests[index].resolve({ok,json:async () => ({decisions})})
  return {...api,ctx,nodes,requests,reply,timers,fireRetry() {
    const [id,callback] = [...timers.entries()][0]
    timers.delete(id)
    callback()
  }}
}

test('visible task keeps server-resolved historical aliases and opens earlier decisions only on demand',async () => {
  const {ctx,nodes,requests,reply,renderTaskDecisions} = fixture()
  renderTaskDecisions('TASK-7')
  assert.equal(requests[0].url,'human-actions/decisions?task=TASK-7')
  assert.equal(requests[0].options.headers['X-Crew-Request'],'human-actions')
  assert.equal(requests[0].options.method,undefined)
  const older = row({id:priorId,task:'TASK-OLD',at:'2026-12-21T15:00:00Z',decision:'rejected',note:undefined,reason:'Evidencia insuficiente'})
  reply(0,[row(),older,older])
  await settle()
  assert.match(textOf(nodes.get('#task-decision-list')), /Registrada como hecha.*Revisar comprobante.*Owner.*16:00:00.*Comprobante verificado/)
  assert.match(textOf(nodes.get('#task-decision-older')), /Rechazada.*Evidencia insuficiente/)
  assert.equal(nodes.get('#task-decision-summary').textContent,'Ver decisiones anteriores (1)')
  const history = nodes.get('#task-decision-history')
  assert.equal(history.open,false)
  history.open = true
  ctx.humanActions = {total:10,revision:'changed'}
  renderTaskDecisions('TASK-7')
  reply(1,[row(),older])
  await settle()
  assert.equal(history.open,true)
  renderTaskDecisions('TASK-8')
  assert.equal(history.open,false)
  assert.equal(nodes.get('#task-decisions').hidden,true)
})

test('decision reads abort on scope changes, ignore late or unrelated rows and retry a transient failure once',async () => {
  const f = fixture()
  const read = (scope,key) => f.readHumanDecisions(scope,key,() => {})
  read('session',sessionId)
  read('session',otherId)
  assert.equal(f.requests[0].options.signal.aborted,true)
  f.reply(0,[row({createdBy:{sessionId}})])
  f.reply(1,[row({createdBy:{sessionId}}),row({id:priorId,createdBy:{sessionId:otherId}})])
  await settle()
  assert.deepEqual(Array.from(read('session',otherId), it => it.id),[priorId])

  read('thread',threadId)
  f.reply(2,[],false)
  await settle()
  assert.equal(f.timers.size,1)
  f.fireRetry()
  f.reply(3,[],false)
  await settle()
  assert.equal(f.timers.size,0)
  assert.equal(f.requests.length,4)
  f.ctx.humanActions = {total:10,revision:'after-refresh'}
  read('thread',threadId)
  f.reply(4,[row(),row({id:priorId,createdBy:{threadId:otherId}})])
  await settle()
  assert.deepEqual(Array.from(read('thread',threadId), it => it.id),[id])
  read('thread',otherId)
  f.reply(5,[],false)
  await settle()
  assert.equal(f.timers.size,1)
  read('thread','')
  assert.equal(f.requests[5].options.signal.aborted,true)
  assert.equal(f.timers.size,0)
})

test('a legacy decision needs a single successful, exact native proposal receipt; notices differ from tool messages',() => {
  const {legacyNativeDecisions,mergeHumanDecisions,renderHumanDecision} = fixture()
  const receipt = {id,queued:true,status:'proposed',task:'TASK-7',kind:'manual'}
  const raw = {
    type:'tool',action:'mcp__crew__human_action_propose',status:'ok',
    session:'TASK-7',sessionId,callId:'call-1',
    output:JSON.stringify({content:[{type:'text',text:JSON.stringify(receipt)}]}),
  }
  const active = {session:'TASK-7',sessionId,agent:'reviewer',events:[raw]}
  const match = (proposal = row(),threads = [active]) => legacyNativeDecisions([proposal],active,threads)
  assert.equal(match().length,1)
  assert.equal(match(row({createdBy:{session:'TASK-7',role:'developer'}})).length,0)
  assert.equal(match(row({createdBy:{session:'TASK-7',role:'reviewer',threadId}})).length,0)
  assert.equal(match(row({task:'TASK-8'})).length,0)
  const withEvents = (...events) => [{...active,events}]
  assert.equal(match(undefined,withEvents({...raw,type:'message'})).length,0)
  assert.equal(match(undefined,withEvents({...raw,status:'failed'})).length,0)
  assert.equal(match(undefined,withEvents({...raw,output:JSON.stringify({...receipt,isError:true})})).length,0)
  assert.equal(match(undefined,withEvents({...raw,output:'Approval ' + id})).length,0)
  assert.equal(match(undefined,[active,{...active,sessionId:otherId,events:[{...raw,sessionId:otherId}]}]).length,0)

  const before = {type:'message',time:'2026-12-21T15:00:00Z'}, after = {type:'message',time:'2026-12-21T17:00:00Z'}
  const provider = Object.freeze([before,after])
  const decisions = [row({kind:'crew-session',status:'done'}),row({kind:'crew-session',status:'done'})]
  const displayed = mergeHumanDecisions(provider,decisions,item => item.time)
  assert.deepEqual(Array.from(displayed, item => item.type),['message','human-decision','message'])
  assert.strictEqual(displayed[0],provider[0])
  assert.strictEqual(displayed[2],provider[1])
  assert.match(textOf(renderHumanDecision(displayed[1].row)), /Decisión registrada por Crew.*Aprobada.*Sesión iniciada/)
  assert.match(textOf(renderHumanDecision(row({kind:'crew-flow',status:'expired'}))), /Aprobada.*Venció antes de ejecutarse/)
})

test('opening an Etendo conversation from all tasks checks for a legacy receipt without populating task history',async () => {
  const f = fixture()
  let redraws = 0
  f.ctx.showThread = () => { redraws++ }
  f.renderTaskDecisions('')
  const proposal = row()
  const active = {session:proposal.task,sessionId,agent:proposal.createdBy.role,events:[{
    type:'tool',action:'mcp__crew__human_action_propose',status:'ok',session:proposal.task,sessionId,callId:'call-1',
    output:JSON.stringify({id,queued:true,status:'proposed',task:proposal.task,kind:proposal.kind}),
  }]}
  const render = () => f.nativeDecisionNotices([],active,[active])
  assert.equal(render().length,0)
  f.renderTaskDecisions('')
  assert.equal(render().length,0)
  assert.deepEqual(f.requests.map(request => request.url),[
    'human-actions/decisions?session=' + sessionId,'human-actions/decisions?task=' + proposal.task,
  ])
  f.reply(0,[])
  f.reply(1,[proposal,row({id:priorId})])
  await settle()
  assert.deepEqual(Array.from(render(),entry => entry.row.id),[id])
  assert.equal(f.nodes.get('#task-decisions').hidden,true)
  assert.equal(redraws,1)

  f.ctx.humanActions = {total:10,revision:'changed'}
  render()
  f.nativeDecisionNotices([],null,[])
  assert.equal(f.requests[2].options.signal.aborted,true)
  assert.equal(f.requests[3].options.signal.aborted,true)
  f.reply(2,[])
  f.reply(3,[proposal])
  await settle()
  assert.equal(redraws,1)
})
