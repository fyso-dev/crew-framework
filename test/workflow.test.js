import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { captureCandidate } from '../src/candidate.js'

const verifyImplementation = "if (require('node:fs').readFileSync('app.txt', 'utf8') !== 'implemented') process.exit(1)"
const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))
const fake = String.raw`
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs')
const { basename } = require('node:path')
const [file, ...args] = process.argv.slice(1)
const name = basename(file)
const emit = event => console.log(JSON.stringify(event))
function run(prompt) {
  appendFileSync(process.env.CREW_TEST_TRACE, JSON.stringify({ name, args, prompt, cwd: process.cwd() }) + '\n')
  const scenario = process.env.CREW_TEST_SCENARIO
  if (args.includes('auth')) {
    return emit({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' })
  }
  if (args.includes('read-only')) {
    emit({ type: 'item.completed', item: { type: 'reasoning', text: 'private reasoning' } })
    emit({ type: 'item.completed', item: { type: 'agent_message', phase: 'commentary', text: 'private progress' } })
    emit({ type: 'item.completed', item: { type: 'command_execution', aggregated_output: 'private command output' } })
    if (scenario === 'dirty-planner') writeFileSync('app.txt', 'premature edit')
    if (scenario !== 'missing-plan') {
      emit({ type: 'item.completed', item: { type: 'agent_message', text: 'private interim message' } })
      emit({ type: 'item.completed', item: { type: 'agent_message', text: 'Inspect then update app.txt.' } })
    }
    return emit({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10 } })
  }
  if (scenario === 'scope' && readFileSync('app.txt', 'utf8') === 'baseline') writeFileSync('outside.txt', 'outside')
  writeFileSync('app.txt', 'implemented')
  if (scenario === 'untracked') writeFileSync('new.bin', Buffer.from([0, 255]))
  emit(name === 'codex' ? { type: 'turn.completed' } : {
    type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.0312,
    usage: { input_tokens: 12, cache_read_input_tokens: 8, cache_creation_input_tokens: 5, output_tokens: 7 },
  })
}
if (args.includes('auth')) {
  run('')
} else {
  let prompt = ''
  process.stdin.setEncoding('utf8').on('data', text => { prompt += text })
  process.stdin.on('end', () => run(prompt))
}
`

