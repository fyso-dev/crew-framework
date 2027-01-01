import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { formatDefrag, readDefrag, runBlocks, startDefrag } from '../src/defrag.js'

const plan = {
  type: 'plan', files: ['a.js', 'b.js'], checks: [['npm', 'test'], ['npm', 'test']], workflow: {},
}
const attempt = { type: 'attempt', stage: 'executing', attempt: 1 }
const scope = { type: 'scope', files: ['a.js'] }
const check = { type: 'check', command: ['npm', 'test'] }
const checked = { type: 'checked', command: ['npm', 'test'] }
const states = (...history) => runBlocks([plan, ...history]).map(block => block.state[0]).join('')
const block = state => ({ kind: 'file', label: 'x', state })
const run = (id, blocks = [block('done')], status = 'active') =>
  ({ id, status, attempt: 1, blocks, time: '2026-01-01T00:00:00Z' })

function assertFits(frame, columns, rows) {
  const lines = frame.split('\n')
  assert.ok(lines.length <= rows, frame)
  for (const line of lines) assert.ok([...line].length <= columns, line)
}

test('blocks follow the plan and the recorded steps', () => {
  assert.deepEqual(runBlocks([plan]).map(item => item.kind), ['plan', 'file', 'file', 'check', 'check', 'review'])
  assert.deepEqual(runBlocks([{ ...plan, workflow: undefined }]).map(item => item.kind), ['file', 'file', 'check', 'check'])
  assert.deepEqual(runBlocks([]), [])
  assert.equal(states(), 'pppppp')
  assert.equal(states({ type: 'planning' }), 'appppp')
  assert.equal(states(attempt, scope), 'dapppp')
  assert.equal(states(attempt, scope, { type: 'scope', files: ['b.js'] }), 'dpappp')
  assert.equal(states(attempt, scope, { type: 'verifying' }), 'dddppp')
  assert.equal(states(attempt, check, checked, check), 'ddddap')
  assert.equal(states(attempt, check, checked, check, checked, { type: 'reviewing' }), 'ddddda')
  assert.equal(states(attempt, { type: 'review' }), 'dddddd')
  assert.equal(states(attempt, { type: 'publication', status: 'merged' }), 'dddddd')
})

test('failures last until the next attempt', () => {
  const failed = [attempt, check, checked, check, { type: 'check-failed', checkNumber: 2 }]
  assert.equal(states(...failed, { type: 'paused', reason: 'check-exhausted' }), 'ddddfp')
  assert.equal(states(...failed, { type: 'worker-preparing' }), 'ddddfp')
  assert.equal(states(...failed, attempt), 'dppppp')
  const rejected = [attempt, { type: 'reviewing' }, { type: 'review-verdict', verdict: 'changes-requested' }]
  assert.equal(states(...rejected), 'dddppf')
  assert.equal(states(...rejected, attempt), 'dppppp')
  assert.equal(states({ type: 'workspace' }, { type: 'planning' }, { type: 'failed' }), 'fppppp')
  assert.equal(states({ type: 'failed' }), 'pppppp')
  assert.equal(states({ type: 'planning' }, { type: 'failed' }), 'pppppp')
  assert.equal(states({ type: 'worker-preparing' }, { type: 'failed' }), 'dppppp')
  assert.equal(states(attempt, { type: 'failed' }), 'dppppp')
  assert.equal(states(attempt, scope, { type: 'failed' }), 'dfpppp')
  assert.equal(states(attempt, scope, { type: 'paused', reason: 'scope' }), 'dfpppp')
  assert.equal(states(attempt, scope, { type: 'paused', reason: 'operator' }), 'dppppp')
  assert.equal(states(attempt, scope, { type: 'interrupted' }), 'dppppp')
  assert.equal(states(attempt, { type: 'reviewing' }, { type: 'paused', reason: 'provider-error' }), 'dddppp')
})

