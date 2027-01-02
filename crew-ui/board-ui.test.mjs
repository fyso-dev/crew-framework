import assert from 'node:assert/strict'
import {test} from 'node:test'
import {runInNewContext} from 'node:vm'
import {dashboardSource} from './dashboard-source.mjs'

const html = dashboardSource
const source = html.slice(html.indexOf('let schedulePreview ='),html.indexOf('const retryingFlows ='))

const feed = html.slice(html.indexOf("let etag = '';"),html.indexOf('async function refresh()'))

function node(tag, text = '') {
  return {
    tag, textContent:text, children:[], dataset:{},
    append(...items) { this.children.push(...items) },
    replaceChildren(...items) { this.children = items },
    querySelector() { return this.pre ??= node('pre') },
    querySelectorAll(selector) {
      if (selector !== '[data-audit-task]') return []
      return this.children.flatMap(child => [
        ...(child?.dataset?.auditTask ? [child] : []),
        ...(child?.querySelectorAll?.(selector) ?? []),
      ])
    },
    get childElementCount() { return this.children.length },
    setAttribute() {},
    removeAttribute(name) { delete this[name] },
    click() {},
    remove() {},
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
  const calls = [], downloads = [], contents = new Map()
  const document = {querySelector:selector => root(selector.slice(1)),body:{append(link) { downloads.push(link) }}}
  class BrowserURL extends URL {
    static createObjectURL(blob) {
      const url = 'blob:fixture-' + contents.size
      contents.set(url,blob)
      return url
    }
  }
  const ctx = {document,URL:BrowserURL,Date,Blob,setTimeout:() => {},element:node,roleLabel:value => value,flowDate:value => value,
    URLSearchParams,taskInspection:null,
    flows:[],devVersion:'',flowsView:() => true,boardView:() => false,schedulerControl:{available:true,running:false}, reload:async () => {},
    fetch:async (path,options) => {
      calls.push({path,options})
      const [status,result] = responses.shift() ?? [503,{}]
      return {ok:status === 200,status,headers:{get:() => null},json:async () => result}
    }}
  runInNewContext(source + feed + `
    globalThis.useReport = (report, monitor = report) => { boardMonitor = monitor; applyBoardReport(report); };
    globalThis.visible = () => filteredBoardItems().map(item => item.id).join(',');
    globalThis.safeLink = boardLink;
    globalThis.state = () => boardReport;
    globalThis.usePreview = jobs => { schedulePreview = jobs; renderScheduledWork(); };
    globalThis.select = id => boardSelected.add(id);
    globalThis.selected = () => [...boardSelected].join(',');
    globalThis.refreshFeed = load;
    globalThis.setMonitor = value => { boardMonitor = value; };
    globalThis.showReport = showBoardReport;
    globalThis.setInspection = value => { taskInspection = value; boardLoadKey = boardMonitorKey(); showBoardReport(); };
  `,ctx)
  return {root,ctx,calls,downloads,contents}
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

test('cleanup proposals are advisory and preserve selection in the normal board view', () => {
  const {root,ctx,calls} = fixture()
  const current = report()
  current.audit = [
    {id:'item1',kind:'delivery',action:'Verificar que la entrega cubra el issue.',owner:'octocat',related:[
      {repo:'example/repo',number:42,url:'https://github.com/example/repo/issues/42'},
      {repo:'unsafe/repo',number:43,url:'javascript:alert(1)'},
    ]},
    {id:'item3',kind:'owner',action:'Resuelto anteriormente.',owner:'octocat',related:[]},
  ]
  root('board-filter').value = 'all'
  ctx.useReport(current)
  ctx.select('item1')
  root('board-filter').value = 'audit'
  root('board-filter').onchange()
  assert.equal(ctx.visible(),'item1')
  assert.equal(root('board-audit-note').hidden,false)
  assert.equal(root('board-approve').hidden,true)
  assert.equal(root('board-select').hidden,true)
  root('board-approve').onclick({isTrusted:true})
  assert.equal(root('board-confirm').open,undefined)
  assert.deepEqual(calls,[])
  const cards = JSON.stringify(root('board-items').children)
  assert.match(cards,/Verificar que la entrega cubra el issue/)
  assert.match(cards,/Responsable sugerido · octocat/)
  assert.match(cards,/https:\/\/github\.com\/example\/repo\/issues\/42/)
  assert.doesNotMatch(cards,/javascript:|checkbox|Aprobar|Rechazar/)
  root('board-filter').value = 'all'
  root('board-filter').onchange()
  assert.equal(ctx.selected(),'item1')
  assert.equal(root('board-approve').hidden,false)
})

test('cleanup opens only visible project tasks through the ordinary task hash', () => {
  const {root,ctx,calls} = fixture()
  const current = report('first',['item1','item2'])
  for (const row of current.items) Object.assign(row,{ticket:'ETP-' + row.number,
    url:`https://github.com/example/repo/issues/${row.number}`})
  current.audit = current.items.map(({id}) => ({id,kind:'pipeline',action:'Revisar PR.'}))
  const taskLinks = () => root('board-items').querySelectorAll('[data-audit-task]').filter(link => !link.hidden)
  ctx.taskInspection = {'ETP-1':['https://github.com/example/repo/pull/4'],'ETP-3':[]}
  root('board-filter').value = 'audit'
  ctx.useReport(current)
  assert.deepEqual(taskLinks().map(link => [link.textContent,link.href]),[['Abrir tarea ETP-1','#ticket=ETP-1']])
  assert.match(JSON.stringify(root('board-items').children),/https:\/\/github\.com\/example\/repo\/issues\/1/)
  assert.equal(taskLinks()[0].target,undefined)
  ctx.setInspection({'ETP-3':[]})
  assert.deepEqual(taskLinks(),[])
  assert.ok(root('board-items').querySelectorAll('[data-audit-task]').every(link => link.href === undefined))
  root('board-filter').value = 'all'
  root('board-filter').onchange()
  assert.deepEqual(taskLinks(),[])
  assert.deepEqual(calls,[])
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

test('Flujos shows the next chain task and its dependency without inventing a due date or scheduler warning', () => {
  const {root,ctx} = fixture()
  ctx.usePreview([{kind:'flow-chain',session:'stock',flow:'delivery',after:'catalog',status:'queued',prompt:'private prompt'}])
  assert.equal(root('scheduled-work').hidden,false)
  assert.equal(root('scheduler-warning').hidden,true)
  assert.equal(root('schedule-count').textContent,'1 en cola')
  const rows = JSON.stringify(root('schedule-jobs'))
  assert.match(rows,/stock/)
  assert.match(rows,/catalog/)
  assert.doesNotMatch(rows,/private prompt|Invalid Date|Sin reserva activa/)
  ctx.usePreview([])
  assert.equal(root('scheduled-work').hidden,true)
})

test('unchanged events move a due job to Vencidas without disturbing focus or a decision draft', async () => {
  const {root,ctx} = fixture([[304,{}]])
  let now = Date.parse('2030-12-24T11:59:59Z')
  ctx.Date = class extends Date { static now() { return now } }
  ctx.document.activeElement = root('scheduler-toggle')
  ctx.select('item1')
  ctx.usePreview([{id:'job',session:'current',kind:'new-session',status:'pending',dueAt:'2030-12-24T12:00:00Z'}])
  assert.equal(root('scheduler-warning').hidden,true)
  assert.equal(root('schedule-jobs').children[0].children[0].textContent,'Próximas o en despacho')
  now += 1000
  await ctx.refreshFeed()
  assert.equal(root('scheduler-warning').hidden,false)
  assert.equal(root('schedule-jobs').children[0].children[0].textContent,'Vencidas')
  assert.equal(ctx.document.activeElement,root('scheduler-toggle'))
  assert.equal(ctx.selected(),'item1')
})

test('board shows unverified pull references and exports exact Markdown alongside the full JSON', async () => {
  const {root,ctx,downloads,contents} = fixture()
  const current = report()
  current.checkedAt = '2030-12-24T12:00:00.000Z'
  current.items[0].prs = [{number:43,state:'OPEN',linkVerified:false,url:'https://github.com/example/repo/pull/43'}]
  root('board-filter').value = 'all'
  ctx.useReport(current)
  const markup = JSON.stringify(root('board-items'))
  assert.match(markup,/1 sin vínculo confirmado/)
  assert.match(markup,/1 abierto\b/)
  assert.doesNotMatch(markup,/1 abiertos/)
  assert.match(markup,/Referencia del cuerpo sin vínculo confirmado/)
  assert.equal(root('board-markdown').hidden,false)
  root('board-download').onclick()
  root('board-markdown').onclick()
  assert.deepEqual(downloads.map(link => link.download),['crew-tablero-2030-12-24.json','crew-tablero-2030-12-24.md'])
  assert.deepEqual(JSON.parse(await contents.get(downloads[0].href).text()),current)
  assert.equal(await contents.get(downloads[1].href).text(),current.markdown)
})

test('inactive items request review while only Datadog items claim zero recurrences', () => {
  const {root,ctx} = fixture()
  const current = report()
  current.items[0].recommendation = {category:'STALE',reason:'inactivity',action:'Review inactivity.'}
  current.items[1].recommendation = {category:'STALE',reason:'datadog',action:'Review scoped Datadog results.'}
  root('board-filter').value = 'all'
  ctx.useReport(current)
  const cards = root('board-items').children.map(row => JSON.stringify(row))
  const inactive = cards.find(card => card.includes('Inactividad'))
  assert.match(inactive,/Revisar el período de inactividad con el responsable/)
  assert.doesNotMatch(inactive,/Cero recurrencias/)
  assert.ok(cards.some(card => card.includes('Cero recurrencias en la ventana de Datadog')))
})

test('PM reports render literal advisory text only for the current evidence revision', async () => {
  const {root,ctx,downloads,contents} = fixture()
  const current = report()
  root('board-filter').value = 'all'
  ctx.useReport(current)
  assert.equal(root('board-pm').hidden,true)

  const review = {
    revision:'first',submittedAt:'2030-12-24T12:00:00.000Z',
    summary:'<img src=x onerror=alert(1)>',
    changes:[{id:'item1',change:'changed',reason:'<script>ignored</script>'}],
    decisions:[{id:'item1',category:'OWNER',reason:'Revisar',next:'<a href=javascript:alert(1)>click</a>',owner:'Jane'}],
    unverified:['<iframe src=https://example.org>'],
  }
  ctx.useReport({...current,review:{...review,revision:'older'}})
  assert.equal(root('board-pm').hidden,true)
  ctx.useReport({...current,review})
  assert.equal(root('board-pm').hidden,false)
  assert.match(root('board-pm-context').textContent,/Informe consultivo/)
  assert.equal(root('board-pm-summary').textContent,review.summary)
  const notes = JSON.stringify(root('board-pm-notes'))
  assert.match(notes,/<script>ignored<\/script>/)
  assert.match(notes,/javascript:alert\(1\)/)
  assert.match(notes,/<iframe src=https/)

  root('board-download').onclick()
  root('board-markdown').onclick()
  assert.deepEqual(JSON.parse(await contents.get(downloads[0].href).text()).review,review)
  assert.equal(await contents.get(downloads[1].href).text(),current.markdown)
})

test('arrival of a PM report at the same revision keeps drafts, current items and focused controls', async () => {
  const current = {...report(),checkedAt:'2030-12-24T12:00:00.000Z'}
  const review = {revision:current.revision,submittedAt:'2030-12-24T12:04:00.000Z',summary:'PM summary'}
  const {root,ctx,calls} = fixture([[200,{...current,review}]])
  root('board-filter').value = 'focus'
  ctx.useReport(current)
  const items = root('board-items').children
  ctx.document.activeElement = root('board-category')
  ctx.select('item1')
  ctx.setMonitor({enabled:true,revision:current.revision,checkedAt:current.checkedAt,reviewAt:review.submittedAt})
  await ctx.showReport()
  assert.equal(calls.length,1)
  assert.equal(calls[0].path,'board-report')
  assert.equal(root('board-pm').hidden,false)
  assert.equal(root('board-pm-summary').textContent,'PM summary')
  assert.equal(root('board-items').children,items)
  assert.equal(ctx.selected(),'item1')
  assert.equal(ctx.document.activeElement,root('board-category'))
  ctx.setMonitor({enabled:true,revision:'new-evidence',checkedAt:review.submittedAt,reviewAt:null})
  await ctx.showReport()
  assert.equal(root('board-pm').hidden,true)
  assert.equal(ctx.selected(),'item1')
})
