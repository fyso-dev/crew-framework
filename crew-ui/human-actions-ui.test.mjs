import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {test} from 'node:test'
import {runInNewContext} from 'node:vm'

const html = await readFile(new URL('./index.html', import.meta.url), 'utf8')
const source = html.slice(html.indexOf('// human-actions:start'), html.indexOf('// human-actions:end'))

// A small DOM that keeps text and structure, so a test can see exactly what a user would read and which controls exist.
class FakeNode {
  constructor(tag, text = '') { this.tag = tag; this.own = text; this.children = []; this.hidden = false; this.attributes = {}; this.dataset = {}; this.value = '' }
  get textContent() { return this.own + this.children.map(child => child.textContent).join('') }
  set textContent(value) { this.own = String(value); this.children = [] }
  append(...items) { this.children.push(...items.map(item => item instanceof FakeNode ? item : new FakeNode('#text', String(item)))) }
  replaceChildren(...items) { this.own = ''; this.children = []; this.append(...items) }
  setAttribute(name, value) { this.attributes[name] = value }
  focus() { this.focused = true }
  closest() { return null }
  select() { this.selectedText = this.value }
  showModal() { this.open = true }
  close() { this.open = false; this.onclose?.() }
  all() { return [this, ...this.children.flatMap(child => child.all())] }
}

function fixture(responses = []) {
  const nodes = new Map(), calls = [], timers = []
  const document = {querySelector:selector => {
    const id = selector.slice(1)
    if (!nodes.has(id)) nodes.set(id, new FakeNode(id))
    return nodes.get(id)
  },getElementById:id => [...nodes.values()].flatMap(node => node.all()).find(node => node.id === id)}
  const ctx = {document, Node:FakeNode, JSON, Date, Error, Promise, URLSearchParams, navigator:{}, location:{hash:'#view=actions'},
    taskKey:value => value, taskInspection:null, roleLabel:value => value, showFlowRun() {},
    element:(tag, text, css) => Object.assign(new FakeNode(tag, text ?? ''), css ? {className:css} : {}),
    flowDate:value => 'fecha:' + value, setTimeout:(callback, ms) => timers.push({callback, ms}),
    fetch:async (path, options) => {
      calls.push({path, options})
      const next = responses.shift() ?? [503, {}]
      if (next === 'offline') throw new TypeError('Failed to fetch')
      const [status, body] = next
      return {ok:status >= 200 && status < 300, status, json:async () => body}
    }}
  runInNewContext(source + `
    globalThis.api = {
      summary(value) { humanActions = value },
      list(value) { humanActionList = value },
      show: showHumanActions, load: loadHumanActions, nav: renderHumanActionsNav, request: requestHumanTerminal,
      view: humanActionView, busy: () => humanActionBusy, loaded(revision) { humanActionAttempt = revision },
    };`, ctx)
  const node = id => document.querySelector('#' + id)
  const buttons = () => node('actions-pending').all().filter(item => item.tag === 'button' && item.own.startsWith('Abrir terminal'))
  const copyButtons = () => node('actions-pending').all().filter(item => item.className?.includes('action-copy') && item.tag === 'button')
  return {ctx, node, calls, timers, buttons, copyButtons, api:ctx.api}
}

