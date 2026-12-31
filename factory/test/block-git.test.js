import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync,
  readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { inputCommit, integrateOutputs, releaseOutputs, retainOutput, saveOutput } from '../src/block-git.js'
import { captureCandidate } from '../src/candidate.js'

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd()
}

function fixture(t, prepare = () => {}) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'crew-block-test-')))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const root = join(directory, 'repo')
  git(directory, 'init', '-b', 'main', root)
  mkdirSync(join(root, '.git', 'info'), { recursive: true })
  git(root, 'config', 'user.name', 'First User')
  git(root, 'config', 'user.email', 'first@example.test')
  for (const path of ['edit', 'delete', 'script', 'foreign']) writeFileSync(join(root, path), path + '\n')
  writeFileSync(join(root, '.gitattributes'), 'edit -text\n')
  prepare(root)
  git(root, 'add', '.')
  git(root, 'commit', '--no-gpg-sign', '-m', 'base')
  const base = git(root, 'rev-parse', 'HEAD')
  const workspace = branch => {
    const cwd = join(directory, branch)
    git(root, 'worktree', 'add', '-b', branch, cwd, base)
    return { cwd, branch, base }
  }
  return { root, base, workspace }
}

test('saves and integrates exact block trees without changing checkout refs or indexes', t => {
  const { root, base, workspace } = fixture(t)
  const source = workspace('worker')
  const target = workspace('integration')
  const second = workspace('second')
  const index = cwd => readFileSync(git(cwd, 'rev-parse', '--path-format=absolute', '--git-path', 'index'))
  const originalIndex = index(root)
  const branchRefs = git(root, 'show-ref', '--heads')
  const literal = ':(glob)added'
  const files = ['edit', 'delete', 'script', 'link', literal]
  writeFileSync(join(source.cwd, 'edit'), 'first\r\n')
  git(source.cwd, 'add', 'edit')
  writeFileSync(join(source.cwd, 'edit'), 'final\r\n')
  rmSync(join(source.cwd, 'delete'))
  chmodSync(join(source.cwd, 'script'), 0o755)
  symlinkSync('edit', join(source.cwd, 'link'))
  writeFileSync(join(source.cwd, literal), 'addition')
  const checked = captureCandidate(source)
  const sourceIndex = index(source.cwd)
  const output = saveOutput(source, checked, files)
  assert.deepEqual(output.files, files)
  assert.equal(git(root, 'rev-parse', output.commit + '^{tree}'), checked.candidate.tree)
  assert.equal(git(root, 'rev-list', '--parents', '-n', '1', output.commit), output.commit + ' ' + base)
  assert.deepEqual(index(source.cwd), sourceIndex)
  assert.throws(() => saveOutput(source, checked, ['edit']), /checked tree/)
  assert.equal(inputCommit(root, base, []), base)
  writeFileSync(join(second.cwd, 'other'), 'other block')
  const other = saveOutput(second, captureCandidate(second), ['other'])
  const composed = inputCommit(root, base, [output, other])
  git(root, 'config', 'user.name', 'Different User')
  git(root, 'config', 'user.email', 'different@example.test')
  git(root, 'config', 'commit.gpgsign', 'true')
  assert.equal(inputCommit(root, base, [output, other]), composed)
  assert.equal(git(root, 'rev-list', '--parents', '-n', '1', composed), composed + ' ' + base)
  assert.throws(() => inputCommit(root, base, [output, output]), /Duplicate/)
  const targetIndex = index(target.cwd)
  integrateOutputs(target, [output, other])
  integrateOutputs(target, [output, other])
  assert.equal(captureCandidate(target).candidate.tree, git(root, 'rev-parse', composed + '^{tree}'))
  assert.equal(readlinkSync(join(target.cwd, 'link')), 'edit')
  assert.equal(lstatSync(join(target.cwd, 'script')).mode & 0o100, 0o100)

  writeFileSync(join(source.cwd, 'edit'), 'replacement')
  rmSync(join(source.cwd, literal))
  const corrected = saveOutput(source, captureCandidate(source), files)
  integrateOutputs(target, [corrected, other])
  const revised = inputCommit(root, base, [corrected, other])
  assert.equal(captureCandidate(target).candidate.tree, git(root, 'rev-parse', revised + '^{tree}'))
  assert.deepEqual(index(target.cwd), targetIndex)
  assert.deepEqual(index(root), originalIndex)
  assert.equal(git(root, 'show-ref', '--heads'), branchRefs)
  assert.equal(git(root, 'status', '--porcelain'), '')
})

