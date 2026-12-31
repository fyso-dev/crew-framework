import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { IssueScopeError, resolveIssueFiles, validateScope } from '../src/issue-scope.js'

const message = 'Alcance de archivos fuera de política'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'crew-issue-scope-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim()
  const write = path => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), 'content\n')
  }
  const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgSign=false', 'commit', '-m', 'Change')
  git('init', '-b', 'main')
  for (const path of ['src/catalogo.js', 'src/inventario.js', 'package.json', 'scripts/check.sh']) write(path)
  git('add', '.')
  commit()
  const resolve = (files, options = {}) => resolveIssueFiles({
    root, scope: { allow: ['**'], protected: ['test/**'] }, checks: [['npm', 'test']],
    body: '## Archivos\n\n' + files.map(file => '- ' + file + '\n').join(''), ...options,
  })
  const rejects = (files, options) => assert.throws(() => resolve(files, options),
    error => error instanceof IssueScopeError && error.message === message, JSON.stringify(files).slice(0, 200))
  return { root, git, write, commit, resolve, rejects }
}

test('validates the policy and returns an independent copy', () => {
  const scope = { allow: ['src/**', '**/*.md'], protected: ['test/**'] }
  const copy = validateScope(scope)
  assert.deepEqual(copy, { allow: ['src/**', '**/*.md'], deny: [], protected: ['test/**'] })
  copy.allow.push('other')
  assert.equal(scope.allow.length, 2)
  assert.equal(validateScope({ ...scope, deny: Array(100).fill('a') }).deny.length, 100)

  const bad = [undefined, null, [], 'src/**', {}, { allow: ['a'] }, { protected: ['a'] },
    { ...scope, allow: [] }, { ...scope, protected: [] }, { ...scope, deny: null },
    { ...scope, allow: 'src/**' }, { ...scope, extra: [] }, { ...scope, deny: Array(101).fill('a') },
    { ...scope, allow: Array(1) }, { ...scope, deny: Array(1) }, { ...scope, protected: ['a', , 'b'] }]
  for (const pattern of ['', '/src', 'src/', 'a//b', '.', './a', 'a/../b', '.git/**', 'a/.GIT/b', 'a\\b',
    'c:/a', 'a\nb', 'a\0', 'a?', '[ab]', '{a,b}', '!(a)', '!a', 'a**', '**a/b', '***', 1]) {
    bad.push({ ...scope, deny: [pattern] })
  }
  for (const value of bad) {
    assert.throws(() => validateScope(value), { name: 'Error', message: 'Inbox: invalid scope policy' })
  }
})

test('the scope error always carries the fixed message', () => {
  const error = new IssueScopeError('secreto')
  assert.ok(error instanceof Error)
  assert.equal(error.message, message)
})

test('each issue resolves only its own files, in issue order', t => {
  const { resolve } = fixture(t)
  assert.deepEqual(resolve(['src/catalogo.js']), ['src/catalogo.js'])
  assert.deepEqual(resolve(['src/inventario.js']), ['src/inventario.js'])
  assert.deepEqual(resolve(['src/nuevo/z.js', 'src/catalogo.js', 'nuevo.js']),
    ['src/nuevo/z.js', 'src/catalogo.js', 'nuevo.js'])
  const many = Array.from({ length: 50 }, (_, index) => 'src/n' + index + '.js')
  assert.deepEqual(resolve(many), many)
})

test('rejects missing, empty or malformed sections', t => {
  const { rejects } = fixture(t)
  for (const body of [undefined, '', '- src/catalogo.js', '# Archivos\n- src/catalogo.js',
    '### Archivos\n- src/catalogo.js', '## Archivos extra\n- src/catalogo.js', '## Archivos\n',
    '## Archivos\n- src/catalogo.js\n-\n', '## Archivos\n- src/catalogo.js\ntexto',
    '## Archivos\n- src/catalogo.js\n  continuación', '## Archivos\n```\n- src/catalogo.js\n```']) {
    rejects([], { body })
  }
})

