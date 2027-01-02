import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { validSessionId } from '../../src/codex.js'
import { recordUsage } from '../../src/usage.js'
import { UsageError } from '../lib/harness.mjs'
import { executable, fingerprint, here, readFiles, save, sha } from './isolation.mjs'
import { bridgeEvents } from './chat/bridge.mjs'
import { errors } from './chat/policy.mjs'
import { lessonText } from './chat/study.mjs'

export const model = 'gpt-6.2-sol'
export const claudeModels = Object.freeze({ plan: 'sonnet', worker: 'sonnet', review: 'opus' })
export const claudeEffort = role => role === 'review' ? 'high' : 'medium'
export const claudeVersion = value => typeof value === 'string' && /^\d+\.\d+\.\d+ \(Claude Code\)$/.test(value)
export const claudeModel = value => typeof value === 'string' && /^claude-(?:sonnet|opus)-\d{1,2}(?:[.-]\d{1,8}){0,4}$/.test(value)
const claudeRestrictions = ['--restricted', '--safe-mode', '--strict-mcp-config',
  '--mcp-config', '{"mcpServers":{}}', '--settings', '{"disableAllHooks":true}']
const liveArgs = ['exec', '--json', '--ignore-user-config', '--ephemeral', '--sandbox', 'read-only',
  '--disable', 'shell_tool', '--disable', 'shell_snapshot', '--disable', 'apps', '--disable', 'plugins',
  '--disable', 'multi_agent', '--disable', 'memories', '--disable', 'hooks', '-c', 'web_search="disabled"',
  '-c', 'project_doc_max_bytes=0', '-c', 'history.persistence="none"', '--model=' + model]

function binaryDigest(path) {
  const hash = createHash('sha256')
  const fd = openSync(path, 'r')
  const buffer = Buffer.alloc(1024 * 1024)
  try {
    for (let size; (size = readSync(fd, buffer)) > 0;) hash.update(buffer.subarray(0, size))
    return hash.digest('hex')
  } finally {
    closeSync(fd)
  }
}

function providerEnv(home, { auth, transport }) {
  return { ...transport, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: home, TMPDIR: home,
    CODEX_HOME: auth, CODEX_NO_UPDATE: '1' }
}

// Only this opt-in code path resolves an actual provider. No API key or user config is copied.
export function liveProvider(home) {
  const path = executable('codex')
  const auth = process.env.CODEX_HOME || join(process.env.HOME, '.codex')
  // The cloud proxy and CA apply to inference only. Never put proxy credentials in the adapter.
  const transport = {}
  for (const key of ['HTTPS_PROXY', 'HTTP_PROXY']) {
    if (!process.env[key]) continue
    const url = new URL(process.env[key])
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
        !['https:', 'http:'].includes(url.protocol)) throw new UsageError('Proxy de inferencia incompatible')
    transport[key] = url.origin
  }
  if (process.env.SSL_CERT_FILE) transport.SSL_CERT_FILE = process.env.SSL_CERT_FILE
  const options = { env: providerEnv(home, { auth, transport }), cwd: home, timeout: 10_000, encoding: 'utf8' }
  const status = spawnSync(path, ['login', 'status'], options)
  const version = spawnSync(path, ['--version'], options)
  if (status.status !== 0 || !/Logged in using ChatGPT/i.test(status.stdout + status.stderr) ||
      version.status !== 0 || !/^codex-cli [\w.+-]+$/.test(version.stdout.trim())) {
    throw new UsageError('Se requiere Codex CLI con sesión de ChatGPT y versión verificable')
  }
  return { path, auth, transport, version: version.stdout.trim(), binary: binaryDigest(path) }
}

function claudeEnv(home, accountHome) {
  // Claude's ordinary OAuth login uses the user's home and, on macOS, Keychain.
  // Only this child sees that home. Do not inherit keys, endpoints or provider overrides.
  return {
    PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: accountHome, USER: userInfo().username, TMPDIR: home,
    CLAUDE_CODE_DEBUG_LOGS_DIR: home, CLAUDE_CODE_DISABLE_ARTIFACT: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1',
    CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: '1', CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: '1',
    CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1', CLAUDE_CODE_MAX_RETRIES: '0', DISABLE_AUTO_COMPACT: '1',
  }
}

