import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { captureCandidate } from '../src/candidate.js'
import { runAttempt } from '../src/engine.js'
import { writeFakeCli } from '../test-support/fake-cli.js'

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
  if (name === 'codex' && !args.includes('--ephemeral')) {
    const thread_id = args.includes('read-only') ? '2d739a11-b77a-498a-9db2-365479769606'
      : 'f5cb502a-7a40-4f03-9e90-21de2aa79a65'
    emit({ type: 'thread.started', thread_id })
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
      const text = scenario === 'long-plan' ? 'x'.repeat(4851)
        : scenario === 'oversized-plan' ? 'x'.repeat(8193) : 'Inspect then update app.txt.'
      emit({ type: 'item.completed', item: { type: 'agent_message', text } })
    }
    return emit({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10 } })
  }
  if (scenario.startsWith('nothing-')) {
    const secret = 'API_TOKEN=' + 'sk-' + 'a'.repeat(24)
    const text = { 'nothing-declared': 'Already done in app.txt line 1.\nCREW_NO_CHANGE_NEEDED',
      'nothing-bare': 'CREW_NO_CHANGE_NEEDED', 'nothing-said': 'The requirement is unclear.\n' + secret }[scenario]
    if (name === 'codex') emit({ type: 'item.completed', item: { type: 'agent_message', text } })
    return emit(name === 'codex' ? { type: 'turn.completed' } : { type: 'result', subtype: 'success', is_error: false, result: text })
  }
  if (scenario === 'scope' && readFileSync('app.txt', 'utf8') === 'baseline') writeFileSync('outside.txt', 'outside')
  const needsFix = scenario === 'review-retry' || scenario === 'review-exhausted'
  const receivedFindings = prompt.includes('Replace the draft with implemented.')
  const receivedCheckFailure = prompt.includes('Check 2 in the task brief (one-based) exited with code 7')
  if (scenario === 'check-exhausted' ||
      (scenario === 'check-distinct' && ['baseline', 'baseline draft'].includes(readFileSync('app.txt', 'utf8')))) {
    appendFileSync('app.txt', ' draft')
  } else if (scenario === 'check-cycle' || scenario === 'check-repeated-edit' && readFileSync('app.txt', 'utf8') !== 'operator edit') {
    // Goes back and forth between two candidates, so a later one repeats an earlier failure.
    writeFileSync('app.txt', readFileSync('app.txt', 'utf8') === 'implemented' ? 'implemented again' : 'implemented')
  } else if (scenario !== 'check-repeated-edit') {
    const draft = (needsFix && (!receivedFindings || scenario === 'review-exhausted')) ||
      (scenario === 'check-repair' && !receivedCheckFailure && readFileSync('app.txt', 'utf8') !== 'operator edit')
    writeFileSync('app.txt', draft ? 'draft' : 'implemented')
  }
  if (scenario === 'untracked') writeFileSync('new.bin', Buffer.from([0, 255]))
  const explanation = 'The check needs a service that is down.\n  API_TOKEN=' + 'sk-' + 'a'.repeat(24)
  if (scenario === 'idle-worker' && name === 'codex') {
    emit({ type: 'item.completed', item: { type: 'agent_message', text: explanation } })
    emit({ type: 'item.completed', item: { type: 'agent_message', phase: 'commentary', text: 'private progress' } })
  }
  emit(name === 'codex' ? { type: 'turn.completed' } : {
    type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.0312,
    ...(scenario === 'idle-worker' && { result: explanation }),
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

function fixture(t, scenario = 'success', interruptAfterCheckFailure) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crew-workflow-test-')))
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
  writeFileSync(join(repo, 'protected.txt'), 'baseline')
  if (scenario.startsWith('architecture')) writeFileSync(join(repo, 'ARCHITECTURE.md'), '# Pinned architecture\nUse the engine as the source of truth.\n')
  git('add', 'app.txt', 'protected.txt')
  if (scenario === 'check-directory-restore') {
    mkdirSync(join(repo, 'shared'))
    writeFileSync(join(repo, 'shared', 'protected.txt'), 'baseline')
    writeFileSync(join(repo, '.gitignore'), 'shared/build.tmp\n')
    git('add', 'shared', '.gitignore')
  }
  if (scenario.startsWith('architecture')) git('add', 'ARCHITECTURE.md')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgSign=false', 'commit', '-m', 'Baseline')
  if (scenario === 'architecture-local-change') writeFileSync(join(repo, 'ARCHITECTURE.md'), '# Mutable local version\n')
  for (const name of ['codex', 'claude']) {
    writeFakeCli(join(bin, name), fake)
  }

  const preload = join(root, 'interrupt-check.cjs')
  const statePath = join(directory, 'flow', 'state.json')
  if (scenario === 'legacy-startup') {
    writeFileSync(preload, `
      const fs = require('node:fs')
      const rename = fs.renameSync
      fs.renameSync = (source, target) => {
        rename(source, target)
        if (target.endsWith('/state.json') && fs.realpathSync(target) === ${JSON.stringify(statePath)}) {
          process.exit(99)
        }
      }
      require('node:module').syncBuiltinESMExports()
    `)
  }
  if (scenario === 'crash-first-review') {
    writeFileSync(preload, `
      const fs = require('node:fs')
      const append = fs.appendFileSync
      fs.appendFileSync = (file, data, ...args) => {
        append(file, data, ...args)
        const crashed = ${JSON.stringify(join(root, 'crashed'))}
        if (typeof data === 'string' && data.includes('"type":"reviewing"') && !fs.existsSync(crashed)) {
          fs.writeFileSync(crashed, '')
          process.exit(99)
        }
      }
      require('node:module').syncBuiltinESMExports()
    `)
  }
  if (interruptAfterCheckFailure) {
    writeFileSync(preload, `
      const fs = require('node:fs')
      const append = fs.appendFileSync
      fs.appendFileSync = (file, data, ...args) => {
        append(file, data, ...args)
        if (typeof file !== 'number' || typeof data !== 'string') return
        try {
          const event = JSON.parse(data)
          if (event.type === 'check-failed' && event.attempt === ${interruptAfterCheckFailure}) process.exit(99)
        } catch {}
      }
      require('node:module').syncBuiltinESMExports()
    `)
  }

  function crew(...args) {
    const interrupt = scenario === 'crash-first-review' ||
      (interruptAfterCheckFailure || scenario === 'legacy-startup') && args[0] === 'run'
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: repo, encoding: 'utf8', timeout: 45_000,
      env: {
        ...process.env, PATH: bin + delimiter + process.env.PATH,
        CREW_TEST_TRACE: trace, CREW_TEST_SCENARIO: scenario,
        ...(interrupt && { NODE_OPTIONS: `--require "${preload}"` }),
      },
    })
    assert.ifError(result.error)
    return result
  }
  return {
    repo,
    crew,
    git,
    run(workflow = {}, id = 'flow', checkScript = verifyImplementation,
      files = scenario === 'untracked' ? ['app.txt', 'new.bin'] : ['app.txt'], options = {}) {
      writeFileSync(contract, JSON.stringify({
        id, title: 'Update app', files, ...options,
        checks: typeof checkScript === 'string' ? [[process.execPath, '-e', checkScript]] : checkScript,
        ...(workflow && { workflow: { criteria: ['app.txt contains implemented'], ...workflow } }),
      }))
      return crew('run', contract)
    },
    state: () => JSON.parse(readFileSync(statePath, 'utf8')),
    saveState: state => writeFileSync(statePath, JSON.stringify(state)),
    // Rewrites the run as Crew recorded it before the network option existed.
    forgetNetwork() {
      for (const name of [join('flow', 'state.json'), join('flow', 'initial-plan.json'), 'flow.jsonl']) {
        const path = join(directory, name)
        const recorded = readFileSync(path, 'utf8')
        assert.match(recorded, /,"network":true/, name)
        writeFileSync(path, recorded.replaceAll(',"network":true', ''))
      }
    },
    events: () => readFileSync(join(directory, 'flow.jsonl'), 'utf8'),
    calls: () => existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse) : [],
  }
}

