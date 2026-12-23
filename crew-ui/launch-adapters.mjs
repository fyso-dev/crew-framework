// Launch adapters: how a named development session of a project is started and continued through `crew run`.
// See docs/launch-adapters.md for the public contract. Built in: "generic" (any project, runs from the project root) and
// "etendo" (explicit ETP-n tickets, run from the ticket worktree through the workspace bin/crew).
// Adapters are trusted code installed by the person who runs Crew (module paths in CREW_LAUNCH_ADAPTERS, or passed to
// createHandler). A browser, an agent prompt or a tool argument can only choose a scope name, a role, a model and prompt text.
import { constants } from 'node:fs'
import { access, lstat, realpath, stat } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { identityPattern, ticketPattern } from './operator.mjs'
import { launchTarget, sessionPlacement, within } from './placement.mjs'
import { ensureTicketSettings, legacyClaudeFlags } from './ticket-settings.mjs'
import { createTicketWorktree, requireWorktreeCommand } from './worktree-action.mjs'

export const crewScript = fileURLToPath(new URL('../crew.mjs', import.meta.url))
export const reservedAdapterIds = ['generic', 'etendo']
const adapterHooks = ['claims', 'target', 'resume', 'prepare', 'invocation']
const optionalHooks = ['validateScope', 'preflight', 'repositoryTarget', 'preflightProvision', 'provision']
const fail = (message, code, status = 409) => Object.assign(Error(message), {code, status})

/** Realpath of a directory that must stay inside the workspace. This is the check every adapter result goes through. */
export async function contained(workspaceReal, path, what) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw fail(`${what} must be an absolute path`, 'adapter_target')
  const info = await lstat(path).catch(() => null)
  if (!info?.isDirectory()) throw fail(`${what} is not a directory`, 'adapter_target')
  const real = await realpath(path)
  if (!within(workspaceReal, real)) throw fail(`${what} resolves outside the project workspace; nothing was launched`, 'adapter_escape', 403)
  return real
}

const genericScope = scope => {
  if (typeof scope !== 'string' || !identityPattern.test(scope)) throw fail('An explicit session name is required (letters, digits, "_", "." and "-", up to 80 characters)', 'invalid_session', 400)
}

/** Resume rule shared by adapters that run from a fixed directory: a session that ran elsewhere is never resumed from here. */
async function resumeFromRoot({workspace, state, scope, sessionId, target, claudeRoot}) {
  const placement = await sessionPlacement({workspace, state, ticket:scope, sessionId, worktree:target.root, claudeRoot})
  if (placement.state === 'outside') throw fail(`Session ${sessionId} ran outside ${target.root} (${placement.path}); it cannot be resumed from there.`, 'session_outside_root')
  return {cwd:target.cwd}
}

/** The core invocation every adapter without its own wrapper should use: `crew run` of this checkout, state root = project, directory guard = `cwd`. */
export function coreRunInvocation({workspace, scope, label, claude, cwd}) {
  return {program:process.execPath, args:[crewScript, 'run', '--state-root', workspace, '--cwd', cwd, '--', label, ...claude], env:{CREW_SESSION:scope}}
}

/** Generic adapter: any named session of any project. Always the project root, always the core `crew run`. Claims nothing explicitly: it is the fallback. */
export const genericAdapter = Object.freeze({
  id:'generic',
  claims: () => false,
  validateScope: genericScope,
  async target({workspace}) {
    const root = await realpath(workspace)
    return {root, cwd:root}
  },
  resume: resumeFromRoot,
  async preflight() {
    if (!(await stat(crewScript).catch(() => null))?.isFile()) throw Error('The Crew CLI is not available next to the UI')
  },
  // A new task needs no workspace of its own: it runs from the project root.
  async provision({workspace}) {
    const root = await realpath(workspace)
    return {root, cwd:root}
  },
  async prepare() { return {flags:[]} },
  invocation({workspace, scope, label, claude, target}) {
    // The core CLI, selected by this module (never by the caller): state root = project, directory guard = project root.
    return coreRunInvocation({workspace, scope, label, claude, cwd:target.cwd})
  },
})

