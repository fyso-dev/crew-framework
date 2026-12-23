import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'

import { claudeEvents } from './claude.mjs'
import { conversationView, isAutopilot } from './conversations.mjs'
import { flowReason, flowStates } from './ticket-status.mjs'
import { crewFiles, crewPaths } from './crew.mjs'
import { parseMarkdown } from './markdown.mjs'
import { bounded, describeInput, redact } from './redact.mjs'
import { codexStatus } from './tools.mjs'
import { codexConversations } from './transcripts.mjs'

const jsonl = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n'
const walk = nodes => nodes.flatMap(node => typeof node === 'string' ? [] : [node, ...walk(node[2])])
// Secrets are assembled at runtime so this file never contains one.
const fake = (...parts) => parts.join('')

test('Markdown never produces unsafe elements or links', () => {
  const nodes = walk(parseMarkdown([
    '<script>alert(1)</script> <img src=x onerror=alert(1)>',
    '[a](javascript:alert(1)) [b](data:text/html,x) ![i](https://example.com/i.png)',
    '| <b>x</b> | y |\n|---|---|\n| <iframe> | [c](https://example.com/ok) |',
    '```html\n<script>alert(2)</script>\n```',
  ].join('\n\n')))
  const allowed = new Set(['p','a','code','pre','strong','em','del','table','thead','tbody','tr','th','td','ul','ol','li','blockquote','hr','h3','h4','h5','h6'])
  for (const [tag, attributes] of nodes) {
    assert.ok(allowed.has(tag), tag)
    assert.deepEqual(Object.keys(attributes).filter(name => !['href','start','lang'].includes(name)), [])
    // The language of a fence is one plain word, never set on an element as it is.
    if (attributes.lang !== undefined) assert.match(attributes.lang, /^[\w+-]+$/)
    if (attributes.href) assert.match(attributes.href, /^https?:\/\//)
  }
  assert.ok(JSON.stringify(parseMarkdown('<script>x</script>')).includes('<script>x</script>'), 'kept as text')
})

test('Markdown parses common blocks and survives hostile input quickly', () => {
  const tags = walk(parseMarkdown('# T\n\n- a\n  - b\n\n1. c\n\n> q\n\n**bold** `code`')).map(node => node[0])
  for (const tag of ['h3','ul','li','ol','blockquote','strong','code']) assert.ok(tags.includes(tag), tag)
  const started = Date.now()
  parseMarkdown('**'.repeat(8000)); parseMarkdown('['.repeat(16000)); parseMarkdown('> '.repeat(8000))
  assert.ok(Date.now() - started < 3000)
})

test('credentials are masked before truncation', () => {
  const secrets = [fake('ghp', '_', 'a'.repeat(36)), fake('sk-ant-', 'b'.repeat(30)), fake('eyJ', 'abcdefgh.', 'ijklmnop.', 'qrstuvwx')]
  const text = [
    ...secrets,
    fake('PGPASSWORD=', 'hunter2secret psql'),
    fake('Authorization: Bearer ', 'zzzzzzzzzzzzzzzz'),
    fake('postgres://user:', 'pa55word', '@localhost/db'),
    fake('{\\"client_secret\\":\\"', 'topsecretvalue', '\\"}'),
    fake('curl -u admin:', 'adminpass http://localhost'),
  ].join('\n')
  const clean = redact(text)
  for (const secret of [...secrets, 'hunter2secret', 'zzzzzzzzzzzzzzzz', 'pa55word', 'topsecretvalue', 'adminpass']) {
    assert.ok(!clean.includes(secret), secret)
  }
  assert.equal(redact('"input_tokens": 1234, max_tokens=99'), '"input_tokens": 1234, max_tokens=99')
  assert.ok(!bounded('x'.repeat(60) + ' ' + secrets[0], 70).includes('ghp_a'))
  assert.ok(bounded('y'.repeat(200000), 1000).length < 1200)
  assert.ok(!describeInput({password:'plainvalue', nested:{apiKey:'othervalue'}}).input.match(/plainvalue|othervalue/))
})

test('Claude pairs tools and counts each response once', async t => {
  const root = await mkdtemp(join(tmpdir(), 'crew-ui-'))
  t.after(() => rm(root, {recursive:true, force:true}))
  const workspace = '/work/etendo', id = '11111111-1111-1111-1111-111111111111'
  const folder = join(root, '-work-etendo-worktrees-ETP-1')
  await mkdir(join(folder, id, 'subagents'), {recursive:true})
  const base = {sessionId:id, timestamp:new Date().toISOString(), cwd:workspace + '/worktrees/ETP-1'}
  const usage = {input_tokens:10, cache_read_input_tokens:100, cache_creation_input_tokens:20, output_tokens:30, output_tokens_details:{thinking_tokens:25}}
  const assistant = (messageId, part) => ({...base, type:'assistant', message:{id:messageId, model:'claude-x', usage, content:[part]}})
  const result = (callId, extra) => ({...base, type:'user', timestamp:new Date(Date.parse(base.timestamp) + 1250).toISOString(), toolUseResult:{}, message:{content:[{type:'tool_result', tool_use_id:callId, ...extra}]}})
  const log = join(folder, id + '.jsonl')
  await writeFile(log, jsonl([
    {...base, type:'user', message:{content:'hola'}},
    assistant('m1', {type:'text', text:'voy'}),
    assistant('m1', {type:'tool_use', id:'t1', name:'Bash', input:{command:'false'}}),
    assistant('m1', {type:'tool_use', id:'t2', name:'Read', input:{file_path:'/work/etendo/.env'}}),
    result('t2', {content:'UNNAMED_VALUE=leak-me'}),
    result('t1', {content:'boom', is_error:true}),
  ]))
  const other = {input_tokens:1, cache_read_input_tokens:2, cache_creation_input_tokens:3, output_tokens:4, output_tokens_details:{thinking_tokens:0}}
  await writeFile(join(folder, id, 'subagents', 'agent-a1.jsonl'),
    jsonl([{type:'assistant', isSidechain:true, message:{id:'s1', model:'claude-x', usage:other, content:[]}}]))

  let view = await claudeEvents(workspace, [], root)
  const tool = name => view.events.find(e => e.type === 'tool' && e.action === name)
  assert.equal(tool('Bash').status, 'error')
  assert.equal(tool('Bash').durationMs, 1250)
  assert.equal(tool('Bash').output, 'boom')
  assert.equal(tool('Read').status, 'ok')
  assert.ok(!JSON.stringify(view).includes('leak-me'))
  assert.deepEqual(
    [view.usage[id].input, view.usage[id].cacheRead, view.usage[id].cacheWrite, view.usage[id].output, view.usage[id].total, view.usage[id].subagents],
    [11, 102, 23, 34, 170, 10])

  // Appending must update live without counting the earlier rows again.
  await appendFile(log, jsonl([assistant('m1', {type:'text', text:'listo'}), assistant('m2', {type:'tool_use', id:'t3', name:'Bash', input:{}})]) + '{"partial":')
  view = await claudeEvents(workspace, [], root)
  assert.equal(view.usage[id].total, 330)
  assert.equal(view.events.filter(e => e.type === 'tool').length, 3)
  assert.equal(view.events.filter(e => e.type === 'tool' && e.status === 'pending').length, 1)
  assert.deepEqual(view.instructions[id].recorded, {time:base.timestamp, text:'hola'})
  assert.equal(view.instructions[id].role, null)
})

test('Etendo: a project session from the workspace root keeps its conversation through the registry, ticket-less prompt included', async t => {
  const root = await mkdtemp(join(tmpdir(), 'crew-ui-'))
  t.after(() => rm(root, {recursive:true, force:true}))
  const workspace = join(root, 'etendo')
  const projects = join(root, 'projects')
  const folder = join(projects, workspace.replace(/[^a-zA-Z0-9]/g, '-'))
  await mkdir(folder, {recursive:true})
  const id = 'c890af36-bfe1-46f1-b20c-39faf8a6aa13', chat = '11111111-1111-4111-8111-111111111111'
  const started = new Date(Date.now() - 60000).toISOString()
  const write = (name, text) => writeFile(join(folder, name + '.jsonl'), jsonl([{type:'user', sessionId:name, cwd:workspace, timestamp:started, message:{content:text}}]))
  await write(id, 'Quick feasibility check, not an Etendo ticket.')
  await write(chat, 'The operator conversation of this project.')
  const start = {type:'activity', session:'poc-wealthreader-pay', agent:'schema-forge-developer', action:'claude-' + id.slice(0, 8), time:started, text:'START executor=process model=sonnet'} // as in live.log: no provider, no claude model name
  const owned = new Map([[id, {session:'poc-wealthreader-pay', agent:'schema-forge-developer'}]])

  // Without the registry nothing places the session: the prompt names no ETP ticket (the previous, broken behavior).
  assert.deepEqual((await claudeEvents(workspace, [start], projects, {})).events, [])

  const view = await claudeEvents(workspace, [start], projects, {owned})
  const markers = view.events.filter(event => event.marker)
  assert.deepEqual(markers.map(event => [event.session, event.sessionId, event.agent]), [['poc-wealthreader-pay', id, 'schema-forge-developer']])
  assert.equal(view.launches.get(start), id, 'the START line is linked to its conversation through the claude-<id> label')
  assert.equal(view.instructions[id].role, 'schema-forge-developer')
  // The operator's own conversation is not part of the ticket list and stays out.
  assert.ok(!view.events.some(event => event.sessionId === chat))
})

test('Codex uses the latest snapshot, reads new messages and stays inside Etendo', async t => {
  const root = await mkdtemp(join(tmpdir(), 'crew-ui-'))
  t.after(() => rm(root, {recursive:true, force:true}))
  const day = join(root, '2026', '12', '14')
  await mkdir(day, {recursive:true})
  const time = new Date().toISOString()
  const row = (type, payload) => ({timestamp:time, type, payload})
  const meta = (id, cwd) => row('session_meta', {id, cwd})
  const snapshot = n => row('event_msg', {type:'token_count', info:{total_token_usage:{
    input_tokens:100 * n, cached_input_tokens:60 * n, cache_write_input_tokens:0, output_tokens:10 * n, reasoning_output_tokens:4 * n, total_tokens:110 * n}}})
  const id = '22222222-2222-2222-2222-222222222222', silent = '33333333-3333-3333-3333-333333333333'
  await writeFile(join(day, 'rollout-a.jsonl'), jsonl([
    meta(id, '/work/etendo/worktrees/ETP-2'),
    row('response_item', {type:'message', role:'developer', content:[{type:'input_text', text:'system-only'}]}),
    row('event_msg', {type:'item_completed', item:{type:'UserMessage', content:[{type:'text', text:'pregunta'}]}}),
    row('response_item', {type:'custom_tool_call', name:'exec', call_id:'c1', input:'run()'}),
    row('response_item', {type:'custom_tool_call_output', call_id:'c1', output:[{type:'input_text', text:'Script failed\n'}]}),
    row('event_msg', {type:'item_completed', item:{type:'AgentMessage', content:[{type:'Text', text:'respuesta'}]}}),
    snapshot(1), snapshot(2), snapshot(2),
  ]))
  await writeFile(join(day, 'rollout-b.jsonl'), jsonl([meta(silent, '/work/etendo/worktrees/ETP-3')]))
  await writeFile(join(day, 'rollout-c.jsonl'), jsonl([meta('44444444-4444-4444-4444-444444444444', '/work/other'),
    row('event_msg', {type:'user_message', message:'unrelated'})]))

  const view = await codexConversations('/work/etendo/worktrees', root)
  assert.deepEqual(view.events.filter(e => e.type === 'message').map(e => e.text).sort(), ['pregunta','respuesta'])
  assert.equal(view.events.find(e => e.type === 'tool').status, 'error')
  assert.deepEqual([view.usage[id].input, view.usage[id].cacheRead, view.usage[id].output, view.usage[id].total], [200, 120, 20, 220])
  assert.equal(view.usage[silent].known, false)
  assert.equal(view.usage[silent].total, null)
  assert.equal(view.instructions[id].recorded.text, 'pregunta')
  assert.equal(view.instructions[silent].recorded, null)
  assert.ok(!JSON.stringify(view).match(/unrelated|system-only/))
})

test('Codex tool status comes from the runtime header', () => {
  assert.equal(codexStatus('aborted'), 'aborted')
  assert.equal(codexStatus([{text:'Script completed\n'}, {text:'{"exit_code":1}'}]), 'error')
  assert.equal(codexStatus([{text:'Script completed\n'}]), 'ok')
  assert.equal(codexStatus('Wall time: 1s'), 'unknown')
})

test('only structured paths into the project .crew are highlighted', () => {
  const scope = {workspace:'/work/etendo', cwd:'/work/etendo/worktrees/ETP-1/schema-forge'}
  const paths = (name, input) => crewPaths(name, input, scope)
  assert.deepEqual(paths('Read', {file_path:'/work/etendo/.crew/agents/alex.md'}), ['.crew/agents/alex.md'])
  assert.deepEqual(paths('Read', {file_path:'/work/etendo/.crew/knowledge/con espacio.md'}), ['.crew/knowledge/con espacio.md'])
  assert.deepEqual(paths('Bash', {command:'cd /work/etendo && cat .crew/skills/local-env/SKILL.md'}), ['.crew/skills/local-env/SKILL.md'])
  assert.deepEqual(paths('Bash', {command:'ls ../../../.crew/sessions'}), ['.crew/sessions'])
  assert.deepEqual(paths('Glob', {pattern:'.crew/skills/*', path:'/work/etendo'}), ['.crew/skills/*'])
  assert.deepEqual(paths('exec_command', JSON.stringify({cmd:'cat live.log', workdir:'/work/etendo/.crew'})), ['.crew'])
  assert.deepEqual(paths('apply_patch', '*** Begin Patch\n*** Update File: /work/etendo/.crew/purpose.md\n+x\n*** End Patch'), ['.crew/purpose.md'])
  // Outside the project, unrelated names, or text that is only file content.
  for (const [name, input] of [
    ['Read', {file_path:'/work/other/.crew/agents/alex.md'}],
    ['Read', {file_path:'/work/etendo/notes.crew'}],
    ['Bash', {command:'cat /home/x/.crew/purpose.md'}],
    ['Write', {file_path:'/work/etendo/README.md', content:'see /work/etendo/.crew/purpose.md'}],
    ['Grep', {pattern:'\\.crew/', path:'/work/etendo/bin'}],
    ['Bash', {command:"cat > README.md <<'EOF'\nsee .crew/purpose.md\nEOF"}],
    ['apply_patch', '*** Begin Patch\n*** Update File: /work/etendo/README.md\n+.crew/purpose.md\n*** End Patch'],
  ]) assert.deepEqual(paths(name, input), [], JSON.stringify(input))
})

test('Crew files are read only from the project, masked, and missing roles stay missing', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'crew-ui-'))
  t.after(() => rm(workspace, {recursive:true, force:true}))
  await mkdir(join(workspace, '.crew', 'agents'), {recursive:true})
  await writeFile(join(workspace, '.crew', 'purpose.md'), 'propósito')
  await writeFile(join(workspace, '.crew', 'agents', 'alex.md'), fake('rol TOKEN=', 'abcdef123456'))
  await writeFile(join(workspace, 'outside.md'), 'outside')
  await symlink(join(workspace, 'outside.md'), join(workspace, '.crew', 'agents', 'link.md'))
  const files = await crewFiles(workspace, ['alex', 'link', 'missing', '../../outside', null])
  assert.deepEqual(Object.keys(files.roles), ['alex'])
  assert.equal(files.purpose.text, 'propósito')
  assert.ok(!files.roles.alex.text.includes('abcdef123456'))
  assert.ok(files.roles.alex.modified)
})