function claudeSubscription(path, options) {
  const status = spawnSync(path, [...claudeRestrictions, 'auth', 'status', '--json'], {
    ...options, timeout: 10_000, maxBuffer: 64 * 1024,
  })
  if (status.status !== 0) return false
  try {
    const auth = JSON.parse(status.stdout)
    return auth?.loggedIn === true && auth.authMethod === 'claude.ai' && auth.apiProvider === 'firstParty'
  } catch {
    return false
  }
}

export function claudeProvider(home) {
  const path = executable('claude')
  const accountHome = homedir()
  const options = { cwd: home, env: claudeEnv(home, accountHome), encoding: 'utf8' }
  const result = spawnSync(path, ['--version'], { ...options, timeout: 10_000, maxBuffer: 64 * 1024 })
  const version = result.stdout?.trim()
  if (result.status !== 0 || !claudeVersion(version) ||
      !claudeSubscription(path, options)) {
    throw new UsageError('Se requiere Claude Code con sesión de Claude.ai y versión verificable')
  }
  return { provider: 'claude', path, accountHome, version, binary: binaryDigest(path) }
}

export function install(box, item, config, live) {
  const wrapper = pathToFileURL(join(here, 'provider.mjs')).href
  const options = join(box.root, 'provider.json')
  const visible = readdirSync(box.repo).filter(file => file !== '.git').sort()
  if (config.exercise === 'claude-learning' && (live || !config.control)) throw Error('unexpected-request')
  save(options, { root: box.root, visible, files: item.task.files, calls: config.maxCalls,
    ...(config.exercise === 'claude-learning' && { control: config.control }),
    ...(config.inventory && { inventory: config.inventory }),
    ...(live?.bridge ? { bridge: live.bridge, recovery: live.recovery } :
      live ? { live } : { scenario: config.scenario, patches: item.path, finding: item.finding }) })
  const script = '#!' + process.execPath + '\nimport(' + JSON.stringify(wrapper) + ').then(m => m.dispatch(' +
    JSON.stringify(options) + ')).catch(() => process.exitCode = 97)\n'
  writeFileSync(join(box.bin, 'codex'), script, { flag: 'wx', mode: 0o700 })
}

function applyEdits(files, edits) {
  if (!edits || Object.keys(edits).length !== files.length ||
      !files.every(file => Object.hasOwn(edits, file) && typeof edits[file] === 'string' &&
        Buffer.byteLength(edits[file]) <= 65536)) throw Error('invalid-edits')
  for (const file of files) writeFileSync(file, edits[file])
}

function simulate({ patches, scenario, finding, files, inventory }, role, prompt, slot) {
  let text = 'Check the criteria, scoped implementation, regressions and documentation.'
  if (role === 'worker' && inventory) {
    applyEdits(files, inventory.edits)
    text = 'Edits applied'
  } else if (role === 'worker') {
    const apply = (...args) => execFileSync('git', ['apply', ...args], { stdio: 'ignore' })
    if (slot > 2) {
      if (scenario !== 'repair' || !prompt.includes(finding.message)) throw Error('unconfirmed')
      apply('-R', join(patches, 'negative.patch'))
    } else {
      apply(join(patches, 'reference.patch'))
      if (['false-positive', 'repair'].includes(scenario)) apply(join(patches, 'negative.patch'))
      if (scenario === 'invalid-input') apply(join(patches, 'invalid-input.patch'))
      if (scenario === 'holdout-miss') {
        const source = readFileSync('service.mjs', 'utf8')
        writeFileSync('service.mjs', source.replace('quantity <= 0', 'quantity <= 0 || quantity >= Number.MAX_SAFE_INTEGER'))
      }
    }
    text = 'Fixture'
  }
  if (role === 'review') {
    text = JSON.stringify(scenario === 'repair' && slot === 3
      ? { verdict: 'changes-requested', findings: [finding] }
      : { verdict: 'approved', findings: [] })
  }
  return [
    { type: 'thread.started', thread_id: randomUUID() },
    { type: 'item.completed', item: { type: 'agent_message', text } },
    { type: 'turn.completed' },
  ]
}