test('rejects foreign changes and symlinked ancestors before writing', t => {
  const { root, workspace } = fixture(t)
  const source = workspace('worker')
  const target = workspace('integration')
  mkdirSync(join(source.cwd, 'nested'))
  writeFileSync(join(source.cwd, 'nested', 'file'), 'content')
  writeFileSync(join(source.cwd, 'edit'), 'replacement')
  const checked = captureCandidate(source)
  const files = ['edit', 'nested/file']
  const output = saveOutput(source, checked, files)
  writeFileSync(join(target.cwd, 'foreign'), 'foreign change')
  assert.throws(() => integrateOutputs(target, [output]), /outside block outputs: foreign/)
  assert.equal(readFileSync(join(target.cwd, 'edit'), 'utf8'), 'edit\n')

  writeFileSync(join(target.cwd, 'foreign'), 'foreign\n')
  symlinkSync(root, join(target.cwd, 'nested'))
  assert.throws(() => integrateOutputs(target, [{ ...output, files: [...files, 'nested'] }]), /Symlinked/)
  assert.equal(readFileSync(join(target.cwd, 'edit'), 'utf8'), 'edit\n')
  rmSync(join(source.cwd, 'nested'), { recursive: true })
  symlinkSync(root, join(source.cwd, 'nested'))
  assert.throws(() => saveOutput(source, checked, files), /Symlinked/)
  assert.throws(() => integrateOutputs(target, [{ ...output, files: ['../foreign'] }]), /Invalid block path/)
})

test('retains output commits under validated private refs and releases by prefix', t => {
  const { root, base, workspace } = fixture(t)
  const source = workspace('worker')
  writeFileSync(join(source.cwd, 'edit'), 'retained')
  const { commit } = saveOutput(source, captureCandidate(source), ['edit'])
  retainOutput(root, 'run/one', commit)
  retainOutput(root, 'run/two', commit)
  retainOutput(root, 'runner/one', base)
  git(root, 'gc', '--prune=now')
  assert.equal(git(root, 'rev-parse', 'refs/crew-blocks/run/one'), commit)
  assert.throws(() => retainOutput(root, '../heads/main', commit))
  assert.throws(() => releaseOutputs(root, ''))
  assert.throws(() => releaseOutputs(root, 'run/*'))
  releaseOutputs(root, 'run/')
  releaseOutputs(root, 'run/')
  assert.equal(git(root, 'for-each-ref', '--format=%(refname)', 'refs/crew-blocks'), 'refs/crew-blocks/runner/one')
  assert.equal(git(root, 'rev-parse', 'refs/heads/main'), base)
})

test('uses raw bytes even with a required filter and ignores inherited Git routing', t => {
  const { root, base, workspace } = fixture(t)
  const source = workspace('worker')
  const target = workspace('integration')
  const bytes = Buffer.from([0, 13, 10, 255])
  writeFileSync(join(source.cwd, 'edit'), bytes)
  writeFileSync(join(source.cwd, '.gitattributes'), 'edit filter=reject\n')
  const checked = captureCandidate(source)
  git(root, 'config', 'filter.reject.clean', 'false')
  git(root, 'config', 'filter.reject.smudge', 'false')
  git(root, 'config', 'filter.reject.required', 'true')
  const files = ['.gitattributes', 'edit']
  const routing = { GIT_DIR: join(root, 'missing'), GIT_INDEX_FILE: join(root, 'unused-index') }
  for (const [key, value] of Object.entries(routing)) {
    const original = process.env[key]
    t.after(() => {
      if (original === undefined) delete process.env[key]
      else process.env[key] = original
    })
    process.env[key] = value
  }
  const output = saveOutput(source, checked, files)
  assert.match(inputCommit(root, base, [output]), /^[a-f0-9]{40,64}$/)
  integrateOutputs(target, [output])
  integrateOutputs(target, [output])
  assert.deepEqual(readFileSync(join(target.cwd, 'edit')), bytes)
})