const msg = (agent,time,text) => ({type:'message',session:'s1',agent,time,text,action:'say'})

test('conversationView shows autopilot records as system events', () => {
  assert.equal(isAutopilot('autopilot'),true)
  assert.equal(isAutopilot('supervisor'),false)
  assert.equal(isAutopilot('Autopilot'),true)
  const view = conversationView([
    msg('autopilot','2026-01-01T00:00:01Z','delegating'),
    msg('supervisor','2026-01-01T00:00:02Z','update'),
    msg('worker','2026-01-01T00:00:03Z','report'),
  ],[])
  assert.equal(view.groups.length,2)
  assert.equal(view.groups[0].system,true)
  assert.equal(view.groups[0].anchor.agent,'autopilot')
  assert.deepEqual(view.groups[0].replies,[])
  assert.equal(view.supervised,true)
  assert.equal(view.groups[1].replies[0].agent,'worker')
  assert.equal('system' in view.groups[1],false)
})

test('conversationView: worker report after the autopilot notice replies to the system group', () => {
  const view = conversationView([
    msg('autopilot','2026-01-01T00:00:01Z','delegating'),
    msg('invoice-qa','2026-01-01T00:00:02Z','report'),
    msg('supervisor','2026-01-01T00:00:03Z','update'),
    msg('invoice-qa','2026-01-01T00:00:04Z','report 2'),
  ],[])
  assert.equal(view.supervised,true)
  assert.equal(view.groups.length,2)
  assert.equal(view.groups[0].system,true)
  assert.deepEqual(view.groups[0].replies.map(reply => reply.text),['report'])
  assert.equal(view.groups[1].anchor.agent,'supervisor')
  assert.deepEqual(view.groups[1].replies.map(reply => reply.text),['report 2'])
  assert.ok(view.groups.every(group => group.anchor),'no anchorless context group')
})

