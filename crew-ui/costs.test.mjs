// The cost of each task: the report, the sums the page repeats over a period, the /costs route and the view.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {appendFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile} from 'node:fs/promises'
import {request} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {runInNewContext} from 'node:vm'

import {sessions, writeFixture} from '../tests/fixtures/insights-fixture.mjs'
import {createCostsReader} from './costs-reader.mjs'
import {costTicketsSince, sortCostTickets, summarizeCosts} from './costs-summary.mjs'
import {costReport} from './costs.mjs'
import {computeInsights} from './insights.mjs'
import {startGlobalUi, template} from './server.mjs'

const html = await readFile(new URL('./index.html', import.meta.url), 'utf8')
const view = html.slice(html.indexOf('// costs:start'), html.indexOf('// costs:end'))

async function fixtureProject(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'crew-costs-')))
  t.after(() => rm(root, {recursive:true, force:true}))
  return writeFixture(root)
}
const sum = values => Math.round(values.reduce((total, value) => total + (value ?? 0), 0) * 1e6) / 1e6
const byId = report => Object.fromEntries(report.tickets.map(ticket => [ticket.ticket, ticket]))

/** Every screen number comes from these equalities. */
function assertAgrees(tickets, {totals, stages}) {
  assert.equal(totals.tickets, tickets.length)
  assert.equal(totals.ticketsWithCost, tickets.filter(ticket => ticket.costUsd !== null).length)
  assert.equal(totals.costUsd ?? 0, sum(tickets.map(ticket => ticket.costUsd)))
  assert.equal(sum([...Object.values(stages).map(stage => stage.costUsd), totals.unattributedCostUsd]), totals.costUsd ?? 0)
  assert.equal(sum(Object.values(stages).map(stage => stage.costUsd)), totals.attributedCostUsd ?? 0)
  assert.equal(sum(Object.values(stages).map(stage => stage.retryCostUsd)), totals.retryCostUsd ?? 0)
  assert.equal(sum(Object.values(stages).map(stage => stage.attempts)), sum(tickets.map(ticket => ticket.attempts)))
}

test('the report of the fixture: shared sessions, unknown costs and totals that agree', async t => {
  const {crew, home} = await fixtureProject(t)
  const report = costReport(computeInsights(crew, {home}))
  const tickets = byId(report)
  assertAgrees(report.tickets, report)

  // ETP-1: the context session is one attempt (0.5); two dev attempts share a session of 2.
  const one = tickets['ETP-1']
  assert.equal(one.delivered, true)
  assert.equal(one.costUsd, 2.5)
  assert.equal(one.unattributedCostUsd, 2)
  const dev = one.runs.filter(run => run.stage === 'dev')
  assert.deepEqual(dev.map(run => [run.tryIndex, run.costUsd, run.costShared]), [[0, null, true], [1, null, true]])
  assert.deepEqual(one.stages.dev, {attempts:2, costUsd:null, retries:1, retryCostUsd:null, sharedAttempts:2, missingAttempts:0})
  assert.deepEqual(one.stages.context, {attempts:1, costUsd:.5, retries:0, retryCostUsd:0, sharedAttempts:0, missingAttempts:0})
  // Retries whose cost nobody reports are unknown, not free.
  assert.equal(one.retryCostUsd, null)
  assert.equal(one.stages.push.retryCostUsd, null)
  assert.equal(one.missing, one.runs.filter(run => run.costUsd === null && !run.costShared).length)
  assert.equal(one.tokens.total, one.tokens.input + one.tokens.cacheRead + one.tokens.cacheWrite + one.tokens.output)
  assert.equal(one.lastAt, '2026-12-20T16:20:00.000Z')

  // No transcript at all: unknown everywhere, never zero.
  for (const name of ['ETP-2', 'ETP-3', 'ETP-5']) {
    assert.equal(tickets[name].costUsd, null, name)
    assert.equal(tickets[name].tokens, null, name)
    assert.equal(tickets[name].unattributedCostUsd, null, name)
    assert.ok(tickets[name].runs.every(run => run.costUsd === null), name)
  }
  assert.equal(report.totals.costUsd, 2.5)
  assert.equal(report.totals.delivered, report.tickets.filter(ticket => ticket.delivered).length)
  assert.equal(report.totals.deliveredWithCost, 1)
  assert.equal(report.totals.meanDeliveredUsd, 2.5)
  assert.equal(report.totals.medianDeliveredUsd, 2.5)
  assert.equal(report.tickets[0].ticket, 'ETP-1', 'the most expensive first, unknown last')

  const text = JSON.stringify(report)
  for (const hidden of [...Object.values(sessions), 'a-dev-1', '/Users/', home, crew, 'sha256:', 'sessionId', 'attemptId', 'Missing or invalid'])
    assert.ok(!text.includes(hidden), hidden)
})

