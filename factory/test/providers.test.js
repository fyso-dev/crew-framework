import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))
const fake = String.raw`
const { appendFileSync, writeFileSync } = require('node:fs')
const { basename } = require('node:path')
const [file, ...args] = process.argv.slice(1)
const name = basename(file)
const emit = event => console.log(JSON.stringify(event))
appendFileSync(process.env.CREW_TEST_TRACE, JSON.stringify({
  name, args, cwd: process.cwd(),
  apiCredential: Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN ||
    process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.CLAUDE_CODE_USE_BEDROCK),
  noModelFallback: process.env.CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK === '1',
}) + '\n')
const scenario = process.env.CREW_TEST_SCENARIO
if (args.includes('auth')) {
  emit({ loggedIn: true, authMethod: scenario === 'api-key' ? 'api_key' : 'claude.ai', apiProvider: 'firstParty' })
} else {
  let prompt = ''
  process.stdin.setEncoding('utf8').on('data', text => { prompt += text })
  process.stdin.on('end', () => {
    const task = JSON.parse(prompt.trim().split('\n').at(-1))
    writeFileSync(task.files[0], name)
    if (name === 'codex') {
      emit({ type: 'thread.started', thread_id: 'f5cb502a-7a40-4f03-9e90-21de2aa79a65' })
      return emit({ type: 'turn.completed' })
    }
    emit({ type: 'system', subtype: 'init', model: 'claude-sonnet-5-6' })
    emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit' }] } })
    if (scenario === 'incomplete') return
    if (scenario === 'malformed') return console.log('private non-JSON diagnostic')
    if (scenario === 'exit') process.exitCode = 5
    emit({
      type: 'result', subtype: scenario === 'error-result' ? 'error_during_execution' : 'success',
      is_error: scenario === 'api-error', result: 'private model output',
    })
  })
}
`

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'crew-provider-test-'))
  const repo = join(root, 'repo')
  const bin = join(root, 'bin')
  mkdirSync(repo)
  mkdirSync(bin)
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' })
  const worktrees = []
  t.after(() => {
    for (const cwd of worktrees) git('worktree', 'remove', '--force', cwd)
    rmSync(root, { recursive: true, force: true })
  })
  git('init', '-b', 'main')
  writeFileSync(join(repo, 'app.txt'), 'baseline')
  git('add', 'app.txt')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgSign=false', 'commit', '-m', 'Baseline')
  for (const name of ['claude', 'codex']) {
    writeFileSync(join(bin, name), '#!' + process.execPath + '\n' + fake, { mode: 0o700 })
  }

  return function run(id, overrides, scenario = 'success') {
    const contract = join(root, id + '.json')
    const trace = join(root, id + '-trace.jsonl')
    writeFileSync(contract, JSON.stringify({
      id, title: 'Update app', files: ['app.txt'],
      checks: [[process.execPath, '--version']], ...overrides,
    }))
    const result = spawnSync(process.execPath, [cli, 'run', contract], {
      cwd: repo, encoding: 'utf8', timeout: 10_000,
      env: {
        ...process.env, PATH: bin + delimiter + process.env.PATH,
        CREW_TEST_TRACE: trace, CREW_TEST_SCENARIO: scenario,
        ANTHROPIC_API_KEY: 'mock-key', ANTHROPIC_AUTH_TOKEN: 'mock-token',
        CLAUDE_CODE_OAUTH_TOKEN: 'mock-oauth', CLAUDE_CODE_USE_BEDROCK: '1',
      },
    })
    assert.ifError(result.error)
    const events = readFileSync(join(repo, '.git', 'crew-runs', id + '.jsonl'), 'utf8')
      .trim().split('\n').map(JSON.parse)
    const workspace = events.find(event => event.type === 'workspace')
    if (workspace) worktrees.push(workspace.cwd)
    const invocations = readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse)
    return { result, events, workspace, invocations }
  }
}