function fixture(t, scenario = 'success') {
  const root = mkdtempSync(join(tmpdir(), 'crew-workflow-test-'))
  const repo = join(root, 'repo')
  const bin = join(root, 'bin')
  const contract = join(root, 'task.json')
  const trace = join(root, 'trace.jsonl')
  const directory = join(repo, '.git', 'crew-runs')
  mkdirSync(repo)
  mkdirSync(bin)
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' })
  t.after(() => {
    try {
      for (const entry of git('worktree', 'list', '--porcelain', '-z').split('\0')) {
        if (entry.startsWith('worktree ') && basename(entry).startsWith('crew-flow-')) {
          git('worktree', 'remove', '--force', entry.slice('worktree '.length))
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  git('init', '-b', 'main')
  writeFileSync(join(repo, 'app.txt'), 'baseline')
  git('add', 'app.txt')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgSign=false', 'commit', '-m', 'Baseline')
  for (const name of ['codex', 'claude']) {
    writeFileSync(join(bin, name), '#!' + process.execPath + '\n' + fake, { mode: 0o700 })
  }

  function crew(...args) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: repo, encoding: 'utf8', timeout: 8000,
      env: { ...process.env, PATH: bin + delimiter + process.env.PATH, CREW_TEST_TRACE: trace, CREW_TEST_SCENARIO: scenario },
    })
    assert.ifError(result.error)
    return result
  }
  return {
    crew,
    git,
    run(workflow = {}, id = 'flow', checkScript = verifyImplementation) {
      writeFileSync(contract, JSON.stringify({
        id, title: 'Update app', files: scenario === 'untracked' ? ['app.txt', 'new.bin'] : ['app.txt'],
        checks: [[process.execPath, '-e', checkScript]],
        workflow: { criteria: ['app.txt contains implemented'], ...workflow },
      }))
      return crew('run', contract)
    },
    state: () => JSON.parse(readFileSync(join(directory, 'flow', 'state.json'), 'utf8')),
    events: () => readFileSync(join(directory, 'flow.jsonl'), 'utf8'),
    calls: () => existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse) : [],
  }
}

function succeeded(result) {
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.stdout
}

test('supervised workflow persists a clean plan and starts the worker only after approval', t => {
  const { crew, run, state, calls, events } = fixture(t)
  succeeded(run())
  const pending = state()
  const { cwd } = pending.workspace
  assert.equal(pending.phase, 'awaiting-approval')
  assert.equal(pending.plan, 'Inspect then update app.txt.')
  assert.equal(pending.task.workflow.maxAttempts, 2)
  assert.deepEqual(pending.task.workflow.reviewer, { provider: 'codex', model: 'gpt-6.2-sol', sandbox: 'read-only' })
  assert.equal(calls().length, 1)
  assert.equal(calls()[0].cwd, cwd)
  assert.deepEqual(calls()[0].args, ['exec', '--sandbox', 'read-only', '--ephemeral', '--json', '--model=gpt-6.2-sol', '-'])
  assert.match(calls()[0].prompt, /app\.txt contains implemented/)
  assert.match(succeeded(crew('watch', 'flow')), /workflow-plan +Inspect then update app\.txt\./)
  assert.match(succeeded(crew('status')), /awaiting-approval/)
  assert.doesNotMatch(events(), /private |"type":"check"/)
  assert.equal(crew('resume', 'flow').status, 1)

  const app = join(cwd, 'app.txt')
  writeFileSync(app, 'changed before approval')
  const blocked = crew('approve', 'flow')
  assert.equal(blocked.status, 1)
  assert.match(blocked.stderr, /cambios previos.*app\.txt/)
  assert.equal(state().phase, 'awaiting-approval')
  assert.equal(calls().length, 1)
  writeFileSync(app, 'baseline')
  succeeded(crew('steer', 'flow', 'Keep the output lowercase.'))
  succeeded(crew('approve', 'flow'))
  assert.equal(state().planApproved, true)
  assert.equal(state().phase, 'review')
  assert.equal(readFileSync(app, 'utf8'), 'implemented')
  const [, worker] = calls()
  assert.equal(worker.cwd, cwd)
  assert.ok(worker.args.includes('workspace-write'))
  assert.ok(worker.args.includes('--model=gpt-6-luna'))
  assert.match(worker.prompt, /Inspect then update app\.txt\./)
  assert.match(worker.prompt, /app\.txt contains implemented/)
  assert.match(worker.prompt, /Keep the output lowercase\./)
  assert.equal(crew('approve', 'flow').status, 1)
  assert.equal(calls().length, 2)
})

test('auto workflow plans with Codex and uses the configured Claude worker', t => {
  const { crew, run, calls, state, events } = fixture(t)
  succeeded(run({ mode: 'auto', worker: { provider: 'claude' } }))
  const [planner, auth, worker] = calls()
  assert.ok(planner.args.includes('read-only'))
  assert.equal(auth.name, 'claude')
  assert.ok(auth.args.includes('auth'))
  assert.equal(worker.name, 'claude')
  assert.deepEqual(worker.args.slice(-2), ['--model', 'sonnet'])
  assert.equal(worker.cwd, planner.cwd)
  assert.equal(state().phase, 'review')
  assert.doesNotMatch(events(), /awaiting-approval/)
  const usage = succeeded(crew('usage', 'flow'))
  assert.match(usage, /codex\/gpt-6\.2-sol\s+100\s+40\s+10\s+—/)
  assert.match(usage, /claude\/sonnet\s+25\s+8\s+7\s+0\.0312/)
  assert.match(usage, /REGISTRADO\s+125\s+48\s+17\s+0\.0312/)
  assert.equal(crew('usage', '../invalid').status, 1)
})

for (const maxAttempts of [1, 2]) {
  test('retains approval and worktree after a scope pause with budget ' + maxAttempts, t => {
    const { run, crew, calls, state, events } = fixture(t, 'scope')
    succeeded(run({ maxAttempts }))
    assert.equal(crew('approve', 'flow').status, 1)
    assert.equal(state().phase, 'paused')
    assert.equal(state().planApproved, true)
    assert.doesNotMatch(events(), /"type":"check"/)
    const { cwd } = state().workspace
    rmSync(join(cwd, 'outside.txt'))
    succeeded(crew('steer', 'flow', 'Keep the existing implementation.'))
    const resumed = crew('resume', 'flow')
    if (maxAttempts === 1) {
      assert.equal(resumed.status, 1)
      assert.match(resumed.stderr, /workflow\.maxAttempts/)
      assert.equal(calls().length, 2)
    } else {
      succeeded(resumed)
      assert.equal(state().phase, 'review')
      assert.equal(calls().length, 3)
      assert.equal(calls()[2].cwd, cwd)
      assert.match(calls()[2].prompt, /Keep the existing implementation\./)
    }
  })
}

test('rejects invalid workflow contracts before preparing the worktree', t => {
  const { run, calls, git } = fixture(t)
  const initial = git('worktree', 'list', '--porcelain')
  const invalid = [
    [{ criteria: [' '] }, /workflow\.criteria/],
    [{ mode: 'manual' }, /workflow\.mode/],
    [{ worker: { provider: 'astra' } }, /Proveedor inválido/],
    [{ worker: { model: 'gpt-6-astra' } }, /Modelo de Codex inválido/],
    [{ planner: { model: 'gpt-6-luna' } }, /Configuración inválida en workflow/],
    [{ maxAttempts: 0 }, /workflow\.maxAttempts/],
    [{ maxAttempts: 6 }, /workflow\.maxAttempts/],
  ]
  for (const [index, [workflow, diagnostic]] of invalid.entries()) {
    const result = run(workflow, 'invalid-' + index)
    assert.equal(result.status, 1)
    assert.match(result.stdout, diagnostic)
  }
  assert.deepEqual(calls(), [])
  assert.equal(git('worktree', 'list', '--porcelain'), initial)
})

for (const [scenario, diagnostic] of [
  ['dirty-planner', /cambios previos.*app\.txt/],
  ['missing-plan', /sin entregar un plan breve/],
]) {
  test('blocks implementation after planning fails: ' + scenario, t => {
    const { run, crew, calls, state, events } = fixture(t, scenario)
    const result = run({ mode: 'auto' })
    assert.equal(result.status, 1)
    assert.match(result.stdout, diagnostic)
    assert.equal(state().phase, 'failed')
    assert.equal(crew('approve', 'flow').status, 1)
    assert.equal(calls().length, 1)
    assert.doesNotMatch(events(), /"type":"check"/)
  })
}


test('persists the checked candidate with untracked bytes in the final review', t => {
  const { run, state, events } = fixture(t, 'untracked')
  succeeded(run({ mode: 'auto' }))
  const { workspace, outcome } = state()
  const { candidate, files } = captureCandidate(workspace)
  assert.deepEqual(files, ['app.txt', 'new.bin'])
  assert.equal(outcome.type, 'review')
  assert.deepEqual(outcome.candidate, candidate)
  assert.equal(candidate.base, workspace.base)
  const history = events().trim().split('\n').map(JSON.parse)
  for (const type of ['check', 'checked', 'review']) {
    assert.deepEqual(history.find(event => event.type === type).candidate, candidate)
  }
})

for (const [scenario, path] of [['success', 'app.txt'], ['untracked', 'new.bin']]) {
  test('rejects a successful check that mutates ' + path, t => {
    const { run, state, events } = fixture(t, scenario)
    const result = run({ mode: 'auto' }, 'flow',
      'require("node:fs").appendFileSync(' + JSON.stringify(path) + ', "mutated")')
    assert.equal(result.status, 1)
    assert.equal(state().phase, 'failed')
    assert.match(state().outcome.message, /Candidate changed during verification/)
    assert.doesNotMatch(events(), /"type":"(?:checked|review)"/)
  })
}

test('rejects a check that modifies a candidate file and restores its bytes', t => {
  const { run, state, events } = fixture(t)
  const result = run({ mode: 'auto' }, 'flow', [
    'const fs = require("node:fs")',
    'const original = fs.readFileSync("app.txt")',
    'fs.writeFileSync("app.txt", "modified")',
    'fs.writeFileSync("app.txt", original)',
  ].join('\n'))
  assert.equal(result.status, 1)
  assert.equal(state().phase, 'failed')
  assert.match(state().outcome.message, /Candidate changed during verification/)
  assert.doesNotMatch(events(), /"type":"(?:checked|review)"/)
})
