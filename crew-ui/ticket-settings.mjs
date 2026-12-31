// One shared Claude settings generation for every role of an Etendo ticket (developers, QA, reviewers alike).
// The ticket worktree root is the working directory. This module writes <worktree>/.claude/settings.local.json so the
// agent can read, edit, write and run Git inside the four ticket repositories without per-role rules or extra prompts:
//   <worktree> (Etendo core), schema-forge, schema_forge_core, modules/com.etendoerp.go.
// In an ETP-n worktree it also allows reading that ticket with `jira issue view`, with no other ticket or Jira command.
// Only repositories that really exist as plain directories inside the worktree are listed. The file is merged, never replaced:
// every existing key, rule and directory is kept, the result is idempotent, and nothing global is touched. Claude's own
// permission mode, trust and approval behaviour stay as they are; no defaultMode or bypass setting is written.
// CLI: node ticket-settings.mjs <worktree>   (prints the JSON result; exit 2 on failure)
import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

export const ticketRepoNames = ['', 'schema-forge', 'schema_forge_core', join('modules', 'com.etendoerp.go')]

const inside = (root, path) => {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}
const fail = (message, code) => Object.assign(Error(message), {code})
// Characters that cannot be matched safely by a Claude rule or a quoted command are never written into one.
const plainPath = path => /^[A-Za-z0-9_./@+=:,-]+$/.test(path)

/** The repositories that really exist in the worktree: plain directories (no symlink on the way) whose real path is the expected one. */
export async function ticketRepoDirs(worktree) {
  const root = await realpath(worktree)
  const found = [], skipped = []
  for (const name of ticketRepoNames) {
    const path = name ? join(root, name) : root
    let current = root, problem = null
    for (const part of name ? name.split(sep) : []) {
      current = join(current, part)
      const info = await lstat(current).catch(() => null)
      if (!info) { problem = 'absent'; break }
      if (info.isSymbolicLink() || !info.isDirectory()) { problem = 'not a plain directory (symlink or file)'; break }
    }
    if (!problem && await realpath(path) !== path) problem = 'resolves elsewhere'
    if (problem) { skipped.push({repo:name, reason:problem}); continue }
    found.push({name: name || '.', path})
  }
  return {root, repos:found, skipped}
}

/** Allow rules for one directory, in Claude's documented syntax ("//" starts an absolute filesystem path). */
export function repoRules(path) {
  const rules = [`Read(/${path}/**)`, `Edit(/${path}/**)`, `Write(/${path}/**)`]
  if (plainPath(path)) rules.push(`Bash(git -C ${path} *)`)
  return rules
}

/** Allow rules to read the ticket a worktree is named after; none for any other directory name. */
export function ticketRules(worktree) {
  const ticket = basename(worktree)
  return /^ETP-[0-9]+$/.test(ticket) ? [`Bash(jira issue view ${ticket})`, `Bash(jira issue view ${ticket} *)`] : []
}

/** Directory flags for a Claude session whose working directory is not the worktree root (an old native session resumed where it began). */
export function legacyClaudeFlags(worktree, settingsFile) {
  return ['--add-dir', worktree, '--settings', settingsFile]
}

async function readExisting(file) {
  const info = await lstat(file).catch(() => null)
  if (!info) return {value:{}, mode:0o600, exists:false}
  if (info.isSymbolicLink() || !info.isFile()) throw fail(`${file} is a symlink or not a regular file; refusing to write through it`, 'unsafe_settings')
  let value
  try { value = JSON.parse(await readFile(file, 'utf8')) } catch { throw fail(`${file} is not valid JSON; left unchanged`, 'invalid_settings') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail(`${file} does not hold a JSON object; left unchanged`, 'invalid_settings')
  const permissions = value.permissions
  if (permissions !== undefined && (!permissions || typeof permissions !== 'object' || Array.isArray(permissions) || (permissions.allow !== undefined && !Array.isArray(permissions.allow)))) {
    throw fail(`${file} has an unexpected permissions shape; left unchanged`, 'invalid_settings')
  }
  return {value, mode:info.mode & 0o777, exists:true}
}

/**
 * Creates or merges <worktree>/.claude/settings.local.json. Returns {file, changed, repos, skipped, added}.
 * Fails (writing nothing) when .claude or the file is a symlink, or when the existing JSON is unusable.
 */
export async function ensureTicketSettings(worktree) {
  const {root, repos, skipped} = await ticketRepoDirs(worktree)
  const dir = join(root, '.claude')
  const dirInfo = await lstat(dir).catch(() => null)
  if (dirInfo && (dirInfo.isSymbolicLink() || !dirInfo.isDirectory())) throw fail(`${dir} is a symlink or not a directory; refusing to write through it`, 'unsafe_settings')
  if (dirInfo && !inside(root, await realpath(dir))) throw fail(`${dir} resolves outside the worktree`, 'unsafe_settings')
  const file = join(dir, 'settings.local.json')
  const {value, mode, exists} = await readExisting(file)
  const wanted = [...repos.flatMap(repo => repoRules(repo.path)), ...ticketRules(root)]
  const current = Array.isArray(value.permissions?.allow) ? value.permissions.allow : []
  const added = wanted.filter(rule => !current.includes(rule))
  const result = {file, repos:repos.map(repo => repo.name), skipped, added, changed:false}
  if (exists && !added.length) return result
  const next = {...value, permissions:{...(value.permissions ?? {}), allow:[...current, ...added]}}
  await mkdir(dir, {recursive:true, mode:0o700})
  const temporary = join(dir, `.settings.local.json.${process.pid}.${randomUUID().slice(0, 8)}`)
  try {
    await writeFile(temporary, JSON.stringify(next, null, 2) + '\n', {flag:'wx', mode})
    await chmod(temporary, mode)
    await rename(temporary, file)
  } finally { await rm(temporary, {force:true}) }
  return {...result, changed:true}
}

const entry = process.argv[1] && await realpath(process.argv[1]).catch(() => null)
if (entry && import.meta.url === pathToFileURL(entry).href) {
  ensureTicketSettings(process.argv[2] ?? '').then(
    result => console.log(JSON.stringify(result)),
    error => { console.error(`ticket-settings: ${error.message}`); process.exit(2) })
}