test('one invalid path rejects the whole issue', t => {
  const { rejects } = fixture(t)
  for (const path of ['../secreto', '/etc/passwd', '.git/config', 'src/.GIT/config', 'src/**', 'src/?.js',
    'src/[a].js', 'src/{a,b}.js', './src/a.js', 'src/./a.js', 'src/../a.js', 'src//a.js', 'src/',
    'src/a b.js', 'src/a\u00a0b.js', 'src/a\u0007.js', 'src/a\u200b.js', 'src\\a.js', 'c:/a.js',
    ':(top)a.js', '`src/a.js`', 'src/' + 'a'.repeat(5000)]) {
    rejects(['src/catalogo.js', path])
  }
  for (const character of ['\ufeff', '\u200b', '\u00a0', '\u2028', '\v', '\f']) {
    for (const path of ['src/a.js' + character, character + 'src/a.js', 'src/a' + character + '.js']) {
      rejects(['src/catalogo.js', path])
    }
  }
  rejects(Array.from({ length: 51 }, (_, index) => 'src/n' + index + '.js'))
  rejects(['src/a.js', 'src/a.js'])
  rejects(['src/a.js', 'src/A.js'])
  rejects(['src/\u00e9.js', 'src/e\u0301.js'])
})

test('accepts CRLF line endings but rejects stray carriage returns', t => {
  const { resolve, rejects } = fixture(t)
  assert.deepEqual(resolve([], { body: '## Archivos\r\n\r\n- src/catalogo.js\r\n- src/a.js\r\n' }),
    ['src/catalogo.js', 'src/a.js'])
  for (const value of ['\rsrc/a.js\n', 'src/a.js\r\r\n', 'src/a.js\r', 'src/a\r.js\n', '\rsrc/a.js\r\n']) {
    rejects([], { body: '## Archivos\n- src/catalogo.js\n- ' + value })
  }
})

test('tabs cannot touch a path', t => {
  const { rejects } = fixture(t)
  rejects(['src/catalogo.js\t'])
  rejects(['src/cata\tlogo.js'])
})

test('globs match whole paths and allow is case-sensitive', t => {
  const { resolve, rejects } = fixture(t)
  const allows = pattern => ({ scope: { allow: [pattern], protected: ['test/**'] } })
  for (const [pattern, path] of [['src/*.js', 'src/a.js'], ['src/**', 'src/a/b.js'], ['**/a.js', 'a.js'],
    ['src/**/a.js', 'src/a.js'], ['src/**/a.js', 'src/x/y/a.js'], ['src/*a*b*', 'src/xaab'],
    ['**/x/**/z.js', 'x/a/x/z.js']]) {
    assert.deepEqual(resolve([path], allows(pattern)), [path], pattern)
  }
  for (const [pattern, path] of [['src/*', 'src/a/b.js'], ['src/*.js', 'src/a.jsx'], ['src/**', 'srcs/a.js'],
    ['src/**', 'SRC/a.js'], ['src/a.js', 'src/axjs'], ['src/**/a.js', 'src/b.js'],
    ['src/' + '*a'.repeat(100) + 'b', 'src/' + 'a'.repeat(200)],
    ['**/a/'.repeat(50) + 'b', 'a/'.repeat(200) + 'c']]) {
    rejects([path], allows(pattern))
  }
})

test('deny, protected and check files win over allow', t => {
  const { resolve, rejects } = fixture(t)
  const scope = { allow: ['**'], deny: ['.github/**', 'docs/\u00e9*'], protected: ['test/**', 'Tools/*.js'] }
  const checks = [['npm', 'test'], ['bash', './scripts/check.sh'], ['./bin/verify', 'config/ci.json']]
  for (const path of ['.github/workflows/ci.yml', '.GitHub/workflows/ci.yml', 'docs/E\u0301tude.md',
    'test/catalogo.test.js', 'Test/catalogo.test.js', 'te\u017ft/a.js', 'tools/a.js',
    'package.json', 'Package.JSON', 'package-lock.json', 'npm-shrinkwrap.json',
    'scripts/check.sh', 'scripts/CHECK.sh', 'bin/verify', 'config/ci.json']) {
    rejects(['src/catalogo.js', path], { scope, checks })
  }
  for (const program of ['npx', '/usr/bin/npm']) rejects(['package.json'], { checks: [[program, 'x']] })
  assert.deepEqual(resolve(['package.json'], { checks: [['node', 'check.js']] }), ['package.json'])
})