test('frame shows counts, cells, status and recorded progress', () => {
  const frame = formatDefrag([
    run('old', [block('done'), block('pending')], 'review'),
    run('live', [block('active'), block('failed')]),
    run('held', [], 'paused'),
  ])
  const lines = frame.split('\n')
  assert.match(lines[0], /CREW DEFRAG · activas: 1 · en espera: 1 · terminadas: 1/)
  assert.match(lines[1], /^live +▓× En ejecución · intento 1$/)
  assert.match(frame, /Lista para revisar/)
  assert.match(frame, /█ listo {2}▓ en curso {2}░ pendiente {2}× falló/)
  assert.match(lines.at(-1), / 25%$/)
  assert.match(formatDefrag([]), /Avance .* —$/)
  const colored = formatDefrag([run('a')], { color: true })
  assert.match(colored, /\x1b\[32m█\x1b\[0m/)
  assertFits(colored.replace(/\x1b\[\d+m/g, ''), 80, 24)
})

test('narrow terminals group cells without hiding failures or activity', () => {
  const blocks = Array.from({ length: 100 }, () => block('done'))
  blocks[50] = block('failed')
  blocks[51] = block('active')
  for (const columns of [1, 10, 20, 40]) {
    const frame = formatDefrag([run('a-very-long-run-identifier', blocks)], { columns })
    assertFits(frame, columns, 24)
    if (columns > 1) {
      const line = frame.split('\n')[1]
      assert.match(line, /×/)
      assert.match(line, /▓/)
    }
  }
})

test('grouped markers only show states present in their group', () => {
  const blocks = Array.from({ length: 8 }, () => block('done'))
  blocks[4] = block('failed')
  blocks[5] = block('active')
  for (const columns of [4, 5, 6, 7]) {
    const bar = formatDefrag([run('id', blocks)], { columns }).split('\n')[1]
    assert.match(bar, /×▓|▓×/, bar)
  }
  // Four cells over eight blocks: only the group holding both is split.
  assert.match(formatDefrag([run('a', blocks)], { columns: 6 }).split('\n')[1], /^a █×▓█$/)
})

test('wide characters are measured as two columns', () => {
  const width = line => [...line].reduce((sum, char) => sum + (char === '漢' ? 2 : 1), 0)
  for (const columns of [4, 12, 30, 80]) {
    const frame = formatDefrag([run('漢'.repeat(40)), run('a')], { columns })
    for (const line of frame.split('\n')) assert.ok(width(line) <= columns, line)
  }
})

test('files are matched by their recorded path, not by their label', () => {
  const blocks = runBlocks([
    { type: 'plan', files: ['ab.js', 'a\tb.js'], checks: [] }, attempt, { type: 'scope', files: ['ab.js'] },
  ])
  assert.deepEqual(blocks.map(item => item.state), ['active', 'pending'])
})

test('many runs respect the height, keep active ones and count the rest', () => {
  const runs = Array.from({ length: 30 }, (_, index) => run('done-' + index, undefined, 'review'))
  runs.push(run('live'))
  for (const rows of [1, 2, 3, 4, 8]) assertFits(formatDefrag(runs, { rows }), 80, rows)
  const frame = formatDefrag(runs, { rows: 8 })
  assert.match(frame.split('\n')[1], /^live/)
  assert.match(frame, /\+27 sin mostrar/)
  assert.match(formatDefrag(runs, { rows: 1 }), /31 sin mostrar/)
  assert.equal(formatDefrag(runs, { rows: 1, columns: 12 }), '+31')
})

test('control characters never reach the screen', () => {
  const frame = formatDefrag([run('a\x1b[2J\n\u2028\u202eb')])
  assert.doesNotMatch(frame.replaceAll('\n', ''), /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u)
  assert.equal(frame.split('\n').length, 4)
  assert.equal(runBlocks([{ type: 'plan', files: ['a\x1b.js'], checks: [] }])[0].label, 'a.js')
})

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'crew-defrag-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const record = (id, hoursAgo, ...history) => writeFileSync(join(directory, id + '.jsonl'),
    history.map(event => JSON.stringify({ time: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(), ...event }) + '\n').join(''))
  return { directory, record }
}

test('reads recent runs and skips unreadable ones', t => {
  const { directory, record } = fixture(t)
  record('live', 23, plan, attempt)
  record('stale', 25, plan, attempt)
  record('done', 0.5, plan, { type: 'review' })
  record('gone', 2, plan, { type: 'review' })
  record('broken', 0, plan)
  mkdirSync(join(directory, 'broken'))
  writeFileSync(join(directory, 'broken', 'state.json'), '{')
  const runs = readDefrag({ directory }, new Date())
  assert.deepEqual(runs.map(item => item.id), ['done', 'live'])
  assert.equal(runs[1].status, 'active')
  assert.equal(runs[1].stage, 'executing')
})

test('a reviewed delivery run is finished whatever its publication says', t => {
  const { directory, record } = fixture(t)
  for (const [id, hoursAgo] of [['recent', 0.5], ['old', 2]]) {
    record(id, hoursAgo, plan, { type: 'review' })
    mkdirSync(join(directory, id))
    writeFileSync(join(directory, id, 'state.json'), JSON.stringify({
      task: { id, delivery: {} }, phase: 'review', publication: { status: 'pending' },
    }))
  }
  const runs = readDefrag({ directory }, new Date())
  assert.deepEqual(runs.map(item => [item.id, item.status]), [['recent', 'pending']])
  assert.match(formatDefrag(runs), /en espera: 0 · terminadas: 1/)
})

test('an active CI repair counts as active and sorts first', t => {
  const { directory, record } = fixture(t)
  record('held', 0, plan, { type: 'paused', reason: 'operator' })
  record('repair', 0.1, plan, { type: 'review' }, attempt)
  mkdirSync(join(directory, 'repair'))
  writeFileSync(join(directory, 'repair', 'state.json'), JSON.stringify({
    task: { id: 'repair', delivery: {} }, phase: 'active', repair: {},
  }))
  const runs = readDefrag({ directory }, new Date())
  assert.equal(runs.find(item => item.id === 'repair').status, 'active')
  const frame = formatDefrag(runs)
  assert.match(frame, /activas: 1 · en espera: 1 · terminadas: 0/)
  assert.match(frame.split('\n')[1], /^repair/)
})

test('two columns keep the marker of a single failed or active block', () => {
  for (const [state, mark] of [['failed', '×'], ['active', '▓']]) {
    assert.equal(formatDefrag([run('id', [block(state)])], { columns: 2 }).split('\n')[1], mark)
  }
})

test('cells group further to keep the status and attempt whole', () => {
  const blocks = Array.from({ length: 10 }, () => block('done'))
  const line = formatDefrag([run('fourteen-chars', blocks)], { columns: 40 }).split('\n')[1]
  assert.equal(line, 'fourteen-cha… █ En ejecución · intento 1')
})

test('an exact percentage is not rounded down', () => {
  const blocks = Array.from({ length: 100 }, (_, index) => block(index < 29 ? 'done' : 'pending'))
  assert.match(formatDefrag([run('a', blocks)]), / 29%$/)
})

test('non-TTY output does not wait for a stalled reconciliation', async t => {
  const { directory } = fixture(t)
  const stalled = () => new Promise(() => {})
  // Without a signal the time limit releases the wait; with one, aborting does.
  for (const signal of [undefined, AbortSignal.abort()]) {
    const writes = []
    const output = { write: text => writes.push(text) }
    assert.equal(await startDefrag({ directory }, { output, signal, reconcile: stalled }), 0)
    assert.equal(writes.length, 1)
    assert.match(writes[0], /^CREW DEFRAG/)
  }
})

test('abort does not wait for an unresolved reconciliation', async t => {
  const { directory } = fixture(t)
  const abort = new AbortController()
  const writes = []
  const output = { isTTY: true, write: text => writes.push(text) }
  const code = await startDefrag({ directory }, {
    output, signal: abort.signal, reconcile: () => new Promise(() => setImmediate(() => abort.abort())),
  })
  assert.equal(code, 0)
  assert.equal(writes.at(-1), '\x1b[?25h\x1b[?1049l')
})

test('non-TTY output is a single plain frame', async t => {
  const { directory, record } = fixture(t)
  record('live', 0, plan, attempt)
  const writes = []
  let calls = 0
  const code = await startDefrag({ directory }, {
    output: { write: text => writes.push(text) }, reconcile: () => { calls++ },
  })
  assert.equal(code, 0)
  assert.equal(calls, 1)
  assert.equal(writes.length, 1)
  assert.match(writes[0], /^CREW DEFRAG/)
  assert.doesNotMatch(writes[0], /\x1b/)
})

test('abort restores the screen and reconciliation is throttled', async t => {
  const { directory } = fixture(t)
  const listeners = () => [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')]
  const before = listeners()
  const abort = new AbortController()
  const writes = []
  let calls = 0
  const output = {
    isTTY: true,
    write(text) {
      writes.push(text)
      if (writes.length === 4) abort.abort()
    },
  }
  assert.equal(await startDefrag({ directory }, {
    output, signal: abort.signal, interval: 1, reconcile: () => { calls++ },
  }), 0)
  assert.equal(writes[0], '\x1b[?1049h\x1b[?25l')
  assert.equal(writes.at(-1), '\x1b[?25h\x1b[?1049l')
  assert.equal(calls, 1)
  assert.deepEqual(listeners(), before)
})

test('a signal or a drawing error also restores the screen', async t => {
  const { directory } = fixture(t)
  const writes = []
  const output = {
    isTTY: true,
    write(text) {
      writes.push(text)
      // Call only the added handler: emitting SIGINT would also stop the test runner.
      if (writes.length === 2) process.listeners('SIGINT').at(-1)()
    },
  }
  assert.equal(await startDefrag({ directory }, { output }), 0)
  assert.equal(writes.at(-1), '\x1b[?25h\x1b[?1049l')
  const failed = []
  await assert.rejects(startDefrag(null, { output: { isTTY: true, write: text => failed.push(text) } }), TypeError)
  assert.equal(failed.at(-1), '\x1b[?25h\x1b[?1049l')
})

test('a signal releases the plain frame and leaves no listeners', async t => {
  const { directory } = fixture(t)
  const before = process.listenerCount('SIGTERM')
  const writes = []
  const code = await startDefrag({ directory }, {
    output: { write: text => writes.push(text) },
    reconcile: () => new Promise(() => setImmediate(() => process.listeners('SIGTERM').at(-1)())),
  })
  assert.equal(code, 0)
  assert.equal(writes.length, 1)
  assert.equal(process.listenerCount('SIGTERM'), before)
})

test('without recorded blocks the progress line draws no cells', () => {
  assert.equal(formatDefrag([], { columns: 80, rows: 24 }).split('\n').at(-1), 'Avance sin datos —')
})

test('a recorded merge is the fallback when the saved state is missing', t => {
  const { directory, record } = fixture(t)
  record('merged', 0, plan, attempt, { type: 'review' }, { type: 'publication', status: 'merged' })
  const [result] = readDefrag({ directory })
  assert.equal(result.status, 'merged')
  assert.equal(result.finished, true)
})
