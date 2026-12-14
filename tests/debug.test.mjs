import assert from 'node:assert/strict'
import { cpSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../crew.mjs', import.meta.url))
const debugScript = fileURLToPath(new URL('../debug.mjs', import.meta.url))
const originalPath = process.env.PATH ?? ''
const outcome = { status: 'verified', outcome: 'Checked the project outcome', evidence: 'Private verification evidence', next: 'Review the diff', blocker: null }

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'crew-debug-'))
  writeFileSync(path.join(root, 'debug.mjs'), readFileSync(debugScript))
  cpSync(new URL('../tools', import.meta.url), path.join(root, 'tools'), { recursive: true })
  const bin = path.join(root, 'bin')
  mkdirSync(bin)
  mkdirSync(path.join(root, 'core'))
  mkdirSync(path.join(root, '.crew'))
  const contents = {
    'core/AGENTS.md': 'instruction secret\u001b[2Jone\nline two\n',
    'core/constitution.md': 'agreement secret\n',
    '.crew/goal.md': 'Improve this project',
    'AGENTS.md': 'project rules\n',
    '.crew/config.json': '{"name":"fixture"}\n',
  }
  for (const [relative, text] of Object.entries(contents)) {
    const target = path.join(root, relative)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, text)
  }
  const capturePath = path.join(root, 'captured.json')
  const fake = `#!/usr/bin/env node
const fs = require('node:fs')
const captured = { args: process.argv.slice(2), cwd: process.cwd(), input: fs.readFileSync(0, 'utf8') }
fs.writeFileSync(process.env.CAPTURE_PATH, JSON.stringify(captured))
process.stderr.write('RAW_DIAGNOSTIC_SECRET\\n')
const emit = event => process.stdout.write(JSON.stringify(event) + '\\n')
if (process.env.FAKE_MODE === 'success') {
  emit({ type: 'item.completed', item: { type: 'reasoning', text: 'HIDDEN_REASONING_SECRET' } })
  emit({ type: 'item.completed', item: { type: 'agent_message', text: 'Public answer\\nwith second line\\u001b[31m!' } })
  emit({ type: 'turn.completed' })
} else if (process.env.FAKE_MODE === 'outcome') {
  emit({ type: 'item.completed', item: { type: 'agent_message', text: process.env.FAKE_OUTCOME } })
  emit({ type: 'turn.completed', usage: process.env.FAKE_USAGE ? JSON.parse(process.env.FAKE_USAGE) : undefined })
} else if (process.env.FAKE_MODE === 'failed') {
  emit({ type: 'item.completed', item: { type: 'agent_message', text: 'Completed but failed' } })
  emit({ type: 'turn.failed', error: 'HIDDEN_ERROR_SECRET' })
} else {
  emit({ type: 'item.completed', item: { type: 'reasoning', text: 'HIDDEN_REASONING_SECRET' } })
  emit({ type: 'turn.completed' })
}
if (process.env.FAKE_MODE === 'nonzero') process.exitCode = 7
`
  const codex = path.join(bin, 'codex')
  writeFileSync(codex, fake, { mode: 0o755 })
  chmodSync(codex, 0o755)
  return { root, bin, capturePath, contents }
}

function runDebug(fx, mode, task = 'task secret\nfollow-up line') {
  return spawnSync(process.execPath, [path.join(fx.root, 'debug.mjs')], {
    cwd: fx.root,
    env: {
      ...process.env,
      PATH: `${fx.bin}:${originalPath}`,
      CAPTURE_PATH: fx.capturePath,
      FAKE_MODE: mode,
      CREW_SESSION: 'TEST-001',
      CREW_AGENT: 'Debug-Test',
      CREW_MODEL: 'gpt-6-luna',
    },
    input: task,
    encoding: 'utf8',
  })
}

