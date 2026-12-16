import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { defaultStewardSessions, isStewardSession, stewardAllowedCommands, stewardSessionNames, stewardSettings } from './steward-sessions.mjs'

const stateWith = async config => {
  const state = await mkdtemp(join(tmpdir(), 'steward-names-'))
  if (config !== undefined) await writeFile(join(state, 'config.json'), typeof config === 'string' ? config : JSON.stringify(config))
  return state
}

test('the default allow list is crew-steward and crew-improve; a missing, broken or non-array config falls back to it', async () => {
  assert.deepEqual([...defaultStewardSessions], ['crew-steward', 'crew-improve'])
  for (const config of [undefined, '{broken', {}, {stewardSessions:'crew-steward'}, {stewardSessions:{}}]) {
    const state = await stateWith(config)
    try { assert.deepEqual(await stewardSessionNames(state), ['crew-steward', 'crew-improve']) } finally { await rm(state, {recursive:true, force:true}) }
  }
})

test('a configured list replaces the default; only valid session names that are not Etendo tickets survive', async () => {
  const state = await stateWith({stewardSessions:['ops', 'ops', 'a b', '', '-x', 'ETP-1', 3, 'x'.repeat(81), 'Team.Lead_2']})
  try {
    assert.deepEqual(await stewardSessionNames(state), ['ops', 'Team.Lead_2'])
    assert.deepEqual(await stewardSessionNames(await stateWith({stewardSessions:[]})), [])
  } finally { await rm(state, {recursive:true, force:true}) }
})

test('matching is case-insensitive and never accepts invalid scopes', () => {
  const names = ['crew-steward', 'crew-improve']
  assert.equal(isStewardSession(names, 'CREW-IMPROVE'), true)
  assert.equal(isStewardSession(names, 'Crew-Steward'), true)
  for (const scope of ['crew-stewards', 'crew-steward ', '', undefined, null, 'ETP-1', 'crew-optimization']) assert.equal(isStewardSession(names, scope), false, String(scope))
})

test('the steward settings allow only read-only commands in Claude rule syntax and deny find actions', () => {
  const {permissions} = stewardSettings()
  assert.deepEqual(permissions.allow, stewardAllowedCommands.map(command => `Bash(${command}:*)`))
  for (const rule of permissions.allow) assert.match(rule, /^Bash\([a-z -]+:\*\)$/)
  const commands = new Set(stewardAllowedCommands)
  for (const bad of ['git push', 'git reset', 'git -C', 'git commit', 'git checkout', 'git clean', 'git stash', 'gh pr merge', 'gh pr close', 'gh pr create', 'rm', 'mv', 'cp', 'sh', 'bash', 'node', 'npm', 'curl'])
    assert.equal(commands.has(bad), false, bad)
  assert.equal(permissions.allow.some(rule => rule.includes('*') && !rule.endsWith(':*)')), false, 'no wildcard in the middle of an allow rule')
  assert.ok(permissions.deny.includes('Bash(find * -delete*)') && permissions.deny.includes('Bash(find * -exec*)'))
  assert.equal(stewardSettings().defaultMode, undefined)
})
