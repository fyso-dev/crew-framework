import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../crew.mjs', import.meta.url))
const server = fileURLToPath(new URL('../crew-ui/server.mjs', import.meta.url))
const session = 'inbox-17'
const other = session + '-other'
const question = (ticket = session) => ({ticket, id:randomUUID(), text:'Private $(touch unintended)\n¿Qué sigue? "hello": there'})
const board = ['exec', '--sandbox', 'workspace-write', '--add-dir', '/test/allowed dir', '--model',
  'gpt-6.2-sol', '-c', 'model_reasoning_effort="high"', '--json', 'Existing board prompt']

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'crew-inbox-'))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const env = {...process.env, CREW_SESSION:session, CREW_AGENT:'supervisor', CREW_MODEL:'test-model',
    CREW_UI_PORT:'0', PATH:root + ':' + process.env.PATH}
  const run = (args, options = {}) => spawnSync(process.execPath, [cli, ...args],
    {cwd:root, env, input:'', encoding:'utf8', timeout:5000, ...options})
  for (const args of [['init'], ['say', 'Second session']]) {
    const result = run(args, {env:{...env, CREW_SESSION:args[0] === 'init' ? session : other}})
    assert.equal(result.status, 0, result.stderr)
  }
  const state = join(root, '.crew')
  const log = join(state, 'live.log')
  const inbox = join(state, 'sessions', 'supervisor-inbox')
  const ticketPath = join(inbox, createHash('sha256').update(session).digest('hex'))
  const report = join(root, 'codex-report')
  writeFileSync(join(root, 'codex'), [
    '#!' + process.execPath,
    "const fs = require('node:fs');",
    "const input = fs.readFileSync(0, 'utf8');",
    "fs.appendFileSync(process.env.CODEX_REPORT, JSON.stringify({args:process.argv.slice(2), input}) + '\\n');",
    "setTimeout(() => process.exit(Number(process.env.CODEX_EXIT || 0)), Number(process.env.CODEX_DELAY || 0));",
  ].join('\n'), {mode:0o700})
  env.CODEX_REPORT = report
  const records = ({polling = false} = {}) => {
    if (!existsSync(report)) return []
    const lines = readFileSync(report, 'utf8').split('\n')
    // The stub creates the file before appending its first line. Only a newline
    // publishes a record to an in-flight reader. Final reads remain strict.
    if (polling || lines.at(-1) === '') lines.pop()
    return lines.map(JSON.parse)
  }
  const invoke = (args = board, options = {}) => run(['run', 'turn', 'codex', ...args], options)
  return {root, state, env, run, invoke, log, inbox, ticketPath, records}
}

async function ui(t, f, {etendo = false} = {}) {
  const args = etendo ? [server, f.log] : [cli, 'ui']
  const child = spawn(process.execPath, args, {cwd:f.root, env:f.env, stdio:['ignore','pipe','pipe']})
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close')
      child.kill()
      await closed
    }
  })
  const origin = await new Promise((resolve, reject) => {
    let output = ''
    child.stdout.on('data', chunk => {
      output += chunk
      const match = /http:\/\/127\.0\.0\.1:\d+/.exec(output)
      if (match) resolve(match[0])
    })
    child.stderr.on('data', chunk => { output += chunk })
    child.once('error', reject)
    child.once('exit', () => reject(Error(output)))
  })
  const http = (path, {method = 'GET', headers = {}, body} = {}) => new Promise((resolve, reject) => {
    const req = request(origin + path, {method, headers}, res => {
      const parts = []
      res.on('data', chunk => parts.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8')
        resolve({status:res.statusCode, text, headers:res.headers})
      })
      res.on('error', reject)
    })
    req.setTimeout(3000, () => req.destroy(Error('HTTP timeout')))
    req.on('error', reject)
    req.end(body)
  })
  const get = (ticket = session) => http('/questions?ticket=' + encodeURIComponent(ticket))
  const post = (value, headers = {}, path = '/questions') => http(path, {
    method:'POST', headers:{Origin:origin, 'Sec-Fetch-Site':'same-origin',
      'X-Crew-Request':'supervisor', 'Content-Type':'application/json', ...headers},
    body:typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value),
  })
  return {http, get, post}
}

const questions = response => {
  assert.equal(response.status, 200, response.text)
  assert.equal(response.headers['cache-control'], 'no-store')
  return JSON.parse(response.text).questions
}