test('forwards the labeled instruction block and task and logs only sanitized public output privately', () => {
  const fx = fixture()
  try {
    const task = 'task secret\nfollow-up line\u001b[2J'
    const result = runDebug(fx, 'success', task)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, 'Public answer\nwith second line!\n')
    assert.equal(result.stderr, '')

    const captured = JSON.parse(readFileSync(fx.capturePath, 'utf8'))
    assert.deepEqual(captured.args, ['exec', '--ephemeral', '--sandbox', 'read-only', '--json', '-m', 'gpt-6-luna', '-'])
    const expectedInstructions = [
      '--- core/AGENTS.md ---\n' + fx.contents['core/AGENTS.md'],
      '--- core/constitution.md ---\n' + fx.contents['core/constitution.md'],
      '--- AGENTS.md ---\n' + fx.contents['AGENTS.md'],
      '--- .crew/config.json ---\n' + fx.contents['.crew/config.json'],
    ].join('\n')
    assert.equal(captured.input, `=== CREW INSTRUCTIONS ===\n${expectedInstructions}\n=== TASK ===\n${task}`)

    const debugDir = path.join(fx.root, '.crew', 'debug')
    const logPath = path.join(debugDir, 'TEST-001.log')
    const log = readFileSync(logPath, 'utf8')
    for (const expected of ['INSTRUCTIONS', 'PROMPT', 'RESPONSE', 'instruction secretone\nline two', 'task secret\nfollow-up line', 'Public answer\nwith second line!', 'agent=Debug-Test', 'model=gpt-6-luna']) {
      assert.ok(log.includes(expected), `missing ${JSON.stringify(expected)} in log`)
    }
    for (const hidden of ['HIDDEN_REASONING_SECRET', 'RAW_DIAGNOSTIC_SECRET', 'HIDDEN_ERROR_SECRET', '\u001b[31m', '\u001b[2J']) {
      assert.ok(!result.stdout.includes(hidden))
      assert.ok(!log.includes(hidden))
    }
    assert.equal(statSync(debugDir).mode & 0o777, 0o700)
    assert.equal(statSync(logPath).mode & 0o777, 0o600)
  } finally {
    rmSync(fx.root, { recursive: true, force: true })
  }
})

test('fails closed when the CLI reports a failed turn', () => {
  const fx = fixture()
  try {
    const result = runDebug(fx, 'failed')
    assert.equal(result.status, 1)
    assert.equal(result.stderr, 'Crew debug failed.\n')
    assert.ok(!result.stderr.includes('HIDDEN_ERROR_SECRET'))
    assert.ok(!result.stderr.includes('RAW_DIAGNOSTIC_SECRET'))
    assert.ok(!result.stdout.includes('HIDDEN_ERROR_SECRET'))
    const log = readFileSync(path.join(fx.root, '.crew', 'debug', 'TEST-001.log'), 'utf8')
    assert.ok(log.includes('Completed but failed'))
    assert.ok(log.includes('=== ERROR '))
  } finally {
    rmSync(fx.root, { recursive: true, force: true })
  }
})

test('fails closed for a nonzero CLI exit and a missing completed response', () => {
  for (const mode of ['nonzero', 'missing']) {
    const fx = fixture()
    try {
      const result = runDebug(fx, mode)
      assert.equal(result.status, 1, mode)
      assert.ok(!result.stdout.includes('HIDDEN_REASONING_SECRET'))
      assert.ok(!result.stderr.includes('RAW_DIAGNOSTIC_SECRET'))
      assert.ok(readFileSync(path.join(fx.root, '.crew', 'debug', 'TEST-001.log'), 'utf8').includes('=== ERROR '))
    } finally {
      rmSync(fx.root, { recursive: true, force: true })
    }
  }
})

