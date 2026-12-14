import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolveStateRoot } from '../tools/state-root.mjs'

function stateRoot(work) {
  const parent = mkdtempSync(path.join(os.tmpdir(), 'crew-state-root-'))
  const root = path.join(parent, 'project')
  mkdirSync(path.join(root, '.crew'), { recursive: true })
  try { return work(root, parent) } finally { rmSync(parent, { recursive: true, force: true }) }
}

function config(root, contents = '{"name":"project","framework":"0.2.1"}\n') {
  writeFileSync(path.join(root, '.crew', 'config.json'), contents)
}

test('resolves explicit relative state roots against the invocation directory', () => stateRoot((root, parent) => {
  config(root)
  assert.equal(resolveStateRoot('./project', parent), root)
}))

test('rejects empty, missing, malformed, and unsafe state roots deterministically', () => stateRoot((root, parent) => {
  assert.throws(() => resolveStateRoot('', parent), /non-empty path/)
  assert.throws(() => resolveStateRoot('missing', parent), /does not exist/)
  assert.throws(() => resolveStateRoot(root, parent), /config is missing/)
  config(root, '{broken')
  assert.throws(() => resolveStateRoot(root, parent), /Invalid project state config/)
  config(root, '{"name":"project","framework":"latest"}')
  assert.throws(() => resolveStateRoot(root, parent), /Invalid project state config/)
}))