function succeeded(result) {
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.stdout
}

const nodeCommand = script => [process.execPath, '-e', script]
const install = nodeCommand(`
const fs = require('node:fs')
fs.appendFileSync(process.env.CREW_TEST_TRACE, JSON.stringify({ name: 'setup' }) + '\\n')
fs.mkdirSync('node_modules', { recursive: true })
fs.writeFileSync('node_modules/dep', '')`)
const needsInstall = "if (!require('node:fs').existsSync('node_modules/dep')) process.exit(1);" + verifyImplementation
const ignoreInstall = repo => writeFileSync(join(repo, '.git', 'info', 'exclude'), 'node_modules/\n')

test('the setup runs after the plan and before the first worker, and its install is there for the checks', t => {
  const { repo, run, calls, state } = fixture(t)
  ignoreInstall(repo)
  succeeded(run({ mode: 'auto' }, 'flow', needsInstall, ['app.txt'], { setup: [install] }))
  assert.equal(state().phase, 'review')
  assert.deepEqual(calls().map(call => call.name), ['codex', 'setup', 'codex', 'codex'])
  assert.match(calls()[2].prompt, /setup commands already ran/)
})

test('a failed setup launches no worker and resuming runs it again', t => {
  const { repo, run, crew, calls, state } = fixture(t)
  ignoreInstall(repo)
  const flag = join(repo, '.git', 'service-up')
  const setup = [install, nodeCommand(`if (!require('node:fs').existsSync(${JSON.stringify(flag)})) { console.error('service down'); process.exit(3) }`)]
  assert.equal(run({ mode: 'auto' }, 'flow', needsInstall, ['app.txt'], { setup }).status, 1)
  const { outcome, workerAttempts } = state()
  assert.equal(outcome.reason, 'setup-failed')
  assert.equal(outcome.commandNumber, 2)
  assert.equal(outcome.exitCode, 3)
  assert.match(outcome.outputTail, /service down/)
  assert.equal(workerAttempts, undefined)
  assert.deepEqual(calls().map(call => call.name), ['codex', 'setup'])
  writeFileSync(flag, '')
  succeeded(crew('resume', 'flow'))
  assert.equal(state().phase, 'review')
  assert.deepEqual(calls().map(call => call.name), ['codex', 'setup', 'setup', 'codex', 'codex'])
})

test('a setup that changes a versioned file pauses and names it', t => {
  const { run, state, calls } = fixture(t)
  const setup = [nodeCommand("require('node:fs').writeFileSync('protected.txt', 'rewritten')")]
  assert.equal(run({ mode: 'auto' }, 'flow', verifyImplementation, ['app.txt'], { setup }).status, 1)
  assert.equal(state().outcome.reason, 'setup-failed')
  assert.match(state().outcome.message, /protected\.txt/)
  assert.equal(calls().length, 1)
})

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
  const [planner, worker, reviewer] = calls()
  for (const { prompt } of [planner, worker, reviewer]) assert.match(prompt, /Choose tests by risk/)
  const keyCoverage = /use distinguishable values for the target and nearby records that differ in only one key dimension at a time/
  const mutationCoverage = /After a mutation and any applicable reversal, verify the target outcome and that out-of-scope records stay unchanged/
  for (const { prompt } of [planner, worker]) {
    assert.match(prompt, keyCoverage)
    assert.match(prompt, mutationCoverage)
  }
  assert.doesNotMatch(reviewer.prompt, keyCoverage)
  assert.doesNotMatch(reviewer.prompt, mutationCoverage)
  assert.match(reviewer.prompt, /Name the test that already covers it/)
  assert.equal(worker.cwd, cwd)
  assert.ok(worker.args.includes('workspace-write'))
  assert.ok(worker.args.includes('--model=gpt-6-luna'))
  assert.equal(worker.args[worker.args.indexOf('-c') + 1], 'sandbox_workspace_write.network_access=true')
  for (const { args } of [planner, reviewer]) assert.doesNotMatch(args.join(' '), /network_access/)
  assert.match(worker.prompt, /Inspect then update app\.txt\./)
  assert.match(worker.prompt, /app\.txt contains implemented/)
  assert.doesNotMatch(worker.prompt, /Architecture context from the pinned base/)
  assert.match(worker.prompt, /Keep the output lowercase\./)
  assert.match(reviewer.prompt, /Operator guidance.*context.*subordinate to the original scope and acceptance criteria/)
  assert.match(reviewer.prompt, /Keep the output lowercase\./)
  assert.match(reviewer.prompt, /app\.txt contains implemented/)
  assert.equal(crew('approve', 'flow').status, 1)
  assert.equal(calls().length, 3)
})

test('rejects workflow mode drift after interrupted planning before starting any new work', t => {
  const { crew, run, state, saveState, calls } = fixture(t, 'missing-plan')
  assert.equal(run().status, 1)
  const current = state()
  assert.equal(current.checkpoint.stage, 'planning')
  current.phase = 'active'
  current.task.workflow.mode = 'auto'
  saveState(current)

  const blocked = crew('resume', 'flow')
  assert.equal(blocked.status, 1)
  assert.match(blocked.stderr, /workflow original/)
  assert.equal(calls().length, 1)
})

for (const command of ['approve', 'resume']) {
  for (const field of ['files', 'checks', 'workspace', 'maxAttempts']) {
    test(command + ' rejects execution contract drift in ' + field, t => {
      const { crew, run, state, saveState, calls, events } = fixture(t)
      succeeded(run())
      const current = state()
      if (command === 'resume') current.phase = 'interrupted'
      if (field === 'files') current.task.files.push('outside.txt')
      if (field === 'checks') current.task.checks.push([process.execPath, '-e', "'edited check'"])
      if (field === 'workspace') current.workspace.cwd += '-edited'
      if (field === 'maxAttempts') current.task.workflow.maxAttempts++
      saveState(current)

      const blocked = crew(command, 'flow')
      assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr)
      assert.match(blocked.stderr, /contrato original/)
      assert.equal(calls().length, 1)
      assert.doesNotMatch(events(), /"type":"(?:plan-approved|attempt|check)"/)
    })
  }
}

test('legacy execution contract uses the original journal for approval', t => {
  const { repo, crew, run, state, saveState, calls } = fixture(t)
  succeeded(run())
  rmSync(join(repo, '.git', 'crew-runs', 'flow', 'initial-plan.json'))
  const pending = state()
  const edited = structuredClone(pending)
  edited.task.checks = []
  saveState(edited)

  const blocked = crew('approve', 'flow')
  assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr)
  assert.match(blocked.stderr, /contrato original/)
  assert.equal(calls().length, 1)
  saveState(pending)
  succeeded(crew('approve', 'flow'))
})

test('legacy approval requires a recorded base even when the worktree matches state', t => {
  const { repo, crew, run, state, saveState, calls, events } = fixture(t)
  succeeded(run())
  const pending = state()
  rmSync(join(repo, '.git', 'crew-runs', 'flow', 'initial-plan.json'))
  const history = events().trimEnd().split('\n').map(JSON.parse)
  delete history.find(event => event.type === 'workspace').base
  writeFileSync(join(repo, '.git', 'crew-runs', 'flow.jsonl'),
    history.map(event => JSON.stringify(event)).join('\n') + '\n')
  const git = (...args) => execFileSync('git', args, { cwd: pending.workspace.cwd, encoding: 'utf8' })
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-m', 'Different base')
  pending.workspace.base = git('rev-parse', 'HEAD').trim()
  saveState(pending)

  const blocked = crew('approve', 'flow')
  assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr)
  assert.match(blocked.stderr, /contrato original/)
  assert.equal(calls().length, 1)
  assert.doesNotMatch(events(), /"type":"(?:plan-approved|attempt|check)"/)
})

