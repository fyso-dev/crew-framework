// The project operator runs without approval prompts or a sandbox; ticket and session workers do not. Fake CLIs only.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { waitForLaunchCleanup } from '../tests/fixtures/launch-drain.mjs'
import { launch } from './launch.mjs'
import { genericAdapter } from './launch-adapters.mjs'
import { recordSession, runOperatorChat, workspaceId } from './operator.mjs'

const value = (argv, flag) => argv[argv.indexOf(flag) + 1]
const lines = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line))

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'operator-yolo-'))
  const workspace = join(root, 'ws')
  await mkdir(join(workspace, '.crew', 'agents'), {recursive:true})
  await mkdir(join(workspace, 'worktrees', 'ETP-1'), {recursive:true})
  execFileSync(process.execPath, [fileURLToPath(new URL('../crew.mjs', import.meta.url)), 'init'], {cwd:workspace, stdio:'pipe'})
  await writeFile(join(workspace, '.crew', 'agents', 'qa.md'), '# role\n')
  const fake = join(root, 'claude')
  await writeFile(fake, `#!${process.execPath}
const fs = require('fs')
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({argv:process.argv.slice(2), cwd:process.cwd(), key:process.env.ANTHROPIC_API_KEY ?? null}) + '\\n')
let input=''; process.stdin.on('data', c => input += c).on('end', () => process.stdout.write(JSON.stringify({result:'ok'})))
`, {mode:0o755})
  const log = join(root, 'claude.log')
  const env = {...process.env, CREW_CLAUDE_BIN:fake, FAKE_LOG:log, ANTHROPIC_API_KEY:'secret-key'}
  return {root, workspace, state:join(workspace, '.crew'), env, log}
}

function assertYolo(argv) {
  assert.ok(argv.includes('--dangerously-skip-permissions'), 'no approval prompts')
  assert.deepEqual(JSON.parse(value(argv, '--settings')), {sandbox:{enabled:false}}, 'no command sandbox')
  assert.ok(!argv.includes('--tools'), 'the native tools are available, otherwise there is nothing to run unprompted')
  assert.ok(argv.includes('--strict-mcp-config'), 'still only the Crew MCP server')
  const prompt = value(argv, '--append-system-prompt')
  assert.ok(!/no shell or file tools/.test(prompt) && /without approval/.test(prompt), 'the operator is told what it can do')
}

test('the project operator runs in YOLO mode on new and resumed turns, from the project root and without API credentials', async () => {
  const {root, workspace, state, env, log} = await fixture()
  try {
    for (const etendo of [true, false]) await runOperatorChat({workspace, state, text:'hola', etendo, env})
    const calls = await lines(log)
    assert.ok(calls[0].argv.includes('--session-id') && calls[1].argv.includes('--resume'))
    for (const call of calls) {
      assertYolo(call.argv)
      assert.equal(call.cwd, await realpath(workspace))
      assert.equal(call.key, null)
    }
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('an earlier per-ticket operator conversation is the same role: YOLO, from its worktree', async () => {
  const {root, workspace, state, env, log} = await fixture()
  const sessionId = '11111111-2222-4333-8444-555555555555'
  try {
    await recordSession(state, 'ETP-1', 'chat', sessionId)
    await runOperatorChat({workspace, state, ticket:'ETP-1', sessionId, text:'sigue', etendo:true, env})
    const [call] = await lines(log)
    assertYolo(call.argv)
    assert.equal(call.cwd, await realpath(join(workspace, 'worktrees', 'ETP-1')))
  } finally { await rm(root, {recursive:true, force:true}) }
})

test('a session worker keeps acceptEdits: no bypass, no sandbox override', async () => {
  const {root, workspace, state, env, log} = await fixture()
  try {
    await launch({workspace, state, project:workspaceId(await realpath(workspace)), ticket:'token-saver', adapter:genericAdapter,
      prompt:'work', agent:'qa', model:'sonnet', env, chatIds:[]})
    let calls = []
    for (let i = 0; i < 100 && !calls.length; i++) { await new Promise(done => setTimeout(done, 50)); calls = await lines(log) }
    const {argv} = calls[0]
    assert.equal(value(argv, '--permission-mode'), 'acceptEdits')
    assert.ok(!argv.some(arg => /dangerously|bypass|sandbox/.test(arg)) && !argv.includes('--settings'))
  } finally {
    // The fake logs its arguments before the detached Crew runner writes its final status.
    try { await waitForLaunchCleanup(state) }
    finally { await rm(root, {recursive:true, force:true}) }
  }
})