/** Insights of three tickets, with a costed retry, a shared session and a ticket with nothing known. */
function insights() {
  const attempt = (ticket, stage, tryIndex, costUsd, at, extra = {}) => ({ticket, stage, agent:stage, tryIndex, outcome:'succeeded',
    costUsd, queuedAt:at, runningAt:at, endedAt:at, runMin:1, ...extra})
  const ticket = (costUsd, attempts, delivered = true) => ({delivered, attempts, returns:0, models:[], costUsd, tokens:{attempts:0}})
  return {
    tickets:{A:ticket(10, 3), B:ticket(4, 3), C:ticket(null, 1, false)},
    attempts:[
      attempt('A', 'dev', 0, 6, '2026-12-20T00:00:00Z'),
      attempt('A', 'dev', 1, 3, '2026-12-20T01:00:00Z'),
      attempt('A', 'review', 0, 1, '2026-12-20T02:00:00Z'),
      attempt('B', 'dev', 0, 1, '2026-12-01T00:00:00Z'),
      attempt('B', 'dev', 1, null, '2026-12-01T01:00:00Z', {costShared:true}),
      attempt('B', 'dev', 2, null, '2026-12-01T02:00:00Z', {costShared:true}),
      attempt('C', 'qa', 0, null, '2026-12-22T00:00:00Z'),
    ],
  }
}

test('retries add up, and a period recomputes the same sums over its tickets', () => {
  const report = costReport(insights())
  assertAgrees(report.tickets, report)
  assert.equal(report.totals.retryCostUsd, 3)
  assert.equal(report.totals.attributedCostUsd, 11)
  assert.equal(report.totals.unattributedCostUsd, 3)
  assert.equal(report.totals.medianDeliveredUsd, 4)
  assert.equal(report.totals.meanDeliveredUsd, 7)
  assert.deepEqual(report.stages.qa, {attempts:1, costUsd:null, retries:0, retryCostUsd:0, sharedAttempts:0, missingAttempts:1})

  const now = Date.parse('2026-12-23T00:00:00Z')
  const week = costTicketsSince(report.tickets, 7, now)
  assert.deepEqual(week.map(ticket => ticket.ticket), ['A', 'C'])
  const summary = summarizeCosts(week)
  assertAgrees(week, summary)
  assert.equal(summary.totals.costUsd, 10)
  assert.equal(summary.totals.unattributedCostUsd, 0)
  assert.equal(costTicketsSince(report.tickets, 30, now).length, 3)
  assert.equal(costTicketsSince(report.tickets, 0, now).length, 3)
  assert.deepEqual(sortCostTickets(report.tickets, 'cost').map(ticket => ticket.ticket), ['A', 'B', 'C'])
  assert.deepEqual(sortCostTickets(report.tickets, 'recent').map(ticket => ticket.ticket), ['C', 'A', 'B'])
  assert.deepEqual(summarizeCosts([]).totals.costUsd, null)
})