test('conversationView: a delegation that fails after selection is not supervised', () => {
  const view = conversationView([
    msg('autopilot','2026-01-01T00:00:01Z','delegating'),
    msg('autopilot','2026-01-01T00:00:02Z','BLOCKED delegation failed'),
    msg('worker','2026-01-01T00:00:03Z','partial'),
  ],[])
  assert.equal(view.supervised,false)
  assert.equal(view.groups[0].system,true)
  assert.equal(view.groups.filter(group => group.system).length,2)
})

test('conversationView: autopilot notice without a supervisor keeps workers as separate context', () => {
  const view = conversationView([
    msg('autopilot','2026-01-01T00:00:01Z','x'),
    msg('worker','2026-01-01T00:00:02Z','r'),
  ],[])
  assert.equal(view.supervised,false)
  assert.equal(view.groups.length,2)
  assert.equal(view.groups[0].replies.length,0)
})

test('conversationView: autopilot blocker alone is not supervised', () => {
  const view = conversationView([msg('autopilot','2026-01-01T00:00:01Z','BLOCKED x')],[])
  assert.equal(view.groups.length,1)
  assert.equal(view.groups[0].system,true)
  assert.equal(view.supervised,false)
})

test('conversationView: legacy supervisor notice has no system key', () => {
  const view = conversationView([msg('supervisor','2026-01-01T00:00:01Z','notice'),msg('worker','2026-01-01T00:00:02Z','r')],[])
  assert.equal(view.supervised,true)
  assert.equal('system' in view.groups[0],false)
  assert.equal(view.groups[0].replies.length,1)
})

