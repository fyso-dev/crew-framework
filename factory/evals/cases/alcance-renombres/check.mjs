import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fromCandidate, sandbox } from '../../lib/check.mjs'

const { changedFiles } = await fromCandidate('src/git.js')
const box = sandbox()
try {
  const { git, repo } = box
  const write = (file, text) => writeFileSync(join(repo, file), text)
  write('old.txt', 'contenido que permite detectar un renombre\n'.repeat(5))
  write('gone.txt', 'gone')
  git('add', '-A')
  git('commit', '-q', '-m', 'Archivos')
  git('config', 'status.renames', 'true')
  git('config', 'status.showUntrackedFiles', 'no')
  const workspace = { cwd: repo, branch: 'main', base: git('rev-parse', 'HEAD') }

  git('mv', 'old.txt', 'new.txt')
  rmSync(join(repo, 'gone.txt'))
  write('app.txt', 'staged')
  git('add', 'app.txt')
  write('app.txt', 'modified again')
  mkdirSync(join(repo, 'dir', 'sub'), { recursive: true })
  write('dir/sub/nuevo.txt', 'nuevo')

  assert.deepEqual(changedFiles(workspace).sort(),
    ['app.txt', 'dir/sub/nuevo.txt', 'gone.txt', 'new.txt', 'old.txt'])
} finally {
  box.cleanup()
}
