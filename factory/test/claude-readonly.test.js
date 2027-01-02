import assert from 'node:assert/strict'
import { delimiter, join } from 'node:path'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { claude, claudeReadOnly } from '../src/claude.js'

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'crew-claude-readonly-'))
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const state = join(root, 'state.json')
  writeFileSync(state, JSON.stringify({ mode: 'ok', auth: 'claude.ai' }))
  const command = join(bin, 'claude')
  writeFileSync(command, '#!' + process.execPath + '\n' + `
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    const args = process.argv.slice(2)
    const options = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'))
    const emit = value => process.stdout.write(JSON.stringify(value) + '\\n')
    if (args.includes('auth')) {
      emit({ loggedIn: options.auth === 'claude.ai', authMethod: options.auth, apiProvider: options.auth === 'claude.ai' ? 'firstParty' : 'apiKey' })
    } else {
      const readOnly = args.includes('--permission-mode') && args[args.indexOf('--permission-mode') + 1] === 'plan'
      if (readOnly) {
        for (const flag of ['--restricted', '--strict-mcp-config', '--print', '--output-format', 'stream-json', '--verbose', '--permission-prompts', 'none', '--no-session-persistence', '--no-chrome', '--tools', 'Read,Glob,Grep', '--disallowed-tools', 'mcp__*']) assert(args.includes(flag), flag)
        for (const flag of ['--fallback-model', '--resume', '--continue']) assert(!args.includes(flag), flag)
      }
      if (readOnly) {
        assert.equal(process.env.ANTHROPIC_API_KEY, undefined)
        assert.equal(process.env.CLAUDE_CONFIG_DIR, undefined)
        assert.equal(process.env.CREW_SESSION, undefined)
        assert.equal(process.env.AWS_SECRET_ACCESS_KEY, undefined)
      }
      process.stdin.resume()
      process.stdin.on('end', () => {
        if (options.mode === 'malformed') { emit({ nope: true }); return }
        emit({ type: 'system', subtype: 'init', model: 'claude-sonnet-4-6' })
        const name = readOnly ? 'Read' : 'Edit'
        emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-1', name, input: { file_path: 'private.mjs', content: 'secret input' } }] } })
        emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', is_error: options.mode === 'tool-error', content: [{ type: 'text', text: 'secret output' }] }] } })
        emit({ type: 'result', subtype: options.mode === 'provider-error' ? 'error' : 'success', is_error: options.mode === 'provider-error',
          result: options.mode === 'blank' ? '  ' : options.mode === 'provider-error' ? 'private provider error' : 'Read-only answer',
          usage: { input_tokens: 5, cache_read_input_tokens: 2, output_tokens: 3 }, total_cost_usd: 0.01 })
        if (options.mode === 'contradictory') emit({ type: 'result', subtype: 'error', is_error: true, result: 'private provider error' })
      })
    }
  `, { mode: 0o700 })
  const old = Object.fromEntries(['PATH', 'HOME', 'ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR', 'CREW_SESSION', 'AWS_SECRET_ACCESS_KEY'].map(key => [key, process.env[key]]))
  process.env.PATH = bin + delimiter + (old.PATH ?? '/usr/bin:/bin')
  process.env.HOME = root
  process.env.ANTHROPIC_API_KEY = 'must-not-pass'
  process.env.CLAUDE_CONFIG_DIR = root
  process.env.CREW_SESSION = 'private-session'
  process.env.AWS_SECRET_ACCESS_KEY = 'must-not-pass'
  t.after(() => {
    rmSync(root, { recursive: true, force: true })
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const configure = value => writeFileSync(state, JSON.stringify(value))
  const control = () => {
    const controller = new AbortController()
    return { signal: controller.signal, setGroup() {} }
  }
  return { root, configure, control }
}

test('Claude read-only turns use the local subscription and log bounded tools and usage', async t => {
  const fx = setup(t)
  const events = []
  const answer = await claudeReadOnly({ cwd: fx.root, model: 'sonnet', prompt: 'Inspect only', role: 'plan',
    control: fx.control(), log: event => events.push(event) })
  assert.equal(answer, 'Read-only answer')
  assert.deepEqual(events.find(event => event.type === 'tool'), {
    type: 'tool', provider: 'claude', role: 'plan', name: 'Read', status: 'ok',
  })
  assert.ok(events.some(event => event.type === 'usage' && event.input === 7 && event.output === 3 && event.usd === 0.01))
  assert.equal(JSON.stringify(events).includes('secret input'), false)
  assert.equal(JSON.stringify(events).includes('secret output'), false)
})

test('Claude read-only turns reject missing subscription, provider errors, blank output and invalid roles', async t => {
  const fx = setup(t)
  const run = options => claudeReadOnly({ cwd: fx.root, model: 'sonnet', prompt: 'Inspect only', role: 'review',
    control: fx.control(), log() {}, ...options })
  fx.configure({ mode: 'ok', auth: 'apiKey' })
  await assert.rejects(run(), /sesión local de Claude.ai/)
  fx.configure({ mode: 'provider-error', auth: 'claude.ai' })
  await assert.rejects(run(), error => error.message === 'Claude informó que falló el turno' && !error.message.includes('private provider error'))
  fx.configure({ mode: 'contradictory', auth: 'claude.ai' })
  const contradictory = []
  await assert.rejects(claudeReadOnly({ cwd: fx.root, model: 'sonnet', prompt: 'Inspect only', role: 'review',
    control: fx.control(), log: event => contradictory.push(event) }), /resultados finales contradictorios/)
  assert.equal(contradictory.filter(event => event.type === 'usage').length, 1)
  fx.configure({ mode: 'blank', auth: 'claude.ai' })
  await assert.rejects(run(), /sin entregar una respuesta/)
  await assert.rejects(claudeReadOnly({ cwd: fx.root, model: 'sonnet', prompt: 'x', role: 'worker', log() {} }), /inválida/)
})

test('the Claude worker logs tool names and statuses without input or output', async t => {
  const fx = setup(t)
  const events = []
  await claude({ cwd: fx.root, task: { id: 'fixture', title: 'Read only fixture', files: ['private.mjs'], checks: [] },
    control: fx.control(), log: event => events.push(event) })
  assert.deepEqual(events.find(event => event.type === 'tool'), {
    type: 'tool', provider: 'claude', role: 'worker', name: 'Edit', status: 'ok',
  })
  assert.equal(JSON.stringify(events).includes('secret input'), false)
  assert.equal(JSON.stringify(events).includes('secret output'), false)
})
