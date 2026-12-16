import { readFileSync } from 'node:fs'

// Only packaged sections enter a privileged instruction channel. Do not select
// files by project agent name, or interpolate user data into a Codex -c value.
function sections(name) {
  const text = readFileSync(new URL('../core/roles/' + name, import.meta.url), 'utf8')
  const parts = text.split(/^## ([a-z-]+)\r?$/m)
  const result = new Map()
  for (let i = 1; i < parts.length; i += 2) {
    const key = parts[i], body = parts[i + 1].trim()
    if (result.has(key) || !body) throw Error('Invalid Crew role section: ' + key)
    result.set(key, body)
  }
  return key => {
    if (!result.has(key)) throw Error('Missing Crew role section: ' + key)
    return result.get(key)
  }
}

const system = sections('system.md')
const soul = sections('SOUL.md')
const modes = new Set(['operator', 'supervisor', 'specialist', 'session', 'session-supervisor',
  'evolution', 'queue-worker', 'reviewer', 'tool-maker', 'debug'])

export function agentContext(mode) {
  if (!modes.has(mode)) throw Error('Unknown Crew invocation')
  const identity = ['operator', 'session-supervisor'].includes(mode) ? 'supervisor' : mode
  return [
    'Crew system | ' + mode,
    system('common'),
    ...(identity === 'supervisor' ? [system('alignment')] : []),
    system(mode === 'session-supervisor' ? 'session' : mode),
    'Crew SOUL | ' + identity,
    soul(identity),
  ].join('\n\n')
}

// Only for Crew-owned invocations that already use --ignore-user-config.
// Keep provider defaults, permissions and the task's lower-trust input separate.
export const codexInstructions = mode => ['-c', 'developer_instructions=' + JSON.stringify(agentContext(mode))]
