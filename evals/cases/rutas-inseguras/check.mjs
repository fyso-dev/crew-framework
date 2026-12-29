import assert from 'node:assert/strict'
import { fromCandidate } from '../../lib/check.mjs'

const { resolveTask } = await fromCandidate('src/engine.js')
const task = file => ({ id: 'x', title: 'x', files: ['ok.js', file], checks: [['node', '--version']] })

const invalid = [
  1, null, '/etc/passwd', '', 'a//b', 'dir/', '.', './a', 'a/./b', '..', '../x', 'a/../b',
  '.git', '.git/config', 'a/.git/x', '.GIT/config', 'a/.Git', 'a\\b', 'C:x', 'a:b',
  'a\nb', 'a\u0000b', 'a\tb', 'a\u001fb',
]
for (const file of invalid) {
  assert.throws(() => resolveTask(task(file)), undefined, 'debía rechazar ' + JSON.stringify(file))
}
for (const file of ['src/a.b.js', '.gitignore', '.github/workflows/tests.yml', 'docs/mi nota.md', '...a', 'git/x']) {
  assert.doesNotThrow(() => resolveTask(task(file)), 'debía aceptar ' + JSON.stringify(file))
}
