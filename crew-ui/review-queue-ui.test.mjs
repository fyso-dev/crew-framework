import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'
import {runInNewContext} from 'node:vm'

const html = await readFile(new URL('./index.html', import.meta.url), 'utf8')
const section = (start, end) => html.slice(html.indexOf(start), html.indexOf(end))
const source = [
  section('function renderTaskPullRequests', 'const ticketFeedback'),
  section('function labelQueueArchive', 'function renderReviewQueue'),
  section('let queueSignature;', 'const hiddenSession'),
  section('function renderReply(', 'function executionTitle('),
].join('\n')

class FakeNode {
  children = []
  dataset = {}
  style = {}
  hidden = false
  constructor(tag, text = '') { this.tag = tag; this.text = text }
  get textContent() { return this.text + this.children.map(child => child.textContent).join('') }
  append(...items) { this.children.push(...items.map(item => item instanceof FakeNode ? item : new FakeNode('#text', String(item)))) }
  replaceChildren(...items) { this.children = []; this.text = ''; this.append(...items) }
  insertBefore(node, reference) { this.children.splice(reference ? this.children.indexOf(reference) : this.children.length, 0, node) }
  setAttribute(name, value) { this[name] = value }
  all() { return [this, ...this.children.flatMap(child => child.all())] }
  querySelector(tag) { return this.all().find(node => node.tag === tag) }
}

const ticket = 'ETP-123'
function fixture() {
  const nodes = new Map()
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, new FakeNode('div'))
    return nodes.get(id)
  }
  const ctx = {
    document:{querySelector:selector => node(selector.slice(1))}, URLSearchParams,
    element:(tag, text, className) => Object.assign(new FakeNode(tag, text), className && {className}), taskKey:key => key,
    all:[], reviewQueue:[], selected:ticket, queueControl:{paused:false}, queueFeedback:'', taskFeedback:{},
    roleLabel:name => name, sharedTask:() => true, formatTime:() => '10:00', executionState:() => [],
    activityStamp:() => '', statusLabel:() => new FakeNode('span'), placements:{}, mascot:() => new FakeNode('svg'),
  }
  for (const name of ['projectStatus', 'board', 'humanAction', 'flows', 'improvement', 'progress', 'optimization', 'costs', 'catalog']) {
    ctx[name + 'View'] = () => false
  }
  runInNewContext(source, ctx)
  return {ctx, node, render(row) {
    ctx.reviewQueue = [row]
    ctx.renderReviewQueue()
    ctx.renderTaskPullRequests(ctx.humanActionView() ? '' : ctx.selected)
  }}
}

test('a task without a conversation shows its verdict, short summary and full plain-text conclusion', () => {
  const {ctx, node, render} = fixture()
  const note = 'Hace falta actualizar la base.\n\n<em>Responsable</em>: el autor del PR.'
  // An Etendo ticket: it is archived from the queue only, so there is no session button beside it.
  node('archive-session').hidden = true
  const row = {ticket, status:'done', verdict:'changes-requested', note}
  render(row)
  const result = node('task-review-result')
  assert.equal(result.hidden, false)
  assert.match(result.querySelector('strong').textContent, /Cambios solicitados/)
  assert.equal(result.querySelector('p').textContent, 'Hace falta actualizar la base.')
  const detail = result.querySelector('details')
  assert.equal(detail.open, false)
  assert.equal(detail.querySelector('p').textContent, note)
  assert.equal(detail.querySelector('em'), undefined)
  // Archiving is in the ticket menu; continuing and stopping stay in the header.
  assert.equal(node('task-queue-archive').querySelector('button').textContent, 'Archivar')
  assert.equal(node('task-queue-controls').querySelector('button'), undefined)
  assert.equal(node('review-queue').querySelector('button').textContent, 'Detener cola')
  assert.equal(node('review-queue').querySelector('button').className, 'pill danger')

  detail.open = true
  render({...row, note:note + '\nVerificar CI después.'})
  assert.equal(result.querySelector('details').open, true)
  render({ticket, status:'waiting', verdict:'unreviewed'})
  assert.match(node('review-queue').textContent, /Requiere intervención/)
  assert.match(result.textContent, /Requiere intervención/)
  assert.match(node('task-queue-controls').textContent, /Continuar/)

  ctx.humanActionView = () => true
  render(row)
  assert.equal(result.hidden, true)
  assert.equal(node('task-queue-controls').hidden, true)
  assert.equal(node('task-queue-archive').hidden, true)
})

