import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const watchScript = fileURLToPath(new URL('../watch', import.meta.url))

function watchProject(t) {
  const root = mkdtempSync(join(tmpdir(), 'crew-watch-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const code = join(root, 'code')
  const shared = join(root, 'shared state')
  const bin = join(root, 'bin')
  mkdirSync(join(code, '.crew'), { recursive: true })
  mkdirSync(join(shared, '.crew', 'debug'), { recursive: true })
  mkdirSync(bin)
  const watch = join(code, 'watch')
  copyFileSync(watchScript, watch)
  // Read the exact file requested by watch without waiting for new lines.
  writeFileSync(join(bin, 'tail'), '#!/bin/sh\nfor file do :; done\nexec cat "$file"\n', { mode: 0o700 })
  const run = (...args) => spawnSync('/bin/sh', [watch, ...args], {
    cwd: root,
    env: { ...process.env, PATH: bin + delimiter + process.env.PATH },
    encoding: 'utf8',
  })
  return { root, code, shared, run }
}

test('watch defaults to its checkout and follows shared public messages and tool lifecycle from another directory', t => {
  const { code, shared, run } = watchProject(t)
  const stamp = '2026-12-14T00:00:00Z'
  writeFileSync(join(code, '.crew/live.log'), `${stamp}  S  Lead  say  MODEL test MESSAGE Checkout progress\n`)
  writeFileSync(join(shared, '.crew/live.log'), [
    `${stamp}  S  Lead  say  MODEL test MESSAGE Shared progress`,
    `${stamp}  S  Worker  listen  MODEL test MESSAGE Agent update`,
    `${stamp}  S  requested_by=Lead  checks  START executor=process model=test`,
    `${stamp}  S  requested_by=Lead  checks  END exit=0 120ms executor=process model=test`,
    `${stamp}  S  requested_by=Lead  packaging  FAIL exit=1 2ms executor=process model=test excluded-detail`,
    `${stamp}  S  Lead  listen  START`,
  ].join('\n') + '\n')
  const checkout = run()
  assert.equal(checkout.status, 0, checkout.stderr)
  assert.equal(checkout.stdout, `${stamp} Lead [test] Checkout progress\n`)
  const selected = run('--state-root', 'shared state')
  assert.equal(selected.status, 0, selected.stderr)
  assert.equal(selected.stdout, [
    `${stamp} Lead [test] Shared progress`,
    `${stamp} Worker [test] Agent update`,
    `${stamp} Lead checks START executor=process model=test`,
    `${stamp} Lead checks END exit=0 120ms executor=process model=test`,
    `${stamp} Lead packaging FAIL exit=1 2ms executor=process model=test`,
  ].join('\n') + '\n')
})

test('watch reads private traces only on request and rejects missing or aliased state files', t => {
  const { root, shared, run } = watchProject(t)
  const live = join(shared, '.crew/live.log')
  const trace = join(shared, '.crew/debug/S.log')
  writeFileSync(live, 'live-only\n')
  writeFileSync(trace, 'private-debug-trace\n')
  assert.doesNotMatch(run('--state-root', shared).stdout, /private-debug-trace/)
  const debug = run('--state-root', shared, '--debug', 'S')
  assert.equal(debug.status, 0, debug.stderr)
  assert.equal(debug.stdout, 'private-debug-trace\n')
  assert.notEqual(run('--state-root', 'missing').status, 0)
  assert.notEqual(run('--state-root').status, 0)
  assert.notEqual(run('--state-root', shared, '--debug', '../S').status, 0)
  const alias = join(root, 'alias')
  mkdirSync(alias)
  symlinkSync(join(shared, '.crew'), join(alias, '.crew'))
  assert.notEqual(run('--state-root', alias).status, 0)
  const rootAlias = join(root, 'root alias')
  symlinkSync(shared, rootAlias)
  assert.notEqual(run('--state-root', rootAlias).status, 0)
  rmSync(live)
  symlinkSync(trace, live)
  const unsafe = run('--state-root', shared)
  assert.notEqual(unsafe.status, 0)
  assert.doesNotMatch(unsafe.stdout, /private-debug-trace/)
  symlinkSync(trace, join(shared, '.crew/debug/alias.log'))
  assert.notEqual(run('--state-root', shared, '--debug', 'alias').status, 0)
})
