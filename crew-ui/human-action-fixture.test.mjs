// Test support, never shipped (*.test.mjs is excluded from the package). Production has no way to approve or run an action
// outside a human terminal, so tests build approved, running and finished states as inert fixture data: files written straight
// into a scratch project that this helper itself created. It refuses any other directory, so it cannot touch a live queue.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readEntry } from './human-action-store.mjs'

const sentinel = '.human-action-fixture'

/** A scratch project with a developer role and one flow. `cleanup` removes it. */
export function fixtureProject() {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'crew-actions-')))
  const state = join(workspace, '.crew')
  mkdirSync(join(state, 'agents'), {recursive: true})
  writeFileSync(join(state, 'agents', 'developer.md'), 'Developer\n')
  writeFileSync(join(state, 'flows.json'), JSON.stringify({build: [{status: 'dev', agent: 'developer'}]}))
  writeFileSync(join(state, sentinel), 'scratch\n')
  return {workspace, state, base: {workspace, state}, cleanup: () => rmSync(workspace, {recursive: true, force: true})}
}

/** Writes one transition file as plain data, for a scratch project made by fixtureProject only. */
export function inertStep(project, id, file, fields) {
  if (!existsSync(join(project.state, sentinel)) || !project.workspace.startsWith(realpathSync(tmpdir()))) throw Error('Fixtures only work in scratch projects')
  const {digest} = readEntry({...project.base, id})
  const body = {version: 1, ...fields, actor: {user: 'fixture', uid: 0}, at: new Date().toISOString(), digest}
  writeFileSync(join(project.state, 'human-actions', id, file), JSON.stringify(body) + '\n', {mode: 0o600, flag: 'wx'})
}