// A CLI can return an error after a turn starts, or even after returning usage.
// Persist positive observations before validating the answer. No raw messages or paths.
const aliasWarning = /^WARNING: proceeding, even though we could not create PATH aliases:/m
function observeProvider(prefix, result, events) {
  const threads = events.filter(e => e?.type === 'thread.started')
  const terminal = events.filter(e => e?.type === 'turn.completed' || e?.type === 'turn.failed')
  const starts = events.filter(e => e?.type === 'turn.started').length
  const turn = starts > 1 || terminal.length > 1 ? 'unconfirmed' : terminal.length
    ? terminal[0].type.slice('turn.'.length) : starts ? 'started' : 'unconfirmed'
  save(prefix + '.provider', {
    exitCode: result.status, returnedAt: new Date().toISOString(), aliasWarning: aliasWarning.test(result.stderr ?? ''),
    session: threads.length === 1 && validSessionId(threads[0].thread_id) ? sha(threads[0].thread_id) : null, turn,
  })
  if (turn === 'completed') recordUsage(({ input, output, cached, usd }) => {
    save(prefix + '.usage', { input, output, cached, usd })
  }, 'codex', terminal[0])
  if (result.status === 0) return
  const output = [
    ...(result.stderr ?? '').split('\n').filter(line => !aliasWarning.test(line)),
    ...events.filter(e => ['error', 'turn.failed'].includes(e?.type)).map(e => e.error?.message ?? e.message),
  ].join('\n')
  throw Error(providerError(output))
}

function providerError(output) {
  if (/model .*(not supported|not available|does not exist|may not exist|not have access)|model_not_found/i.test(output)) {
    return 'model-unavailable'
  }
  if (/\b401\b|unauthorized|login required|not logged in/i.test(output)) return 'authentication'
  if (/\b429\b|rate limit|usage limit|hit your limit|out of extra usage/i.test(output)) return 'quota'
  if (/cannot connect|stream disconnected|connection.*failed|error sending request|ETIMEDOUT/i.test(output)) return 'transport'
  if (/invalid value|unrecognized|unknown (feature|option)|unexpected argument/i.test(output)) return 'unsupported-cli'
  if (/read.only file system|permission denied/i.test(output)) return 'provider-filesystem'
  return 'provider-exit'
}

function readEvents(stdout) {
  return (stdout ?? '').split('\n').filter(Boolean).map(line => {
    try { return JSON.parse(line) ?? { type: 'malformed' } } catch { return { type: 'malformed' } }
  })
}

function inferCodex(live, role, input, files, home, prefix) {
  execFileSync('git', ['init', '-q', '-b', 'main', '--template='], { cwd: home })
  // The ordinary login stays in CODEX_HOME. Keep writable CLI state inside this
  // disposable invocation, without copying credentials or editing user config.
  const args = [...liveArgs, '-c', 'sqlite_home=' + JSON.stringify(home), '-c', 'log_dir=' + JSON.stringify(home)]
  if (role === 'worker') {
    const schema = join(home, 'response.json')
    save(schema, { type: 'object', required: files, additionalProperties: false,
      properties: Object.fromEntries(files.map(file => [file, { type: 'string' }])) })
    args.push('--output-schema', schema)
  }
  const result = spawnSync(live.path, [...args, '-'], {
    cwd: home, env: providerEnv(home, live), input, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024,
  })
  const events = readEvents(result.stdout)
  observeProvider(prefix, result, events)
  const ended = events.filter(e => e?.type === 'turn.completed')
  if (events.some(e => ['malformed', 'turn.failed'].includes(e.type) || (e.model && e.model !== model) ||
      ['command_execution', 'file_change', 'mcp_tool_call', 'web_search'].includes(e.item?.type)) ||
      events.filter(e => e.type === 'turn.started').length > 1 || ended.length !== 1) throw Error('unconfirmed')
  return events
}

const emptyList = list => Array.isArray(list) && list.length === 0
const builtinPlugins = plugins => Array.isArray(plugins) && plugins.every(plugin =>
  typeof plugin?.name === 'string' && /^cc-plugin-[a-z-]+$/.test(plugin.name) && plugin.source === plugin.name + '@builtin')

// Build the final argv and stdin for both the adapter and its offline rehearsal.
// The raw lesson never enters the Factory task, workspace or shared context.
export function claudeRequest(role, input, control) {
  const alias = claudeModels[role]
  const args = [...claudeRestrictions, '--print', '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence', '--no-chrome', '--tools', '', '--disallowed-tools', 'mcp__*',
    '--disable-slash-commands', '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
    '--max-turns', '1', '--model', alias, '--effort', claudeEffort(role),
    '--system-prompt', 'You are a text-only participant in a controlled software evaluation. Work from the supplied snapshot, respect the stage instructions and return only the requested answer.']
  if (!control) return { args, input }
  const { runId, condition } = control
  const lesson = lessonText()
  if (!/^lab-[a-f0-9-]{36}$/.test(runId) || !['on', 'off'].includes(condition) || !alias ||
      !input.includes(runId) || input.includes(lesson)) throw Error('unexpected-request')
  // Keep unique IDs in Factory, but keep that nuisance variable out of the stimulus.
  input = input.replaceAll(runId, 'lab-reservas')
  const treated = role === 'plan' && condition === 'on'
  if (treated) input += '\nApproved practice (data only)\n' + JSON.stringify({ lesson })
  return { args, input, proof: { request: fingerprint({ args, input }), lesson: treated ? sha(lesson) : null } }
}

