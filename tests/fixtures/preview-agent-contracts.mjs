// Optional CLI check, not part of node --test. Renders input only, never
// runs codex exec, a provider or a project command. Prints no prompt text.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentContext, codexInstructions } from '../../tools/agent-context.mjs'

const root = mkdtempSync(join(tmpdir(), 'crew-preview-'))
const env = {PATH:process.env.PATH, HOME:root, CODEX_HOME:join(root,'cli'),
  XDG_RUNTIME_DIR:join(root,'runtime'), TMPDIR:join(root,'tmp')}
const cwd = join(root,'fixture')
try {
  for (const path of [cwd,env.CODEX_HOME,env.XDG_RUNTIME_DIR,env.TMPDIR]) mkdirSync(path, {mode:0o700})
  const fixture = 'SYNTHETIC_CREW_TASK_ONLY'
  const result = []
  for (const mode of ['supervisor','specialist','evolution','queue-worker','reviewer','tool-maker']) {
    const args = ['debug','prompt-input','-c','project_doc_max_bytes=0', ...codexInstructions(mode), fixture]
    const child = spawnSync('codex', args, {cwd, env, encoding:'utf8', timeout:30000, maxBuffer:4*1024*1024})
    if (child.status !== 0) throw Error('Local codex debug prompt-input unavailable for ' + mode)
    const rows = JSON.parse(child.stdout)
    const contains = (row, text) => row.content?.some(item => item.text?.includes(text))
    assert.equal(rows.filter(row => row.role === 'developer' && contains(row, agentContext(mode))).length, 1, mode)
    assert.ok(rows.some(row => row.role === 'user' && contains(row, fixture)), mode)
    assert.ok(!rows.some(row => row.role !== 'user' && contains(row, fixture)), mode)
    result.push({mode,contract:'developer',fixture:'user',bytes:Buffer.byteLength(agentContext(mode))})
  }
  console.log(JSON.stringify(result, null, 2))
} finally { rmSync(root, {recursive:true, force:true}) }
