import { isClaudeReportedModel, recordUsage } from './usage.js'
import { runAgentProcess, taskPrompt } from './agent-process.js'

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
  await runAgentProcess({
    command: 'claude', name: 'Claude', args, cwd, env, control, reservation, prompt: taskPrompt(task),
    onEvent(event) {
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
      }
    },
  })
  if (!completed) throw new Error('Claude finalizó sin confirmar la tarea')
  log({ type: 'activity', message: 'Claude terminó la tarea' })
}
