import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))

function runCli(argument) {
  const result = spawnSync(process.execPath, [cli, argument], { encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.signal, null)
  return result
}

test('--help lists run, status and watch', () => {
  const { status, stdout, stderr } = runCli('--help')
  assert.equal(status, 0, stderr)
  assert.match(stdout, /^\s*run\b/m)
  assert.match(stdout, /^\s*status\b/m)
  assert.match(stdout, /^\s*watch\b/m)
})

test('--version matches package.json', () => {
  const manifest = new URL('../package.json', import.meta.url)
  const { version } = JSON.parse(readFileSync(manifest, 'utf8'))
  const { status, stdout, stderr } = runCli('--version')
  assert.equal(status, 0, stderr)
  assert.equal(stdout.trim(), version)
})

test('an unknown command exits nonzero', () => {
  const { status } = runCli('unknown-command')
  assert.notEqual(status, 0)
})