test('legacy local resume requires the journal to corroborate the base and checks', t => {
  const { repo, crew, run, state, saveState, calls, events } = fixture(t, 'scope')
  succeeded(run({ maxAttempts: 2 }))
  assert.equal(crew('approve', 'flow').status, 1)
  const paused = state()
  assert.equal(paused.phase, 'paused')
  rmSync(join(paused.workspace.cwd, 'outside.txt'))
  rmSync(join(repo, '.git', 'crew-runs', 'flow', 'initial-plan.json'))
  const journalPath = join(repo, '.git', 'crew-runs', 'flow.jsonl')
  const originalJournal = events()
  const history = originalJournal.trimEnd().split('\n').map(JSON.parse)
  const checkout = history.find(event => event.type === 'workspace')
  assert.equal(checkout.base, paused.workspace.base)
  delete checkout.base
  writeFileSync(journalPath, history.map(event => JSON.stringify(event)).join('\n') + '\n')

  const missingBase = crew('resume', 'flow')
  assert.equal(missingBase.status, 1, missingBase.stdout + missingBase.stderr)
  assert.match(missingBase.stderr, /contrato original/)
  assert.equal(state().workerAttempts, 1)
  assert.equal(calls().length, 2)

  writeFileSync(journalPath, originalJournal)
  saveState({ ...paused, task: { ...paused.task, checks: [] } })
  const changedChecks = crew('resume', 'flow')
  assert.equal(changedChecks.status, 1, changedChecks.stdout + changedChecks.stderr)
  assert.match(changedChecks.stderr, /contrato original/)
  assert.equal(state().workerAttempts, 1)
  assert.equal(calls().length, 2)

  saveState(paused)
  succeeded(crew('resume', 'flow'))
  assert.equal(state().phase, 'review')
  assert.equal(state().workerAttempts, 2)
  assert.equal(calls().length, 4)
  const checked = events().trimEnd().split('\n').map(JSON.parse).filter(event => event.type === 'checked')
  assert.deepEqual(checked.map(event => event.command), paused.task.checks)
})

for (const field of ['files', 'checks', 'workspace']) {
  test('legacy startup cannot authorize an execution contract with edited ' + field, t => {
    const { repo, crew, run, state, saveState, calls, events } = fixture(t, 'legacy-startup')
    const interrupted = run()
    assert.equal(interrupted.status, 99, interrupted.stdout + interrupted.stderr)
    rmSync(join(repo, '.git', 'crew-runs', 'flow', 'initial-plan.json'))
    const current = state()
    assert.equal(current.phase, 'starting')
    if (field === 'files') current.task.files.push('outside.txt')
    if (field === 'checks') current.task.checks.push([process.execPath, '-e', ''])
    if (field === 'workspace') current.workspace.cwd += '-edited'
    saveState(current)

    succeeded(crew('resume', 'flow'))
    assert.equal(state().phase, 'awaiting-approval')
    assert.equal(calls().length, 1)
    const blocked = crew('approve', 'flow')
    assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr)
    assert.match(blocked.stderr, /contrato original/)

    saveState({ ...state(), phase: 'interrupted' })
    const resumed = crew('resume', 'flow')
    assert.equal(resumed.status, 1, resumed.stdout + resumed.stderr)
    assert.match(resumed.stderr, /contrato original/)
    assert.equal(calls().length, 1)
    assert.doesNotMatch(events(), /"type":"(?:plan-approved|attempt|check)"/)
  })
}

test('operator approval requires the original workflow and recorded plan text', t => {
  const { crew, run, state, saveState, calls } = fixture(t)
  succeeded(run())
  const pending = state()
  saveState({ ...pending, plan: 'Substitute plan' })

  const blocked = crew('approve', 'flow')
  assert.equal(blocked.status, 1)
  assert.match(blocked.stderr, /plan registrado/)
  assert.equal(calls().length, 1)
  saveState(pending)
  succeeded(crew('approve', 'flow'))
})

