import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { publicationDetails } from '../src/publication.js'

const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))

// Inherited GIT_* variables would point git away from the temporary fixture.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
)
// The events are stored in UTC and shown in the time zone of the terminal.
env.TZ = 'America/Argentina/Buenos_Aires'

const activity = [
  { type: 'plan', title: 'Synthetic task', files: ['a.js'], model: 'synthetic-model' },
  { type: 'workspace', branch: 'crew/example', cwd: '/synthetic/workspace' },
  // Periodic PR inspections stay in the log without a line of their own.
  { type: 'publication-inspection', result: { status: 'merged' } },
  { type: 'check', command: ['node', '--test'] },
  { type: 'checked', command: ['node', '--test'] }
]

const activityOutput = [
  '21:00:00  example  plan  Synthetic task · ["a.js"] · synthetic-model',
  '21:00:01  example  workspace  crew/example · /synthetic/workspace',
  '21:00:03  example  check  node --test',
  '21:00:04  example  checked  OK · node --test'
]

test('a failed GitHub query is not shown as a blocked PR', () => {
  const url = 'https://github.com/example/project/pull/1'
  const failed = { status: 'blocked', ci: 'pending', reason: 'No se pudo consultar el PR en GitHub.', url }
  assert.equal(publicationDetails(failed), 'sin datos · No se pudo consultar el PR en GitHub. · ' + url)
  const closed = { status: 'blocked', ci: 'failed', reason: 'El PR no está abierto.', url }
  assert.equal(publicationDetails(closed), 'blocked · CI: failed · El PR no está abierto. · ' + url)
})

const terminals = [
  {
    event: { type: 'review', cwd: '/synthetic/workspace' },
    output: '21:00:05  example  review  Listo para revisar · /synthetic/workspace'
  },
  {
    event: { type: 'failed', message: 'Synthetic failure' },
    output: '21:00:05  example  failed  Synthetic failure'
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