test('runs Claude Code in the worktree through a local subscription and reports activity', t => {
  const run = fixture(t)
  const { result, events, workspace, invocations } = run('claude-run', { provider: 'claude' })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(events[0].provider, 'claude')
  assert.equal(events[0].model, 'sonnet')
  assert.match(result.stdout, /plan.*claude · sonnet/)
  assert.match(result.stdout, /Claude inició la tarea · claude-sonnet-5-6/)
  assert.equal(events.find(event => event.type === 'activity' && event.message.startsWith('Claude inició la tarea'))?.reportedModel,
    'claude-sonnet-5-6')
  assert.match(result.stdout, /Claude está editando archivos/)
  assert.equal(events.at(-1).type, 'review')
  assert.doesNotMatch(result.stdout, /private model output/)
  assert.equal(readFileSync(join(workspace.cwd, 'app.txt'), 'utf8'), 'claude')
  assert.deepEqual(invocations.map(call => call.name), ['claude', 'claude'])
  assert.deepEqual(invocations[0].args.slice(-3), ['auth', 'status', '--json'])
  assert.ok(invocations.every(call => call.cwd === workspace.cwd && !call.apiCredential && call.noModelFallback))
  const { args } = invocations[1]
  assert.deepEqual(args.slice(-2), ['--model', 'sonnet'])
  for (const flag of ['--restricted', '--print', '--verbose', '--strict-mcp-config', '--no-session-persistence']) {
    assert.ok(args.includes(flag), flag)
  }
  assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json')
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'acceptEdits')
  assert.ok(!args.some(arg => /dangerously|bypass|fallback-model|Bash/.test(arg)))
})

test('keeps Codex conversation identity only when persistence is requested', t => {
  const run = fixture(t)
  const enabled = run('persistent', { persistCodexSessions: true })
  assert.equal(enabled.result.status, 0, enabled.result.stderr)
  assert.ok(!enabled.invocations[0].args.includes('--ephemeral'))
  assert.equal(enabled.events.find(event => event.type === 'agent-session')?.sessionId,
    'f5cb502a-7a40-4f03-9e90-21de2aa79a65')
  assert.doesNotMatch(enabled.result.stdout, /agent-session|f5cb502a/)
  const ephemeral = run('ephemeral', {})
  assert.equal(ephemeral.result.status, 0, ephemeral.result.stderr)
  assert.ok(ephemeral.invocations[0].args.includes('--ephemeral'))
  assert.ok(!ephemeral.events.some(event => event.type === 'agent-session'))
})

test('keeps Codex as the default and explicitly passes its model', t => {
  const run = fixture(t)
  const { result, events, workspace, invocations } = run('codex-run', {})
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(events[0].provider, 'codex')
  assert.equal(events[0].model, 'gpt-6.2-sol')
  assert.equal(events.at(-1).type, 'review')
  assert.deepEqual(invocations.map(call => call.name), ['codex'])
  assert.equal(invocations[0].cwd, workspace.cwd)
  assert.ok(invocations[0].args.includes('--model=gpt-6.2-sol'))
  assert.ok(invocations[0].args.includes('workspace-write'))
  assert.ok(invocations[0].args.includes('sandbox_workspace_write.network_access=true'))
})

test('reports Claude authentication and execution failures without fallback or checks', t => {
  const run = fixture(t)
  const failures = [
    ['api-key', /sesión local de Claude.ai/],
    ['error-result', /Claude informó que falló la tarea/],
    ['api-error', /Claude informó que falló la tarea/],
    ['incomplete', /Claude finalizó sin confirmar la tarea/],
    ['malformed', /Claude devolvió un evento JSON inválido/],
    ['exit', /Claude terminó con error: 5/],
  ]
  for (const [scenario, message] of failures) {
    const { result, events, invocations } = run(scenario, { provider: 'claude', model: 'opus' }, scenario)
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.equal(events[0].model, 'opus')
    assert.equal(events.at(-1).type, 'failed')
    assert.match(events.at(-1).message, message)
    assert.ok(!events.some(event => event.type === 'check' || event.type === 'review'))
    assert.doesNotMatch(result.stdout, /private model output|private non-JSON diagnostic/)
    const expectedInvocations = scenario === 'api-key' ? ['claude'] : ['claude', 'claude']
    assert.deepEqual(invocations.map(call => call.name), expectedInvocations)
    if (scenario !== 'api-key') assert.deepEqual(invocations[1].args.slice(-2), ['--model', 'opus'])
  }
})
