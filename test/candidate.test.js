import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { captureCandidate } from '../src/candidate.js'

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'crew-candidate-test-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  const write = (path, bytes) => writeFileSync(join(cwd, path), bytes)
  git('init', '-b', 'main')
  write('app.txt', 'baseline')
  git('add', 'app.txt')
  const commit = (...args) => git('-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgSign=false', 'commit', ...args)
  commit('-m', 'Baseline')
  const capture = () => captureCandidate({ cwd, branch: 'main', base: git('rev-parse', 'HEAD') })
  return { cwd, git, write, commit, capture }
}

test('identifies the base, tracked bytes, staged content, and deletions', t => {
  const { cwd, write, git, commit, capture } = fixture(t)
  const clean = capture()
  assert.deepEqual(clean.files, [])
  commit('--allow-empty', '-m', 'Another base')
  assert.notEqual(capture().candidate.digest, clean.candidate.digest)

  write('app.txt', 'version A')
  const first = capture()
  write('app.txt', 'version B')
  assert.notEqual(capture().candidate.digest, first.candidate.digest)
  git('add', 'app.txt')
  write('app.txt', 'version A')
  const staged = capture()
  assert.deepEqual(staged.files, first.files)
  assert.notEqual(staged.candidate.digest, first.candidate.digest)
  rmSync(join(cwd, 'app.txt'))
  const deleted = capture()
  assert.deepEqual(deleted.files, ['app.txt'])
  assert.notEqual(deleted.candidate.digest, staged.candidate.digest)
})

test('identifies untracked binary bytes, paths, modes and symlink targets', t => {
  const { cwd, write, capture } = fixture(t)
  write('extra.bin', Buffer.from([0, 255]))
  const original = capture()
  assert.deepEqual(original.files, ['extra.bin'])
  assert.deepEqual(capture(), original)
  write('extra.bin', Buffer.from([0, 254]))
  assert.notEqual(capture().candidate.digest, original.candidate.digest)
  rmSync(join(cwd, 'extra.bin'))
  write('renamed.bin', Buffer.from([0, 255]))
  const renamed = capture()
  assert.notEqual(renamed.candidate.digest, original.candidate.digest)
  chmodSync(join(cwd, 'renamed.bin'), 0o755)
  assert.notEqual(capture().candidate.digest, renamed.candidate.digest)
  const link = join(cwd, 'link')
  symlinkSync('missing-one', link)
  const linked = capture()
  rmSync(link)
  symlinkSync('missing-two', link)
  assert.notEqual(capture().candidate.digest, linked.candidate.digest)
})

test('records the Git tree of the reviewed on-disk contents', t => {
  const { cwd, write, git, commit, capture } = fixture(t)
  write('staged.txt', 'baseline')
  git('add', 'staged.txt')
  commit('-m', 'Add a second tracked file')

  write('staged.txt', 'staged change')
  git('add', 'staged.txt')
  rmSync(join(cwd, 'app.txt'))
  mkdirSync(join(cwd, 'app'))
  write('app/run', Buffer.from([0, 255]))
  chmodSync(join(cwd, 'app/run'), 0o755)
  symlinkSync('app/run', join(cwd, 'link'))
  write('app.ext', 'sorts before the directory in a Git tree')

  const reviewed = capture().candidate
  assert.notEqual(reviewed.tree, git('write-tree'))
  git('add', '-A')
  assert.equal(reviewed.tree, git('write-tree'))
  write('app/run', 'changed after review')
  assert.notEqual(capture().candidate.tree, reviewed.tree)
})

test('rejects gitlinks and unresolved index entries', t => {
  const { cwd, git, capture } = fixture(t)
  const base = git('rev-parse', 'HEAD')
  git('update-index', '--add', '--cacheinfo', '160000,' + base + ',nested')
  assert.throws(capture, /Unsupported candidate entry: "nested"/)
  git('update-index', '--force-remove', 'nested')
  const blob = git('rev-parse', 'HEAD:app.txt')
  git('update-index', '--force-remove', 'app.txt')
  execFileSync('git', ['update-index', '--index-info'], {
    cwd,
    input: '100644 ' + blob + ' 1\tapp.txt\n',
  })
  assert.throws(capture, /Unsupported candidate entry: "app.txt"/)
})