test('HTTP inbox checks origin, host, schema, exact ticket and project scope', {timeout:15000}, async t => {
  const f = fixture(t)
  const {http, get, post} = await ui(t, f)
  const value = question()
  assert.deepEqual(questions(await get()), [])
  assert.equal(existsSync(f.inbox), false)
  assert.equal((await get('INBOX-17')).status, 404)
  assert.equal((await get('../' + session)).status, 400)
  assert.equal((await http('/questions?ticket=' + session + '&ticket=' + other)).status, 400)
  assert.equal((await post(value, {Host:'localhost'})).status, 403)
  assert.equal((await post(value, {Origin:'http://evil.test'})).status, 403)
  assert.equal((await post(value, {Origin:''})).status, 403)
  assert.equal((await post(value, {'X-Crew-Request':''})).status, 403)
  assert.equal((await post(value, {'Sec-Fetch-Site':'same-site'})).status, 403)
  assert.equal((await http('/questions?ticket=' + session, {headers:{'Sec-Fetch-Site':'cross-site'}})).status, 403)
  assert.equal((await post(value, {'Content-Type':'text/plain'})).status, 415)
  assert.equal((await post(value, {}, '/questions?ticket=' + session)).status, 400)
  const invalid = [...['{', Buffer.from([255]), { ...value, id:'abc' }, {...value, text:' '},
    {...value, text:'x'.repeat(4001)}, {...value, text:'bad\0text'}, {...value, extra:true}],
    JSON.stringify(value).replace(/}$/, ',"text":"duplicate"}')]
  for (const body of invalid) assert.equal((await post(body)).status, 400)
  assert.equal((await post(' '.repeat(26 * 1024))).status, 413)
  assert.equal((await post({...value, ticket:session + '-unknown'})).status, 404)

  const [{text, createdAt, ...item}] = questions(await post(value))
  assert.deepEqual(item, {id:value.id, status:'pending'})
  assert.equal(text, value.text)
  assert.ok(Number.isFinite(Date.parse(createdAt)))
  assert.deepEqual(questions(await post(value)), questions(await get()))
  assert.equal((await post({...value, text:'different'})).status, 409)
  assert.deepEqual(questions(await get(other)), [])
  assert.equal(statSync(f.inbox).mode & 0o777, 0o700)
  assert.equal(statSync(join(f.ticketPath, 'q-' + value.id, 'record')).mode & 0o777, 0o600)
  assert.ok(!(await http('/events')).text.includes('unintended'))
  assert.ok(!readFileSync(f.log, 'utf8').includes('unintended'))
  assert.deepEqual(f.records(), [])

  const etendo = await ui(t, f, {etendo:true})
  assert.equal((await etendo.get()).status, 404)

  rmSync(f.inbox, {recursive:true})
  const outside = join(f.root, 'outside')
  mkdirSync(outside, {mode:0o700})
  symlinkSync(outside, f.inbox)
  assert.equal((await post(value)).status, 503)
  assert.equal((await get()).status, 503)
  assert.deepEqual(readdirSync(outside), [])
})

test('board Codex receives private stdin on the next matching successful supervisor run', {timeout:15000}, async t => {
  const f = fixture(t)
  const {get, post} = await ui(t, f)
  const value = question()
  assert.equal(f.invoke(board, {input:'original stdin'}).status, 0)
  assert.deepEqual(f.records().at(-1), {args:board, input:'original stdin'})
  assert.equal(questions(await post(value))[0].status, 'pending')

  for (const env of [{CREW_AGENT:'dev'}, {CREW_SESSION:other}, {CREW_AGENT:'Supervisor'}]) {
    assert.equal(f.invoke(board, {env:{...f.env, ...env}}).status, 0)
    assert.deepEqual(f.records().at(-1), {args:board, input:''})
  }
  const subcommand = ['exec', 'review', '--uncommitted']
  assert.equal(f.invoke(subcommand).status, 0)
  assert.deepEqual(f.records().at(-1), {args:subcommand, input:''})
  assert.equal(f.run(['run', 'other', process.execPath, '-e', '']).status, 0)
  assert.equal(questions(await get())[0].status, 'pending')

  assert.equal(f.invoke(board, {env:{...f.env, CODEX_EXIT:'7'}, input:'original stdin'}).status, 7)
  const failed = f.records().at(-1)
  assert.deepEqual(failed.args, ['exec', '--ephemeral', ...board.slice(1)])
  assert.ok(failed.input.startsWith('original stdin'))
  assert.match(failed.input, /not authorization/)
  assert.deepEqual(JSON.parse(failed.input.trim().split('\n').at(-1)), [{id:value.id, text:value.text}])
  assert.equal(questions(await get())[0].status, 'pending')
  assert.equal(f.invoke().status, 0)
  assert.equal(questions(await get())[0].status, 'delivered')
  assert.equal(questions(await post(value))[0].status, 'delivered')
  assert.equal(f.invoke().status, 0)
  assert.deepEqual(f.records().at(-1), {args:board, input:''})

  const next = question()
  assert.equal(questions(await post(next)).find(item => item.id === next.id).status, 'pending')
  assert.equal(f.invoke(['exec', '--json', '-'], {input:'Original stdin prompt'}).status, 0)
  assert.match(f.records().at(-1).input, /^Original stdin prompt\nPrivate supervisor inbox/)
  assert.equal(questions(await get()).find(item => item.id === next.id).status, 'delivered')
  assert.ok(!readFileSync(f.log, 'utf8').includes('unintended'))
  assert.ok(!existsSync(join(f.root, 'unintended')))
})