test('the dashboard exposes the Dagu checkpoint and retry state without private inputs', async () => {
  const page = await readFile(new URL('./index.html',import.meta.url),'utf8')
  const block = page.slice(page.indexOf('function flowCiNotice'),page.indexOf('const completionNames ='))
  const {details,states} = runInNewContext(block+'\n({details:daguRunDetails,states:flowStates})',{flowStates})
  const runId = '1d15ec29-44ea-4e5b-a3df-58a002f02f42'
  const label = details({runId,status:'waiting',stepId:'stage_2',iteration:1,pending:'push-back',password:'private'})
  assert.equal(label,'Dagu · Esperando resultado · Ejecución '+runId+' · Paso stage_2 · Iteración 1 · Retorno pendiente')
  assert.equal(details({runId:'unsafe',stepId:'also-unsafe',pending:'private'}),'Dagu · Estado sin confirmar')
  assert.equal(states.starting,'Iniciando')
  assert.equal(states.advancing,'Avanzando')
  assert.match(flowReason('Dagu is unavailable. Workflow reconciliation will retry.'),/programador/)
})

test('dashboard labels the autopilot and draws it as a faceless gray gear', async () => {
  const page = await readFile(new URL('./index.html',import.meta.url),'utf8')
  const block = page.slice(page.indexOf('const projectRoles'),page.indexOf('function icon('))
  const fakeNode = (tag) => ({tag,attrs:{},children:[],setAttribute(key,value) { this.attrs[key] = value },append(...items) { this.children.push(...items) }})
  const scope = {document:{createElementNS:(_ns,tag) => fakeNode(tag)},isAutopilot}
  runInNewContext(block + '\nthis.roleLabel = roleLabel; this.mascot = mascot',scope)
  assert.equal(scope.roleLabel('autopilot'),'Piloto automático')
  assert.equal(scope.roleLabel('supervisor'),'Supervisor')
  const gear = scope.mascot('autopilot',40)
  assert.equal(gear.tag,'svg')
  assert.equal(gear.attrs.role,'img')
  assert.equal(gear.attrs.class,'mascot')
  assert.equal(gear.attrs['aria-label'],'Piloto automático')
  assert.equal(gear.attrs.width,'40')
  const all = node => [node,...node.children.flatMap(child => typeof child === 'string' ? [] : all(child))]
  const tags = all(gear).map(node => node.tag)
  assert.ok(!tags.includes('rect'),'a gear has no face')
  assert.ok(!all(gear).some(node => node.attrs.fill === '#ffffff'),'a gear has no white face parts')
  const stops = all(gear).filter(node => node.tag === 'stop').map(node => node.attrs['stop-color'])
  assert.equal(stops[1],'#A8ADB4')
  const supervisor = scope.mascot('supervisor',40)
  assert.ok(all(supervisor).some(node => node.tag === 'rect'),'the supervisor keeps its face')
  assert.notEqual(all(supervisor).find(node => node.tag === 'stop' && node.attrs.offset === '55%').attrs['stop-color'],'#A8ADB4')
})

