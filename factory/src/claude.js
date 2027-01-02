import { isClaudeReportedModel, recordUsage } from './usage.js'
import { runAgentProcess, taskPrompt } from './agent-process.js'
import { ProviderError } from './provider-error.js'

import { spawnGroup } from './process-group.js'

const restrictions = ['--restricted', '--strict-mcp-config']

function subscriptionEnvironment() {
  const env = { ...process.env }
  const externalAuth = [
    'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
    'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR', 'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_MANTLE',
    'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  ]
  for (const key of Object.keys(env)) {
    if (key.startsWith('ANTHROPIC_') || externalAuth.includes(key)) delete env[key]
  }
  env.CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK = '1'
  env.CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK = '1'
  return env
}

async function requireSubscription(cwd, env, control) {
  const args = [...restrictions, 'auth', 'status', '--json']
  const { child, completion, stop } = spawnGroup('claude', args, { cwd, env, control })
  let stdout = ''
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    stop()
  }, 10_000)
  child.stdout.setEncoding('utf8').on('data', text => {
    stdout += text
    if (stdout.length > 64 * 1024) stop()
  })
  let auth
  try {
    const { code, error } = await completion
    control?.signal.throwIfAborted()
    if (error === 'ENOENT') throw new Error('No se encontró Claude Code CLI en PATH')
    if (timedOut || (code !== 0 && code !== 1)) throw new Error('No se pudo verificar la sesión de Claude Code')
    if (code === 0) {
      try {
        auth = JSON.parse(stdout)
      } catch {
        throw new Error('No se pudo verificar la sesión de Claude Code')
      }
    }
  } finally {
    clearTimeout(timer)
  }
  if (auth?.loggedIn !== true || auth.authMethod !== 'claude.ai' || auth.apiProvider !== 'firstParty') {
    throw new Error('Claude requiere una sesión local de Claude.ai. Usá claude auth login.')
  }
}

function readOnlyEnvironment() {
  const env = subscriptionEnvironment()
  for (const key of Object.keys(env)) {
    if (key === 'CLAUDE_CONFIG_DIR' || key.startsWith('CREW_') ||
        /(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|ACCESS[_-]?KEY)/i.test(key)) delete env[key]
  }
  return env
}

const readOnlyTools = new Set(['Read', 'Glob', 'Grep', 'Edit', 'Write'])

function toolTracker(log, role) {
  const calls = new Map()
  function flush(id, status) {
    const name = calls.get(id)
    if (!name) return
    calls.delete(id)
    log({ type: 'tool', provider: 'claude', role, name, status })
  }
  return {
    event(event) {
      const content = Array.isArray(event.message?.content) ? event.message.content : []
      if (event.type === 'assistant') for (const item of content) {
        if (item?.type === 'tool_use' && typeof item.id === 'string' && readOnlyTools.has(item.name) && calls.size < 1000) {
          calls.set(item.id, item.name)
        }
      }
      if (event.type === 'user') for (const item of content) {
        if (item?.type === 'tool_result' && typeof item.tool_use_id === 'string') {
          flush(item.tool_use_id, item.is_error === true ? 'error' : 'ok')
        }
      }
    },
    finish() {
      for (const id of calls.keys()) flush(id, 'unknown')
    },
  }
}

export async function claudeReadOnly({ cwd, model, prompt, control, log, role }) {
  const roles = new Set(['scope', 'proposal', 'plan', 'review'])
  if (typeof cwd !== 'string' || !cwd || typeof prompt !== 'string' || !prompt.trim() ||
      prompt.length > 128_000 || !['sonnet', 'opus', 'haiku'].includes(model) || !roles.has(role) || typeof log !== 'function') {
    throw new Error('Solicitud de lectura de Claude inválida')
  }
  const env = readOnlyEnvironment()
  await requireSubscription(cwd, env, control)
  const args = [
    ...restrictions, '--print', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', 'plan', '--permission-prompts', 'none',
    '--no-session-persistence', '--no-chrome', '--tools', 'Read,Glob,Grep',
    '--disallowed-tools', 'mcp__*', '--model', model,
  ]
  const tools = toolTracker(log, role)
  let completed = false
  let response = ''
  try {
    await runAgentProcess({
      command: 'claude', name: 'Claude', args, cwd, env, control, prompt,
      onEvent(event) {
        tools.event(event)
        if (event.type === 'system' && event.subtype === 'init') {
          const reportedModel = isClaudeReportedModel(event.model) ? event.model : undefined
          log({ type: 'activity', role, provider: 'claude', message: 'Claude inició el turno' + (reportedModel ? ' · ' + reportedModel : ''), reportedModel })
        }
        if (event.type !== 'result') return
        if (completed) throw new ProviderError('Claude informó resultados finales contradictorios')
        recordUsage(log, 'claude', event)
        if (event.subtype !== 'success' || event.is_error !== false) {
          throw new ProviderError('Claude informó que falló el turno')
        }
        if (typeof event.result !== 'string' || !event.result.trim()) {
          throw new ProviderError('Claude finalizó sin entregar una respuesta')
        }
        response = event.result.trim()
        completed = true
      },
    })
  } catch (error) {
    if (error instanceof ProviderError) throw error
    if (error?.exited) throw new ProviderError('No se pudo completar el turno de Claude')
    throw error
  } finally {
    tools.finish()
  }
  if (!completed || !response) throw new ProviderError('Claude finalizó sin entregar una respuesta')
  return response
}

export async function claude({ cwd, task, log, control, reservation }) {
  const env = subscriptionEnvironment()
  await requireSubscription(cwd, env, control)
  const args = [
    ...restrictions, '--print', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', 'acceptEdits', '--permission-prompts', 'none',
    '--no-session-persistence', '--no-chrome', '--tools', 'Read,Edit,Write,Glob,Grep',
    '--disallowed-tools', 'mcp__*', '--model', task.model,
  ]
  let completed = false
  let lastMessage
  const tools = toolTracker(log, 'worker')
  try {
    await runAgentProcess({
      command: 'claude', name: 'Claude', args, cwd, env, control, reservation, prompt: taskPrompt(task),
      onEvent(event) {
        tools.event(event)
        if (event.type === 'system' && event.subtype === 'init') {
          const reportedModel = isClaudeReportedModel(event.model) ? event.model : undefined
          log({
            type: 'activity',
            message: 'Claude inició la tarea' + (reportedModel ? ' · ' + reportedModel : ''),
            reportedModel,
          })
        }
        if (event.type === 'assistant' && Array.isArray(event.message?.content) &&
            event.message.content.some(item => item.type === 'tool_use' && ['Edit', 'Write'].includes(item.name))) {
          log({ type: 'activity', message: 'Claude está editando archivos' })
        }
        if (event.type === 'result') {
          if (!completed) recordUsage(log, 'claude', event)
          if (event.subtype !== 'success' || event.is_error !== false) {
            throw new Error('Claude informó que falló la tarea')
          }
          completed = true
          if (typeof event.result === 'string') lastMessage = event.result
        }
      },
    })
  } finally {
    tools.finish()
  }
  if (!completed) throw new Error('Claude finalizó sin confirmar la tarea')
  log({ type: 'activity', message: 'Claude terminó la tarea' })
  return lastMessage
}
