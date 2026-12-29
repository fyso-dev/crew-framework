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
  if (args.includes('read-only') && prompt.startsWith('Review this checked candidate')) {
    const content = readFileSync('app.txt', 'utf8')
    const findings = [{ path: 'app.txt', line: 1, message: 'Replace the draft with implemented.' }]
    const reject = scenario === 'review-exhausted' || content === 'draft'
    if (scenario === 'dirty-reviewer') {
      writeFileSync('app.txt', 'modified during review')
      writeFileSync('app.txt', content)
    }
    emit({ type: 'item.completed', item: { type: 'agent_message', phase: 'commentary', text: 'private review progress' } })
    emit({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({
      verdict: reject ? 'changes-requested' : 'approved',
      findings: reject || scenario === 'invalid-review' ? findings : [],
    }) } })
    emit({ type: 'turn.completed', usage: { input_tokens: 30, cached_input_tokens: 5, output_tokens: 4 } })
    return emit({ type: 'turn.completed', usage: { input_tokens: 30, cached_input_tokens: 5, output_tokens: 4 } })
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
  const needsFix = scenario === 'review-retry' || scenario === 'review-exhausted'
  const receivedFindings = prompt.includes('Replace the draft with implemented.')
  writeFileSync('app.txt', needsFix && (!receivedFindings || scenario === 'review-exhausted') ? 'draft' : 'implemented')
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
  if (scenario.startsWith('architecture')) writeFileSync(join(repo, 'ARCHITECTURE.md'), '# Pinned architecture\nUse the engine as the source of truth.\n')
  git('add', 'app.txt')
  if (scenario.startsWith('architecture')) git('add', 'ARCHITECTURE.md')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgSign=false', 'commit', '-m', 'Baseline')
  if (scenario === 'architecture-local-change') writeFileSync(join(repo, 'ARCHITECTURE.md'), '# Mutable local version\n')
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
    repo,
    crew,
    git,
    run(workflow = {}, id = 'flow', checkScript = verifyImplementation) {
      writeFileSync(contract, JSON.stringify({
        id, title: 'Update app', files: scenario === 'untracked' ? ['app.txt', 'new.bin'] : ['app.txt'],
        checks: [[process.execPath, '-e', checkScript]],
        ...(workflow && { workflow: { criteria: ['app.txt contains implemented'], ...workflow } }),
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
  assert.doesNotMatch(calls()[0].prompt, /Architecture context from the pinned base/)
  assert.deepEqual(calls()[0].args, ['exec', '--sandbox', 'read-only', '--ephemeral', '--json', '--model=gpt-6.2-sol', '-'])
  assert.match(calls()[0].prompt, /app\.txt contains implemented/)
  assert.match(succeeded(crew('watch', 'flow')), /workflow-plan +Inspect then update app\.txt\./)
  assert.match(succeeded(crew('status')), /awaiting-approval +planning · intento 1 · codex · gpt-6\.2-sol/)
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
  assert.match(succeeded(crew('watch', 'flow')), /verifying +verifying · intento 1 · codex · gpt-6-luna/)
  assert.equal(readFileSync(app, 'utf8'), 'implemented')
  const [, worker] = calls()
  assert.equal(worker.cwd, cwd)
  assert.ok(worker.args.includes('workspace-write'))
  assert.ok(worker.args.includes('--model=gpt-6-luna'))
  assert.match(worker.prompt, /Inspect then update app\.txt\./)
  assert.match(worker.prompt, /app\.txt contains implemented/)
  assert.doesNotMatch(worker.prompt, /Architecture context from the pinned base/)
  assert.match(worker.prompt, /Keep the output lowercase\./)
  assert.equal(crew('approve', 'flow').status, 1)
  assert.equal(calls().length, 3)
})

test('auto workflow plans with Codex and uses the configured Claude worker', t => {
  const { crew, run, calls, state, events } = fixture(t)
  succeeded(run({ mode: 'auto', worker: { provider: 'claude' } }))
  const [planner, auth, worker, reviewer] = calls()
  assert.ok(planner.args.includes('read-only'))
  assert.equal(auth.name, 'claude')
  assert.ok(auth.args.includes('auth'))
  assert.equal(worker.name, 'claude')
  assert.deepEqual(worker.args.slice(-2), ['--model', 'sonnet'])
  assert.equal(worker.cwd, planner.cwd)
  assert.equal(reviewer.cwd, worker.cwd)
  assert.deepEqual(reviewer.args, planner.args)
  assert.match(reviewer.prompt, /app\.txt contains implemented/)
  assert.doesNotMatch(events(), /private review progress/)
  assert.equal(state().phase, 'review')
  assert.doesNotMatch(events(), /awaiting-approval/)
  const usage = succeeded(crew('usage', 'flow'))
  assert.match(usage, /codex\/gpt-6\.2-sol\s+100\s+40\s+10\s+—/)
  assert.match(usage, /claude\/sonnet\s+25\s+8\s+7\s+0\.0312/)
  assert.match(usage, /review 1\s+codex\/gpt-6\.2-sol\s+30\s+5\s+4\s+—\s+approved/)
  assert.match(usage, /REGISTRADO\s+155\s+53\s+21\s+0\.0312/)
  assert.equal(crew('usage', '../invalid').status, 1)
})

test('planner, worker and reviewer receive one architecture snapshot from the pinned base', t => {
  const { crew, repo, run, calls, state } = fixture(t, 'architecture-local-change')
  succeeded(run({ mode: 'auto', worker: { provider: 'claude' } }))
  const [planner, auth, worker, reviewer] = calls()
  assert.match(planner.prompt, /# Pinned architecture/)
  assert.match(worker.prompt, /# Pinned architecture/)
  assert.match(reviewer.prompt, /# Pinned architecture\nUse the engine as the source of truth\./)
  assert.doesNotMatch(reviewer.prompt, /Mutable local version/)
  assert.equal(planner.prompt.includes('Use the engine as the source of truth.'), true)
  assert.equal(worker.prompt.includes('Use the engine as the source of truth.'), true)
  assert.equal(state().task.architecture, '# Pinned architecture\nUse the engine as the source of truth.')
  assert.deepEqual(JSON.parse(planner.prompt.split('\n').at(-1)), {
    id: 'flow', title: 'Update app', files: ['app.txt'],
    checks: [[process.execPath, '-e', "if (require('node:fs').readFileSync('app.txt', 'utf8') !== 'implemented') process.exit(1)"]],
    criteria: ['app.txt contains implemented'],
  })
  assert.equal(readFileSync(join(repo, 'ARCHITECTURE.md'), 'utf8'), '# Mutable local version\n')
  assert.equal(auth.name, 'claude')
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
      assert.equal(calls().length, 4)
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
  assert.deepEqual(state().lastReview.candidate, candidate)
  assert.equal(candidate.base, workspace.base)
  const history = events().trim().split('\n').map(JSON.parse)
  for (const type of ['check', 'checked', 'reviewing', 'review-verdict', 'review']) {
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

for (const scenario of ['review-retry', 'review-exhausted']) {
  test('rechecks the candidate after review findings: ' + scenario, t => {
    const { run, crew, state, events, calls } = fixture(t, scenario)
    const result = run({ mode: 'auto', maxAttempts: 2 }, 'flow', 'process.exit(0)')
    const exhausted = scenario === 'review-exhausted'
    assert.equal(result.status, exhausted ? 1 : 0, result.stdout + result.stderr)
    const current = state()
    assert.equal(current.workerAttempts, 2)
    assert.equal(current.phase, exhausted ? 'paused' : 'review')
    const history = events().trim().split('\n').map(JSON.parse)
    const stages = history.filter(event =>
      ['attempt', 'checked', 'reviewing', 'review-verdict'].includes(event.type))
    assert.deepEqual(stages.map(event => event.type), [
      'attempt', 'checked', 'reviewing', 'review-verdict',
      'attempt', 'checked', 'reviewing', 'review-verdict',
    ])
    for (const index of [1, 5]) {
      assert.deepEqual(stages[index + 1].candidate, stages[index].candidate)
      assert.deepEqual(stages[index + 2].candidate, stages[index].candidate)
    }
    assert.equal(stages[3].verdict, 'changes-requested')
    assert.equal(stages[7].verdict, exhausted ? 'changes-requested' : 'approved')
    assert.deepEqual(current.lastReview.candidate, current.outcome.candidate)
    assert.equal(readFileSync(join(current.workspace.cwd, 'app.txt'), 'utf8'), exhausted ? 'draft' : 'implemented')
    const [, firstWorker, firstReviewer, secondWorker, secondReviewer] = calls()
    assert.equal(calls().length, 5)
    assert.deepEqual(firstWorker.args, secondWorker.args)
    assert.equal(firstWorker.cwd, secondWorker.cwd)
    assert.match(secondWorker.prompt, /Replace the draft with implemented\./)
    assert.match(secondWorker.prompt, /"files":\["app\.txt"\]/)
    for (const [reviewer, event] of [[firstReviewer, stages[3]], [secondReviewer, stages[7]]]) {
      assert.ok(reviewer.args.includes('--ephemeral'))
      assert.ok(reviewer.args.includes('read-only'))
      assert.equal(reviewer.cwd, current.workspace.cwd)
      assert.ok(reviewer.prompt.includes(event.candidate.digest))
      assert.doesNotMatch(reviewer.prompt, /Replace the draft/)
    }
    if (exhausted) {
      assert.equal(current.outcome.reason, 'review-exhausted')
      assert.match(succeeded(crew('watch', 'flow')), /Se requiere intervención/)
      assert.equal(crew('resume', 'flow').status, 1)
      assert.equal(calls().length, 5)
    } else {
      assert.notEqual(stages[3].candidate.digest, stages[7].candidate.digest)
    }
  })
}

for (const [scenario, diagnostic] of [
  ['dirty-reviewer', /Candidate changed during verification/],
  ['invalid-review', /sin entregar un veredicto de revisión válido/],
]) {
  test('blocks delivery after invalid review evidence: ' + scenario, t => {
    const { run, state, events, calls } = fixture(t, scenario)
    const result = run({ mode: 'auto' })
    assert.equal(result.status, 1)
    assert.match(result.stdout, diagnostic)
    assert.equal(state().phase, 'failed')
    assert.equal(state().workerAttempts, 1)
    assert.equal(calls().length, 3)
    assert.doesNotMatch(events(), /"type":"(?:review-verdict|review)"/)
  })
}

test('a failed check prevents the independent reviewer from starting', t => {
  const { run, state, calls, events } = fixture(t)
  const result = run({ mode: 'auto' }, 'flow', 'process.exit(1)')
  assert.equal(result.status, 1)
  assert.equal(state().phase, 'failed')
  assert.equal(calls().length, 2)
  assert.doesNotMatch(events(), /"type":"reviewing"/)
})

test('the legacy task goes directly to delivery after checks', t => {
  const { run, state, calls, events } = fixture(t)
  succeeded(run(null))
  assert.equal(state().phase, 'review')
  assert.equal(calls().length, 1)
  assert.ok(calls()[0].args.includes('workspace-write'))
  assert.doesNotMatch(events(), /"type":"(?:planning|reviewing|review-verdict)"/)
})