async function snapshot(dir) {
  const files = {}
  for (const entry of await readdir(dir, {recursive:true})) {
    const info = await stat(join(dir, entry))
    if (info.isFile()) files[entry] = [info.size, info.mtimeMs]
  }
  return files
}
/** fetch does not let a test choose the Host header. */
const statusWithHost = (port, path, host) => new Promise((done, fail) =>
  request({host:'127.0.0.1', port, path, headers:{host}}, res => { res.resume(); done(res.statusCode) }).on('error', fail).end())

async function serve(t, workspace, home) {
  const previous = Object.fromEntries(['HOME', 'CREW_UI_PORT', 'CREW_SCHEDULER'].map(key => [key, process.env[key]]))
  Object.assign(process.env, {HOME:home, CREW_UI_PORT:'0', CREW_SCHEDULER:'0'})
  const server = await startGlobalUi(workspace)
  t.after(() => {
    server.closeAllConnections()
    server.close()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const {port} = server.address()
  const path = '/projects/' + createHash('sha256').update(workspace).digest('hex').slice(0, 16) + '/'
  return {port, path, link:'http://127.0.0.1:' + port + path}
}

test('GET /costs answers the report, keeps the read guards and writes nothing', async t => {
  const {project, crew, home} = await fixtureProject(t)
  const {port, path, link} = await serve(t, project, home)
  const before = await snapshot(crew)
  const [response, twin] = await Promise.all([fetch(link + 'costs'), fetch(link + 'costs')])
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const report = await response.json()
  assert.deepEqual(await twin.json(), report)
  assert.deepEqual(report, costReport(computeInsights(crew, {home})))
  assert.deepEqual(await snapshot(crew), before)

  assert.equal((await fetch(link + 'costs', {headers:{origin:'https://example.invalid'}})).status, 403)
  // fetch drops Sec- headers a script sets, so this one goes over http too.
  assert.equal(await new Promise((done, fail) => request({host:'127.0.0.1', port, path:path + 'costs',
    headers:{'sec-fetch-site':'cross-site'}}, res => { res.resume(); done(res.statusCode) }).on('error', fail).end()), 403)
  assert.equal(await statusWithHost(port, path + 'costs', 'example.invalid'), 403)
  assert.equal((await fetch(link + 'costs', {method:'POST'})).status, 403)
  assert.equal((await fetch(link + 'costs?x=1')).status, 404)
})

test('a project without flows has an empty report, and a failure names no path', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'crew-costs-empty-')))
  t.after(() => rm(root, {recursive:true, force:true}))
  await mkdir(join(root, '.crew'))
  const {link} = await serve(t, root, join(root, 'home'))
  const empty = await fetch(link + 'costs')
  assert.equal(empty.status, 200)
  const report = await empty.json()
  assert.deepEqual([report.tickets, report.stages, report.totals.costUsd, report.totals.tickets], [[], {}, null, 0])

  // A file where a folder is expected: the read fails with the path in its message.
  await writeFile(join(root, '.crew', 'flows-archive'), 'not a folder')
  const failed = await fetch(link + 'costs')
  assert.equal(failed.status, 503)
  const text = await failed.text()
  assert.deepEqual(JSON.parse(text), {error:'No se pudo calcular el costo de las tareas.'})
  assert.ok(!text.includes(root) && !text.includes('flows'))
})

test('the reader computes off the event loop, once at a time, and again only after a change', async t => {
  const {crew, home} = await fixtureProject(t)
  const read = createCostsReader({state:crew, home})
  let ticks = 0
  const timer = setInterval(() => ticks++, 1)
  t.after(() => clearInterval(timer))
  const first = read()
  assert.equal(read(), first, 'concurrent reads share one computation')
  const body = await first
  assert.ok(ticks > 0, 'timers ran while it computed')
  assert.notEqual(read(), first)
  assert.equal(await read(), body)
  await appendFile(join(home, '.claude', 'projects', '-synthetic-project', sessions.ctx + '.jsonl'),
    JSON.stringify({type:'cost-state', totalCostUSD:.75, hasUnknownModelCost:false}) + '\n')
  assert.equal(JSON.parse(await read()).totals.costUsd, 2.75)
})

