// Shared guard for approve, reject, start, finish and launch. The CLI requires an interactive owner terminal.
// The browser path presents its exact in-process authorization. Agent evidence names only markers and kinds of ancestors.
import { spawnSync } from 'node:child_process'
import { isatty } from 'node:tty'

// Set by Crew or by the agent itself for the processes it starts. Presence counts, even when the value is empty.
// Global user settings such as CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS are not session markers and never block.
const exactMarkers = ['CREW_SESSION', 'CREW_AGENT', 'CREW_MODEL', 'CREW_CLI', 'CREW_DELEGATING', 'CREW_EVOLVING', 'CREW_MAKING_TOOL', 'CREW_REQUIRE_CWD_WITHIN',
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_CI']
const prefixMarkers = [/^CLAUDE_CODE_(?:SESSION|AGENT|TEAM|PARENT|SUBAGENT)(?:_|$)/, /^CLAUDE_AGENT_/, /^CODEX_(?:SESSION|THREAD|SANDBOX|MANAGED_BY_)/]
const agentProcesses = [
  ['claude', /(?:^|[\/\s])claude(?:-code)?(?:\s|$)|@anthropic-ai\/claude-code|\/\.claude\/(?:local|versions)\//],
  ['codex', /(?:^|[\/\s])codex(?:-cli)?(?:\s|$)|@openai\/codex/],
]
const psPaths = ['/bin/ps', '/usr/bin/ps']

const refusal = message => Object.assign(Error(message), {code: 'human-terminal-required'})

/** Names of the agent environment markers present (any value, including empty). */
export const markersPresent = (env = process.env) =>
  Object.keys(env).filter(name => exactMarkers.includes(name) || prefixMarkers.some(pattern => pattern.test(name)))

function parentOf(pid) {
  for (const program of psPaths) {
    const result = spawnSync(program, ['-o', 'ppid=,command=', '-p', String(pid)], {encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'], env: {PATH: '/bin:/usr/bin'}})
    if (result.error) continue
    const match = /^\s*(\d+)\s+(.*)$/s.exec(result.stdout ?? '')
    return match ? {ppid: Number(match[1]), command: match[2]} : null
  }
  return undefined
}

/** Kinds ('claude', 'codex') of ancestor processes that look like an agent. An unavailable `ps` proves nothing and is skipped. */
export function agentAncestors(start = process.ppid) {
  const found = new Set()
  const seen = new Set()
  for (let pid = start, depth = 0; pid > 1 && !seen.has(pid) && depth < 40; depth++) {
    seen.add(pid)
    const entry = parentOf(pid)
    if (!entry) break
    for (const [kind, pattern] of agentProcesses) if (pattern.test(entry.command)) found.add(kind)
    pid = entry.ppid
  }
  return [...found]
}

/** Reasons this process looks like an agent session, by name only. Empty means no evidence was found. */
export const agentEvidence = (env = process.env, ancestors = agentAncestors) =>
  [...markersPresent(env).map(name => `environment marker ${name}`), ...ancestors().map(kind => `ancestor process (${kind})`)]

/**
 * Throws (code 'human-terminal-required') unless the caller is a person at a terminal: no agent marker, no agent ancestor,
 * no verified Crew conversation among the ancestors, and an interactive terminal on stdin and stdout.
 * This is the required authority for every terminal decision and its execution steps.
 */
export async function assertHumanTerminal(state) {
  if (typeof state !== 'string' || !state) throw refusal('A project state directory is required')
  const reasons = agentEvidence()
  if (reasons.length) throw refusal(`This is the project owner's decision and this process looks like an agent session (${reasons.join(', ')})`)
  if (!isatty(0) || !isatty(1)) throw refusal("This is the project owner's decision: it needs an interactive terminal on stdin and stdout, with a person typing the confirmation")
  const {resolveCaller} = await import('./scheduler.mjs')
  if (await resolveCaller({state})) throw refusal('This process runs inside a verified Crew conversation, which cannot make a human decision')
}

/** Browser authority is an unforgeable in-process object scoped to this exact step. */
export async function assertHumanActionStep(scope,step,authority) {
  if (authority === undefined) return assertHumanTerminal(scope.state)
  const {useBrowserActionAuthority} = await import('./human-action-web.mjs')
  return useBrowserActionAuthority(authority,scope,step)
}
