import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const tool = fileURLToPath(new URL('../tools/wait-ci.mjs', import.meta.url))
const sha = 'a'.repeat(40)
const base = ['schedule', '/unused', '/unused', 'owner/repo', '12', sha, 'CI']
const run = (args, env = {}) => spawnSync(process.execPath, [tool, ...args], {
  encoding: 'utf8', env: {PATH: process.env.PATH, CREW_AGENT: 'supervisor', CREW_SESSION: 'ticket-1', ...env},
})

test('wait-ci rejects invalid input before touching GitHub or state', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'crew-wait-ci-'))
  t.after(() => rmSync(cwd, {recursive: true, force: true}))
  const cases = {
    'non-supervisor agent': [base, {CREW_AGENT: 'worker'}],
    'missing session': [base, {CREW_SESSION: ''}],
    'bad repository': [[...base.slice(0, 3), 'owner', ...base.slice(4)], {}],
    'bad PR number': [[...base.slice(0, 4), '0', ...base.slice(5)], {}],
    'short SHA': [[...base.slice(0, 5), 'abc123', 'CI'], {}],
    'empty check': [[...base.slice(0, 6), ' '], {}],
    'multiline check': [[...base.slice(0, 6), 'a\nb'], {}],
    'timeout above limit': [[...base, '181'], {}],
    'unknown mode': [['run', ...base.slice(1)], {}],
  }
  for (const [name, [args, env]] of Object.entries(cases)) {
    const result = run(args, env)
    assert.notEqual(result.status, 0, name)
    assert.match(result.stderr, /Usage: CREW_AGENT=supervisor/, name)
  }
})