test('a computation that does not end is stopped, and the next read starts over', async t => {
  const {crew, home} = await fixtureProject(t)
  const busy = new URL('data:text/javascript,for(;;){}')
  const read = createCostsReader({state:crew, home, timeoutMs:200, worker:busy})
  const first = read()
  await assert.rejects(first, /could not be computed/)
  const second = read()
  assert.notEqual(second, first)
  await assert.rejects(second, /could not be computed/)
})

const between = (from, to) => {
  const start = template.indexOf(from), end = template.indexOf(to, start)
  assert.ok(start >= 0 && end > start, from)
  return template.slice(start, end)
}
// The script of the view as the page serves it, with the sums it takes from costs-summary.mjs.
const script = (await readFile(new URL('./costs-summary.mjs', import.meta.url), 'utf8')).replace(/^export /gm, '') +
  between('function costsView()', '// conversation-history:start') + between('function kpi(', 'function formatBytes') +
  between('// costs:start', '// costs:end')

function node(tag, text = '') {
  return {tag, textContent:text, children:[], dataset:{}, style:{}, className:'', hidden:false, open:false, scrollTop:0, value:'',
    append(...items) { this.children.push(...items) },
    replaceChildren(...items) { this.children = items },
    setAttribute() {},
  }
}
const textOf = item => typeof item === 'string' ? item : [item.textContent, ...item.children.map(textOf)].filter(Boolean).join(' ')
const all = (item, test) => [...test(item) ? [item] : [], ...item.children.flatMap(child => all(child, test))]

function page() {
  const nodes = new Map()
  const $ = selector => {
    if (!nodes.has(selector)) nodes.set(selector, node(selector))
    return nodes.get(selector)
  }
  $('#costs-period').value = '0'
  $('#costs-order').value = 'cost'
  const calls = []
  const ctx = {document:{querySelector:$}, location:{hash:'#view=costs'}, URLSearchParams,
    flowStageName:stage => stage === 'dev' ? 'Desarrollo' : stage, clock:{format:() => '10:00'},
    element:(tag, text, css) => Object.assign(node(tag, text), css ? {className:css} : {}),
    fetch:path => new Promise(resolve => calls.push({path, answer:value => resolve({ok:!!value, json:async () => value})}))}
  runInNewContext(script + '\nthis.api = {renderCosts, closeCosts, costsState, formatUsd}', ctx)
  const settle = () => new Promise(resolve => setImmediate(resolve))
  return {ctx, $, calls, api:ctx.api, settle, text:selector => textOf($(selector)),
    tickets:() => $('#costs-tickets').children,
    async answer(value) { calls.at(-1).answer(value); await settle() }}
}

test('the view reads once when it opens and on Actualizar, and drops an answer that arrives too late', async () => {
  const view = page()
  view.api.renderCosts()
  view.api.renderCosts()
  assert.deepEqual(view.calls.map(call => call.path), ['costs'])
  assert.equal(view.$('#costs-status').textContent, 'Calculando costos…')
  assert.equal(view.$('#costs-refresh').disabled, true)

  // Left before the answer: it is ignored, and coming back reads again.
  view.api.closeCosts()
  view.api.renderCosts()
  assert.equal(view.calls.length, 2)
  view.calls[0].answer(costReport(insights()))
  await view.settle()
  assert.equal(view.api.costsState.report, null)

  await view.answer(costReport(insights()))
  assert.equal(view.$('#costs-content').hidden, false)
  assert.equal(view.$('#costs-status').textContent, 'Actualizado · 10:00')
  view.api.renderCosts()
  assert.equal(view.calls.length, 2, 'the periodic renders of the page read nothing')
  view.$('#costs-refresh').onclick()
  assert.equal(view.calls.length, 3)
  assert.equal(view.$('#costs-status').textContent, 'Actualizando…')

  // A failed refresh keeps what is on screen and offers a retry.
  await view.answer(null)
  assert.equal(view.$('#costs-refresh').textContent, 'Reintentar')
  assert.match(view.$('#costs-status').textContent, /No se pudo actualizar/)
  assert.equal(view.tickets().length, 3)
})