test('evolution forwards the project goal and assigned identity to a workspace-limited turn', t => {
  const fx = fixture()
  t.after(() => rmSync(fx.root, { recursive: true, force: true }))
  mkdirSync(path.join(fx.root, '.crew/history'))
  writeFileSync(path.join(fx.root, '.crew/history/tasks.jsonl'), '')
  const run = spawnSync(process.execPath, ['debug.mjs', '--evolve'], {
    cwd: fx.root, encoding: 'utf8',
    env: { ...process.env, PATH: fx.bin + ":" + path.dirname(process.execPath), CAPTURE_PATH: fx.capturePath,
      CREW_EVOLVING: '1', FAKE_MODE: 'outcome', FAKE_OUTCOME: JSON.stringify(outcome), CREW_SESSION: 'SELF', CREW_AGENT: 'Lead', CREW_MODEL: 'gpt-6-luna' }
  })
  assert.equal(run.status, 0, run.stderr)
  const { args, input } = JSON.parse(readFileSync(fx.capturePath))
  assert.ok(args.includes('workspace-write'))
  assert.match(input, /CREW_SESSION=SELF CREW_AGENT=Lead CREW_MODEL=gpt-6-luna/)
  assert.match(input, /Improve this project/)
  const live = readFileSync(path.join(fx.root, '.crew/live.log'), 'utf8')
  assert.match(live, /SELF  Lead  listen  MODEL gpt-6-luna MESSAGE Evolution turn verified/)
  assert.doesNotMatch(live, /instruction secret|RAW_DIAGNOSTIC_SECRET/)
})

test('evolve uses the authoritative goal, assigned role, and logs without changing the code cwd', t => {
  const fx = fixture()
  t.after(() => rmSync(fx.root, { recursive: true, force: true }))
  const code = path.join(fx.root, 'code')
  mkdirSync(code)
  const state = path.join(fx.root, 'state')
  mkdirSync(state)
  const env = {
    ...process.env,
    PATH: fx.bin + path.delimiter + path.dirname(process.execPath),
    CAPTURE_PATH: fx.capturePath,
    FAKE_MODE: 'outcome',
    FAKE_OUTCOME: JSON.stringify(outcome),
    CREW_SESSION: 'SHARED',
    CREW_AGENT: 'Lead',
    CREW_MODEL: 'test-model',
  }
  delete env.CREW_EVOLVING
  const crew = (...args) => spawnSync(process.execPath, [cli, ...args], {
    cwd: code, env, encoding: 'utf8',
  })
  const init = crew('init', '--state-root', '../state', 'Shared project purpose')
  assert.equal(init.status, 0, init.stderr)
  writeFileSync(path.join(code, 'AGENTS.md'), 'Code worktree instructions')
  writeFileSync(path.join(state, '.crew/goal.md'), 'Authoritative goal')
  writeFileSync(path.join(state, '.crew/agents/Lead.md'), 'Authoritative role')
  const result = crew('evolve', '--state-root', '../state')
  assert.equal(result.status, 0, result.stderr)
  const captured = JSON.parse(readFileSync(fx.capturePath, 'utf8'))
  assert.equal(captured.cwd, realpathSync(code))
  assert.ok(captured.args.includes('workspace-write'))
  assert.ok(!captured.args.includes('--add-dir'))
  for (const text of ['Code worktree instructions', 'Authoritative goal', 'Authoritative role', 'Shared project purpose', '--state-root']) {
    assert.ok(captured.input.includes(text))
  }
  const live = readFileSync(path.join(state, '.crew/live.log'), 'utf8')
  const debug = readFileSync(path.join(state, '.crew/debug/SHARED.log'), 'utf8')
  assert.match(live, /SHARED  Lead  listen  MODEL test-model MESSAGE Evolution turn verified/)
  assert.doesNotMatch(live, /Authoritative goal|Authoritative role|Shared project purpose|Private verification evidence/)
  assert.match(debug, /Authoritative role/)
  assert.equal(existsSync(path.join(code, '.crew')), false)
})