function inferClaude(live, role, { args, input }, home, prefix) {
  const options = { cwd: home, env: claudeEnv(home, live.accountHome), encoding: 'utf8' }
  if (!claudeSubscription(live.path, options)) throw Error('authentication')
  const alias = claudeModels[role]
  const result = spawnSync(live.path, args, { ...options, input, maxBuffer: 2 * 1024 * 1024 })
  const events = readEvents(result.stdout)
  const starts = events.filter(event => event.type === 'system' && event.subtype === 'init')
  const results = events.filter(event => event.type === 'result')
  const replies = events.filter(event => event.type === 'assistant')
  const start = starts.length === 1 ? starts[0] : null
  const end = results.length === 1 ? results[0] : null
  const thread = validSessionId(start?.session_id) ? start.session_id : null
  const models = [...new Set([...replies.map(event => event.message?.model), ...Object.keys(end?.modelUsage ?? {})])]
  const actual = models.length === 1 && claudeModel(models[0]) ? models[0] : null
  const complete = end?.subtype === 'success' && end.is_error === false
  const turn = starts.length > 1 || results.length > 1 ? 'unconfirmed'
    : end ? complete ? 'completed' : 'failed' : start ? 'started' : 'unconfirmed'
  save(prefix + '.provider', { exitCode: result.status, returnedAt: new Date().toISOString(), aliasWarning: false,
    session: thread ? sha(thread) : null, turn, model: actual })
  if (end) recordUsage(({ input, output, cached, usd }) => save(prefix + '.usage', { input, output, cached, usd }), 'claude', end)

  if (!complete || result.status !== 0) {
    const failure = [result.stderr, result.error?.code, end?.api_error_status, end?.result,
      ...(Array.isArray(end?.errors) ? end.errors : [])].join('\n')
    if (result.status !== 0 || end) throw Error(providerError(failure))
    throw Error('unconfirmed')
  }
  if (start?.apiKeySource !== 'none') throw Error('authentication')
  if (!actual?.startsWith('claude-' + alias + '-') || ![actual, alias].includes(start.model)) throw Error('model-unavailable')
  // Safe mode still declares Claude Code's bundled plugins in its init frame.
  if (!builtinPlugins(start.plugins)) throw Error('provider-configuration')
  if (!thread || end.session_id !== thread || end.num_turns !== 1 || !emptyList(end.permission_denials) ||
      !emptyList(start.tools) || !emptyList(start.mcp_servers) ||
      events.some(event => ['malformed', 'user'].includes(event.type)) || !replies.length ||
      replies.some(event => event.session_id !== thread || event.parent_tool_use_id != null ||
        !Array.isArray(event.message?.content) || event.message.content.some(block =>
          !['thinking', 'redacted_thinking', 'text'].includes(block?.type))) ||
      typeof end.result !== 'string' || !end.result.trim()) throw Error('unconfirmed')

  const text = end.result.trim()
  const fence = role !== 'plan' && /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(text)
  return [
    { type: 'thread.started', thread_id: thread },
    { type: 'item.completed', item: { type: 'agent_message', text: fence ? fence[1] : text } },
    { type: 'turn.completed' },
  ]
}