test('dashboard renders autopilot records as compact system rows, not chat bubbles', async () => {
  const page = await readFile(new URL('./index.html',import.meta.url),'utf8')
  const start = page.indexOf('function renderSystemRow')
  assert.ok(start > 0,'renderSystemRow exists')
  const row = page.slice(start,page.indexOf('\n}\n',start) + 3)
  const made = []
  const scope = {
    element:(tag,text,css) => { const node = {tag,text,css,children:[],append(...items) { this.children.push(...items) }}; made.push(node); return node },
    mascot:(name,size) => ({mascot:name,size}),
    roleLabel:agent => agent === 'autopilot' ? 'Piloto automático' : agent,
    formatTime:() => '10:00',
    messageBody:text => ({body:text}),
    selected:'s1', sharedTask:() => false,
  }
  runInNewContext(row + '\nthis.renderSystemRow = renderSystemRow',scope)
  const node = scope.renderSystemRow({type:'message',agent:'autopilot',session:'s1',time:'t',text:'Delegado a worker'})
  assert.match(node.css,/system-row/)
  assert.doesNotMatch(node.css,/bubble|message/)
  const flat = JSON.stringify(node)
  assert.match(flat,/"mascot":"autopilot"/)
  assert.match(flat,/Delegado a worker/)
  assert.match(flat,/Piloto automático/)
  // Routing: every message renderer and the supervisor chat treat autopilot as a system record.
  assert.match(page,/isSupervisor\(event\.agent\) \|\| isAutopilot\(event\.agent\)/)
  assert.match(page,/if \(isAutopilot\(event\.agent\)\) return renderSystemRow\(event\)/)
  assert.match(page,/group\.system/)
})