test('evolution records outcomes and changes approach after the same blocker', t => {
  const fx = fixture()
  t.after(() => rmSync(fx.root, { recursive: true, force: true }))
  const env = {
    ...process.env,
    PATH: fx.bin + path.delimiter + path.dirname(process.execPath),
    CAPTURE_PATH: fx.capturePath,
    CREW_SESSION: 'CONTINUE',
    CREW_AGENT: 'Supervisor',
  }
  delete env.CREW_EVOLVING
  delete env.CREW_MODEL
  const crew = (args, overrides = {}) => spawnSync(process.execPath, [cli, ...args], {
    cwd: fx.root, env: { ...env, ...overrides }, encoding: 'utf8',
  })
  const configPath = path.join(fx.root, '.crew/config.json')
  writeFileSync(configPath, JSON.stringify({
    name: 'Project', framework: readFileSync(new URL('../VERSION', import.meta.url), 'utf8').trim(),
    evolution: { model: 'test-sol', visualQaModel: 'test-terra' },
  }))
  assert.equal(crew(['init']).status, 0)
  const history = path.join(fx.root, '.crew/history/tasks.jsonl')
  const existing = { id: 'legacy', task: 'Previous task', status: 'resolved', evidence: 'Existing evidence',
    agents: { Supervisor: null }, lesson: null, reuses: [] }
  writeFileSync(history, JSON.stringify(existing))

  const blocked = { status: 'blocked', outcome: 'Fixture unavailable', evidence: 'First check failed',
    next: 'Find a supported fixture', blocker: 'fixture-missing' }
  const evolve = (result, overrides) => crew(['evolve'], { FAKE_MODE: 'outcome', FAKE_OUTCOME: JSON.stringify(result), ...overrides })
  const prior = () => JSON.parse(readFileSync(fx.capturePath, 'utf8'))
  assert.equal(evolve(blocked).status, 2)
  assert.equal(prior().args.at(-2), 'test-sol')
  assert.match(prior().input, /test-terra/)
  assert.doesNotMatch(prior().input, /Previous checkpoint data/)
  assert.equal(evolve(blocked).status, 2)
  assert.match(prior().input, /Find a supported fixture/)
  assert.doesNotMatch(prior().input, /last two turns hit the same blocker/)
  const usage = { input_tokens: 120, cached_input_tokens: 50, output_tokens: 17 }
  const success = evolve({ ...outcome, status: 'complete' }, {
    CREW_MODEL: 'assigned-model',
    FAKE_USAGE: JSON.stringify(usage),
  })
  assert.equal(success.status, 0, success.stderr)
  assert.equal(prior().args.at(-2), 'assigned-model')
  assert.match(prior().input, /last two turns hit the same blocker/)
  assert.match(prior().input, /materially different/)
  assert.match(prior().input, /Leave changes for independent review/)
  const records = readFileSync(history, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.deepEqual(records[0], existing)
  assert.deepEqual(records.slice(1).map(record => [record.status, record.evolution.model]), [
    ['blocked', 'test-sol'], ['blocked', 'test-sol'], ['resolved', 'assigned-model'],
  ])
  assert.ok(records.slice(1).every(record => Number.isSafeInteger(record.evolution.durationMs)))
  assert.equal(records[1].evolution.usage, null)
  assert.deepEqual(records[3].evolution.usage, {
    ...usage, cache_write_input_tokens: null, reasoning_output_tokens: null,
  })
  const report = crew(['report']).stdout
  assert.match(report, /resolved 2 · blocked 2/)
  assert.match(report, /Tokens · input 120 · cached input 50 · output 17/)
  assert.match(report, /assigned-model|USD unknown/)
  rmSync(fx.capturePath)
  const alreadyDone = evolve(outcome)
  assert.equal(alreadyDone.status, 0)
  assert.match(alreadyDone.stdout, /already recorded the goal as complete/)
  assert.equal(existsSync(fx.capturePath), false)

  writeFileSync(path.join(fx.root, '.crew/goal.md'), 'A newly approved goal')
  const invalid = crew(['evolve'], { FAKE_MODE: 'success' })
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /requires a JSON outcome/)
  const latest = readFileSync(history, 'utf8').trim().split('\n').at(-1)
  assert.equal(JSON.parse(latest).evolution.blocker, 'invalid-outcome')
  assert.doesNotMatch(readFileSync(path.join(fx.root, '.crew/live.log'), 'utf8'), /Private verification evidence|Public answer|Fixture unavailable/)
})
