// Crew process sessions ("stewards"): project session names that run Crew itself (triage of sessions, locks, improvement of Crew
// documents), not ticket work. They always run from the project root through the generic adapter, never need a ticket worktree,
// and get a wider Crew MCP ("steward" mode) plus a fixed read-only command allow list, because a non-interactive session cannot
// answer an approval prompt. The list is trusted configuration: .crew/config.json key "stewardSessions" (replaces the default).
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { identityPattern, ticketPattern } from './operator.mjs'

export const defaultStewardSessions = Object.freeze(['crew-steward', 'crew-improve'])

/** Valid names only: the generic session name pattern, never an Etendo ticket (those keep their worktree and adapter). Unusable entries are ignored, never fatal. */
const usable = name => typeof name === 'string' && identityPattern.test(name) && !ticketPattern.test(name)

/** The allow-listed names of a project: the configured `stewardSessions` array when present (an empty array disables the exception), otherwise the defaults. */
export async function stewardSessionNames(state) {
  let configured
  try { configured = JSON.parse(await readFile(join(state, 'config.json'), 'utf8'))?.stewardSessions } catch { configured = undefined }
  if (!Array.isArray(configured)) return [...defaultStewardSessions]
  return [...new Set(configured.filter(usable))]
}

/** Case-insensitive membership; the scope keeps the name as given (CREW-IMPROVE stays CREW-IMPROVE). */
export const isStewardSession = (names, scope) => typeof scope === 'string' && usable(scope) && names.some(name => name.toLowerCase() === scope.toLowerCase())

/** Read-only commands in Claude Code rule syntax. Nothing here writes, pushes, resets, merges or reaches outside the project through `git -C`. */
export const stewardAllowedCommands = Object.freeze([
  'git status', 'git log', 'git diff', 'git show', 'git fetch', 'git rev-list', 'git stash list', 'git ls-remote', 'git worktree list',
  'gh pr view', 'gh pr diff', 'gh pr checks', 'gh pr list', 'gh issue view', 'jira issue view', 'rtk recall',
  'ls', 'cat', 'head', 'tail', 'grep', 'find',
])
// find can act on what it matches; its read-only form stays allowed.
const stewardDeniedCommands = Object.freeze(['find * -delete*', 'find * -exec*', 'find * -execdir*', 'find * -ok*', 'find * -okdir*', 'find * -fprint*', 'find * -fls*'])

/** Claude `--settings` object for a steward. acceptEdits stays the permission mode; nothing here bypasses it. */
export const stewardSettings = () => ({permissions:{allow:stewardAllowedCommands.map(command => `Bash(${command}:*)`), deny:stewardDeniedCommands.map(command => `Bash(${command})`)}})
