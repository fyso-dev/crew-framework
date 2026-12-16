import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { cleanTurn, createTurnReader, readProjectChat, readThread, runOperatorChat } from './operator.mjs'
import { turnLabel, turnRows } from './operator-chat.mjs'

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
    assert.deepEqual(result.turn, {tools:[{name:'mcp__crew__crew_status', status:'ok'}, {name:'mcp__crew__ui_snapshot', status:'error'}, {name:'mcp__crew__ui_set_live', status:'unknown'}],
      usage:{input:120, output:45, cacheCreation:300, cacheRead:4000}})
    const [call] = await lines(env.FAKE_LOG)
    const args = call.argv
    assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json')
    assert.ok(args.includes('--verbose') && args.includes('--strict-mcp-config') && args.includes('--session-id'))
    const stored = await readFile(join(state, 'operator-chat', 'project-chat.json'), 'utf8')
    assert.doesNotMatch(stored, /TOPSECRET|boom|total_cost|service_tier/, 'no tool payloads, cost or extra fields are stored')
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
    assert.deepEqual(seen?.tools, [{name:'mcp__crew__crew_status', status:'pending'}], 'a tool in flight is shown as pending, with its name only')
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
    await assert.rejects(runOperatorChat({workspace, state, text:'lento', env, timeoutMs:300}), {status:504})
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
  assert.deepEqual(turn.tools[0], {name:'mcp__crew__crew_status', status:'ok'})
  assert.ok(turn.tools.slice(1).every(tool => tool.status === 'unknown'))
  assert.equal(turn.usage, undefined, 'negative, fractional or string counts are dropped, not coerced')
  assert.ok(seen.every(snapshot => snapshot.tools.length <= 40))
  assert.equal(createTurnReader().end().turn, undefined)
})

test('stored turn details are rebuilt field by field when read', () => {
  assert.equal(cleanTurn(null), undefined); assert.equal(cleanTurn({tools:'x'}), undefined); assert.equal(cleanTurn({tools:[], usage:{input:'1'}}), undefined)
  assert.deepEqual(cleanTurn({tools:[{name:'a', status:'weird', input:'secret'}, {name:'<b>'}, null], usage:{input:5, extra:9}, more:2, secret:'x'}),
    {tools:[{name:'a', status:'unknown'}], more:2, usage:{input:5}})
})

test('page helpers state missing data instead of inventing it and label the response', () => {
  assert.match(turnRows(undefined).toolsNote, /anterior a esta función/)
  assert.equal(turnRows(undefined).usage.length, 0)
  const rows = turnRows({tools:[{name:'mcp__crew__crew_status', status:'ok'}], usage:{input:1200, output:3}})
  assert.deepEqual(rows.tools, [['mcp__crew__crew_status', 'correcta']])
  assert.deepEqual(rows.usage.map(row => row[0]), ['Entrada', 'Salida'], 'cache rows absent when not reported')
  assert.match(turnRows({tools:[]}, {pending:true}).usageNote, /al terminar/)
  assert.equal(turnLabel({text:'  hola\n mundo '}, '2026-12-15T14:03:00Z'), 'Respuesta · 14:03 — hola mundo')
})