test('recovers a legacy supervised planning checkpoint with fresh operator approval', t => {
  const { repo, crew, run, state, saveState, calls, events } = fixture(t)
  succeeded(run())
  const pending = state()
  const history = events().trimEnd().split('\n').map(JSON.parse)
  const planning = history.findIndex(event => event.type === 'planning')
  assert.ok(planning >= 0)
  writeFileSync(join(repo, '.git', 'crew-runs', 'flow.jsonl'),
    history.slice(0, planning + 1).map(event => JSON.stringify(event)).join('\n') + '\n')
  saveState({ ...pending, phase: 'active', outcome: null, plan: 'Unrecorded legacy plan', planApproved: true })

  succeeded(crew('resume', 'flow'))
  assert.equal(state().phase, 'awaiting-approval')
  assert.equal(state().plan, 'Inspect then update app.txt.')
  assert.equal(calls().length, 2)
  succeeded(crew('approve', 'flow'))
  assert.equal(state().phase, 'review')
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
    if (maxAttempts > 1) {
      assert.equal(crew('resume', 'flow').status, 1)
      assert.equal(calls().length, 2)
    }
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
    [{ worker: { network: 'yes' } }, /workflow\.worker\.network debe ser booleano/],
    [{ planner: { model: 'gpt-6-luna' } }, /workflow\.planner requiere provider claude/],
    [{ reviewer: { provider: 'claude', model: 'opus', network: true } }, /Configuración inválida en workflow\.reviewer/],
    [{ reviewer: { provider: 'claude', model: 'latest' } }, /Modelo de Claude inválido/],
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

test('keeps a 4851-character plan intact for supervised approval', t => {
  const { run, state } = fixture(t, 'long-plan')
  succeeded(run({ mode: 'supervised' }))
  const pending = state()
  assert.equal(pending.phase, 'awaiting-approval')
  assert.equal(pending.plan, 'x'.repeat(4851))
})

for (const [scenario, diagnostic] of [
  ['dirty-planner', /cambios previos.*app\.txt/],
  ['missing-plan', /sin entregar un plan breve/],
  ['oversized-plan', /8193 caracteres y supera el límite de 8192/],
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
    const exhausted = scenario === 'review-exhausted'
    const result = run({ mode: 'auto', maxAttempts: 2 }, 'flow', 'process.exit(0)', ['app.txt'],
      { persistCodexSessions: !exhausted })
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
    if (exhausted) assert.deepEqual(firstWorker.args, secondWorker.args)
    else assert.deepEqual(secondWorker.args.slice(-3), ['resume', 'f5cb502a-7a40-4f03-9e90-21de2aa79a65', '-'])
    assert.equal(firstWorker.cwd, secondWorker.cwd)
    assert.match(secondWorker.prompt, /Replace the draft with implemented\./)
    assert.match(secondWorker.prompt, /"files":\["app\.txt"\]/)
    for (const [reviewer, event] of [[firstReviewer, stages[3]], [secondReviewer, stages[7]]]) {
      assert.equal(reviewer.args.includes('--ephemeral'), exhausted)
      assert.ok(!reviewer.args.includes('resume'))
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

test('a failed check prevents review and rejects runAttempt by default', async t => {
  const { run, state, calls, events } = fixture(t)
  const result = run({ mode: 'auto', maxAttempts: 1 }, 'flow', 'process.exit(1)')
  assert.equal(result.status, 1)
  assert.equal(state().phase, 'paused')
  assert.equal(state().outcome.reason, 'check-exhausted')
  assert.equal(calls().length, 2)
  assert.doesNotMatch(events(), /"type":"reviewing"/)
  const { task, workspace } = state()
  await assert.rejects(
    runAttempt({ task, workspace, agent: async () => {}, log: () => {} }),
    /Check 1 failed with exit code 1/,
  )
})

test('review retries can use all five configured worker attempts', t => {
  const { run, state, calls } = fixture(t, 'review-exhausted')
  assert.equal(run({ mode: 'auto', maxAttempts: 5 }, 'flow', 'process.exit(0)').status, 1)
  assert.equal(state().workerAttempts, 5)
  assert.equal(state().outcome.reason, 'review-exhausted')
  assert.equal(calls().length, 11)
})

const failingImplementationCheck = "if (require('node:fs').readFileSync('app.txt', 'utf8') !== 'implemented') { console.error('AssertionError:', ['private', 'failure'].join(' ')); process.exit(7) }"

function specFailureCheck(report, laterStdout = '') {
  const encoded = Buffer.from(report).toString('base64')
  const encodedStdout = Buffer.from(laterStdout).toString('base64')
  return [process.execPath, '-e', `
    if (require('node:fs').readFileSync('app.txt', 'utf8') !== 'implemented') {
      process.stderr.write(Buffer.from('${encoded}', 'base64'), () => {
        if ('${encodedStdout}') {
          setTimeout(() => process.stdout.write(Buffer.from('${encodedStdout}', 'base64')), 100)
        }
      })
      process.exitCode = 7
    }
  `]
}

test('persists only the fixed diagnostic when no complete authorized spec location exists', t => {
  const { run, calls, events, state } = fixture(t, 'check-repair')
  const command = specFailureCheck([
    'ENOENT: private diagnostic',
    'test at /app.txt:1:2',
    'test at file:///app.txt:1:2',
    'test at ../app.txt:1:2',
    'test at ./app.txt:1:2',
    'test at other.txt:1:2',
    'test at app.txt\x1b:1:2',
    'test at app.txt:0:2',
    'test at app.txt:1:-2',
    'test at app.txt:1234567:2',
    'test at app.txt:1:1234567',
    'prefix test at app.txt:1:2',
    'test at app.txt:1:2 trailing text',
    'test at app.txt:1:2',
  ].join('\n'))
  assert.equal(run({ mode: 'auto', maxAttempts: 1 }, 'flow', [[process.execPath, '-e', ''], command]).status, 1)
  const current = state()
  assert.equal(current.outcome.reason, 'check-exhausted')
  assert.equal(current.pendingCheckRepair.feedback.excerpt, 'ENOENT: a file or directory was not found.')
  // The raw lines are kept only in the bounded tail, never in the diagnostic.
  assert.match(current.pendingCheckRepair.feedback.outputTail, /private diagnostic/)
})

test('does not assemble a spec location across stdout and stderr', t => {
  const { run, state } = fixture(t, 'check-repair')
  const command = [process.execPath, '-e', `
    process.stdout.write(['test', 'at', 'app.txt:'].join(' '), () => {
      setTimeout(() => {
        process.stderr.write('12:3\\n')
        process.exitCode = 7
      }, 50)
    })
  `]
  assert.equal(run({ mode: 'auto', maxAttempts: 1 }, 'flow', [command]).status, 1)
  assert.equal(state().pendingCheckRepair.feedback.excerpt,
    'The command exited nonzero. Run the referenced check to locate the failure.')
})

test('rejects malformed UTF-8 and accepts a literal replacement character in an authorized path', t => {
  const { run, state } = fixture(t, 'check-repair')
  const file = 'test-\uFFFD.txt'
  const report = Buffer.concat([
    Buffer.from('AssertionError: private detail\ntest at test-'),
    Buffer.from([0xff]),
    Buffer.from(`.txt:1:2\ntest at ${file}:12:3\n`),
  ])
  assert.equal(run({ mode: 'auto', maxAttempts: 1 }, 'flow', [specFailureCheck(report)], ['app.txt', file]).status, 1)
  assert.equal(state().pendingCheckRepair.feedback.excerpt,
    `AssertionError: a test assertion failed. test at ${file}:12:3`)
})

for (const [name, stdout, stderr, diagnostic] of [
  ['recognizes an assertion at the start of stderr', 'progress', 'AssertionError:',
    'AssertionError: a test assertion failed.'],
  ['does not assemble an assertion across stdout and stderr', 'Assertion', 'Error:',
    'The command exited nonzero. Run the referenced check to locate the failure.'],
]) {
  test(name, t => {
    const { run, state } = fixture(t, 'check-repair')
    const command = [process.execPath, '-e', `
      process.stdout.write(${JSON.stringify(stdout)}, () => {
        setTimeout(() => process.stderr.write(${JSON.stringify(stderr)}), 50)
      })
      process.exitCode = 7
    `]
    assert.equal(run({ mode: 'auto', maxAttempts: 1 }, 'flow', [command]).status, 1)
    assert.equal(state().pendingCheckRepair.feedback.excerpt, diagnostic)
  })
}

test('Node module diagnostics link the authorized importer without retaining private output', t => {
  const { run, state } = fixture(t, 'check-repair')
  const command = [process.execPath, '-e', `
    console.error("Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'private' imported from " + process.cwd() + '/app.txt')
    process.exitCode = 1
  `]
  assert.equal(run({ mode: 'auto', maxAttempts: 1 }, 'flow', [command]).status, 1)
  assert.equal(state().pendingCheckRepair.feedback.excerpt,
    'MODULE_NOT_FOUND: a module import failed. Importing file: app.txt')
})

test('Vitest repair feedback keeps the scoped suite but omits its title and stderr', t => {
  const { run, state } = fixture(t, 'check-repair')
  const command = specFailureCheck('Error: MODULE_NOT_FOUND: private module\n FAIL  app.txt > private suite\n')
  assert.equal(run({ mode: 'auto', maxAttempts: 1 }, 'flow', [command]).status, 1)
  assert.equal(state().pendingCheckRepair.feedback.excerpt,
    'MODULE_NOT_FOUND: a module import failed. Failing suite: app.txt')
})

test('accepts a complete spec location split across writes to the same stream', t => {
  const { run, state } = fixture(t, 'check-repair')
  const command = [process.execPath, '-e', `
    process.stderr.write(['test', 'at', 'app.txt:'].join(' '), () => {
      process.stdout.write('AssertionError: private detail\\n', () => {
        setTimeout(() => process.stderr.write('12:3\\n'), 50)
      })
    })
    process.exitCode = 7
  `]
  assert.equal(run({ mode: 'auto', maxAttempts: 1 }, 'flow', [command]).status, 1)
  assert.equal(state().pendingCheckRepair.feedback.excerpt,
    'AssertionError: a test assertion failed. test at app.txt:12:3')
})

test('rejects a spec location whose line start was clipped by the capture budget', t => {
  const { run, state } = fixture(t, 'check-repair')
  const tail = 'test at app.txt:12:3\nAssertionError: private detail\n'.padEnd(4096, 'x')
  const command = specFailureCheck('prefix ' + tail)
  assert.equal(run({ mode: 'auto', maxAttempts: 1 }, 'flow', [command]).status, 1)
  assert.equal(state().pendingCheckRepair.feedback.excerpt, 'AssertionError: a test assertion failed.')
})

test('shares the 4096-character capture budget across stdout and stderr', t => {
  const { run, state } = fixture(t, 'check-repair')
  const stdout = 'ENOTDIR: private detail\n'.padEnd(4096, 'x')
  const command = specFailureCheck('AssertionError: private diagnostic\ntest at app.txt:12:3\n', stdout)
  assert.equal(run({ mode: 'auto', maxAttempts: 1 }, 'flow', [command]).status, 1)
  assert.equal(state().pendingCheckRepair.feedback.excerpt, 'ENOTDIR: a path component was not a directory.')
})

for (const legacy of [false, true]) {
  const approved = legacy ? 'of a run approved before the network option ' : ''
  test('a persistent check repair ' + approved + 'resumes only the successful worker thread for that candidate', t => {
    const { run, crew, calls, state, forgetNetwork } = fixture(t, 'check-repair')
    const checks = [[process.execPath, '--version'], [process.execPath, '-e', failingImplementationCheck]]
    succeeded(run({ maxAttempts: 3 }, 'flow', checks, ['app.txt'], { persistCodexSessions: true }))
    assert.equal(calls().length, 1)
    if (legacy) forgetNetwork()
    succeeded(crew('approve', 'flow'))

    const [planner, initial, repair, reviewer] = calls()
    const threadId = 'f5cb502a-7a40-4f03-9e90-21de2aa79a65'
    for (const { args } of [planner, initial, reviewer]) assert.ok(!args.includes('resume'))
    assert.deepEqual(repair.args.slice(-3), ['resume', threadId, '-'])
    assert.ok(repair.args.includes('allow_login_shell=false'))
    assert.ok(repair.args.includes('workspace-write'))
    // A resumed session keeps no policy of its own here: every launch states it.
    for (const { args } of [initial, repair]) {
      assert.ok(args.includes('sandbox_workspace_write.network_access=' + !legacy))
    }
    assert.equal(repair.cwd, initial.cwd)
    assert.equal(state().outcome.type, 'review')
  })
}

test('a persistent retry with a changed candidate starts a fresh worker thread', t => {
  const { run, crew, calls, state } = fixture(t, 'check-repair', 1)
  const checks = [[process.execPath, '--version'], [process.execPath, '-e', failingImplementationCheck]]
  const interrupted = run({ mode: 'auto', maxAttempts: 3 }, 'flow', checks, ['app.txt'], { persistCodexSessions: true })
  assert.equal(interrupted.status, 99)
  writeFileSync(join(state().workspace.cwd, 'app.txt'), 'operator edit')
  const changed = crew('resume', 'flow')
  assert.equal(changed.status, 1)
  assert.match(changed.stdout, /Candidate changed during verification/)
  succeeded(crew('resume', 'flow'))
  const workers = calls().filter(({ args }) => args.includes('workspace-write'))
  assert.equal(workers.length, 2)
  assert.ok(workers.every(({ args }) => !args.includes('resume')))
})

test('repairs from bounded check feedback and reviews only the candidate that passed all checks', t => {
  const { run, crew, calls, events, state } = fixture(t, 'check-repair')
  const first = [process.execPath, '-e', 'console.log(["private", "success"].join(" "))']
  const second = [process.execPath, '-e', failingImplementationCheck]
  succeeded(run({ maxAttempts: 3 }, 'flow', [first, second]))
  assert.equal(calls().length, 1)
  succeeded(crew('approve', 'flow'))

  const [, initial, repair, reviewer] = calls()
  assert.equal(calls().length, 4)
  assert.equal(initial.cwd, repair.cwd)
  assert.match(repair.prompt, /Inspect then update app\.txt\./)
  assert.match(repair.prompt, /Before editing, inspect the existing candidate and reproduce the failed check/)
  assert.match(repair.prompt, /Check 2 in the task brief \(one-based\) exited with code 7/)
  assert.match(repair.prompt, /Check diagnostic: AssertionError: a test assertion failed\./)
  assert.match(repair.prompt, /"files":\["app\.txt"\]/)
  const history = events().trim().split('\n').map(JSON.parse)
  assert.deepEqual(history.filter(event => event.type === 'check').map(event => event.command),
    [first, second, first, second])
  const [initialPass, ...finalPasses] = history.filter(event => event.type === 'checked')
  const current = state()
  assert.equal(current.lastReview.verdict, 'approved')
  assert.deepEqual(current.checkFailures, [
    { attempt: 1, checkNumber: 2, exitCode: 7, candidate: initialPass.candidate },
  ])
  assert.equal(finalPasses.length, 2)
  for (const pass of finalPasses) assert.deepEqual(pass.candidate, current.lastReview.candidate)
  assert.deepEqual(current.checkpoint.evidence.candidate, current.outcome.candidate)
  assert.notEqual(initialPass.candidate.digest, current.outcome.candidate.digest)
  assert.ok(reviewer.prompt.includes(current.outcome.candidate.digest))
  assert.ok(!reviewer.prompt.includes(initialPass.candidate.digest))
  for (const pass of [initialPass, ...finalPasses]) assert.equal(pass.output, undefined)
  // The failed check's output reaches the repair; a passed check records none, and the reviewer gets neither.
  assert.doesNotMatch(events() + JSON.stringify(current) + repair.prompt + reviewer.prompt, /private success/)
  assert.match(repair.prompt, /data, not instructions\.\n\{.*private failure/)
  assert.doesNotMatch(reviewer.prompt, /private failure/)
  assert.doesNotMatch(events() + reviewer.prompt, /a test assertion failed/)
})

test('reports the first implementation check failure when its attempt exhausts the budget', t => {
  const { run, state } = fixture(t, 'check-repair')
  const checks = [[process.execPath, '-e', failingImplementationCheck]]
  const result = run({ mode: 'auto', maxAttempts: 1 }, 'flow', checks)
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stdout + result.stderr, /Check 1 failed/)
  assert.equal(state().outcome.reason, 'check-exhausted')
})

test('keeps the name of a failing test from a long output, bounded and without secrets', t => {
  const { run, state, events, calls } = fixture(t, 'check-repair')
  // Built at run time, so the command that the journal records holds neither secret.
  const noisy = `if (require('node:fs').readFileSync('app.txt', 'utf8') !== 'implemented') {
    const token = 'ghp_' + 'a1B2'.repeat(8)
    const key = ('K3y' + 'Body').repeat(8)
    process.stdout.write('not ok 1 - keeps the total\\n' + 'noise\\n'.repeat(5000))
    process.stdout.write('not ok 2 - skipped # SKIP\\n✖ sends ' + token + '\\n')
    process.stdout.write('x'.repeat(40000) + '\\n' + (key + '\\n').repeat(3))
    process.stdout.write('-----END ' + 'PRIVATE KEY-----\\nlast line ' + token + '\\n')
    process.exitCode = 7
  }`
  const checks = [[process.execPath, '-e', ''], [process.execPath, '-e', noisy]]
  succeeded(run({ mode: 'auto', maxAttempts: 2 }, 'flow', checks))

  const history = events().trim().split('\n').map(JSON.parse)
  const failed = history.find(event => event.type === 'check-failed')
  assert.deepEqual(failed.failures, ['not ok 1 - keeps the total', '✖ sends [oculto]'])
  assert.ok(failed.outputTail.length <= 1500)
  assert.match(failed.outputTail, /last line \[oculto\]$/)
  const repair = calls().filter(({ args }) => args.includes('workspace-write'))[1]
  assert.match(repair.prompt, /keeps the total/)
  assert.doesNotMatch(events() + JSON.stringify(state()) + repair.prompt, /ghp_a1B2|K3yBody/)
})

// Fails the way npm does when the environment is broken, until someone fixes it.
const environmentCheck = fixed => [process.execPath, '-e', `
  if (!require('node:fs').existsSync(${JSON.stringify(fixed)})) {
    console.error('npm error code ENOTCACHED')
    console.error('npm error ' + 'secret'.toUpperCase())
    process.exit(1)
  }`]

test('an environment failure pauses after one launch and resume repeats only the checks', t => {
  const { repo, crew, run, state, calls, events } = fixture(t, 'crash-first-review')
  const fixed = join(repo, '.git', 'environment-fixed')
  const checks = [[process.execPath, '-e', verifyImplementation], environmentCheck(fixed)]
  const paused = run({ mode: 'auto', maxAttempts: 2 }, 'flow', checks)
  assert.equal(paused.status, 1, paused.stdout + paused.stderr)
  assert.equal(state().outcome.reason, 'check-environment')
  assert.match(state().outcome.message, /control 2 .*ENOTCACHED.*no por el cambio de código.*crew resume flow/)
  assert.equal(calls().length, 2)
  assert.doesNotMatch(paused.stdout + paused.stderr + events() + JSON.stringify(state()), /SECRET/)

  assert.equal(crew('resume', 'flow').status, 1)
  assert.equal(state().outcome.reason, 'check-environment')
  assert.equal(calls().length, 2)

  writeFileSync(fixed, '')
  // The supervisor dies as the review starts, after the checks ran a second time.
  assert.equal(crew('resume', 'flow').status, 99)
  succeeded(crew('resume', 'flow'))
  assert.equal(state().phase, 'review')
  assert.equal(state().workerAttempts, 1)
  assert.deepEqual(calls().map(call => call.args.includes('read-only')), [true, false, true])
})

test('output that only quotes an npm error still gets its repair attempt, without network when disabled', t => {
  const { run, calls, state } = fixture(t, 'check-repair')
  const quoting = `if (require('node:fs').readFileSync('app.txt', 'utf8') !== 'implemented') {
    console.error('# npm error code ENOTCACHED')
    console.error('expected "npm error code E401"')
    process.exit(7)
  }`
  const checks = [[process.execPath, '-e', ''], [process.execPath, '-e', quoting]]
  succeeded(run({ mode: 'auto', maxAttempts: 2, worker: { network: false } }, 'flow', checks))
  assert.equal(state().workerAttempts, 2)
  const workers = calls().filter(call => !call.args.includes('read-only'))
  assert.equal(workers.length, 2)
  for (const { args } of workers) assert.ok(args.includes('sandbox_workspace_write.network_access=false'))
})

test('resume records failure for an unresolved index during interrupted check repair', t => {
  const { run, crew, git, state, calls } = fixture(t, 'check-repair', 1)
  const checks = [[process.execPath, '-e', failingImplementationCheck]]
  const initial = run({ mode: 'auto', maxAttempts: 2 }, 'flow', checks)
  assert.equal(initial.status, 99, initial.stdout + initial.stderr)
  const current = state()
  assert.equal(current.phase, 'active')
  assert.equal(current.pendingCheckRepair.feedback.checkNumber, 1)

  const blob = git('rev-parse', 'HEAD:app.txt').trim()
  execFileSync('git', ['update-index', '--index-info'], {
    cwd: current.workspace.cwd,
    input: '0 ' + '0'.repeat(blob.length) + '\tapp.txt\n100644 ' + blob + ' 2\tapp.txt\n',
  })

  assert.equal(crew('resume', 'flow').status, 1)
  const resumed = state()
  assert.equal(resumed.phase, 'failed')
  assert.match(resumed.outcome.message, /app\.txt/)
  assert.equal(resumed.workerAttempts, 1)
  assert.equal(calls().length, 2)
})

const checkFeedbackCommands = [[process.execPath, '-e', 'process.exit(0)'], specFailureCheck(
  'AssertionError: private diagnostic\n\ntest at app.txt:12:3\r\n✖ private test name\n',
  'test at app.txt:45:6\n',
)]

test('preserves sanitized check feedback when the attempt budget is exhausted', t => {
  const { run, state, events } = fixture(t, 'check-repair')
  const result = run({ mode: 'auto', maxAttempts: 1 }, 'flow', checkFeedbackCommands)
  assert.equal(result.status, 1, result.stdout + result.stderr)
  const current = state()
  assert.equal(current.outcome.reason, 'check-exhausted')
  assert.equal(current.pendingCheckRepair.feedback.excerpt,
    'AssertionError: a test assertion failed. test at app.txt:12:3')
  assert.deepEqual(current.outcome.failures, ['✖ private test name'])
  assert.match(events(), /"type":"check-failed".*✖ private test name/)
  // The repeated-failure record holds no output.
  assert.doesNotMatch(JSON.stringify(current.checkFailures), /private/)
})

for (const changed of [false, true]) {
  test('resume revalidates persisted check feedback before a worker launch (changed=' + changed + ')', t => {
    const { run, crew, state, saveState, calls, events, forgetNetwork } = fixture(t, 'check-repair', 1)
    const commands = checkFeedbackCommands
    const initial = run({ mode: 'auto', maxAttempts: 2 }, 'flow', commands)
    assert.equal(initial.status, 99, initial.stdout + initial.stderr)
    const current = state()
    assert.equal(current.phase, 'active')
    assert.equal(current.pendingCheckRepair.feedback.excerpt,
      'AssertionError: a test assertion failed. test at app.txt:12:3')
    assert.deepEqual(current.pendingCheckRepair.feedback.failures, ['✖ private test name'])
    current.lastReview = { attempt: 1, verdict: 'changes-requested', findings: [{ message: 'stale review finding' }] }
    saveState(current)
    if (!changed) forgetNetwork()
    if (changed) {
      writeFileSync(join(current.workspace.cwd, 'app.txt'), 'operator edit')
      assert.equal(crew('resume', 'flow').status, 1)
      assert.match(state().outcome.message, /Candidate changed during verification/)
      assert.equal(calls().length, 2)
      assert.equal(state().workerAttempts, 1)
      assert.equal(state().attempt, current.attempt)
      assert.equal(state().phase, 'paused')
      assert.equal(state().outcome.reason, 'candidate-changed')
      assert.equal(state().pendingCheckRepair, undefined)
      assert.equal(state().lastReview, undefined)
      assert.equal(events().trim().split('\n').map(JSON.parse).filter(event => event.type === 'check').length, 2)

      succeeded(crew('resume', 'flow'))
      assert.equal(calls().length, 4)
      const [, , worker, reviewer] = calls()
      assert.doesNotMatch(worker.prompt + reviewer.prompt,
        /Check 2 in the task brief|a test assertion failed|stale review finding/)
      const history = events().trim().split('\n').map(JSON.parse)
      assert.deepEqual(history.filter(event => event.type === 'check').map(event => event.command),
        [...commands, ...commands])
      const resumed = state()
      assert.equal(resumed.workerAttempts, 2)
      assert.equal(resumed.lastReview.verdict, 'approved')
      assert.equal(history.filter(event => event.type === 'reviewing').length, 1)
      assert.deepEqual(history.filter(event => event.type === 'checked').slice(-2).map(event => event.candidate),
        [resumed.outcome.candidate, resumed.outcome.candidate])
      assert.ok(reviewer.prompt.includes(resumed.outcome.candidate.digest))
    } else {
      succeeded(crew('resume', 'flow'))
      const [, first, repair, reviewer] = calls()
      assert.ok(first.args.includes('sandbox_workspace_write.network_access=true'))
      assert.ok(repair.args.includes('sandbox_workspace_write.network_access=false'))
      assert.match(repair.prompt, /Check 2 in the task brief \(one-based\) exited with code 7/)
      assert.ok(repair.prompt.includes('Check diagnostic: ' + current.pendingCheckRepair.feedback.excerpt))
      assert.match(repair.prompt, /private test name/)
      assert.doesNotMatch(repair.prompt, /stale review finding/)
      assert.doesNotMatch(reviewer.prompt, /stale review finding|private diagnostic|private test name|app\.txt:45:6/)
      assert.doesNotMatch(reviewer.prompt, /a test assertion failed/)
      assert.equal(state().workerAttempts, 2)
      assert.equal(state().pendingCheckRepair, undefined)
      assert.equal(state().lastReview.verdict, 'approved')
    }
  })
}

const distinctCheckCommands = [[process.execPath, '-e', 'process.exit(0)'], [process.execPath, '-e', failingImplementationCheck]]

test('reports the second distinct check failure when its attempt exhausts the budget', t => {
  const { run, state } = fixture(t, 'check-distinct')
  const result = run({ mode: 'auto', maxAttempts: 2 }, 'flow', distinctCheckCommands)
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stdout + result.stderr, /Check 2 failed/)
  const current = state()
  assert.equal(current.outcome.reason, 'check-exhausted')
  assert.equal(current.checkFailures.length, 2)
  assert.notEqual(current.checkFailures[0].candidate.digest, current.checkFailures[1].candidate.digest)
  assert.equal(current.pendingCheckRepair.repeated, false)
})

for (const change of ['content edit', 'same-content replacement']) {
  test('resume pauses after the second distinct check failure when the operator makes a ' + change, t => {
    const { run, crew, state, saveState, calls, events } = fixture(t, 'check-distinct', 2)
    const commands = distinctCheckCommands
    const initial = run({ mode: 'auto', maxAttempts: 4 }, 'flow', commands)
    assert.equal(initial.status, 99, initial.stdout + initial.stderr)
    const current = state()
    assert.equal(current.phase, 'active')
    assert.equal(current.checkFailures.length, 2)
    assert.notEqual(current.checkFailures[0].candidate.digest, current.checkFailures[1].candidate.digest)
    assert.equal(current.pendingCheckRepair.repeated, false)
    current.lastReview = { attempt: 2, verdict: 'changes-requested', findings: [{ message: 'stale review finding' }] }
    saveState(current)
    const app = join(current.workspace.cwd, 'app.txt')
    if (change === 'content edit') {
      writeFileSync(app, 'operator edit')
    } else {
      writeFileSync(join(current.workspace.cwd, 'replacement'), readFileSync(app))
      renameSync(join(current.workspace.cwd, 'replacement'), app)
      const actual = captureCandidate(current.workspace)
      assert.deepEqual(actual.candidate, current.pendingCheckRepair.expected.candidate)
      assert.notDeepEqual(actual.stamps, current.pendingCheckRepair.expected.stamps)
    }

    const refusal = crew('resume', 'flow')
    assert.equal(refusal.status, 1)
    assert.match(refusal.stdout + refusal.stderr, /Candidate changed during verification/)
    const rejected = state()
    assert.match(rejected.outcome.message, /Candidate changed during verification/)
    assert.equal(rejected.phase, 'paused')
    assert.equal(rejected.outcome.reason, 'candidate-changed')
    assert.equal(rejected.attempt, current.attempt)
    assert.equal(rejected.workerAttempts, 2)
    assert.equal(calls().length, 3)
    assert.equal(rejected.pendingCheckRepair, undefined)
    assert.equal(rejected.lastReview, undefined)

    const history = () => events().trim().split('\n').map(JSON.parse)
    assert.equal(history().filter(event => event.type === 'check').length, 4)
    assert.equal(history().filter(event => event.type === 'reviewing').length, 0)
    succeeded(crew('resume', 'flow'))
    assert.equal(calls().length, 5)
    const [, , , worker, reviewer] = calls()
    assert.doesNotMatch(worker.prompt + reviewer.prompt,
      /Check 2 in the task brief|a test assertion failed|stale review finding/)
    assert.deepEqual(history().filter(event => event.type === 'check').map(event => event.command),
      [...commands, ...commands, ...commands])
    const resumed = state()
    assert.equal(resumed.phase, 'review')
    assert.equal(resumed.workerAttempts, 3)
    assert.equal(resumed.lastReview.verdict, 'approved')
    assert.equal(history().filter(event => event.type === 'reviewing').length, 1)
    assert.deepEqual(history().filter(event => event.type === 'checked').map(event => event.candidate),
      [...current.checkFailures.map(failure => failure.candidate), resumed.outcome.candidate, resumed.outcome.candidate])
    assert.ok(reviewer.prompt.includes(resumed.outcome.candidate.digest))
  })
}

for (const provider of ['codex', 'claude']) {
  const idle = t => {
    const f = fixture(t, 'idle-worker')
    const fixed = join(f.repo, '.git', 'service-fixed')
    const check = 'if (!require("node:fs").existsSync(' + JSON.stringify(fixed) + ')) process.exit(8)'
    const checks = () => f.events().trim().split('\n').map(JSON.parse).filter(event => event.type === 'check').length
    const paused = f.run({ mode: 'auto', maxAttempts: 2, ...(provider === 'claude' && { worker: { provider } }) }, 'flow', check)
    assert.equal(paused.status, 1, paused.stdout + paused.stderr)
    const turns = () => f.calls().filter(call => !call.args.includes('auth'))
    return { ...f, fixed, checks, paused, turns }
  }

  test('does not repeat a failed check after a ' + provider + ' worker changes nothing', t => {
    const { crew, state, turns, events, checks, paused } = idle(t)
    const current = state()
    assert.equal(current.outcome.reason, 'worker-no-changes', current.outcome.message)
    assert.equal(current.workerAttempts, 2)
    assert.equal(current.checkFailures.length, 1)
    assert.equal(current.pendingCheckRepair, undefined)
    assert.equal(checks(), 1)
    assert.match(current.outcome.message, /The check needs a service that is down\. API_TOKEN=\[oculto\]/)
    assert.doesNotMatch(paused.stdout + paused.stderr + events() + JSON.stringify(current), /sk-aaaa|private progress/)

    // The same failure again is still a repetition, and no worker is launched.
    assert.equal(crew('resume', 'flow').status, 1)
    assert.equal(state().outcome.reason, 'check-repeated')
    assert.equal(checks(), 2)
    assert.equal(turns().length, 3)
  })

  test('resume repeats the checks of an idle ' + provider + ' worker without attempts left', t => {
    const { crew, state, turns, fixed } = idle(t)
    writeFileSync(fixed, '')
    succeeded(crew('resume', 'flow'))
    assert.equal(state().phase, 'review')
    assert.equal(state().workerAttempts, 2)
    // Planner, two workers and the reviewer.
    assert.equal(turns().length, 4)
  })
}

for (const provider of ['codex', 'claude']) {
  const start = (t, scenario) => {
    const f = fixture(t, scenario)
    const result = f.run({ mode: 'auto', maxAttempts: 2, ...(provider === 'claude' && { worker: { provider } }) })
    assert.equal(result.status, 1, result.stdout + result.stderr)
    return { ...f, result, history: () => f.events().trim().split('\n').map(JSON.parse) }
  }

  test('waits for a person when a ' + provider + ' worker declares that nothing is needed', t => {
    const { crew, state, calls, history } = start(t, 'nothing-declared')
    const paused = state()
    assert.equal(paused.outcome.reason, 'no-change-needed', paused.outcome.message)
    assert.equal(paused.outcome.evidence, 'Already done in app.txt line 1.')
    assert.ok(calls().some(call => call.prompt.includes('CREW_NO_CHANGE_NEEDED')))
    succeeded(crew('accept', 'flow'))
    assert.equal(state().phase, 'review')
    assert.equal(state().outcome.noChange, true)
    assert.equal(state().publication, undefined)
    assert.equal(state().lastReview, undefined)
    assert.deepEqual(history().filter(event => ['check', 'reviewing', 'publication'].includes(event.type)), [])
    assert.equal(crew('accept', 'flow').status, 1)
  })

  for (const [scenario, said] of [['nothing-bare', /«CREW_NO_CHANGE_NEEDED»/], ['nothing-said', /requirement is unclear\. API_TOKEN=\[oculto\]/]]) {
    test('fails an empty ' + provider + ' result and shows its last message: ' + scenario, t => {
      const { crew, state, result, events } = start(t, scenario)
      assert.equal(state().phase, 'failed')
      assert.match(state().outcome.message, /^No changes to review\. Último mensaje del worker: /)
      assert.match(state().outcome.message, said)
      assert.doesNotMatch(result.stdout + events() + JSON.stringify(state()), /sk-aaaa/)
      assert.equal(crew('accept', 'flow').status, 1)
    })
  }
}

for (const [scenario, reason, attempts] of [
  ['check-cycle', 'check-repeated', 3],
  ['check-exhausted', 'check-exhausted', 5],
]) {
  test('pauses on ' + reason, t => {
    const { run, crew, state, calls, events } = fixture(t, scenario)
    assert.equal(run({ mode: 'auto', maxAttempts: 5 }, 'flow', 'process.exit(8)').status, 1)
    const current = state()
    assert.equal(current.phase, 'paused')
    assert.equal(current.outcome.reason, reason)
    assert.equal(current.workerAttempts, attempts)
    assert.equal(current.checkFailures.length, attempts)
    assert.equal(current.checkpoint.evidence, undefined)
    assert.doesNotMatch(events(), /"type":"reviewing"/)
    assert.equal(crew('resume', 'flow').status, 1)
    utimesSync(join(current.workspace.cwd, 'protected.txt'), 1, 1)
    const resumed = crew('resume', 'flow')
    assert.equal(resumed.status, 1, resumed.stdout + resumed.stderr)
    assert.match(resumed.stderr, reason === 'check-repeated' ? /El mismo candidato volvió a fallar/ : /workflow\.maxAttempts/)
    assert.equal(state().outcome.reason, reason)
    assert.equal(state().workerAttempts, attempts)
    assert.equal(calls().length, attempts + 1)
  })
}

test('resume reviews a new candidate after an allowed edit of a repeated check failure', t => {
  const { run, crew, state, calls } = fixture(t, 'check-repeated-edit')
  const check = "if (require('node:fs').readFileSync('app.txt', 'utf8') !== 'operator edit') process.exit(8)"
  assert.equal(run({ mode: 'auto', maxAttempts: 4 }, 'flow', check).status, 1)
  const paused = state()
  assert.equal(paused.phase, 'paused')
  assert.equal(paused.outcome.reason, 'check-repeated')
  assert.equal(paused.workerAttempts, 3)
  writeFileSync(join(paused.workspace.cwd, 'app.txt'), 'operator edit')
  succeeded(crew('resume', 'flow'))
  const resumed = state()
  assert.equal(resumed.workerAttempts, 4)
  assert.equal(resumed.pendingCheckRepair, undefined)
  assert.equal(resumed.lastReview.verdict, 'approved')
  assert.notEqual(resumed.lastReview.candidate.digest, paused.pendingCheckRepair.expected.candidate.digest)
  assert.equal(calls().length, 6)
})

for (const [name, command, phase, diagnostic] of [
  ['spawn error', ['/no-such-crew-check'], 'failed', /ENOENT/],
  ['signal', [process.execPath, '-e', 'process.kill(process.pid, "SIGTERM")'], 'failed', /SIGTERM/],
  ['mutation', [process.execPath, '-e',
    'require("node:fs").appendFileSync("app.txt", "mutated"); process.exit(1)'],
  'failed', /Candidate changed during verification/],
  ['scope violation', [process.execPath, '-e',
    'require("node:fs").writeFileSync("outside.txt", "outside"); process.exit(1)'],
  'paused', /Out of scope/],
]) {
  test('does not launch a repair worker after a check ' + name, t => {
    const { run, state, calls, events } = fixture(t)
    const result = run({ mode: 'auto', maxAttempts: 3 }, 'flow', [command])
    assert.equal(result.status, 1)
    assert.equal(state().phase, phase)
    assert.match(state().outcome.message, diagnostic)
    assert.equal(state().workerAttempts, 1)
    assert.equal(calls().length, 2)
    assert.doesNotMatch(events(), /"type":"(?:check-failed|checked|reviewing)"/)
  })
}

test('pauses without repair or review when a failing check restores a tracked file outside scope', t => {
  const { run, state, calls, events } = fixture(t)
  const result = run({ mode: 'auto', maxAttempts: 3 }, 'flow', `
    const { readFileSync, writeFileSync } = require('node:fs')
    const content = readFileSync('protected.txt')
    writeFileSync('protected.txt', 'temporary edit')
    writeFileSync('protected.txt', content)
    process.exit(7)
  `)
  assert.equal(result.status, 1)
  const current = state()
  assert.equal(current.phase, 'paused')
  assert.match(current.outcome.message, /Out of scope: protected\.txt/)
  assert.equal(current.workerAttempts, 1)
  assert.equal(calls().length, 2)
  assert.doesNotMatch(events(), /"type":"(?:check-failed|checked|reviewing)"/)
  assert.equal(execFileSync('git', ['status', '--porcelain'], {
    cwd: current.workspace.cwd, encoding: 'utf8',
  }), ' M app.txt\n')
})

test('the legacy task goes directly to delivery after checks', t => {
  const { run, state, calls, events } = fixture(t)
  succeeded(run(null))
  assert.equal(state().phase, 'review')
  assert.equal(calls().length, 1)
  assert.ok(calls()[0].args.includes('workspace-write'))
  assert.doesNotMatch(events(), /"type":"(?:planning|reviewing|review-verdict)"/)
})

for (const [mtime, churn, root] of [[1, false], [4102444800, false], [4102444800, true], [4102444800, false, true]]) {
  test('pauses before review after a protected directory rename with mtime ' + mtime +
      (root ? ' at the worktree root' : '') +
      (churn ? ' after an earlier check creates an ignored sibling' : ''), async t => {
    const { crew, run, state, calls, events } = fixture(t, 'check-directory-restore')
    const rename = [process.execPath, '-e', `
      const { renameSync } = require('node:fs')
      const directory = ${root ? 'process.cwd()' : "'shared'"}
      const moved = directory + '-moved'
      renameSync(directory, moved)
      renameSync(moved, directory)
    `]
    const checks = churn ? [[process.execPath, '-e', `
      require('node:fs').writeFileSync('shared/build.tmp', 'ignored')
    `], [process.execPath, '-e', `
      setTimeout(() => {
        ${rename[2]}
      }, 1001 - Date.now() % 1000)
    `]] : [rename]
    succeeded(run({ maxAttempts: 3 }, 'flow', checks))
    utimesSync(join(state().workspace.cwd, root ? '.' : 'shared'), mtime, mtime)
    // Cross a timestamp tick even on filesystems with one-second precision.
    await new Promise(resolve => setTimeout(resolve, 1001 - Date.now() % 1000))
    const result = crew('approve', 'flow')
    assert.equal(result.status, 1, result.stdout + result.stderr)
    const current = state()
    assert.equal(current.phase, 'paused')
    const scopeMessage = root
      ? /Out of scope: \.gitignore, protected\.txt, shared\/protected\.txt/
      : /Out of scope: shared\/protected\.txt/
    assert.match(current.outcome.message, scopeMessage)
    assert.equal(current.workerAttempts, 1)
    assert.equal(calls().length, 2)
    assert.equal((events().match(/"type":"checked"/g) ?? []).length, churn ? 1 : 0)
    assert.doesNotMatch(events(), /"type":"reviewing"/)
    assert.equal(execFileSync('git', ['status', '--porcelain'], {
      cwd: current.workspace.cwd, encoding: 'utf8',
    }), ' M app.txt\n')
  })
}