test('the view shows what is unknown as such, keeps open tickets and recomputes for a period', async t => {
  t.mock.timers.enable({apis:['Date'], now:Date.parse('2026-12-23T00:00:00Z')})
  const view = page()
  view.ctx.Date = Date
  view.api.renderCosts()
  await view.answer(costReport(insights()))

  assert.match(view.text('#costs-kpis'), /Costo total US\$ 14,00 1 intento sin dato/)
  assert.match(view.text('#costs-kpis'), /Gasto en reintentos US\$ 3,00 27 % del costo atribuido/)
  assert.match(view.text('#costs-kpis'), /Tickets con costo 2 de 3/)
  assert.match(view.text('#costs-stages'), /Sesiones compartidas US\$ 3,00/)
  assert.match(view.text('#costs-stages'), /Desarrollo US\$ 10,00/)

  const [a, b, c] = view.tickets()
  assert.deepEqual([a, b, c].map(row => row.dataset.ticket), ['A', 'B', 'C'])
  assert.match(textOf(b), /compartido/)
  assert.match(textOf(c.children[0]), /sin dato/)
  assert.doesNotMatch(textOf(c), /US\$/)
  assert.equal(all(a, item => item.tag === 'a')[0].href, '#ticket=A')

  b.open = true
  b.ontoggle()
  view.$('#costs').scrollTop = 120
  view.$('#costs-order').value = 'recent'
  view.$('#costs-order').onchange()
  assert.deepEqual(view.tickets().map(row => [row.dataset.ticket, row.open]), [['C', false], ['A', false], ['B', true]])
  assert.equal(view.$('#costs').scrollTop, 120)

  view.$('#costs-period').value = '7'
  view.$('#costs-period').onchange()
  assert.deepEqual(view.tickets().map(row => row.dataset.ticket), ['C', 'A'])
  assert.match(view.text('#costs-kpis'), /Costo total US\$ 10,00/)
  assert.doesNotMatch(view.text('#costs-stages'), /Sesiones compartidas/)

  assert.equal(view.api.formatUsd(.004), '< US$ 0,01')
  assert.equal(view.api.formatUsd(null), 'sin dato')

  view.api.closeCosts()
  view.api.renderCosts()
  await view.answer(costReport({tickets:{}, attempts:[]}))
  assert.equal(view.$('#costs-content').hidden, true)
  assert.match(view.$('#costs-empty').textContent, /Todavía no hay tareas con flujo/)
})

test('the view is wired wherever the views are listed', () => {
  assert.match(html, /id="optimization-nav" href="#view=token-saver">.*<\/a>\n<a class="navitem" id="costs-nav" href="#view=costs">.*Costos<\/a>/)
  assert.match(html, /<section id="costs" [^>]*hidden>/)
  assert.ok(html.includes('Costo informado por Claude Code; no es la factura de una suscripción. No incluye el chat del operador ni sesiones fuera de los flujos.'))
  // Every place that asks about the other views asks about this one.
  const lists = html.split('\n').filter(line => /[!|] ?!?optimizationView\(\)/.test(line))
  assert.ok(lists.length >= 4)
  for (const line of lists) assert.match(line, /costsView\(\)/, line.trim())
  for (const line of html.split('\n').filter(line => /showProgress (\|\||&&)/.test(line))) assert.match(line, /showCosts/, line.trim())
  for (const line of html.split('\n').filter(line => line.includes('#optimization,'))) assert.match(line, /#costs\b/, line.trim())
  assert.ok(!view.includes('innerHTML'))
})