const plain = value => JSON.parse(JSON.stringify(value))
const future = '2999-01-01T00:00:00Z', past = '2000-01-01T00:00:00Z'
const uuid = number => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`
const action = (number, extra = {}) => ({id:uuid(number), status:'proposed', task:'demo', title:'Check', why:'Because', kind:'command',
  createdAt:'2026-12-01T10:00:00Z', createdBy:{session:'dev-session', role:'developer'}, payload:{argv:['echo', 'ok'], cwd:'.'},
  preconditions:[], expectedProof:'Exit code 0', expiresAt:future, result:null, ...extra})
const show = (page, actions, revision = 'r1', cliPrefix, options = {}) => {
  page.api.summary({pending:actions.length, total:actions.length, revision})
  page.api.list({revision, actions, cliPrefix,decisionAvailable:true,...options})
  page.api.loaded(revision)
  page.api.show()
}

test('pending actions are grouped by task with the exact command, who, why, preconditions, expiry and proof', () => {
  const page = fixture()
  show(page, [
    action(1, {task:'alpha', title:'Run the check', why:'Verify the build.', expectedProof:'Exit code 0 and output ok',
      preconditions:[{kind:'git-head', cwd:'.', sha:'a'.repeat(40)}, {kind:'command', argv:['git', 'rev-parse', 'HEAD'], cwd:'.', expectedStdout:'abc'}]}),
    action(2, {task:'beta', title:'Another'}), action(3, {task:'alpha', title:'Second in alpha', kind:'manual', payload:{instructions:'Press the button.'}}),
  ])
  const groups = page.node('actions-pending').children
  assert.deepEqual(groups.map(group => group.children[0].textContent), ['Tarea alpha', 'Tarea beta'])
  assert.equal(groups[0].children.length, 3)
  const text = groups[0].children[1].textContent
  for (const expected of ['Run the check', 'Pendiente', 'developer', 'dev-session', 'fecha:2026-12-01T10:00:00Z', 'vence fecha:' + future,
    'Verify the build.', '["echo", "ok"]', 'Directorio (cwd)', '"."', 'Comando (argv)', 'Commit actual del repositorio (git-head)', 'a'.repeat(40),
    '["git", "rev-parse", "HEAD"]', 'Salida esperada (expectedStdout)', 'Exit code 0 and output ok'])
    assert.ok(text.includes(expected), expected)
  assert.equal(page.node('actions-summary').textContent, '3 pendientes · 0 en el historial')
  assert.equal(page.node('actions-history').hidden, true)
  assert.deepEqual(page.buttons().map(button => button.own), ['Abrir terminal para ejecutar', 'Abrir terminal para rechazar',
    'Abrir terminal para registrar como hecha', 'Abrir terminal para rechazar', 'Abrir terminal para ejecutar', 'Abrir terminal para rechazar'])
})

test('human labels are plain text, stored values keep their exact quotes, argv is one inline array and the ID is copyable', () => {
  const page = fixture()
  show(page, [action(1), action(2, {kind:'manual', payload:{instructions:'Do it'}})])
  const cards = page.node('actions-pending').all().filter(item => item.className === 'action-card')
  const text = cards[0].textContent
  for (const label of ['Comando', 'Ninguna', 'Pendiente', 'Por qué', 'Orden exacta', 'Condiciones previas', 'Prueba esperada'])
    assert.ok(text.includes(label), label)
  for (const label of ['Comando"', '"Comando', '"Ninguna"', '"Pendiente"', '"Por qué"', '"Tipo"', '"Orden exacta"'])
    assert.equal(text.includes(label), false, label)
  assert.ok(text.includes('Comando (argv)') && text.includes('["echo", "ok"]') && text.includes('"."'))
  assert.deepEqual(cards[0].all().map(item => item.tag).filter(tag => ['ol', 'ul', 'li'].includes(tag)), [])
  assert.equal(cards[0].all().filter(item => item.className === 'action-id').map(item => item.textContent).join(), uuid(1))
  assert.equal(cards[1].all().filter(item => item.className === 'action-id').map(item => item.textContent).join(), uuid(2))
  assert.ok(cards[1].textContent.includes('Instrucciones') && cards[1].textContent.includes('"Do it"'))
})

test('a crew-session or crew-flow shows its destination, the pinned adapter and directory, and warns when the task differs', () => {
  const page = fixture()
  const target = {adapter:'etendo', cwd:'/work/project/worktrees/ETP-1'}
  const session = {session:'ETP-2', agent:'developer', model:'sonnet', prompt:'Do it'}
  show(page, [
    action(1, {task:'ETP-1', kind:'crew-session', payload:session, sessionTarget:target}),
    action(2, {task:'ETP-2', kind:'crew-session', payload:session, sessionTarget:target}),
    action(3, {task:'ETP-1', kind:'crew-flow', payload:{flow:'delivery', task:'ETP-9', prompt:'Go'}}),
    action(4, {task:'ETP-5', kind:'crew-flow', payload:{flow:'delivery', task:'ETP-5', prompt:'Go'}}),
    action(5, {task:'ETP-1', kind:'crew-session', payload:session}),
    action(6), action(7, {kind:'manual', payload:{instructions:'Do it'}}),
  ])
  const cards = page.node('actions-pending').all().filter(item => item.className === 'action-card')
  const byId = id => cards.find(card => card.textContent.includes(id))
  const warning = card => card.all().filter(item => item.className === 'action-warning').map(item => item.textContent)
  const mismatch = byId(uuid(1)), same = byId(uuid(2))
  for (const expected of ['Sesión de destino', '"ETP-2"', 'Adaptador', '"etendo"', 'Directorio canónico', '"/work/project/worktrees/ETP-1"'])
    assert.ok(mismatch.textContent.includes(expected), expected)
  assert.deepEqual(warning(mismatch), ['Atención: la propuesta es de la tarea "ETP-1" pero la sesión de destino es "ETP-2". Verifica el destino antes de confirmar.'])
  assert.deepEqual(warning(same), [])
  assert.ok(same.textContent.includes('Sesión de destino') && same.textContent.includes('"etendo"'))
  assert.ok(mismatch.textContent.includes('"prompt"') === false && mismatch.textContent.includes('Pedido (prompt)'))
  const flow = byId(uuid(3))
  assert.ok(flow.textContent.includes('Tarea de destino') && flow.textContent.includes('"ETP-9"'))
  assert.equal(flow.textContent.includes('Adaptador'), false)
  assert.match(warning(flow)[0], /la propuesta es de la tarea "ETP-1" pero el flujo actúa sobre la tarea "ETP-9"/)
  assert.deepEqual(warning(byId(uuid(4))), [])
  // A record stored before targets were pinned says so instead of guessing.
  assert.ok(byId(uuid(5)).textContent.includes('No quedaron registrados en esta propuesta'))
  for (const plainCard of [byId(uuid(6)), byId(uuid(7))]) {
    assert.deepEqual(warning(plainCard), [])
    assert.equal(plainCard.textContent.includes('Destino'), false)
    assert.equal(plainCard.textContent.includes('Adaptador'), false)
  }
})

test('the pinned target is taken from the record only and is shown escaped', () => {
  const page = fixture()
  // The agent's payload carries a look-alike target and hostile text; only the stored top-level target may be shown as pinned.
  const payload = {session:'<b>new</b>\u202e', prompt:'x', sessionTarget:{adapter:'fake', cwd:'/fake'}, cwd:'/payload/cwd'}
  show(page, [action(1, {task:'ETP-1', kind:'crew-session', payload, sessionTarget:{adapter:'gen\u202eeric', cwd:'/work/\u001bproject'}})])
  const card = page.node('actions-pending').all().find(item => item.className === 'action-card')
  const destination = card.all().find(item => item.tag === 'dl' && item.textContent.startsWith('Sesión de destino'))
  assert.ok(destination.textContent.includes('"gen\\u202eeric"') && destination.textContent.includes('"/work/\\u001bproject"'))
  assert.ok(destination.textContent.includes('"<b>new</b>\\u202e"'))
  assert.equal(destination.textContent.includes('fake') || destination.textContent.includes('/payload/cwd'), false)
  assert.equal(card.all().some(item => ['b', 'img', 'script'].includes(item.tag)), false)
  assert.equal(/[\u0000-\u0008\u000b-\u001f\u202a-\u202e]/.test(card.textContent), false)
})

test('stored field names cannot reach object prototype properties', () => {
  const page = fixture()
  const payload = JSON.parse('{"__proto__":"p","constructor":"c","toString":"t","argv":["x"]}')
  show(page, [action(1, {kind:'constructor', status:'proposed', payload, preconditions:[JSON.parse('{"kind":"constructor"}')]})])
  const text = page.node('actions-pending').textContent
  for (const expected of ['__proto__', '"p"', 'constructor', '"c"', 'toString', '"t"', 'Comando (argv)'])
    assert.ok(text.includes(expected), expected)
  assert.equal(text.includes('function'), false)
})

test('every list of non-task views in the page, including the operator thread destination, knows the Acciones view', () => {
  const lists = html.split('\n').filter(line => /!flowsView\(\) && !improvementView\(\)|boardView\(\) \|\| (?:humanActionView\(\) \|\| )?flowsView\(\)/.test(line))
  assert.ok(lists.length >= 4, 'expected the view lists of renderReviewQueue, the ticket panel, the session list and the operator destination')
  for (const line of lists) assert.ok(line.includes('humanActionView()'), line.trim().slice(0, 120))
  assert.match(html, /<a class="navitem" id="actions-nav" href="#view=actions" hidden>/)
  assert.match(html, /<section id="actions" aria-label="Acciones propuestas" hidden>/)
  assert.match(html, /<dialog id="action-decision" aria-labelledby="action-decision-title"/)
  assert.doesNotMatch(html, /id="action-pair(?:-|\")/)
  assert.equal([...html.matchAll(/id="actions-nav"|id="actions"/g)].length, 2)
})

test('the stylesheet gives phones one wide column and no empty gaps', () => {
  const css = html.slice(html.indexOf('<style'), html.indexOf('</style>'))
  const fields = /\.action-fields \{([^}]*)\}/.exec(css)[1]
  assert.doesNotMatch(fields, /grid-template-columns/)
  assert.match(css, /#actions-feedback:empty, #actions-pending:empty \{ display:none; \}/)
  const phone = /@media\(max-width:850px\) \{(?:[^{}]*\{[^{}]*\})*?\s*#actions \.card \{([^}]*)\}\s*\.action-buttons \.pill \{([^}]*)\}/.exec(css)
  assert.ok(phone, 'phone rules')
  assert.match(phone[1], /padding:12px/)
  assert.match(phone[2], /flex:1 1 100%/)
  assert.match(phone[2], /height:36px/)
})

test('hostile text stays text and invisible or control characters are shown escaped', () => {
  const page = fixture()
  const hostile = '<img src=x onerror=alert(1)>'
  show(page, [action(1, {title:hostile, why:'a\u001b[2Jb\u202ec', task:'<b>t</b>', createdBy:{session:'\u202e<script>', role:'\u0007'},
    payload:{argv:['sh', '-c', 'rm -rf $HOME\u001b[31m\u202e\u200b\u0085'], cwd:'../\u001b', prompt:'line one\nline\u0000two', extra:{deep:['\u202e']}}})])
  const tags = page.node('actions-pending').all().map(item => item.tag)
  assert.ok(tags.every(tag => !['img', 'script', 'b'].includes(tag)), tags.join())
  const text = page.node('actions-pending').textContent
  assert.ok(text.includes(hostile))
  assert.ok(text.includes('<b>t</b>') && text.includes('<script>'))
  assert.ok(text.includes('a\\u001b[2Jb\\u202ec'))
  assert.ok(text.includes('"rm -rf $HOME\\u001b[31m\\u202e\\u200b\\u0085"'))
  assert.ok(text.includes('"../\\u001b"'))
  assert.ok(text.includes('line one\nline\\u0000two'))
  assert.ok(text.includes('\\u0007'))
  assert.equal(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u200b-\u200f\u2066-\u2069]/.test(text), false)
})

test('decided actions go to a history with the real actor, time, exit code, session and escaped output; running ones stay in view', () => {
  const page = fixture()
  show(page, [
    action(1),
    action(2, {status:'done', result:{exitCode:0, actor:{user:'owner', uid:501}, at:'2026-12-02T10:00:00Z', stdoutTail:'ok\n\u001b[2J', sessionId:'session:abc-1', note:'Seen working'}}),
    action(3, {status:'failed', result:{exitCode:2, actor:{user:'owner', uid:501}, at:'2026-12-02T11:00:00Z', stdoutTail:'', reason:'precondition changed'}}),
    action(4, {status:'rejected', result:{exitCode:null, actor:{user:'crew', uid:null}, at:'2026-12-02T12:00:00Z', stdoutTail:'', reason:'not needed'}}),
    action(5, {expiresAt:past}), action(6, {status:'running'}),
  ])
  assert.equal(page.node('actions-summary').textContent, '1 pendiente · 1 en curso · 4 en el historial')
  assert.equal(page.node('actions-history').hidden, false)
  assert.equal(page.node('actions-history-summary').textContent, 'Historial (4)')
  const history = page.node('actions-history-list').children.map(card => card.textContent)
  assert.equal(history.length, 4)
  assert.ok(history[0].includes('Hecha') && history[0].includes('Quién') && history[0].includes('owner · uid 501'))
  assert.ok(history[0].includes('Código de salida') && history[0].includes('fecha:2026-12-02T10:00:00Z'))
  assert.ok(history[0].includes('Sesión iniciada') && history[0].includes('session:abc-1') && history[0].includes('Seen working'))
  assert.ok(history[0].includes('Últimas líneas de salida') && history[0].includes('ok\n\\u001b[2J'))
  assert.match(history[1], /Falló/)
  assert.ok(history[1].includes('precondition changed') && history[1].includes('Código de salida2'))
  assert.match(history[2], /Rechazada/)
  assert.ok(history[2].includes('crew') && history[2].includes('sin código') && !history[2].includes('uid'))
  assert.match(history[3], /Vencida/)
  assert.ok(history[0].includes(uuid(2)) && history[3].includes(uuid(5)))
  const active = page.node('actions-pending').children.find(group => group.children[0].textContent === 'En curso')
  assert.match(active.textContent, /En ejecución/)
  assert.ok(active.textContent.includes(uuid(6)))
  assert.equal(page.buttons().length, 2)
  assert.equal(page.node('actions-history-list').all().some(item => item.tag === 'button'), false)
})

test('a bounded history says how many older records exist and open ones stay out of it', () => {
  const page = fixture()
  page.api.summary({pending:1, total:3, revision:'r1'})
  page.api.list({revision:'r1', omitted:30, actions:[action(1), action(2, {status:'approved'}),
    action(3, {status:'done', result:{exitCode:0, actor:{user:'owner', uid:1}, at:'2026-12-02T10:00:00Z', stdoutTail:''}})]})
  page.api.loaded('r1')
  page.api.show()
  assert.equal(page.node('actions-history-summary').textContent, 'Historial (1)')
  assert.match(page.node('actions-history-list').children[0].textContent, /Se muestran las 1 más recientes; hay 30 anteriores/)
  assert.match(page.node('actions-pending').textContent, /En curso/)
})

test('only a trusted click hands the ID and decision to the terminal, once at a time', async () => {
  const opened = {opened:true}
  const page = fixture([[200, opened], [200, opened]])
  show(page, [action(1), action(2)])
  const [run, reject] = page.buttons()
  await run.onclick({isTrusted:false})
  await reject.onclick({isTrusted:undefined})
  assert.deepEqual(page.calls, [])
  const first = run.onclick({isTrusted:true})
  assert.equal(page.api.busy(), true)
  assert.ok(page.buttons().every(button => button.disabled))
  await page.buttons()[1].onclick({isTrusted:true})
  await first
  assert.equal(page.calls.length, 1)
  const [{path, options}] = page.calls
  assert.equal(path, 'human-actions/terminal')
  assert.equal(options.method, 'POST')
  assert.deepEqual(plain(options.headers), {'Content-Type':'application/json', 'X-Crew-Request':'human-actions'})
  assert.deepEqual(JSON.parse(options.body), {id:uuid(1), decision:'run'})
  assert.match(page.node('actions-feedback').textContent, /Se abrió una terminal local.*esta página no decide nada/)
  assert.equal(page.api.busy(), false)
  // The first action stays off while the server would refuse a second terminal for it; the other one is independent.
  assert.deepEqual(page.buttons().map(button => button.disabled), [true, true, false, false])
  await page.buttons()[1].onclick({isTrusted:true})
  assert.equal(page.calls.length, 1)
  await page.buttons()[3].onclick({isTrusted:true})
  assert.deepEqual(JSON.parse(page.calls[1].options.body), {id:uuid(2), decision:'reject'})
  assert.deepEqual(Object.keys(JSON.parse(page.calls[1].options.body)).sort(), ['decision', 'id'])
  assert.equal(page.timers.length, 2)
  assert.ok(page.timers.every(timer => timer.ms === 15000))
  page.timers[0].callback()
  assert.deepEqual(page.buttons().map(button => button.disabled), [false, false, true, true])
})

test('an action that expired on screen cannot be sent, and a failed handoff points to the copy controls', async () => {
  const page = fixture([[503, {error:'No se pudo abrir una terminal local.', manual:`crew actions run ${uuid(1)}`}],
    [503, {error:'No se pudo abrir una terminal local.', manual:'crew actions run x; rm -rf ~'}], 'offline', [429, {error:'Ya se pidió una terminal para esta acción.'}],
    [200, {unexpected:true}]])
  show(page, [action(1)])
  const [run] = page.buttons()
  await run.onclick({isTrusted:true})
  assert.equal(page.node('actions-feedback').textContent,
    'No se pudo abrir una terminal local. No se ejecutó nada. Usa «Copiar comando» en la tarjeta para continuar desde tu terminal.')
  assert.equal(page.node('actions-feedback').all().some(item => item.tag === 'code'),false)
  // A failed handoff leaves the buttons usable but never retries by itself.
  assert.ok(page.buttons().every(button => !button.disabled))
  await page.buttons()[0].onclick({isTrusted:true})
  assert.doesNotMatch(page.node('actions-feedback').textContent, /rm -rf/)
  await page.buttons()[1].onclick({isTrusted:true})
  assert.match(page.node('actions-feedback').textContent, /^No se pudo pedir la terminal\. No se ejecutó nada\./)
  await page.buttons()[0].onclick({isTrusted:true})
  assert.match(page.node('actions-feedback').textContent, /^Ya se pidió una terminal para esta acción\. No se ejecutó nada\./)
  assert.equal(page.calls.length, 4)
  assert.equal(page.timers.length, 0)
  const stale = fixture()
  show(stale, [action(1, {expiresAt:new Date(Date.now() + 60000).toISOString()})])
  const [button] = stale.buttons()
  const original = Date.now
  Date.now = () => original() + 3600000
  try { await button.onclick({isTrusted:true}) } finally { Date.now = original }
  assert.deepEqual(stale.calls, [])
})

test('copy uses the server CLI path, quotes each word and never sends the proposed command', async () => {
  const actions = [action(1,{kind:'manual',payload:{instructions:'Touch nothing'}}),
    action(2,{payload:{argv:['dangerous','shell'],cwd:'/wrong',cliPrefix:['/untrusted']}})]
  const cliPrefix = ['/opt/team tools/node', '/srv/Crew $stable/crew.mjs', 'actions', '--state-root', "/work/O'Brien `erp`"]
  const page = fixture([[200,{enabled:true,revision:'r1',actions,cliPrefix}]])
  const copied = []
  page.ctx.navigator.clipboard = {writeText:async text => copied.push(text)}
  page.api.summary({pending:2,total:2,revision:'r1'})
  await page.api.load()
  assert.deepEqual(page.copyButtons().map(button => button.own),['Copiar para registrar como hecha','Copiar para rechazar',
    'Copiar para ejecutar','Copiar para rechazar'])
  await page.copyButtons()[0].onclick({isTrusted:false})
  assert.deepEqual(copied,[])
  for (const button of page.copyButtons()) await button.onclick({isTrusted:true})
  const expected = "'/opt/team tools/node' '/srv/Crew $stable/crew.mjs' actions --state-root '/work/O'\\''Brien `erp`'"
  assert.deepEqual(copied,[`${expected} run ${uuid(1)}`,`${expected} reject ${uuid(1)}`,
    `${expected} run ${uuid(2)}`,`${expected} reject ${uuid(2)}`])
  assert.deepEqual(page.calls.map(call => call.path),['human-actions'])
  assert.equal(page.buttons().length,4)
  assert.match(page.node('actions-pending').textContent,/Comando copiado/)
})

test('a browser without clipboard selects the readonly command and falls back to the project CLI', async () => {
  const page = fixture()
  show(page,[action(1)],'r1',['/unsafe\n/node','/work/crew.mjs','actions','--state-root','/work'])
  // The browser may expose no Clipboard API at all over HTTP.
  await page.copyButtons()[1].onclick({isTrusted:true})
  const areas = page.node('actions-pending').all().filter(item => item.tag === 'textarea')
  assert.equal(areas.length,2)
  assert.equal(areas[0].readOnly,true)
  assert.equal(areas[1].focused,true)
  assert.equal(areas[1].selectedText,`crew actions reject ${uuid(1)}`)
  assert.match(page.node('actions-pending').textContent,/Comando seleccionado/)
  assert.deepEqual(page.calls,[])
  page.ctx.navigator.clipboard = {writeText:async () => { throw new Error('Clipboard access denied') }}
  await page.copyButtons()[0].onclick({isTrusted:true})
  assert.equal(areas[0].selectedText,`crew actions run ${uuid(1)}`)
})

test('expired, invalid and replaced actions cannot copy', async () => {
  const page = fixture()
  show(page,[action(1,{expiresAt:new Date(Date.now()+60000).toISOString()}),action(2,{expiresAt:past}),
    action(3,{id:uuid(3)+'\n'}),action(4,{status:'running'}),action(5,{status:'done'})])
  assert.equal(page.copyButtons().length,2)
  const [run,reject] = page.copyButtons()
  const copied = []
  page.ctx.navigator.clipboard = {writeText:async text => copied.push(text)}
  const original = Date.now
  Date.now = () => original() + 120000
  try { await run.onclick({isTrusted:true}) } finally { Date.now = original }
  page.api.summary({pending:0,total:1,revision:'r2'})
  await reject.onclick({isTrusted:true})
  assert.deepEqual(copied,[])
  assert.deepEqual(page.calls,[])
  assert.match(page.node('actions-pending').textContent,/ya no está vigente/)
})

test('the list loads once per revision from the count summary and never carries content on polling', async () => {
  const records = [action(1)]
  const page = fixture([[200, {enabled:true, revision:'r1', actions:records}], [503, {}], [200, {enabled:true, revision:'r2', actions:records}]])
  page.api.summary({pending:1, total:1, revision:'r1'})
  await page.api.load()
  await page.api.load()
  assert.equal(page.calls.length, 1)
  assert.deepEqual(plain(page.calls[0]), {path:'human-actions', options:{cache:'no-store', headers:{'X-Crew-Request':'human-actions'}}})
  assert.equal(page.node('actions-pending').children.length, 1)
  page.api.summary({pending:1, total:1, revision:'r1'})
  page.api.show()
  assert.equal(page.calls.length, 1)
  page.api.summary({pending:0, total:1, revision:'r2'})
  await page.api.load()
  assert.match(page.node('actions-feedback').textContent, /No se pudo leer la cola/)
  assert.equal(page.timers.length, 1)
  page.timers[0].callback()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(page.calls.length, 3)
  assert.equal(page.node('actions-feedback').textContent, '')
  assert.equal(page.node('actions-summary').textContent, '1 pendiente · 0 en el historial')
})

test('an action permalink focuses the requested card only', () => {
  const page = fixture()
  page.ctx.location.hash = '#view=actions&action=' + uuid(2)
  show(page,[action(1),action(2)])
  const card = id => page.ctx.document.getElementById('human-action-' + uuid(id))
  assert.equal(card(1).focused,undefined)
  assert.equal(card(2).focused,true)
  assert.equal(card(2).tabIndex,-1)
})

test('the Acciones link appears only when the queue has records and counts what is pending', () => {
  const page = fixture()
  const link = page.node('actions-nav'), count = page.node('actions-nav-count')
  page.api.nav(false)
  assert.equal(link.hidden, true)
  assert.equal(page.node('actions').hidden, true)
  assert.equal(page.api.view(), false)
  page.api.summary({pending:2, total:5, revision:'r'})
  page.api.nav(true)
  assert.equal(link.hidden, false)
  assert.equal(count.hidden, false)
  assert.equal(count.textContent, '2')
  assert.equal(link.attributes['aria-current'], 'page')
  assert.equal(page.node('actions').hidden, false)
  page.api.summary({pending:0, total:5, revision:'r'})
  page.api.nav(false)
  assert.equal(count.hidden, true)
  assert.equal(link.attributes['aria-current'], 'false')
  page.ctx.location.hash = '#view=board'
  assert.equal(page.api.view(), false)
})

const click = node => node.onclick({isTrusted:true,currentTarget:node})
const control = (page,text) => page.node('actions-pending').all().find(item => item.tag === 'button' && item.own === text)
const reviewed = (record, targets = {action:null,checks:[]}) => ({action:record,targets,token:'reviewed-on-server',expiresAt:future})
const queue = records => ({enabled:true,revision:'r2',actions:records,decisionAvailable:true})

test('reviewing a command displays verified destinations and a separate click confirms the receipt', async () => {
  const record = action(1)
  const active = {...record,status:'approved'}
  const target = {program:'/usr/bin/echo',cwd:'/project',real:'/bin/echo',identity:{inode:'fixture'}}
  const page = fixture([[200,reviewed(record,{action:target,checks:[]})],[202,{action:active}],[200,queue([active])]])
  show(page,[record])
  await click(control(page,'Ejecutar comando'))
  const confirm = page.node('action-decision-confirm')
  assert.equal(page.node('action-decision').open,true)
  assert.deepEqual(page.calls.map(call=>call.path),['human-actions/review'])
  assert.deepEqual(JSON.parse(page.calls[0].options.body),{id:record.id,decision:'run',revision:'r1'})
  assert.match(page.node('action-decision-details').textContent,/\/bin\/echo/)
  assert.equal(page.node('action-decision-details').all().find(item=>item.tag==='summary').textContent,'Detalles técnicos')
  await confirm.onclick({isTrusted:false})
  assert.equal(page.calls.length,1)
  await click(confirm)
  assert.deepEqual(page.calls.map(call=>call.path),['human-actions/review','human-actions/decide','human-actions'])
  assert.deepEqual(JSON.parse(page.calls[1].options.body),{id:record.id,decision:'run',token:'reviewed-on-server'})
  assert.equal(page.node('action-decision').open,false)
  assert.match(page.node('actions-pending').textContent,/Aprobada/)
})

test('a manual action with no conditions records only the observation after a single click', async () => {
  const record = action(1,{kind:'manual',payload:{instructions:'Confirmar la pantalla externa'}})
  const done = {...record,status:'done',result:{at:'2026-12-22T19:00:00Z',note:'Revisado',exitCode:null}}
  const page = fixture([[200,reviewed(record)],[200,{action:done}],[200,queue([done])]])
  show(page,[record])
  const note = page.node('actions-pending').all().find(item=>item.tag==='textarea' && !item.readOnly)
  note.value = 'Revisado'
  await click(control(page,'Registrar como hecha'))
  assert.deepEqual(page.calls.map(call=>call.path),['human-actions/review','human-actions/decide','human-actions'])
  assert.deepEqual(JSON.parse(page.calls[1].options.body),{id:record.id,decision:'run',token:'reviewed-on-server',note:'Revisado'})
  assert.equal(page.node('action-decision').open,undefined)
  assert.match(page.node('actions-history-list').textContent,/Revisado/)
})

test('changed manual instructions withhold a decision, and conditions require an inline confirmation', async () => {
  const record = action(1,{kind:'manual',payload:{instructions:'Original'}})
  const changed = {...record,payload:{instructions:'Otra instrucción'}}
  const changes = fixture([[200,reviewed(changed)],[200,queue([changed])]])
  show(changes,[record])
  await click(control(changes,'Registrar como hecha'))
  assert.deepEqual(changes.calls.map(call=>call.path),['human-actions/review','human-actions'])
  assert.match(changes.node('actions-feedback').textContent,/propuesta cambió/)
  const origin = {...record,createdBy:{...record.createdBy,sessionId:uuid(4)}}
  const linkChanged = fixture([[200,reviewed(origin)],[200,queue([origin])]])
  show(linkChanged,[record])
  await click(control(linkChanged,'Registrar como hecha'))
  assert.deepEqual(linkChanged.calls.map(call=>call.path),['human-actions/review','human-actions'])

  const guarded = {...record,preconditions:[{kind:'git-head',cwd:'.',sha:'a'.repeat(40)}]}
  const page = fixture([[200,reviewed(guarded)],[200,reviewed(guarded)],[409,{error:'Token vencido'}],[200,queue([guarded])]])
  show(page,[guarded])
  await click(control(page,'Registrar como hecha'))
  assert.equal(page.node('action-decision').open,undefined)
  assert.ok(control(page,'Confirmar registro'))
  assert.deepEqual(page.calls.map(call=>call.path),['human-actions/review'])
  await click(control(page,'Cancelar'))
  assert.equal(page.calls.length,1)
  await click(control(page,'Registrar como hecha'))
  await click(control(page,'Confirmar registro'))
  assert.deepEqual(page.calls.map(call=>call.path),['human-actions/review','human-actions/review','human-actions/decide','human-actions'])
  assert.match(page.node('actions-pending').textContent,/revisión cambió o venció/)
})

test('a new review uses the last list revision even if the feed is behind, and a busy action gives feedback', async () => {
  const first = action(1), second = action(2)
  const page = fixture([[200,reviewed(first)]])
  show(page,[first,second],'list-r2')
  page.api.summary({pending:2,total:2,revision:'feed-r1'})
  const firstClick = click(control(page,'Ejecutar comando'))
  await click(control(page,'Rechazar'))
  assert.match(page.node('actions-feedback').textContent,/Hay una acción abierta/)
  await firstClick
  assert.deepEqual(page.calls.map(call=>call.path),['human-actions/review'])
  assert.equal(JSON.parse(page.calls[0].options.body).revision,'list-r2')
})

test('reject sends its optional reason only after explicit confirmation and an unavailable capability never writes', async () => {
  const record = action(1), rejected = {...record,status:'rejected'}
  const page = fixture([[200,reviewed(record)],[200,{action:rejected}],[200,queue([rejected])]])
  show(page,[record])
  await click(control(page,'Rechazar'))
  page.node('action-decision-note').value = 'Falta evidencia'
  await click(page.node('action-decision-confirm'))
  assert.deepEqual(JSON.parse(page.calls[1].options.body),{id:record.id,decision:'reject',token:'reviewed-on-server',note:'Falta evidencia'})
  const unavailable = fixture()
  show(unavailable,[record],'r1',undefined,{decisionAvailable:false})
  await click(control(unavailable,'Ejecutar comando'))
  assert.deepEqual(unavailable.calls,[])
  assert.match(unavailable.node('actions-feedback').textContent,/Recarga la página/)
})

test('a session launch links the verified origin and the returned destination; agent questions remain scoped to their action', async () => {
  const record = action(1,{kind:'crew-session',createdBy:{session:'ORIGIN-1',role:'developer',sessionId:uuid(2)},
    payload:{session:'TARGET-2',agent:'developer',model:'sonnet',prompt:'Revisar'},
    status:'done',result:{sessionId:uuid(3),exitCode:0}})
  const pending = action(2), asked = [], jobs = new Map()
  const page = fixture()
  page.ctx.crewActionOperator = {
    turns:id=>jobs.get(id) ?? [], activity:()=>null,
    async send(id,text) {
      asked.push({id,text})
      const job = {id:uuid(10),actionId:id,text,status:'done',answer:'Respuesta aislada'}
      jobs.set(id,[job])
      return job
    },
  }
  show(page,[pending,record],'r1',undefined,{helpAvailable:true})
  const links = page.node('actions-history-list').all().filter(item=>item.tag==='a')
  assert.ok(links.some(link=>link.href===`#ticket=ORIGIN-1&session=${uuid(2)}`))
  assert.ok(links.some(link=>link.href===`#ticket=TARGET-2&session=${uuid(3)}`))
  assert.match(page.node('actions-history-list').textContent,/Sesión iniciada/)
  await click(control(page,'Preguntar al agente'))
  assert.deepEqual(asked,[])
  const draft = page.node('action-question-draft')
  draft.value = '¿Qué falta?'
  draft.oninput({target:draft})
  await click(page.node('action-question-close'))
  await click(control(page,'Preguntar al agente'))
  assert.equal(draft.value,'¿Qué falta?')
  await click(page.node('action-question-send'))
  assert.deepEqual(asked,[{id:pending.id,text:'¿Qué falta?'}])
  assert.match(page.node('action-question-turns').textContent,/Respuesta aislada/)
  assert.deepEqual(page.calls,[])
  assert.match(html,/writeJob\(\{scope:'thread',actionId,text\}\)/)
  assert.match(html,/ordinaryJobs = \(\) => \[\.\.\.jobs\.values\(\)\]\.filter\(job => !job\.actionId\)/)
})

test('an unlinked legacy operator UUID only offers a known associated task', () => {
  const page = fixture()
  page.ctx.taskInspection = {'DEMO-1':[],'DEMO-2':[]}
  show(page,[
    action(1,{task:'DEMO-1',createdBy:{session:uuid(5),role:'operator'}}),
    action(2,{task:'DEMO-2',createdBy:{session:uuid(6),sessionId:uuid(6),role:'operator'}}),
    action(3,{task:'UNKNOWN',createdBy:{session:uuid(7),role:'operator'}}),
  ])
  const links = page.node('actions-pending').all().filter(item=>item.tag==='a')
  assert.deepEqual(links.map(link=>[link.textContent,link.href]),[
    ['Ver tarea relacionada','#ticket=DEMO-1'],['Ver tarea relacionada','#ticket=DEMO-2'],
  ])
  page.ctx.taskInspection = {'DEMO-2':[]}
  page.api.show()
  assert.deepEqual(page.node('actions-pending').all().filter(item=>item.tag==='a').map(link=>link.href),['#ticket=DEMO-2'])
})