test('rejects tracked and untracked changes made outside the block after checking', t => {
  const { workspace } = fixture(t)
  const source = workspace('worker')
  writeFileSync(join(source.cwd, 'edit'), 'checked')
  const checked = captureCandidate(source)
  for (const [path, restore] of [
    ['foreign', () => writeFileSync(join(source.cwd, 'foreign'), 'foreign\n')],
    ['untracked', () => rmSync(join(source.cwd, 'untracked'))],
  ]) {
    writeFileSync(join(source.cwd, path), 'late change')
    assert.throws(() => saveOutput(source, checked, ['edit']), /checked tree/)
    restore()
  }
})

test('accepts an unowned CRLF checkout and rejects an edit to it', t => {
  const { root, workspace } = fixture(t)
  const source = workspace('worker')
  const target = workspace('integration')
  writeFileSync(join(source.cwd, 'edit'), 'replacement')
  const output = saveOutput(source, captureCandidate(source), ['edit'])
  writeFileSync(join(root, '.git', 'info', 'attributes'), 'foreign text eol=crlf\n')
  // Git skips a file whose index entry already looks current.
  rmSync(join(target.cwd, 'foreign'))
  git(target.cwd, 'checkout-index', '-f', 'foreign')
  assert.equal(readFileSync(join(target.cwd, 'foreign'), 'utf8'), 'foreign\r\n')
  writeFileSync(join(root, '.git', 'info', 'attributes'), 'foreign text eol=crlf filter=reject\n')
  git(root, 'config', 'filter.reject.clean', 'false')
  git(root, 'config', 'filter.reject.required', 'true')
  integrateOutputs(target, [output])
  assert.equal(readFileSync(join(target.cwd, 'foreign'), 'utf8'), 'foreign\r\n')
  writeFileSync(join(target.cwd, 'foreign'), 'changed\r\n')
  assert.throws(() => integrateOutputs(target, [output]), /outside block outputs: foreign/)
})

test('replaces an owned directory with a file and preserves unrelated contents', t => {
  const { root, workspace } = fixture(t, cwd => {
    mkdirSync(join(cwd, 'a'))
    writeFileSync(join(cwd, 'a', 'b'), 'nested')
  })
  const source = workspace('worker')
  const target = workspace('integration')
  rmSync(join(source.cwd, 'a'), { recursive: true })
  writeFileSync(join(source.cwd, 'a'), 'flat')
  const flat = saveOutput(source, captureCandidate(source), ['a', 'a/b'])
  writeFileSync(join(root, '.git', 'info', 'exclude'), 'a/unrelated\n')
  writeFileSync(join(target.cwd, 'a', 'unrelated'), 'keep')
  assert.throws(() => integrateOutputs(target, [flat]), /directory/)
  assert.equal(readFileSync(join(target.cwd, 'a', 'b'), 'utf8'), 'nested')
  assert.equal(readFileSync(join(target.cwd, 'a', 'unrelated'), 'utf8'), 'keep')
  rmSync(join(target.cwd, 'a', 'unrelated'))
  integrateOutputs(target, [flat])
  integrateOutputs(target, [flat])
  assert.equal(readFileSync(join(target.cwd, 'a'), 'utf8'), 'flat')
})

test('ignores a temporary directory inside a checkout', t => {
  const { root, base, workspace } = fixture(t)
  const source = workspace('worker')
  writeFileSync(join(source.cwd, 'edit'), 'replacement')
  const output = saveOutput(source, captureCandidate(source), ['edit'])
  const inside = join(root, 'temporary')
  mkdirSync(inside, { mode: 0o500 })
  const original = process.env.TMPDIR
  process.env.TMPDIR = inside
  t.after(() => {
    if (original === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = original
  })
  assert.match(inputCommit(source.cwd, base, [output]), /^[a-f0-9]{40,64}$/)
  assert.deepEqual(readdirSync(inside), [])
})
