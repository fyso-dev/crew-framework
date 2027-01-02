import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { parseEnv } from 'node:util'
import { runAgentProcess, taskPrompt } from './agent-process.js'
import { ProviderError } from './provider-error.js'
import { resolveAgent } from './workflow.js'

const provider = 'opencode-go'
export const openCodeGoEnvFile = 'CREW_OPENCODE_GO_ENV_FILE'
const maxEnvBytes = 1024 * 1024
const tools = new Map([['read', 'Read'], ['glob', 'Glob'], ['grep', 'Grep'],
  ['write', 'Write'], ['edit', 'Edit'], ['patch', 'Edit'], ['apply_patch', 'Edit']])

// V2 merges project configuration and plugins from every ancestor. Refuse an
// override rather than loading project code in the provider process.
function checkProject(cwd) {
  for (let dir = realpathSync(cwd); ; dir = dirname(dir)) {
    if (['.opencode', 'opencode.json', 'opencode.jsonc'].some(name =>
      lstatSync(join(dir, name), { throwIfNoEntry: false }))) {
      throw new Error('OpenCode Go requiere un entorno sin configuración de proyecto de OpenCode')
    }
    if (dir === dirname(dir)) return
  }
}

// A long-lived server can pass a file reference instead of a credential.
// Never load the file into process.env, which checks and other agents inherit.
function goKey() {
  const path = process.env[openCodeGoEnvFile]
  if (process.env.OPENCODE_GO_API_KEY || path === undefined) return process.env.OPENCODE_GO_API_KEY
  let fd
  try {
    if (realpathSync(path) !== path) throw new Error()
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    if (!info.isFile() || info.size > maxEnvBytes) throw new Error()
    const raw = readFileSync(fd)
    if (raw.length > maxEnvBytes) throw new Error()
    const key = parseEnv(raw.toString('utf8')).OPENCODE_GO_API_KEY
    if (!key?.trim() || /[\x00-\x1f]/.test(key)) throw new Error()
    return key
  } catch {
    throw new Error('OpenCode Go requiere un archivo de credenciales válido con OPENCODE_GO_API_KEY')
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function environment(home, files) {
  // An OpenCode permission resource is a wildcard, not a literal file name.
  if (files.some(path => /[*?{}\\\x00-\x1f]/.test(path) || path.split('/').some(segment =>
    ['', '.', '..', '.git', '.opencode', 'opencode.json', 'opencode.jsonc'].includes(segment.toLowerCase())))) {
    throw new Error('OpenCode Go requiere archivos de edición explícitos y seguros')
  }
  const permissions = [
    { action: '*', resource: '*', effect: 'deny' },
    ...['read', 'glob', 'grep'].map(action => ({ action, resource: '*', effect: 'allow' })),
    // Preserve OpenCode's protected dotenv reads in a non-interactive turn.
    { action: 'read', resource: '*.env', effect: 'deny' },
    { action: 'read', resource: '*.env.*', effect: 'deny' },
    { action: 'read', resource: '*.env.example', effect: 'allow' },
    ...files.map(resource => ({ action: 'edit', resource, effect: 'allow' })),
  ]
  const config = join(home, '.config')
  const key = goKey()
  mkdirSync(join(config, 'opencode'), { recursive: true, mode: 0o700 })
  writeFileSync(join(config, 'opencode', 'opencode.json'), JSON.stringify({
    snapshots: false, permissions, agents: { factory: { mode: 'primary', permissions } },
    // The built-in catalog looks for a shared key. Bind only its Go entry to
    // the caller's variable name, never write the credential itself.
    ...(key && { providers: { [provider]: { env: ['OPENCODE_GO_API_KEY'] } } }),
  }), { mode: 0o600 })
  // An explicit key must not compete with credentials in the user's store.
  return {
    PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: config, TMPDIR: home,
    XDG_DATA_HOME: key ? join(home, 'data') : process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'),
    XDG_STATE_HOME: join(home, 'state'), XDG_CACHE_HOME: join(home, 'cache'),
    OPENCODE_DISABLE_AUTOUPDATE: 'true', OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
    ...(key && { OPENCODE_GO_API_KEY: key }),
  }
}

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null

// A request stores one usage row for scope. Sum each completed generation
// across tool calls before writing that row, without retaining part contents.
function addUsage(total, { tokens, cost }) {
  const input = count(tokens?.input)
  const cached = count(tokens?.cache?.read)
  const output = count(tokens?.output)
  const values = {
    input: input === null ? null : input + (cached ?? 0) + (count(tokens?.cache?.write) ?? 0),
    cached, output: output === null ? null : output + (count(tokens?.reasoning) ?? 0),
    usd: Number.isFinite(cost) && cost >= 0 ? cost : null,
  }
  for (const [key, value] of Object.entries(values)) {
    total[key] = total[key] === null || value === null ? null : (total[key] ?? 0) + value
  }
}

async function turn({ cwd, model, prompt, role, files = [], reservation, control, log }) {
  if (!model || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 128_000) {
    throw new Error('Solicitud de OpenCode Go inválida')
  }
  resolveAgent({ provider, model })
  checkProject(cwd)
  const home = mkdtempSync(join(tmpdir(), 'crew-opencode-'))
  const worker = role === 'worker'
  const fail = message => worker ? new Error(message) : new ProviderError(message)
  let response = '', complete = false
  const usage = {}
  try {
    await runAgentProcess({
      command: 'opencode', name: 'OpenCode Go', cwd, env: environment(home, files), control, reservation, prompt,
      args: ['--standalone', 'run', '--format', 'json', '--agent', 'factory', '--model', provider + '/' + model,
        '--title', 'Factory ' + role],
      onEvent({ type, part, error }) {
        if (type === 'error') {
          throw fail(error?.data?.statusCode === 401 ? 'OpenCode Go rechazó la autenticación (401)' : 'OpenCode Go informó un error')
        }
        if (complete) throw fail('OpenCode Go informó resultados contradictorios')
        if (type === 'step_start') {
          response = ''
          log({ type: 'activity', provider, role, message: 'OpenCode Go inició un paso · ' + model })
        } else if (type === 'tool_use') {
          const name = tools.get(part?.tool)
          if (!name || (!worker && ['Edit', 'Write'].includes(name))) throw fail('Herramienta no autorizada en OpenCode Go')
          const status = { completed: 'ok', error: 'error' }[part.state?.status]
          if (!['ok', 'error'].includes(status)) throw fail('Resultado de herramienta inválido en OpenCode Go')
          log({ type: 'tool', provider, role, name, status })
        } else if (type === 'text' && typeof part?.text === 'string') {
          response += part.text
          if (response.length > 128_000) throw fail('La respuesta de OpenCode Go supera el límite')
        } else if (type === 'step_finish') {
          if (!['tool-calls', 'stop'].includes(part?.reason)) throw fail('OpenCode Go interrumpió el turno')
          addUsage(usage, part)
          complete = part.reason === 'stop'
        }
      },
    })
    if (!complete || !response.trim()) throw fail('OpenCode Go finalizó sin confirmar el resultado')
    return response.trim()
  } catch (error) {
    if (!worker && error?.exited) throw new ProviderError('No se pudo completar el turno de OpenCode Go')
    throw error
  } finally {
    rmSync(home, { recursive: true, force: true })
    if (Object.values(usage).some(Number.isFinite)) log({ type: 'usage', message: 'Consumo registrado · crew usage', ...usage })
  }
}

export function openCodeGoReadOnly({ cwd, model, prompt, role, control, log }) {
  if (!['scope', 'plan', 'review'].includes(role)) throw new Error('Rol de lectura de OpenCode Go inválido')
  return turn({ cwd, model, prompt, role, control, log })
}

export function openCodeGo({ cwd, task, control, reservation, log }) {
  return turn({ cwd, model: task.model, files: task.files, prompt: taskPrompt(task), role: 'worker', control, reservation, log })
}
