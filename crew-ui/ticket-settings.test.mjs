// Shared ticket settings: the same permissions for every role, merged never replaced, scoped to the four ticket repositories.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { ensureTicketSettings, legacyClaudeFlags, repoRules, ticketRepoDirs, ticketRules } from './ticket-settings.mjs'

const cli = fileURLToPath(new URL('./ticket-settings.mjs', import.meta.url))
const names = ['schema-forge', 'schema_forge_core', 'modules/com.etendoerp.go']

async function fixture({repos = names} = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'ticket-settings-')))
  const worktree = join(base, 'worktrees', 'ETP-1')
  await mkdir(worktree, {recursive:true})
  execFileSync('git', ['init', '-q'], {cwd:worktree})
  for (const name of repos) { await mkdir(join(worktree, name), {recursive:true}); execFileSync('git', ['init', '-q'], {cwd:join(worktree, name)}) }
  return {base, worktree, file:join(worktree, '.claude', 'settings.local.json')}
}
const read = async file => JSON.parse(await readFile(file, 'utf8'))
const cleanup = base => rm(base, {recursive:true, force:true, maxRetries:10, retryDelay:100})

test('fresh creation lists exactly the four repositories with read, edit, write and scoped Git, plus reading the ticket', async () => {
  const f = await fixture()
  try {
    const result = await ensureTicketSettings(f.worktree)
    assert.equal(result.changed, true)
    assert.deepEqual(result.repos, ['.', ...names])
    const {permissions, ...rest} = await read(f.file)
    assert.deepEqual(rest, {}, 'nothing but permissions is written')
    assert.deepEqual(Object.keys(permissions), ['allow'], 'no defaultMode, bypass or deny is written')
    const dirs = [f.worktree, ...names.map(name => join(f.worktree, name))]
    const jira = ['Bash(jira issue view ETP-1)', 'Bash(jira issue view ETP-1 *)']
    assert.deepEqual(permissions.allow, [...dirs.flatMap(repoRules), ...jira])
    for (const dir of dirs) {
      for (const rule of [`Read(/${dir}/**)`, `Edit(/${dir}/**)`, `Write(/${dir}/**)`, `Bash(git -C ${dir} *)`]) assert.ok(permissions.allow.includes(rule), rule)
    }
    // Scope: every rule names one of the four repositories or reads this ticket; no bare wildcard, no global Git or shell rule.
    for (const rule of permissions.allow) {
      assert.ok(jira.includes(rule) || dirs.some(dir => rule.includes(dir + '/**') || rule.includes(`-C ${dir} `)), rule)
      assert.doesNotMatch(rule, /^Bash\((?:git \*|\*|git:\*)\)$|\.\.|~|\$|`/)
    }
    assert.equal((await stat(f.file)).mode & 0o777, 0o600)
  } finally { await cleanup(f.base) }
})

test('only a directory named exactly after an Etendo ticket gets a Jira rule', () => {
  assert.deepEqual(ticketRules('/w/ETP-6703'), ['Bash(jira issue view ETP-6703)', 'Bash(jira issue view ETP-6703 *)'])
  for (const path of ['/w/ETP-', '/w/etp-1', '/w/ETP-1-copy', '/w/xETP-1', '/w/ETP-1 *', '/w/ABC-1', '/w/ETP-1/schema-forge']) assert.deepEqual(ticketRules(path), [], path)
})

test('the CLI form is the same generation: one result, idempotent, byte-identical on repeat', async () => {
  const f = await fixture()
  try {
    const first = JSON.parse(execFileSync(process.execPath, [cli, f.worktree], {encoding:'utf8'}))
    assert.equal(first.changed, true)
    const bytes = await readFile(f.file, 'utf8')
    const second = JSON.parse(execFileSync(process.execPath, [cli, f.worktree], {encoding:'utf8'}))
    assert.deepEqual([second.changed, second.added], [false, []])
    assert.equal(await readFile(f.file, 'utf8'), bytes)
    // A role never changes the result: the generator has no role input at all.
    assert.equal(ensureTicketSettings.length, 1)
  } finally { await cleanup(f.base) }
})

test('existing configuration is preserved: keys, rules, deny, hooks, additionalDirectories and the file mode', async () => {
  const f = await fixture({repos:['schema-forge']})
  try {
    const existing = {model:'sonnet', hooks:{PreToolUse:[{matcher:'Bash', hooks:[{type:'command', command:'true'}]}]},
      permissions:{defaultMode:'acceptEdits', allow:['Bash(npm test)', `Read(/${f.worktree}/**)`], deny:['Read(./.env)'], additionalDirectories:['/tmp/extra']}}
    await mkdir(join(f.worktree, '.claude'))
    await writeFile(f.file, JSON.stringify(existing), {mode:0o640}); await chmod(f.file, 0o640)
    const result = await ensureTicketSettings(f.worktree)
    assert.equal(result.changed, true)
    const merged = await read(f.file)
    assert.equal(merged.model, 'sonnet')
    assert.deepEqual(merged.hooks, existing.hooks)
    assert.deepEqual(merged.permissions.deny, ['Read(./.env)'])
    assert.deepEqual(merged.permissions.additionalDirectories, ['/tmp/extra'])
    assert.equal(merged.permissions.defaultMode, 'acceptEdits')
    assert.deepEqual(merged.permissions.allow.slice(0, 2), existing.permissions.allow, 'existing rules keep their order')
    assert.equal(merged.permissions.allow.filter(rule => rule === existing.permissions.allow[1]).length, 1, 'no duplicates')
    assert.equal((await stat(f.file)).mode & 0o777, 0o640)
    assert.equal((await ensureTicketSettings(f.worktree)).changed, false)
  } finally { await cleanup(f.base) }
})

test('only real contained directories are listed: symlinked, missing and file entries are skipped', async () => {
  const f = await fixture({repos:[]})
  try {
    await mkdir(join(f.base, 'outside'))
    await symlink(join(f.base, 'outside'), join(f.worktree, 'schema-forge'))            // symlink out of the worktree
    await writeFile(join(f.worktree, 'schema_forge_core'), 'a file')                    // not a directory
    await mkdir(join(f.worktree, 'modules'))
    await symlink(join(f.base, 'outside'), join(f.worktree, 'modules', 'com.etendoerp.go'))
    const {repos, skipped} = await ticketRepoDirs(f.worktree)
    assert.deepEqual(repos.map(repo => repo.name), ['.'])
    assert.deepEqual(skipped.map(item => item.repo).sort(), ['modules/com.etendoerp.go', 'schema-forge', 'schema_forge_core'])
    const {added} = await ensureTicketSettings(f.worktree)
    assert.ok(added.every(rule => !rule.includes('outside') && !rule.includes('schema-forge')))
  } finally { await cleanup(f.base) }
})

test('symlink escapes and unusable files are refused and nothing is written', async () => {
  const hostile = [
    ['.claude is a symlink', async f => { await mkdir(join(f.base, 'elsewhere')); await symlink(join(f.base, 'elsewhere'), join(f.worktree, '.claude')) }, f => join(f.base, 'elsewhere', 'settings.local.json')],
    ['settings file is a symlink', async f => { await mkdir(join(f.worktree, '.claude')); await writeFile(join(f.base, 'target.json'), '{}'); await symlink(join(f.base, 'target.json'), f.file) }, f => join(f.base, 'target.json')],
  ]
  for (const [label, prepare, victim] of hostile) {
    const f = await fixture({repos:[]})
    try {
      await prepare(f)
      await assert.rejects(ensureTicketSettings(f.worktree), {code:'unsafe_settings'}, label)
      const written = await readFile(victim(f), 'utf8').catch(() => null)
      assert.ok(written === null || written === '{}', label + ': the symlink target is untouched')
    } finally { await cleanup(f.base) }
  }
  for (const [content, code] of [['{not json', 'invalid_settings'], ['[]', 'invalid_settings'], ['{"permissions":{"allow":"Bash"}}', 'invalid_settings']]) {
    const f = await fixture({repos:[]})
    try {
      await mkdir(join(f.worktree, '.claude')); await writeFile(f.file, content)
      await assert.rejects(ensureTicketSettings(f.worktree), {code})
      assert.equal(await readFile(f.file, 'utf8'), content, 'an unreadable file is left exactly as it was')
    } finally { await cleanup(f.base) }
  }
})

test('paths a rule cannot represent safely never become a Bash rule', () => {
  assert.equal(repoRules('/a b/c').some(rule => rule.startsWith('Bash(')), false)
  assert.equal(repoRules('/a;rm/c').some(rule => rule.startsWith('Bash(')), false)
  assert.equal(repoRules('/a$(x)/c').some(rule => rule.startsWith('Bash(')), false)
  assert.equal(repoRules('/ok/path').some(rule => rule === 'Bash(git -C /ok/path *)'), true)
})

test('an old session resumed in a contained directory gets the worktree and the shared settings as Claude flags only', () => {
  assert.deepEqual(legacyClaudeFlags('/w/ETP-1', '/w/ETP-1/.claude/settings.local.json'),
    ['--add-dir', '/w/ETP-1', '--settings', '/w/ETP-1/.claude/settings.local.json'])
})
