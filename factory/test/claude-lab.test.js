import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { claudeModels, install, model } from '../evals/lab/provider.mjs'

const providerModule = new URL('../evals/lab/provider.mjs', import.meta.url).href
const sessionIds = ['34ab9d16-af96-4cdf-b165-5acbbfc24e61', 'ba7e4603-50b4-4da6-9fac-02802b4b4ca2',
  '7319447a-ffc9-43a7-9c4d-91ee0df87f47']

function setup(t, seed = { 'service.mjs': 'original content\n' }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'claude-lab-test-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const [repo, bin, home, preflight, worktree, external] = ['seed', 'tools', 'home', 'preflight', 'worker', 'external']
    .map(name => join(root, name))
  for (const path of [repo, bin, home, preflight, worktree, external]) mkdirSync(path)
  for (const path of [repo, worktree]) {
    for (const [file, text] of Object.entries(seed)) writeFileSync(join(path, file), text)
  }
  writeFileSync(join(root, 'hidden.txt'), 'never sent')
  const fake = join(external, 'claude')
  const state = join(external, 'state.json')
  const trace = join(external, 'trace.jsonl')
  const configure = (options = {}) => writeFileSync(state, JSON.stringify(options))
  configure()
  writeFileSync(fake, '#!' + process.execPath + '\n' + `
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    const args = process.argv.slice(2)
    const options = JSON.parse(fs.readFileSync(${JSON.stringify(state)}))
    const emit = row => console.log(JSON.stringify(row))
    const get = key => args[args.indexOf(key) + 1]
    assert.equal(process.env.HOME, ${JSON.stringify(home)})
    assert.equal(process.env.USER, require('node:os').userInfo().username)
    assert.equal(process.env.TMPDIR, process.cwd())
    for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN',
      'CLAUDE_CODE_USE_BEDROCK', 'AWS_SECRET_ACCESS_KEY', 'HTTPS_PROXY', 'CREW_SESSION']) {
      assert.equal(process.env[key], undefined)
    }
    if (args.includes('--version')) {
      console.log('2.1.358 (Claude Code)')
    } else {
      for (const flag of ['--restricted', '--safe-mode', '--strict-mcp-config']) assert.ok(args.includes(flag))
      if (args.includes('auth')) {
        emit({ loggedIn: true, authMethod: options.auth ?? 'claude.ai', apiProvider: options.backend ?? 'firstParty',
          email: 'fixture-secret@example.org' })
      } else {
        const input = fs.readFileSync(0, 'utf8')
        const role = input.includes('Review this checked candidate') ? 'review'
          : input.includes('complete updated UTF-8 text') ? 'worker' : 'plan'
        const slot = ['plan', 'worker', 'review'].indexOf(role)
        const model = options.model ?? 'claude-' + get('--model') + '-5-6'
        const session_id = ${JSON.stringify(sessionIds)}[slot]
        for (const flag of ['--print', '--no-session-persistence', '--no-chrome', '--disable-slash-commands']) {
          assert.ok(args.includes(flag))
        }
        for (const flag of ['--fallback-model', '--resume', '--continue', '--json-schema', '--bare']) {
          assert.ok(!args.includes(flag))
        }
        assert.equal(get('--tools'), '')
        assert.equal(get('--disallowed-tools'), 'mcp__*')
        assert.equal(get('--max-turns'), '1')
        assert.equal(process.env.CLAUDE_CODE_MAX_RETRIES, '0')
        assert.ok(!fs.existsSync('service.mjs'))
        assert.doesNotMatch(input, /hidden\.txt|never sent|fixture-secret/)
        if (options.inventory) {
          const snapshot = key => JSON.parse(input.split(key + ':\\n')[1].split('\\n')[0])
          const { initial, lesson } = options.inventory
          assert.equal(input.includes(lesson), role === 'plan')
          assert.deepEqual(snapshot('Current worktree'), role === 'review' ? { ...initial, ...options.edits } : initial)
          if (role === 'review') assert.deepEqual(snapshot('Pinned base'), initial)
        } else {
          assert.match(input, /Current worktree:.*service\.mjs/s)
          if (role === 'review') assert.match(input, /Pinned base:.*original content.*Current worktree:.*edited content/s)
        }
        fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ role, alias: get('--model'), effort: get('--effort'),
          cwd: process.cwd() }) + '\\n')
        const answer = role === 'plan' ? 'Plan fixture-secret'
          : JSON.stringify(role === 'review' ? { verdict: 'approved', findings: [] }
            : options.edits ?? { 'service.mjs': 'edited content\\n' })
        const result = role === 'plan' ? answer : '\x60\x60\x60json\\n' + answer + '\\n\x60\x60\x60'
        const plugins = ['agents-md', 'privacy', 'plugin-authoring', 'flag-gate', 'flag', 'verbs'].map(plugin => {
          const name = 'cc-plugin-' + plugin
          return { name, source: name + (options.customPlugin ? '@user' : '@builtin'), path: process.cwd() }
        })
        emit({ type: 'system', subtype: 'init', session_id, model, apiKeySource: options.apiKeySource ?? 'none',
          tools: [], mcp_servers: [], plugins })
        emit({ type: 'system', subtype: 'status', status: null, session_id })
        emit({ type: 'assistant', session_id, parent_tool_use_id: null, message: { model,
          content: [{ type: 'thinking', thinking: 'fixture-secret thinking' }, { type: 'redacted_thinking' }] } })
        emit({ type: 'assistant', session_id, parent_tool_use_id: null, message: { model,
          content: [{ type: options.tool ? 'tool_use' : 'text', text: answer }] } })
        emit({ type: 'result', subtype: 'success', is_error: !!options.quota, session_id, num_turns: options.turns ?? 1,
          modelUsage: { [model]: {} }, permission_denials: options.denied ? [{ tool_name: 'Bash' }] : [],
          result: options.quota ? 'You have hit your limit: fixture-secret' : result,
          usage: { input_tokens: 8, cache_read_input_tokens: 3, cache_creation_input_tokens: 5, output_tokens: 4 },
          total_cost_usd: 0.03 })
      }
    }
  `, { mode: 0o700 })
  const preflightResult = () => spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import { claudeProvider } from ${JSON.stringify(providerModule)}
    try { console.log(JSON.stringify(claudeProvider(${JSON.stringify(preflight)}))) }
    catch (error) { console.error(error.message); process.exitCode = 3 }
  `], { cwd: root, env: { PATH: external + delimiter + '/usr/bin:/bin', HOME: home,
    ANTHROPIC_API_KEY: 'fixture-secret', ANTHROPIC_BASE_URL: 'https://example.invalid', CLAUDE_CODE_OAUTH_TOKEN: 'fixture-secret',
    CLAUDE_CONFIG_DIR: external, CLAUDE_CODE_USE_BEDROCK: '1', AWS_SECRET_ACCESS_KEY: 'fixture-secret',
    HTTPS_PROXY: 'https://example.invalid', CREW_SESSION: 'fixture-secret', USER: 'fixture-spoofed-user' }, encoding: 'utf8' })
  const prepare = (config = {}, files = ['service.mjs']) => {
    const result = preflightResult()
    assert.equal(result.status, 0, result.stderr)
    const live = JSON.parse(result.stdout)
    assert.equal(live.provider, 'claude')
    assert.equal(live.version, '2.1.358 (Claude Code)')
    assert.match(live.binary, /^[0-9a-f]{64}$/)
    install({ root, repo, bin }, { task: { files } }, { maxCalls: 3, ...config }, live)
  }
  const call = (role, input = 'Inspect this worktree') => spawnSync(join(bin, 'codex'), ['exec', '--json', '--ephemeral', '--model=' + model, '--sandbox',
    ...(role === 'worker' ? ['workspace-write', '-c', 'sandbox_workspace_write.network_access=false'] : ['read-only']), '-'],
  { cwd: worktree, env: { HOME: worktree, PATH: bin, ANTHROPIC_API_KEY: 'fixture-secret' }, encoding: 'utf8',
    input: role === 'review' ? 'Review this checked candidate' : input })
  const receipt = (slot, suffix) => JSON.parse(readFileSync(join(root, `${slot}.${suffix}`)))
  return { root, trace, fake, worktree, configure, preflightResult, prepare, call, receipt }
}

test('Claude keeps one text-only dispatch per role, applies allowlisted edits and records private evidence', t => {
  const fx = setup(t)
  fx.prepare()
  const roles = ['plan', 'worker', 'review']
  const responses = roles.map(role => fx.call(role))
  assert.deepEqual(responses.map(result => result.status), [0, 0, 0], responses.map(result => result.stderr).join('\n'))
  const trace = readFileSync(fx.trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(trace.map(({ role, alias }) => [role, alias]), Object.entries(claudeModels))
  assert.deepEqual(trace.map(row => row.effort), ['medium', 'medium', 'high'])
  assert.equal(new Set(trace.map(row => row.cwd)).size, 3)
  assert.equal(readFileSync(join(fx.worktree, 'service.mjs'), 'utf8'), 'edited content\n')
  assert.match(responses[1].stdout, /Edits applied/)
  assert.match(responses[2].stdout, /approved/)
  for (const [index, role] of roles.entries()) {
    const slot = index + 1
    const observed = fx.receipt(slot, 'provider')
    assert.equal(observed.model, 'claude-' + claudeModels[role] + '-5-6')
    assert.equal(observed.turn, 'completed')
    assert.equal(observed.session, fx.receipt(slot, 'done').session)
    assert.deepEqual(fx.receipt(slot, 'usage'), { input: 16, output: 4, cached: 3, usd: 0.03 })
  }
  assert.equal(fx.call('worker').status, 97)
  assert.equal(existsSync(join(fx.root, '4.dispatch')), false)
  const evidence = readdirSync(fx.root).filter(file => /^\d+\./.test(file))
    .map(file => readFileSync(join(fx.root, file), 'utf8')).join('\n')
  for (const secret of [...sessionIds, fx.root, 'fixture-secret', 'edited content']) assert.ok(!evidence.includes(secret))
})

test('Claude sees only the new project until review, and a recalled lesson goes directly to planning alone', t => {
  const initial = { 'AGENTS.md': 'Project protocol', 'verify.mjs': 'Fixed verifier' }
  const edits = { 'service.mjs': 'New inventory service', 'README.md': 'Inventory contract', 'regression.json': '[]' }
  const lesson = 'Sentinel for an isolated lesson'
  const fx = setup(t, initial)
  fx.configure({ inventory: { initial, lesson }, edits })
  const runId = 'lab-' + sessionIds[0]
  fx.prepare({ inventory: { runId, ticket: 'T01', lesson } }, Object.keys(edits))
  for (const role of ['plan', 'worker', 'review']) {
    const result = fx.call(role, JSON.stringify({ id: runId }))
    assert.equal(result.status, 0, role + ' ' + result.stderr)
  }
  assert.match(fx.receipt(1, 'context').lesson, /^[a-f0-9]{64}$/)
  for (const slot of [2, 3]) assert.equal(fx.receipt(slot, 'context').lesson, null)
  for (const [name, text] of Object.entries(edits)) assert.equal(readFileSync(join(fx.worktree, name), 'utf8'), text)
})

test('Claude refuses other credential sources at preflight and after a login changes', t => {
  const fx = setup(t)
  for (const options of [{ auth: 'api_key' }, { backend: 'bedrock' }]) {
    fx.configure(options)
    const result = fx.preflightResult()
    assert.equal(result.status, 3)
    assert.doesNotMatch(result.stdout + result.stderr, /fixture-secret/)
  }
  fx.configure()
  fx.prepare()
  fx.configure({ auth: 'api_key' })
  assert.equal(fx.call('plan').status, 97)
  assert.equal(fx.receipt(1, 'error').reason, 'authentication')
  assert.equal(existsSync(fx.trace), false)
})

test('Claude preserves usage but blocks unverified worker responses before applying edits', async t => {
  for (const [options, reason] of [
    [{ model: 'claude-haiku-5-6' }, 'model-unavailable'], [{ apiKeySource: 'apiKeyHelper' }, 'authentication'],
    [{ customPlugin: true }, 'provider-configuration'], [{ tool: true }, 'unconfirmed'], [{ denied: true }, 'unconfirmed'],
    [{ turns: 2 }, 'unconfirmed'], [{ quota: true }, 'quota'],
    [{ edits: { '../escape': 'fixture-secret' } }, 'invalid-edits'],
  ]) {
    await t.test(reason + ' ' + Object.keys(options)[0], sub => {
      const fx = setup(sub)
      fx.prepare()
      assert.equal(fx.call('plan').status, 0)
      fx.configure(options)
      assert.equal(fx.call('worker').status, 97)
      assert.deepEqual(fx.receipt(2, 'error'), { reason })
      assert.equal(fx.receipt(2, 'usage').output, 4)
      assert.equal(readFileSync(join(fx.worktree, 'service.mjs'), 'utf8'), 'original content\n')
      assert.equal(existsSync(join(fx.root, 'escape')), false)
      assert.equal(existsSync(join(fx.root, '2.done')), false)
      assert.equal(fx.call('review').status, 97)
      assert.equal(existsSync(join(fx.root, '3.dispatch')), false)
    })
  }
})
