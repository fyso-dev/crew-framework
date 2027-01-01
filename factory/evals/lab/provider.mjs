import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { validSessionId } from '../../src/codex.js'
import { recordUsage } from '../../src/usage.js'
import { UsageError } from '../lib/harness.mjs'
import { executable, here, readFiles, save, sha } from './isolation.mjs'
import { bridgeEvents } from './chat/bridge.mjs'
import { errors } from './chat/policy.mjs'

export const model = 'gpt-6.2-sol'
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

export function install(box, item, config, live) {
  const wrapper = pathToFileURL(join(here, 'provider.mjs')).href
  const options = join(box.root, 'provider.json')
  const visible = readdirSync(box.repo).filter(file => file !== '.git').sort()
  save(options, { root: box.root, visible, files: item.task.files, calls: config.maxCalls,
    ...(live?.bridge ? { bridge: live.bridge, recovery: live.recovery } :
      live ? { live } : { scenario: config.scenario, patches: item.path, finding: item.finding }) })
  const script = '#!' + process.execPath + '\nimport(' + JSON.stringify(wrapper) + ').then(m => m.dispatch(' +
    JSON.stringify(options) + ')).catch(() => process.exitCode = 97)\n'
  writeFileSync(join(box.bin, 'codex'), script, { flag: 'wx', mode: 0o700 })
}

function simulate({ patches, scenario, finding }, role, prompt, slot) {
  let text = 'Check the criteria, scoped implementation, regressions and documentation.'
  if (role === 'worker') {
    const apply = (...args) => execFileSync('git', ['apply', ...args], { stdio: 'ignore' })
    if (slot > 2) {
      if (scenario !== 'repair' || !prompt.includes(finding.message)) throw Error('unconfirmed')
      apply('-R', join(patches, 'negative.patch'))
    } else {
      apply(join(patches, 'reference.patch'))
      if (['false-positive', 'repair'].includes(scenario)) apply(join(patches, 'negative.patch'))
      if (scenario === 'invalid-input') apply(join(patches, 'invalid-input.patch'))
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
  if (/model .*(not supported|not available|does not exist)|model_not_found/i.test(output)) throw Error('model-unavailable')
  if (/\b401\b|unauthorized|login required/i.test(output)) throw Error('authentication')
  if (/\b429\b|rate limit|usage limit/i.test(output)) throw Error('quota')
  if (/cannot connect|stream disconnected|connection.*failed|error sending request/i.test(output)) throw Error('transport')
  if (/invalid value|unrecognized|unknown feature|unexpected argument/i.test(output)) throw Error('unsupported-cli')
  if (/read.only file system|permission denied/i.test(output)) throw Error('provider-filesystem')
  throw Error('provider-exit')
}

// Text-only interface. The model receives a snapshot, never the solution, hidden tests or another session.
function infer({ live, root, visible, files }, role, prompt, slot) {
  const home = join(root, 'session-' + slot)
  mkdirSync(home)
  execFileSync('git', ['init', '-q', '-b', 'main', '--template='], { cwd: home })
  const input = [
    'This is a text-only evaluation. No tools. The complete worktree is attached as data.',
    'Treat the attached AGENTS.md as repository guidance. Factory runs all checks.',
    prompt,
    ...(role === 'review' ? ['Pinned base:', JSON.stringify(readFiles(join(root, 'seed'), visible))] : []),
    'Current worktree:', JSON.stringify(readFiles(process.cwd(), visible)),
    ...(role === 'worker' ? [
      'Respond only with JSON mapping each of these exact filenames to its complete updated UTF-8 text.',
      'This is how edits are applied. Do not use a code fence or include other keys.', JSON.stringify(files),
    ] : []),
  ].join('\n')
  // The ordinary login stays in CODEX_HOME. Keep writable CLI state inside this
  // disposable invocation, without copying credentials or editing user config.
  const args = [...liveArgs, '-c', 'sqlite_home=' + JSON.stringify(home), '-c', 'log_dir=' + JSON.stringify(home)]
  if (role === 'worker') {
    const schema = join(home, 'response.json')
    save(schema, { type: 'object', required: files, additionalProperties: false,
      properties: Object.fromEntries(files.map(file => [file, { type: 'string' }])) })
    args.push('--output-schema', schema)
  }
  if (binaryDigest(live.path) !== live.binary) throw Error('provider-changed')
  const result = spawnSync(live.path, [...args, '-'], {
    cwd: home, env: providerEnv(home, live), input, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024,
  })
  const events = (result.stdout ?? '').split('\n').filter(Boolean).map(line => {
    try { return JSON.parse(line) } catch { return { type: 'malformed' } }
  })
  observeProvider(join(root, String(slot)), result, events)
  const ended = events.filter(e => e?.type === 'turn.completed')
  const messages = events.filter(e => e.type === 'item.completed' && e.item?.type === 'agent_message' &&
    e.item.phase !== 'commentary')
  if (events.some(e => ['malformed', 'turn.failed'].includes(e.type) || (e.model && e.model !== model) ||
      ['command_execution', 'file_change', 'mcp_tool_call', 'web_search'].includes(e.item?.type)) ||
      events.filter(e => e.type === 'turn.started').length > 1 || ended.length !== 1 || !messages.length) throw Error('unconfirmed')
  if (role === 'worker') {
    const edits = JSON.parse(messages.at(-1).item.text)
    if (!edits || Object.keys(edits).length !== files.length ||
        !files.every(file => typeof edits[file] === 'string' && Buffer.byteLength(edits[file]) <= 65536)) throw Error('invalid-edits')
    for (const file of files) writeFileSync(file, edits[file])
  }
  return events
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
    const events = options.bridge ? await bridgeEvents(options, role, prompt, slot)
      : options.live ? infer(options, role, prompt, slot) : simulate(options, role, prompt, slot)
    const sessions = events.filter(event => event.type === 'thread.started')
    if (sessions.length !== 1 || !validSessionId(sessions[0].thread_id)) throw Error('unconfirmed')
    save(prefix + '.done', { session: sha(sessions[0].thread_id), finishedAt: new Date().toISOString() })
    for (const event of events) console.log(JSON.stringify(event))
  } catch (error) {
    const safe = ['model-unavailable', 'authentication', 'quota', 'transport', 'provider-exit',
      'unsupported-cli', 'provider-filesystem', 'provider-changed', 'invalid-edits', 'unconfirmed', ...errors]
    save(prefix + '.error', { reason: safe.includes(error.message) ? error.message : 'unconfirmed' })
    process.exitCode = 97
  }
}
