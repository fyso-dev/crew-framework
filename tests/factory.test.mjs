import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../crew.mjs', import.meta.url))

test('Factory receives the target project, literal arguments and its own exit status', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crew-factory-bridge-')))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  const checkout = join(root, 'factory checkout')
  const project = join(root, 'target project')
  mkdirSync(join(checkout, 'bin'), {recursive: true})
  mkdirSync(project)
  writeFileSync(join(checkout, 'package.json'), JSON.stringify({name: '@fyso-dev/crew-factory'}))
  writeFileSync(join(checkout, 'bin', 'crew.js'), `
console.log(JSON.stringify({cwd: process.cwd(), args: process.argv.slice(2)}))
process.exitCode = 17
`)
  const args = ['steer', 'task-1', 'Use "quoted" text; keep $HOME literal']
  const result = spawnSync(process.execPath, [cli, 'factory', checkout, ...args], {cwd: project, encoding: 'utf8'})
  assert.ifError(result.error)
  assert.equal(result.status, 17, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), {cwd: project, args})
})
