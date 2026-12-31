import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ok, sandbox } from '../../lib/check.mjs'

const box = sandbox()
try {
  const task = (id, workflow) => box.write(id + '.json', {
    id, title: 'Actualizar app', files: ['app.txt'], checks: [[process.execPath, '-e', '']],
    ...(workflow && { workflow: { criteria: ['app.txt cambia'], ...workflow } }),
  })
  const status = id => ok(box.crew(['status'])).split('\n').find(line => new RegExp('\\b' + id + '\\b').test(line))
  const includes = (line, ...parts) => {
    for (const part of parts) assert.ok(line?.includes(part), 'falta "' + part + '" en: ' + line)
  }
  const watched = (output, type) => output.split('\n').find(line => line.split(/\s+/)[2] === type)

  ok(box.crew(['run', task('uno', {})]))
  includes(status('uno'), 'awaiting-approval', 'planning', 'intento 1', 'codex', 'gpt-6.2-sol')
  includes(watched(ok(box.crew(['watch', 'uno'])), 'planning'), 'intento 1', 'codex', 'gpt-6.2-sol')

  ok(box.crew(['approve', 'uno']))
  includes(status('uno'), 'review', 'reviewing', 'intento 1', 'codex', 'gpt-6.2-sol')
  includes(watched(ok(box.crew(['watch', 'uno'])), 'verifying'), 'verifying', 'intento 1', 'codex', 'gpt-6-luna')

  ok(box.crew(['run', task('dos')]))
  assert.doesNotMatch(status('dos'), /intento|undefined/)

  const hang = join(box.root, 'hang')
  writeFileSync(hang + '.on', '')
  box.start(['run', task('tres', { mode: 'auto' })], { FAKE_HANG: hang })
  const deadline = Date.now() + 20_000
  while (!existsSync(hang)) {
    assert.ok(Date.now() < deadline, 'el worker no arrancó')
    await delay(100)
  }
  await delay(1500)
  includes(status('tres'), 'executing', 'intento 1', 'codex', 'gpt-6-luna')
} finally {
  box.cleanup()
}