test('dashboard keeps the autopilot out of generic agent lists and matches it case-insensitively', async () => {
  const page = await readFile(new URL('./index.html',import.meta.url),'utf8')
  const strip = page.slice(page.indexOf('function renderCrewStrip'),page.indexOf('let crewSignature'))
  assert.match(strip,/const observe = \(agent,time,label,tone\) => \{\s*if \(!agent \|\| agent === 'Usuario' \|\| isAutopilot\(agent\)\) return;/)
  const narrative = page.slice(page.indexOf('function renderNarrative('),page.indexOf('function renderNarrativeGroup'))
  assert.match(narrative,/agent !== 'Usuario' && !isAutopilot\(agent\)/)
  const mascotSource = page.slice(page.indexOf('function mascot('),page.indexOf('const [body, color]'))
  assert.match(mascotSource,/isAutopilot\(label\)/)
  assert.doesNotMatch(mascotSource,/label === 'autopilot'/)
  // A system group with replies still renders the anchor row and the replies container.
  const group = page.slice(page.indexOf('function renderNarrativeGroup'),page.indexOf('function renderNarrativeRecord'))
  assert.match(group,/group\.system \? ' system-group'/)
  assert.match(group,/sync\(replies, group\.replies/)
})

test('dashboard gear label and icon agree for a differently cased autopilot', async () => {
  const page = await readFile(new URL('./index.html',import.meta.url),'utf8')
  const block = page.slice(page.indexOf('const projectRoles'),page.indexOf('function icon('))
  const fakeNode = (tag) => ({tag,attrs:{},children:[],setAttribute(key,value) { this.attrs[key] = value },append(...items) { this.children.push(...items) }})
  const scope = {document:{createElementNS:(_ns,tag) => fakeNode(tag)},isAutopilot}
  runInNewContext(block + '\nthis.roleLabel = roleLabel; this.mascot = mascot',scope)
  assert.equal(scope.roleLabel('Autopilot'),'Piloto automático')
  assert.equal(scope.mascot('Autopilot',40).attrs['aria-label'],'Piloto automático')
})

test('the middle column of a closed ticket says its activity is no longer shown', async () => {
  const page = await readFile(new URL('./index.html',import.meta.url),'utf8')
  const source = page.slice(page.indexOf('function emptyColumn('),page.indexOf('function renderThreadList(')) +
    page.slice(page.indexOf('function renderNarrative('),page.indexOf('function renderNarrativeGroup'))
  // What the column shows today is the list of conversations; the record timeline is its hidden twin.
  assert.match(page,/'Buscando conversaciones…' : emptyColumn\('Todavía no hay conversaciones de agentes para mostrar\.'\),'empty'/)
  const empty = 'Todavía no hay mensajes ni actividad para mostrar.'
  for (const [selected,expected] of [['DEMO-1','Ticket cerrado: su actividad ya no se muestra aquí.'],['DEMO-2',empty],['',empty]]) {
    const shown = []
    const scope = {selected,closedTickets:new Set(['DEMO-1']),taskKey:key => key,roleOptions:'[]',roleChoice:'',
      document:{activeElement:null,querySelector:() => ({})},conversationRole:{},activity:{checked:true},timeline:{},cache:{},
      sync:(_container,_events,_nodes,text) => shown.push(text),renderNarrativeGroup() {},renderLogEvidence() {}}
    runInNewContext(source + '\nrenderNarrative({groups:[],evidence:[]})',scope)
    assert.equal(shown[0],expected,selected || 'all tasks')
  }
})
