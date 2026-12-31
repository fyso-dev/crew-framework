import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { cleanTurn, createTurnReader, readProjectChat, readThread, runOperatorChat } from './operator.mjs'
import { activityText, turnLabel, turnRows } from './operator-chat.mjs'
import {dashboardSource} from './dashboard-source.mjs'

const fakeSource = fileURLToPath(new URL('../tests/fixtures/fake-claude-stream.mjs', import.meta.url))
const lines = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line))
const sid = '11111111-2222-4333-8444-555555555555'

export const sample = (extra = {}) => [
  {out:{type:'system', subtype:'init', session_id:sid, tools:['mcp__crew__crew_status'], mcp_servers:[{name:'crew', status:'connected'}]}},
  {out:{type:'assistant', message:{content:[{type:'tool_use', id:'t1', name:'mcp__crew__crew_status', input:{secret:'TOPSECRET-INPUT'}}], usage:{input_tokens:1, output_tokens:2}}}},
  {after:extra.gap ?? 0, out:{type:'user', message:{content:[{type:'tool_result', tool_use_id:'t1', content:'TOPSECRET-OUTPUT'}]}}},
  {out:{type:'assistant', message:{content:[{type:'tool_use', id:'t2', name:'mcp__crew__ui_snapshot', input:{}}]}}},
  {out:{type:'user', message:{content:[{type:'tool_result', tool_use_id:'t2', is_error:true, content:'boom'}]}}},
  {out:{type:'assistant', message:{content:[{type:'tool_use', id:'t3', name:'mcp__crew__ui_set_live', input:{}}]}}},
  {out:{type:'result', subtype:'success', is_error:false, result:'listo: {{prompt}}', session_id:extra.session ?? sid,
    usage:{input_tokens:120, output_tokens:45, cache_creation_input_tokens:300, cache_read_input_tokens:4000, service_tier:'standard'}, total_cost_usd:0.5}},
]

// Match the reported amount as a JSON value. Timestamps may contain "0.5".
function assertNoReportedCost(stored) {
  JSON.parse(stored, (key,value) => {
    assert.ok(value !== 0.5 && value !== '0.5', 'reported cost stored in ' + key)
    return value
  })
}

test('cost redaction accepts fractional timestamps but catches numeric and string amounts', () => {
  assertNoReportedCost('{"at":"2026-12-16T02:47:50.585Z"}')
  for (const amount of [0.5,'0.5']) {
    assert.throws(() => assertNoReportedCost(JSON.stringify({turn:{amount}})), /reported cost/)
  }
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'turn-'))
  const workspace = join(root, 'ws')
  await mkdir(join(workspace, '.crew'), {recursive:true})
  const fake = join(root, 'claude')
  await writeFile(fake, await readFile(fakeSource, 'utf8')); await chmod(fake, 0o755)
  const env = {...process.env, CREW_CLAUDE_BIN:fake, FAKE_LOG:join(root, 'claude.log'), FAKE_SCRIPT:join(root, 'script.json'), FAKE_FAIL:join(root, 'fail'), CLAUDE_CONFIG_DIR:join(root, 'claude-home')}
  const play = script => writeFile(env.FAKE_SCRIPT, JSON.stringify(script))
  return {root, workspace, state:join(workspace, '.crew'), env, play}
}