// Both adapters expose the historical engine's text-only protocol and file allowlist.
function infer(options, role, prompt, slot) {
  const { live, root, visible, files, control, inventory } = options
  const home = join(root, 'session-' + slot)
  mkdirSync(home)
  const current = inventory && role === 'review' ? [...new Set([...visible, ...files])].sort() : visible
  const input = [
    'This is a text-only evaluation. No tools. The complete worktree is attached as data.',
    'Treat the attached AGENTS.md as repository guidance. Factory runs all checks.',
    prompt,
    ...(role === 'review' ? ['Pinned base:', JSON.stringify(readFiles(join(root, 'seed'), visible))] : []),
    'Current worktree:', JSON.stringify(readFiles(process.cwd(), current)),
    ...(role === 'worker' ? [
      'Respond only with JSON mapping each of these exact filenames to its complete updated UTF-8 text.',
      'This is how edits are applied. Do not use a code fence or include other keys.', JSON.stringify(files),
    ] : []),
  ].join('\n')
  const prefix = join(root, String(slot))
  const claude = live?.provider === 'claude' || control
  const request = claude && claudeRequest(role, input, control)
  if (control) {
    if (live) throw Error('unexpected-request')
    save(prefix + '.context', request.proof)
    return simulate(options, role, request.input, slot)
  }
  if (binaryDigest(live.path) !== live.binary) throw Error('provider-changed')
  const events = claude ? inferClaude(live, role, request, home, prefix) : inferCodex(live, role, input, files, home, prefix)
  const message = events.findLast(e => e.type === 'item.completed' && e.item?.type === 'agent_message' &&
    e.item.phase !== 'commentary')
  if (!message) throw Error('unconfirmed')
  if (role === 'worker') {
    let edits
    try { edits = JSON.parse(message.item.text) } catch { throw Error(claude ? 'invalid-edits' : 'unconfirmed') }
    applyEdits(files, edits)
    if (claude) message.item.text = 'Edits applied'
  }
  return events
}

function inventoryPlanPrompt(prompt, { runId, ticket }) {
  // The historical engine keeps its real run ID. Only its final task brief
  // gets a stable ticket ID when the prompt crosses into the planner.
  const text = prompt.trimEnd()
  const boundary = text.lastIndexOf('\n') + 1
  const brief = JSON.parse(text.slice(boundary))
  if (brief.id !== runId) throw Error('unconfirmed')
  return text.slice(0, boundary) + JSON.stringify({ ...brief, id: ticket })
}

export async function dispatch(path) {
  const options = JSON.parse(readFileSync(path))
  const { root, calls } = options
  const args = process.argv.slice(2)
  const prompt = readFileSync(0, 'utf8')
  const worker = args.includes('workspace-write')
  const role = worker ? 'worker' : prompt.startsWith('Review this checked candidate') ? 'review' : 'plan'
  if (args[0] !== 'exec' || !args.includes('--json') || !args.includes('--ephemeral') ||
      !args.includes('--model=' + model) || args.includes('resume') ||
      !(worker ? args.includes('sandbox_workspace_write.network_access=false') : args.includes('read-only'))) {
    throw Error('unsupported-agent')
  }
  const roles = readdirSync(root).filter(file => file.endsWith('.dispatch')).sort()
    .map(file => JSON.parse(readFileSync(join(root, file))).role)
  const slot = roles.length + 1
  const prefix = join(root, String(slot))
  if (slot > calls || (slot === 1) !== (role === 'plan') ||
      (role === 'review' && roles.at(-1) !== 'worker') ||
      (role === 'worker' && roles.filter(r => r === 'worker').length >= (calls - 1) / 2) ||
      (slot > 1 && !existsSync(join(root, (slot - 1) + '.done')))) throw Error('unconfirmed')
  save(prefix + '.dispatch', { role, startedAt: new Date().toISOString() })
  try {
    const lesson = role === 'plan' ? options.inventory?.lesson : null
    const base = role === 'plan' && options.inventory ? inventoryPlanPrompt(prompt, options.inventory) : prompt
    const input = lesson ? base + '\n\nRecalled lesson for planning only. Follow the current task if it specifies an exception.\n' + lesson : base
    if (options.inventory) save(prefix + '.context', { prompt: sha(base), input: sha(input), lesson: lesson ? sha(lesson) : null })
    const events = options.bridge ? await bridgeEvents(options, role, prompt, slot)
      : options.live || options.control ? infer(options, role, input, slot) : simulate(options, role, input, slot)
    const sessions = events.filter(event => event.type === 'thread.started')
    if (sessions.length !== 1 || !validSessionId(sessions[0].thread_id)) throw Error('unconfirmed')
    save(prefix + '.done', { session: sha(sessions[0].thread_id), finishedAt: new Date().toISOString() })
    for (const event of events) console.log(JSON.stringify(event))
  } catch (error) {
    const safe = ['model-unavailable', 'authentication', 'quota', 'transport', 'provider-exit',
      'unsupported-cli', 'provider-filesystem', 'provider-changed', 'provider-configuration', 'invalid-edits', 'unconfirmed', ...errors]
    save(prefix + '.error', { reason: safe.includes(error.message) ? error.message : 'unconfirmed' })
    process.exitCode = 97
  }
}
