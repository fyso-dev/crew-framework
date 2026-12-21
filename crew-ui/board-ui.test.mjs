import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'
import {runInNewContext} from 'node:vm'

const html = await readFile(new URL('./index.html',import.meta.url),'utf8')
const source = html.slice(html.indexOf('let schedulePreview ='),html.indexOf('const retryingFlows ='))

function node(tag, text = '') {
  return {
    tag, textContent:text, children:[],
    append(...items) { this.children.push(...items) },
    replaceChildren(...items) { this.children = items },
    querySelector() { return this.pre ??= node('pre') },
    querySelectorAll() { return [] },
    get childElementCount() { return this.children.length },
    setAttribute() {},
    showModal() { this.open = true },
    close() { this.open = false; this.onclose?.() },
  }
}

function fixture(responses = []) {
  const nodes = new Map()
  const root = id => {
    if (!nodes.has(id)) nodes.set(id,node(id))
    return nodes.get(id)
  }
  const calls = []
  const document = {getElementById:root,querySelector:selector => root(selector.slice(1))}
  const ctx = {document,URL,Date,element:node,roleLabel:value => value,flowDate:value => value,
    flows:[],schedulerControl:{available:true,running:false}, reload:async () => {},
    fetch:async (path,options) => {
      calls.push({path,options})
      const [status,result] = responses.shift() ?? [503,{}]
      return {ok:status === 200,status,json:async () => result}
    }}
  runInNewContext(source + `
    globalThis.useReport = (report, monitor = report) => { boardMonitor = monitor; applyBoardReport(report); };
    globalThis.visible = () => filteredBoardItems().map(item => item.id).join(',');
    globalThis.safeLink = boardLink;
    globalThis.state = () => boardReport;
    globalThis.usePreview = jobs => { schedulePreview = jobs; renderScheduledWork(); };
    globalThis.select = id => boardSelected.add(id);
    globalThis.selected = () => [...boardSelected].join(',');
  `,ctx)
  return {root,ctx,calls}
}

const item = id => ({id,number:Number(id.slice(-1)),repo:'example/repo',title:'<img src=x>',status:'Review',evidence:[]})
const report = (revision = 'first',pending=['item1']) => ({
  enabled:true, revision, pending, counts:{total:3,open:2,unresolved:1},
  changes:{added:['item2'],changed:[],removed:[],unchanged:['item1','item3']},
  goal:{baseline:6,target:3}, items:[item('item2'),item('item1'),item('item3')], markdown:'# Annex',
})

test('board view puts pending decisions first and preserves unchanged items in a separate filter', () => {
  const {root,ctx} = fixture()
  root('board-filter').value = 'focus'
  ctx.useReport(report())
  assert.equal(ctx.visible(),'item1,item2')
  root('board-filter').value = 'unchanged'
  assert.equal(ctx.visible(),'item1,item3')
  assert.equal(ctx.safeLink('javascript:alert(1)','unsafe').tag,'span')
  assert.equal(ctx.safeLink('https://username:secret@example.org','unsafe').tag,'span')
  assert.equal(ctx.safeLink('https://example.org','evidence').href,'https://example.org/')
  assert.equal(root('board-annex').querySelector('pre').textContent,'# Annex')
  assert.match(root('board-extra').textContent,/1 sin resolver/)
  assert.match(root('board-goal').textContent,/Meta 3 sin evidencia/)
  assert.doesNotMatch(source,/innerHTML|insertAdjacentHTML/)
})

test('goal and recommendation filters prioritize and scope batch targets', () => {
  const {root,ctx} = fixture()
  const current = report()
  current.pending = ['item1','item2','item3']
  current.items[0].recommendation = {category:'OWNER'}
  current.items[1].recommendation = {category:'PIPELINE'}
  Object.assign(current.items[2],{open:true,unresolved:true,unevidenced:true,recommendation:{category:'PIPELINE'}})
  root('board-filter').value = 'focus'
  ctx.useReport(current)
  assert.equal(ctx.visible(),'item3,item2,item1')
  root('board-filter').value = 'goal'
  assert.equal(ctx.visible(),'item3')
  root('board-filter').value = 'all'
  root('board-category').value = 'PIPELINE'
  root('board-select').onclick()
  assert.equal(ctx.visible(),'item3,item1')
  assert.equal(ctx.selected(),'item3,item1')
})

test('manual confirmation submits the displayed evidence revision and a conflict refreshes it without retrying', async () => {
  const next = report('second')
  const {root,ctx,calls} = fixture([[409,{report:next}]])
  root('board-filter').value = 'focus'
  ctx.useReport(report())
  ctx.select('item1')
  root('board-approve').onclick({isTrusted:false})
  assert.equal(root('board-confirm').open,undefined)
  root('board-approve').onclick({isTrusted:true})
  assert.equal(root('board-confirm').open,true)
  assert.equal(root('board-confirm-list').children.length,1)
  assert.match(root('board-confirm-list').children[0].textContent,/example\/repo #1/)
  await root('board-confirm-submit').onclick({isTrusted:false})
  assert.deepEqual(calls,[])
  await root('board-confirm-submit').onclick({isTrusted:true})
  assert.equal(calls.length,1)
  const [{path,options}] = calls
  assert.equal(path,'board-decision')
  assert.equal(options.headers['X-Crew-Request'],'approval')
  assert.deepEqual(JSON.parse(options.body),{revision:'first',ids:['item1'],decision:'approve'})
  assert.equal(ctx.state().revision,'second')
  assert.equal(ctx.selected(),'item1')
  assert.match(root('board-feedback').textContent,/Cambió el estado del tablero/)
})

test('Flujos highlights overdue jobs and stale attempts without exposing prompts', () => {
  const {root,ctx} = fixture()
  ctx.flows = [{status:'queued',attemptId:'replacement'}]
  ctx.usePreview([
    {id:'stale',session:'ETP-6769',kind:'flow-stage',status:'pending',dueAt:'2000-01-01T01:00:00Z',prompt:'private prompt'},
    {id:'replacement',session:'ETP-6769',kind:'flow-stage',status:'pending',dueAt:'2999-01-02T01:00:00Z'},
  ])
  assert.equal(root('scheduler-warning').hidden,false)
  assert.match(root('scheduler-warning').textContent,/1 trabajo vencido.*1 paso de flujo sin reserva activa/)
  assert.equal(root('schedule-jobs').children.length,2)
  assert.doesNotMatch(JSON.stringify(root('schedule-jobs')),/private prompt/)
})