test('stream-json is requested and the turn keeps observed tools and reported tokens, separately and without payloads', async () => {
  const {root, workspace, state, env, play} = await fixture()
  try {
    await play(sample())
    const result = await runOperatorChat({workspace, state, text:'hola', env})
    assert.equal(result.reply, 'listo: hola')
    assert.deepEqual({tools:result.turn.tools.map(({name, status}) => ({name, status})), usage:result.turn.usage}, {tools:[{name:'mcp__crew__crew_status', status:'ok'}, {name:'mcp__crew__ui_snapshot', status:'error'}, {name:'mcp__crew__ui_set_live', status:'unknown'}],
      usage:{input:120, output:45, cacheCreation:300, cacheRead:4000}})
    const [call] = await lines(env.FAKE_LOG)
    const args = call.argv
    assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json')
    assert.ok(args.includes('--verbose') && args.includes('--strict-mcp-config') && args.includes('--session-id'))
    const stored = await readFile(join(state, 'operator-chat', 'project-chat.json'), 'utf8')
    assert.doesNotMatch(stored, /TOPSECRET-INPUT|total_cost|service_tier/, 'sensitive input values, cost and extra fields are not stored')
    assert.deepEqual(result.turn.tools.map(tool => tool.output), ['TOPSECRET-OUTPUT', 'boom', undefined], 'results are kept like the session view keeps them')
    assert.match(result.turn.tools[0].input, /oculto/, 'values under credential-like keys are masked in the stored input')
    assertNoReportedCost(stored)
    const thread = await readThread(state, workspace, env)
    assert.deepEqual(thread.messages.map(item => item.role), ['user', 'operator'])
    assert.deepEqual(thread.messages[1].turn, result.turn)
    assert.equal(thread.messages[0].turn, undefined)
    assert.equal(thread.pending, null)
    assert.equal(Object.keys(thread.messages[1].turn.usage).length, 4, 'four reported counters and no invented total')
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('a result without usage, a legacy JSON reply and a plain-text reply all read; details are simply absent', async () => {
  const {root, workspace, state, env, play} = await fixture()
  try {
    await play([{out:{type:'result', result:'sin uso', session_id:sid}}])
    const none = await runOperatorChat({workspace, state, text:'a', env})
    assert.equal(none.reply, 'sin uso'); assert.equal(none.turn, undefined)
    await rm(env.FAKE_SCRIPT)
    const legacy = await runOperatorChat({workspace, state, text:'b', env})
    assert.equal(legacy.reply, 'echo:b'); assert.equal(legacy.turn, undefined)
    await play([{out:'texto plano'}])
    assert.equal((await runOperatorChat({workspace, state, text:'c', env})).reply, 'texto plano')
    const messages = (await readThread(state, workspace, env)).messages
    assert.equal(messages.length, 6)
    assert.ok(messages.every(item => item.turn === undefined))
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('observed tools are written to the pending turn while Claude is still running, then replaced by the final record', async () => {
  const {root, workspace, state, env, play} = await fixture()
  try {
    await play(sample({gap:900}))
    const running = runOperatorChat({workspace, state, text:'espera', env})
    let seen = null
    for (let attempt = 0; attempt < 60 && !seen; attempt++) {
      await new Promise(done => setTimeout(done, 50))
      const pending = (await readThread(state, workspace, env)).pending
      if (pending?.tools?.length) seen = pending
    }
    assert.deepEqual(seen?.tools.map(({name, status}) => ({name, status})), [{name:'mcp__crew__crew_status', status:'pending'}], 'a tool in flight is shown as pending, with its name only')
    assert.equal(seen.text, 'espera')
    await running
    const after = await readThread(state, workspace, env)
    assert.equal(after.pending, null)
    assert.equal(after.messages[1].turn.tools.length, 3)
    assert.equal((await readProjectChat(state, workspace)).pending, null)
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('failure, timeout and retry behave as before and leave no half turn or stale tools', async () => {
  const {root, workspace, state, env, play} = await fixture()
  try {
    await play(sample()); await writeFile(env.FAKE_FAIL, '')
    await assert.rejects(runOperatorChat({workspace, state, text:'falla', env}), {status:502})
    let thread = await readThread(state, workspace, env)
    assert.deepEqual([thread.messages, thread.pending], [[], null])
    const reserved = (await readProjectChat(state, workspace)).current
    await rm(env.FAKE_FAIL)
    await play([{after:3000, out:{type:'result', result:'tarde', session_id:sid}}])
    await assert.rejects(runOperatorChat({workspace, state, text:'lento', env, limits:{idleMs:300}}), {status:504})
    thread = await readThread(state, workspace, env)
    assert.deepEqual([thread.messages, thread.pending, thread.session], [[], null, reserved])
    await play(sample())
    const retry = await runOperatorChat({workspace, state, text:'otra vez', env})
    assert.equal(retry.sessionId, sid, 'the CLI-reported session becomes current, as before')
    const calls = await lines(env.FAKE_LOG)
    assert.equal(calls.length, 3)
    assert.ok(calls[0].argv.includes('--session-id') && calls[1].argv.includes('--session-id') && calls[1].argv.includes(reserved), 'a failed first turn is retried on its reserved id')
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('the reader is bounded and tolerant: caps tools, ignores subagent and malformed rows, never claims an unfinished call succeeded', () => {
  const seen = []
  const reader = createTurnReader(snapshot => seen.push(snapshot))
  const row = value => JSON.stringify(value) + '\n'
  let input = 'not json\n' + row({type:'assistant', parent_tool_use_id:'x', message:{content:[{type:'tool_use', id:'sub', name:'Sub'}]}})
  for (let index = 0; index < 45; index++) input += row({type:'assistant', message:{content:[{type:'tool_use', id:'t' + index, name:'mcp__crew__crew_status'}]}})
  input += row({type:'assistant', message:{content:[{type:'tool_use', id:'bad', name:'has space/<script>'}]}})
  input += row({type:'user', message:{content:[{type:'tool_result', tool_use_id:'t0'}, {type:'tool_result', tool_use_id:'nope', is_error:true}]}})
  input += row({type:'result', result:'x'.repeat(10), session_id:'not-a-uuid', usage:{input_tokens:-1, output_tokens:1.5, cache_read_input_tokens:'7'}})
  // Split mid-line to prove chunk boundaries do not matter.
  reader.push(input.slice(0, 77)); reader.push(input.slice(77))
  const {reply, reported, turn} = reader.end()
  assert.equal(reply, 'xxxxxxxxxx'); assert.equal(reported, '')
  assert.equal(turn.tools.length, 40); assert.equal(turn.more, 6)
  assert.deepEqual([turn.tools[0].name, turn.tools[0].status], ['mcp__crew__crew_status', 'ok'])
  assert.ok(turn.tools.slice(1).every(tool => tool.status === 'unknown'))
  assert.equal(turn.usage, undefined, 'negative, fractional or string counts are dropped, not coerced')
  assert.ok(seen.every(snapshot => snapshot.tools.length <= 40))
  assert.equal(createTurnReader().end().turn, undefined)
})

test('stored turn details are rebuilt field by field when read', () => {
  assert.equal(cleanTurn(null), undefined); assert.equal(cleanTurn({tools:'x'}), undefined); assert.equal(cleanTurn({tools:[], usage:{input:'1'}}), undefined)
  assert.deepEqual(cleanTurn({tools:[{name:'a', status:'weird', input:'in', output:'token=abcdef123456', title:7, extra:'x'}, {name:'<b>'}, null], usage:{input:5, extra:9}, more:2, secret:'x'}),
    {tools:[{name:'a', status:'unknown', input:'in', output:'token=[oculto]'}], more:2, usage:{input:5}})
})

test('page helpers state missing data instead of inventing it and label the response', () => {
  assert.match(turnRows(undefined).toolsNote, /anterior a esta función/)
  assert.equal(turnRows(undefined).usage.length, 0)
  const rows = turnRows({tools:[{name:'mcp__crew__crew_status', status:'ok'}], usage:{input:1200, output:3}})
  assert.deepEqual(rows.tools, [['mcp__crew__crew_status', 'correcta']])
  assert.deepEqual(rows.usage.map(row => row[0]), ['Entrada', 'Salida', 'Total (entrada + salida)'], 'cache rows absent when not reported')
  assert.match(turnRows({tools:[]}, {pending:true}).usageNote, /al terminar/)
  assert.equal(turnLabel({text:'  hola\n mundo '}, '2026-12-15T14:03:00Z'), 'Respuesta · 14:03 — hola mundo')
})

test('each observed tool carries its duration, a safe summary and the masked, bounded input and result like the session view', () => {
  let clock = 1000
  const seen = []
  const reader = createTurnReader(snapshot => seen.push(snapshot), {root:'/p/demo', now:() => clock})
  const call = (id, name, input) => reader.push(JSON.stringify({type:'assistant', message:{content:[{type:'tool_use', id, name, input}]}}) + '\n')
  const answer = (id, content, extra = {}) => reader.push(JSON.stringify({type:'user', message:{content:[{type:'tool_result', tool_use_id:id, content, ...extra}]}}) + '\n')
  call('a', 'Read', {file_path:'/p/demo/.crew/skills/deploy/SKILL.md'})
  assert.equal(seen.at(-1).tools[0].at, 1000, 'a running tool says when it was first observed')
  clock = 2500; answer('a', 'line one\nline two SECRETRESULT')
  call('b', 'Bash', {command:'curl -H "Authorization: Bearer SECRETCOMMAND" x', description:'SECRETDESCRIPTION'}); answer('b', [{type:'text', text:'SECRETRESULT'}], {is_error:true})
  call('c', 'Read', {file_path:'/p/demo/.env'}); answer('c', 'SECRETRESULT')
  call('d', 'Edit', {file_path:'/etc/private/hosts', old_string:'SECRETOLD', new_string:'x'})
  call('e', 'Skill', {skill:'superpowers:test-driven-development', args:'SECRETARGS'})
  call('f', 'mcp__crew__crew_start_project_session', {session:'crew-opt', agent:'developer', prompt:'SECRETPROMPT'})
  call('g', 'Grep', {pattern:'SECRETPATTERN'})
  call('h', 'Read', {file_path:'/p/demo/.crew/agents/qa.md'})
  const {turn} = reader.end()
  // Only what redact.mjs masks may not appear: bearer credentials in commands and results of credential-reading calls.
  assert.doesNotMatch(JSON.stringify([turn, seen]), /SECRETCOMMAND/)
  assert.equal(turn.tools[0].output, 'line one\nline two SECRETRESULT')
  assert.match(turn.tools[2].output, /Resultado oculto/)
  assert.ok(turn.tools.every(tool => (tool.input ?? '').length <= 1000 && (tool.output ?? '').length <= 1700))
  const [read, bash, env, edit, skill, crew, grep, agent] = turn.tools
  const {title, input, output, ...summary} = read
  assert.deepEqual(summary, {name:'Read', status:'ok', ms:1500, crew:'Skill de Crew: deploy', meta:['Archivo: .crew/skills/deploy/SKILL.md', 'Resultado: 2 líneas · 30 caracteres']})
  assert.deepEqual([bash.name, bash.status, bash.ms, bash.meta], ['Bash', 'error', 0, ['Comando: 47 caracteres (no se muestra)', 'Resultado: 1 línea · 12 caracteres']])
  assert.match(bash.input, /Authorization: \[oculto\]/)
  assert.equal(env.meta[0], 'Archivo: ruta sensible (oculta)')
  assert.deepEqual([edit.status, edit.meta, edit.ms], ['unknown', ['Archivo fuera del proyecto: hosts'], undefined])
  assert.deepEqual([skill.meta, skill.crew], [['Skill: superpowers:test-driven-development'], undefined])
  assert.deepEqual(crew.meta, ['session: crew-opt', 'agent: developer'])
  assert.deepEqual(grep.meta, ['Patrón: 13 caracteres (no se muestra)'])
  assert.equal(agent.crew, 'Agente de Crew: qa')
  assert.deepEqual(cleanTurn(turn), turn, 'the stored record keeps these fields')
})

test('a finished turn records its elapsed time and the pending turn when it started', async () => {
  const {root, workspace, state, env, play} = await fixture()
  try {
    await play(sample({gap:300}))
    const result = await runOperatorChat({workspace, state, text:'hola', env})
    assert.ok(result.turn.ms >= 300 && result.turn.ms < 60000)
    assert.ok(result.turn.tools[0].ms >= 250)
    assert.equal((await readThread(state, workspace, env)).messages[1].turn.ms, result.turn.ms)
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('stored metadata is bounded and redacted again when read', () => {
  const turn = cleanTurn({ms:-1, tools:[{name:'a', status:'ok', ms:'5', at:1.5, crew:{}, meta:['token=abcdef123456', 'x'.repeat(500), 7, 'c', 'd', 'e', 'f']}]})
  assert.equal(turn.ms, undefined)
  const [tool] = turn.tools
  assert.deepEqual([tool.ms, tool.at, tool.crew], [undefined, undefined, undefined])
  assert.equal(tool.meta.length, 4); assert.doesNotMatch(tool.meta[0], /abcdef123456/); assert.ok(tool.meta[1].length <= 160)
})

test('page rows show durations, metadata, Crew highlights and a total only when input and output were reported', () => {
  const rows = turnRows({ms:65000, tools:[{name:'Read', status:'ok', ms:1500, crew:'Skill de Crew: deploy', meta:['Archivo: a']}, {name:'Bash', status:'pending', at:1000}],
    usage:{input:1000, output:20, cacheCreation:3, cacheRead:4}}, {now:4000})
  assert.deepEqual(rows.tools, [['Read', 'correcta · 1,5 s · Archivo: a', 'Skill de Crew: deploy'], ['Bash', 'en curso · 3 s']])
  assert.equal(rows.elapsed, '1 min 5 s')
  assert.deepEqual(rows.usage.at(-1), ['Total (entrada + salida + caché)', '1027'])
  assert.equal(rows.stats, '2 herramientas · 1 min 5 s · 1027 tokens')
  assert.equal(turnRows({tools:[], usage:{input:5, output:1}}).usage.at(-1)[0], 'Total (entrada + salida)')
  assert.ok(!turnRows({tools:[], usage:{output:3}}).usage.some(row => row[0].startsWith('Total')))
  assert.equal(turnRows(undefined).elapsed, '')
})

test('activity text stays compact and states only what was observed', () => {
  assert.equal(activityText(undefined, {pending:true}), 'Actividad en curso · todavía sin herramientas observadas')
  assert.equal(activityText({tools:[], ms:900}), 'Actividad · sin herramientas observadas · 900 ms')
  const many = activityText({tools:['A', 'B', 'C', 'D', 'E', 'A'].map(name => ({name, status:'ok'})), more:2})
  assert.equal(many, 'Actividad · 8 herramientas: `A`, `B`, `C` y más')
  assert.equal(activityText({tools:[{name:'<img src=x>`**', status:'ok'}]}), 'Actividad · 1 herramienta')
  assert.equal(activityText({tools:[{name:'Read', status:'ok'}]}, {pending:true}), 'Actividad en curso · 1 herramienta observada')
})

test('the page keeps the activity line in the chat stream, labelled and updated in place', async () => {
  const page = dashboardSource
  const script = page.slice(page.indexOf('function activityDetails('),page.indexOf('async function writeJob('))
  assert.match(script,/row.append\(activityDetails\(item.turn,false\)\)/)
  assert.match(script,/activityDetails\(job,job.status === 'running'\)/)
  assert.match(script,/if \(signature === view.signature\) return node;/)
  assert.match(script,/keepToolState\(previous,details\)/)
  assert.match(script,/after\.open = before\.open/)
  assert.match(script,/row\.open = open\.has\(row\.dataset\.call\)/)
  assert.match(script,/entry\.dataset\.call = JSON\.stringify\(\[index,name\]\)/)
  assert.match(script,/const entry = toolCard\(\{name,status,crew/)
  assert.match(page,/function renderTool\(e, when\) \{\s+const entry = toolCard\(/)
  assert.match(script,/setAttribute\('aria-label', 'Actividad de la respuesta'\)/)
  assert.doesNotMatch(script,/innerHTML|insertAdjacentHTML/)
})
test('a missing Claude binary fails the job and signals no other process', async t => {
  const {root, workspace, state, env} = await fixture()
  t.after(() => rm(root, {recursive:true, force:true}))
  const options = {workspace, state, env:{...env, CREW_CLAUDE_BIN:join(root, 'missing')}}
  const script = `
    const {listJobs, submitJob} = await import(${JSON.stringify(new URL('./operator-jobs.mjs', import.meta.url).href)})
    const options = ${JSON.stringify(options)}
    await submitJob({...options, text:'hola'})
    let job
    do {
      await new Promise(done => setTimeout(done, 50))
      job = (await listJobs(options))[0]
    } while (['queued', 'running'].includes(job.status))
    console.log(JSON.stringify(job))
    process.exit(0)`
  // Its own process group: signalling a child that never spawned reaches the whole group, never the test runner.
  const server = spawn(process.execPath, ['--input-type=module', '-e', script], {detached:true, stdio:['ignore', 'pipe', 'inherit']})
  t.after(() => server.kill('SIGKILL'))
  let output = ''
  server.stdout.setEncoding('utf8').on('data', chunk => { output += chunk })
  const [code, signal] = await once(server, 'close')
  assert.deepEqual({code, signal}, {code:0, signal:null}, 'the process that ran the turn survives')
  const job = JSON.parse(output)
  assert.equal(job.status, 'failed')
  assert.match(job.error, /Claude CLI unavailable/)
  assert.deepEqual((await readdir(join(state, 'operator-chat'))).filter(name => name.startsWith('mcp-job-')), [], 'its MCP config is removed')
})