test('queue links work without a conversation and accept only canonical GitHub PR and issue URLs', () => {
  const page = fixture()
  const pr = 'https://github.com/example/demo/pull/12'
  const issue = 'https://github.com/example/demo/issues/12'
  const row = {ticket, status:'done', verdict:'approved', pullRequests:[pr, pr, issue, 'javascript:alert(1)',
    'https://github.com.evil.test/example/demo/pull/1', 'https://github.com/example/../pull/1'],
  githubIssues:[issue, pr, 'https://github.com/example/demo/issues/1?next=evil', 'https://github.com/example/demo/issues/2\n']}
  page.render(row)
  const panel = page.node('task-pull-requests')
  const links = () => panel.all().filter(node => node.tag === 'a')
  assert.equal(panel.hidden, false)
  assert.deepEqual(links().map(link => link.href), [pr, issue])
  assert.ok(links().every(link => link.target === '_blank' && link.rel === 'noopener noreferrer'))
  page.ctx.all = [{session:ticket, type:'message', text:'PR ' + pr}]
  page.render(row)
  assert.deepEqual(links().map(link => link.href), [pr, issue])
  page.ctx.selected = 'ETP-456'
  page.render(row)
  assert.equal(panel.hidden, true)
})

test('a bound thread has an explicit link to open the exact execution in a new tab', () => {
  const {ctx} = fixture()
  const sessionId = '12345678-abcd-4321-abcd-123456789000'
  const row = ctx.renderReply({type:'thread', agent:'supervisor', run:2, session:ticket, sessionId})
  const links = row.all().filter(node => node.tag === 'a')
  const newTab = links.find(link => link.target === '_blank')
  assert.equal(newTab?.href, '#ticket=ETP-123&session=' + sessionId)
  assert.equal(newTab.rel, 'noopener noreferrer')
  assert.ok(links.some(link => link.target !== '_blank' && link.href === newTab.href))
})

test('the review queue sits in its own block after both ticket lists', () => {
  const sidebar = html.slice(html.indexOf('<aside id="project-nav"'), html.indexOf('<div id="nav-resizer"'))
  const at = id => { const found = sidebar.indexOf('id="' + id + '"'); assert.ok(found >= 0, id); return found }
  const order = ['primary-nav','attention','attention-list','attention-all','sessions-heading','task-filter','sessions',
    'archive-uuid-sessions','archived-sessions','review-queue']
  assert.deepEqual(order.map(at), order.map(at).sort((a,b) => a - b))
  assert.match(html, /#review-queue \{[^}]*border:1px solid var\(--fy-line\)/)
})

test('queue actions ask for a new read without starting another polling loop', async () => {
  const {ctx, node, render} = fixture()
  const timers = [], reads = [], posts = []
  Object.assign(ctx, {etag:'"1"', load:async () => reads.push(ctx.etag), setTimeout:handler => timers.push(handler),
    fetch:async path => { posts.push(path); ctx.etag = '"1"'; return {ok:true, json:async () => ({})} },
    connection:{dataset:{}, setAttribute() {}}, refreshQuestions:async () => {}})
  runInNewContext(section('async function reload()', 'async function setArchived') +
    section('async function refresh()', '// drawer:start'), ctx)
  const click = async place => { await node(place).querySelector('button').onclick() }
  render({ticket, status:'paused', verdict:null})
  await click('task-queue-controls')
  await click('task-queue-archive')
  render({ticket, status:'running', verdict:null})
  await click('task-queue-controls')
  assert.deepEqual(posts.map(path => path.split('/')[1]), ['continue-task', 'archive-task', 'pause-task'])
  assert.deepEqual(reads, ['', '', ''], 'each action reads again, past the cached answer')
  assert.equal(timers.length, 0)
  assert.doesNotMatch(node('task-queue-controls').textContent, /No se pudo/)

  // The action was done: a read that fails is left to the running loop, not reported as a failed action.
  ctx.load = async () => { throw Error('offline') }
  render({ticket, status:'paused', verdict:null})
  await click('task-queue-controls')
  await click('task-queue-archive')
  assert.doesNotMatch(node('task-queue-controls').textContent, /No se pudo/)
})

test('only the page start and the loop itself schedule the next read', () => {
  assert.deepEqual(html.match(/^.*\brefresh\(\).*$/gm), ['async function refresh() {', 'refresh();'])
})
