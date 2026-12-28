import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))

// Inherited GIT_* variables would point git away from the temporary fixture.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
)

const activity = [
  { type: 'plan', title: 'Synthetic task', files: ['a.js'], model: 'synthetic-model' },
  { type: 'workspace', branch: 'crew/example', cwd: '/synthetic/workspace' },
  { type: 'check', command: ['node', '--test'] },
  { type: 'checked', command: ['node', '--test'] }
]

const activityOutput = [
  '00:00:00Z  example  plan  Synthetic task · ["a.js"] · synthetic-model',
  '00:00:01Z  example  workspace  crew/example · /synthetic/workspace',
  '00:00:02Z  example  check  node --test',
  '00:00:03Z  example  checked  OK · node --test'
]

const terminals = [
  {
    event: { type: 'review', cwd: '/synthetic/workspace' },
    output: '00:00:04Z  example  review  Listo para revisar · /synthetic/workspace'
  },
  {
    event: { type: 'failed', message: 'Synthetic failure' },
    output: '00:00:04Z  example  failed  Synthetic failure'
  }
]

for (const { event, output } of terminals) {
  test(`watch replays activity in order and exits after ${event.type}`, t => {
    const root = mkdtempSync(join(tmpdir(), 'crew-watch-test-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    execFileSync('git', ['init', '--quiet'], { cwd: root, env, stdio: 'pipe' })

    // The event after the terminal one must never be displayed.
    const events = [...activity, event, { type: 'check', command: ['never-shown'] }]
    const log = events.map((entry, second) => JSON.stringify({
      time: `2026-01-01T00:00:0${second}.000Z`,
      id: 'example',
      ...entry
    }) + '\n').join('')
    const state = join(root, '.git', 'crew-runs')
    mkdirSync(state)
    writeFileSync(join(state, 'example.jsonl'), log)

    const result = spawnSync(process.execPath, [cli, 'watch', 'example'], {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 5000
    })

    assert.ifError(result.error)
    assert.equal(result.signal, null)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, '')
    assert.equal(result.stdout, [...activityOutput, output].join('\n') + '\n')
  })
}
