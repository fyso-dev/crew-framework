import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync, realpathSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {cliArguments, terminalPlan} from './human-action-terminal.mjs'
import {getHumanAction, proposeHumanAction} from './human-actions.mjs'

// Runs only the command line a handoff generates, in a scratch project. Decisions are attempted without a terminal and
// with agent markers, so the CLI must refuse them: nothing is approved, run or rejected and no terminal opens.
const crew = fileURLToPath(new URL('../crew.mjs', import.meta.url))
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'crew-handoff-cli-')))
test.after(() => rmSync(scratch, {recursive: true, force: true}))

const workspace = join(scratch, 'project')
const elsewhere = join(scratch, 'elsewhere')
const baseEnvironment = {PATH: process.env.PATH, HOME: scratch}
const exec = (words, env = baseEnvironment) => spawnSync(words[0], words.slice(1), {cwd: elsewhere, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000})

test('the generated handoff command line is understood by the CLI and a non-terminal decision is refused', async () => {
  for (const directory of [workspace, elsewhere]) assert.equal(spawnSync('mkdir', ['-p', directory]).status, 0)
  assert.equal(spawnSync(process.execPath, [crew, 'init', 'Handoff fixture'], {cwd: workspace, encoding: 'utf8', env: baseEnvironment}).status, 0)
  const state = join(workspace, '.crew')
  const record = await proposeHumanAction({workspace, state, createdBy: {session: 'dev-session', role: 'developer'}, args: {
    task: 'demo', title: 'Check the console', why: 'Confirm the order of arguments.', kind: 'command', payload: {argv: ['echo', 'ok'], cwd: '.'},
    preconditions: [], expectedProof: 'Exit code 0', expiresAt: '2099-01-01T00:00:00Z'}})

  // Exactly what the Linux handoff would start; the command line is the same on every platform.
  const plan = await terminalPlan({workspace, id: record.id, decision: 'run'}, {platform: 'linux', env: {DISPLAY: ':0'}, check: async () => {}})
  const words = plan.args.slice(1)
  assert.deepEqual(words, cliArguments(workspace, ['run', record.id]))
  assert.deepEqual(words.slice(2, 5), ['actions', '--state-root', workspace])

  const listed = exec([...words.slice(0, -2), 'list', '--json'])
  assert.equal(listed.status, 0, listed.stderr)
  assert.deepEqual(JSON.parse(listed.stdout).map(item => item.id ?? item.record?.id), [record.id])

  // A decision from a pipe, and again with explicit agent markers: refused before anything is read or run.
  for (const decision of ['run', 'reject']) {
    for (const env of [baseEnvironment, {...baseEnvironment, CREW_SESSION: 'agent-session', CREW_AGENT: 'developer', CREW_MODEL: 'sonnet'}]) {
      const refused = exec([...words.slice(0, -2), decision, record.id], env)
      assert.equal(refused.status, 2, `${decision}: ${refused.stderr}`)
      assert.match(refused.stderr, /Refused/)
    }
  }
  assert.equal((await getHumanAction({workspace, state, id: record.id})).status, 'proposed')
  assert.equal((await getHumanAction({workspace, state, id: record.id})).result, null)

  // The option before the command is not a command line crew.mjs accepts.
  const swapped = exec([words[0], words[1], '--state-root', workspace, 'actions', 'list'])
  assert.notEqual(swapped.status, 0)
  assert.match(swapped.stderr, /Invalid session, agent or action label/)
  assert.equal(swapped.stdout, '')
})