/** Etendo adapter: explicit ETP-n tickets, run from the validated ticket worktree through the workspace bin/crew. */
export const etendoAdapter = Object.freeze({
  id:'etendo',
  claims: scope => ticketPattern.test(scope ?? ''),
  validateScope(scope) { if (!ticketPattern.test(scope ?? '')) throw Error('An explicit ticket (ETP-n) is required') },
  async target({workspace, scope}) {
    const {worktree, cwd} = await launchTarget(workspace, scope)
    return {root:worktree, cwd, worktree}
  },
  repositoryTarget({workspace, scope}) {
    return {root:join(workspace, 'worktrees', scope), branch:'feature/' + scope}
  },
  async resume({workspace, state, scope, sessionId, target, claudeRoot}) {
    const root = target.cwd
    // Claude resumes a session only from the directory it was created in. A session that ran elsewhere is never resumed
    // here (that would silently continue in the original directory, or fail confusingly): it has to be relocated.
    const placement = await sessionPlacement({workspace, state, ticket:scope, sessionId, worktree:target.worktree, claudeRoot})
    if (placement.state === 'outside') throw Object.assign(Error(`Session ${sessionId} ran outside the ${scope} worktree (${placement.path}); it cannot be resumed from the worktree. Use crew_relocate_session to move it with its changes and context.`), {code:'session_outside_worktree'})
    if (placement.state === 'inside' && placement.path && placement.path !== root) {
      const info = await lstat(placement.path).catch(() => null)
      if (info?.isDirectory() && !info.isSymbolicLink() && await realpath(placement.path) === placement.path && within(target.worktree, placement.path))
        return {cwd:placement.path, exception:{kind:'legacy_resume_cwd', cwd:placement.path, root, reason:'the session began in this directory and Claude resumes only from there'}}
    }
    return {cwd:root}
  },
  async preflight({workspace}) {
    if (!(await stat(join(workspace, 'bin', 'crew')).catch(() => null))?.isFile()) throw Error('This project has no bin/crew adapter')
  },
  // Asked before a new issue is created. `scope` is unknown until then; an existing worktree needs no creation command.
  async preflightProvision({workspace, scope}) {
    await this.preflight({workspace})
    const ready = scope && await launchTarget(workspace, scope).catch(error => { if (error.code !== 'no_worktree') throw error })
    if (!ready) await requireWorktreeCommand(workspace)
  },
  async provision({workspace, state, scope, env}) {
    const result = await createTicketWorktree({workspace, state, ticket:scope, env})
    if (!['exists', 'created'].includes(result.status))
      throw fail(`The worktree of ${scope} is not ready (${result.status}). ${result.note}`, 'provision_failed')
    return {root:result.worktree, cwd:result.cwd}
  },
  async prepare({target, exception}) {
    // One shared permission file for every role; created or merged (never narrowed) at each launch.
    const settings = await ensureTicketSettings(target.worktree)
    return {flags:exception ? legacyClaudeFlags(target.worktree, settings.file) : []}
  },
  invocation({workspace, scope, label, claude}) {
    return {program:join(workspace, 'bin', 'crew'), args:[scope, 'run', '--', label, ...claude], env:{}}
  },
})

function checkAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object' || typeof adapter.id !== 'string' || !identityPattern.test(adapter.id)) throw Error('A launch adapter needs an id')
  if (reservedAdapterIds.includes(adapter.id)) throw Error(`Adapter id "${adapter.id}" is reserved`)
  for (const hook of adapterHooks) if (typeof adapter[hook] !== 'function') throw Error(`Adapter "${adapter.id}" is missing ${hook}()`)
  for (const hook of optionalHooks) if (adapter[hook] !== undefined && typeof adapter[hook] !== 'function') throw Error(`Adapter "${adapter.id}" has an invalid ${hook}`)
}

/** Loads trusted adapter modules from absolute file paths (the CREW_LAUNCH_ADAPTERS list). Each module exports `adapter` or a default adapter. */
export async function loadAdapters(list = '') {
  const adapters = []
  for (const path of String(list).split(delimiter).filter(Boolean)) {
    if (!isAbsolute(path)) throw Error(`Launch adapter path must be absolute: ${path}`)
    await access(path, constants.R_OK)
    const loaded = await import(pathToFileURL(await realpath(path)).href)
    adapters.push(loaded.adapter ?? loaded.default)
  }
  return adapters
}

/** Adapter lookup for one project. Etendo is present only for Etendo projects; generic is always the fallback. */
export function createAdapterRegistry({etendo = false, adapters = []} = {}) {
  const extra = adapters.map(adapter => { checkAdapter(adapter); return adapter })
  if (new Set(extra.map(adapter => adapter.id)).size !== extra.length) throw Error('Duplicate launch adapter id')
  const explicit = [...(etendo ? [etendoAdapter] : []), ...extra]
  return {
    adapters:[...explicit, genericAdapter],
    ids:() => [...explicit.map(adapter => adapter.id), genericAdapter.id],
    /** The adapter that owns a scope: exactly one explicit claimant, otherwise generic. An adapter that throws or claims too much is an error for that scope only. */
    resolve(scope) {
      if (typeof scope !== 'string' || !identityPattern.test(scope)) throw fail('An explicit session name is required', 'invalid_session', 400)
      const claimants = explicit.filter(adapter => { try { return adapter.claims(scope) === true } catch { throw fail(`Launch adapter "${adapter.id}" failed while checking ${scope}`, 'adapter_failed') } })
      if (claimants.length > 1) throw fail(`${scope} is claimed by several launch adapters (${claimants.map(adapter => adapter.id).join(', ')}); nothing was launched`, 'adapter_ambiguous')
      return claimants[0] ?? genericAdapter
    },
  }
}