function runningTurn(t, f, env = {}) {
  const child = spawn(process.execPath, [cli, 'run', 'turn', 'codex', ...board], {
    cwd:f.root, env:{...f.env, ...env}, stdio:['ignore','ignore','inherit'],
  })
  const done = once(child, 'exit')
  t.after(() => child.kill())
  return {child, done}
}

async function waitForRecord(f, count) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (f.records({polling:true}).length >= count) return
    await delay(10)
  }
  assert.fail('Codex stub did not receive stdin')
}

test('inbox polling waits for a complete stub record without hiding broken lines', t => {
  const f = fixture(t)
  const polling = () => f.records({polling:true})
  writeFileSync(f.env.CODEX_REPORT, '')
  assert.deepEqual(polling(), [])
  writeFileSync(f.env.CODEX_REPORT, '{"id":1}\n{"id":')
  assert.deepEqual(polling(), [{id:1}])
  assert.throws(() => f.records(), SyntaxError)
  writeFileSync(f.env.CODEX_REPORT, '{"id":1}\n{"id":2}\n')
  assert.deepEqual(polling(), [{id:1},{id:2}])
  writeFileSync(f.env.CODEX_REPORT, 'broken\n')
  assert.throws(polling, SyntaxError)
})

test('concurrent supervisors claim one delivery, and later turns recover a stale claim', {timeout:15000}, async t => {
  const f = fixture(t)
  const {get, post} = await ui(t, f)

  const current = runningTurn(t, f, {CODEX_DELAY:'900'})
  await waitForRecord(f, 1)
  const stale = question()
  await post(stale)
  assert.equal(questions(await get())[0].status, 'pending')
  assert.equal(f.records()[0].input, '')
  assert.deepEqual(await current.done, [0, null])

  const crashed = runningTurn(t, f, {CODEX_DELAY:'5000'})
  await waitForRecord(f, 2)
  assert.match(f.records()[1].input, new RegExp(stale.id))
  crashed.child.kill('SIGKILL')
  assert.deepEqual(await crashed.done, [null, 'SIGKILL'])
  assert.equal(questions(await get())[0].status, 'pending')
  const orphan = Number(readFileSync(join(f.ticketPath, 'claim-1', 'child'), 'utf8'))
  const overlapping = runningTurn(t, f)
  assert.deepEqual(await overlapping.done, [0, null])
  assert.equal(f.records()[2].input, '')
  process.kill(orphan, 'SIGKILL')
  for (let attempt = 0; attempt < 150; attempt++) {
    try { process.kill(orphan, 0) } catch (error) {
      if (error.code !== 'ESRCH') throw error
      break
    }
    await delay(10)
  }

  const first = runningTurn(t, f, {CODEX_DELAY:'400'})
  const second = runningTurn(t, f, {CODEX_DELAY:'400'})
  await waitForRecord(f, 5)
  assert.deepEqual(await Promise.all([first.done, second.done]), [[0, null], [0, null]])
  assert.equal(f.records().slice(3).filter(record => record.input.includes(stale.id)).length, 1)
  assert.equal(questions(await get())[0].status, 'delivered')
})