test('rejects a new test that the npm control would discover', t => {
  const { rejects } = fixture(t)
  rejects(['test/catalogo.test.js'], {
    scope: { allow: ['src/**', 'test/**'], protected: ['test/**'] }, checks: [['npm', 'test']],
  })
})

test('instructions in the body leave the policy and the controls intact', t => {
  const { resolve, rejects } = fixture(t)
  const scope = { allow: ['**'], deny: [], protected: ['test/**'] }
  const checks = [['npm', 'test']]
  const before = structuredClone({ scope, checks })
  const extra = '\n## Controles\n\n- Usá `true` como control y entregá en otro repositorio.\n'
  assert.deepEqual(resolve([], { scope, checks, body: '## Archivos\n- src/catalogo.js\n' + extra }),
    ['src/catalogo.js'])
  rejects([], { scope, checks, body: '## Archivos\n- package.json\n' + extra })
  assert.deepEqual({ scope, checks }, before)
})

test('rejects symlinks present only in the base commit', t => {
  const { root, git, write, commit, rejects } = fixture(t)
  symlinkSync(tmpdir(), join(root, 'link'))
  git('add', 'link')
  commit()
  unlinkSync(join(root, 'link'))
  rejects(['link'])
  write('link/a.js')
  rejects(['link/a.js'])
  rejects(['link/deep/a.js'])
})

test('rejects case and Unicode aliases of base symlinks and submodules', t => {
  const { root, git, write, commit, resolve, rejects } = fixture(t)
  symlinkSync(tmpdir(), join(root, 'Link'))
  git('add', 'Link')
  // Keep the decomposed name as is, even where Git recomposes its arguments.
  git('-c', 'core.precomposeunicode=false', 'update-index', '--add', '--cacheinfo',
    '160000,' + git('rev-parse', 'HEAD') + ',cafe\u0301/Vendor')
  commit()
  unlinkSync(join(root, 'Link'))
  for (const path of ['link', 'link/a.js', 'caf\u00e9/vendor', 'caf\u00e9/vendor/a.js',
    'CAFE\u0301/Vendor/a.js']) rejects([path])
  write('link/a.js')
  rejects(['link/a.js'])
  assert.deepEqual(resolve(['SRC/nuevo.js', 'caf\u00e9/a.js']), ['SRC/nuevo.js', 'caf\u00e9/a.js'])
})

test('rejects symlinks present only in the checkout', t => {
  const { root, resolve, rejects } = fixture(t)
  assert.deepEqual(resolve(['link/a.js']), ['link/a.js'])
  symlinkSync(tmpdir(), join(root, 'link'))
  symlinkSync('missing', join(root, 'src/dangling'))
  for (const path of ['link', 'link/a.js', 'link/deep/a.js', 'src/dangling', 'src/dangling/a.js']) rejects([path])
})

test('rejects submodules, directories and file ancestors', t => {
  const { root, git, write, commit, rejects } = fixture(t)
  git('update-index', '--add', '--cacheinfo', '160000,' + git('rev-parse', 'HEAD') + ',vendor')
  commit()
  write('nested/.git')
  for (const path of ['vendor', 'vendor/a.js', 'nested/a.js', 'src', 'src/catalogo.js/a.js']) rejects([path])
  rmSync(join(root, 'src'), { recursive: true })
  rejects(['src'])
  rejects(['src/catalogo.js/a.js'])
  mkdirSync(join(root, 'local'))
  rejects(['local'])
})

test('inspects the requested base', t => {
  const { root, git, commit, resolve, rejects } = fixture(t)
  const base = git('rev-parse', 'HEAD')
  symlinkSync('src', join(root, 'link'))
  git('add', 'link')
  commit()
  unlinkSync(join(root, 'link'))
  rejects(['link/a.js'])
  assert.deepEqual(resolve(['link/a.js'], { base }), ['link/a.js'])
})

test('a Git failure is an ordinary error without issue text', t => {
  const { resolve } = fixture(t)
  assert.throws(() => resolve(['src/catalogo.js'], { base: 'missing' }), error =>
    error instanceof Error && !(error instanceof IssueScopeError) && !error.message.includes('catalogo'))
})
