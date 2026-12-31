import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import test from 'node:test'

function fixture(t, inherited = process.env) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crew-changed-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const dir of ['tests', 'factory/test', 'docs', 'bin']) mkdirSync(join(root, dir), { recursive: true })
  const write = (path, data, options) => writeFileSync(join(root, path), data, options)
  for (const file of ['changed.mjs', 'test-plan.mjs']) {
    copyFileSync(new URL(file, import.meta.url), join(root, 'tests', file))
  }
  write('package.json', '{"type":"module"}')
  for (const name of ['map', 'changelog', 'test-plan', 'changed']) write('tests/' + name + '.test.mjs', '')
  write('factory/test/audit-workflow.test.js', '')
  write('factory/test/unrelated.test.js', 'throw new Error("unrelated test ran")')
  write('bin/npm', `#!/usr/bin/env node
console.log('npm', ...process.argv.slice(2))
if (process.argv.includes('test:framework')) process.exitCode = 7
`, { mode: 0o755 })
  write('.gitignore', 'ignored\n')
  write('README.md', 'initial')
  // A hook may export absolute Git paths that override cwd. Keep setup and
  // the selector in this checkout, with no inherited hooks or commit signing.
  const env = Object.fromEntries(Object.entries(inherited).filter(([name]) => !/^GIT_/i.test(name)))
  delete env.NODE_TEST_CONTEXT
  env.PATH = [join(root, 'bin'), dirname(process.execPath), inherited.PATH].join(delimiter)
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = devNull
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  git('init', '--template=')
  git('config', 'user.name', 'CLI fixture')
  git('config', 'user.email', 'cli-fixture@example.com')
  git('add', '.')
  git('commit', '-m', 'initial')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  const run = (...args) => spawnSync(process.execPath, [join(root, 'tests/changed.mjs'), ...args], {
    cwd: join(root, 'factory'),
    encoding: 'utf8',
    env,
  })
  const list = (...args) => {
    const result = run('--list', ...args)
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  return { root, git, write, run, list }
}

test('list combines committed, staged, unstaged and nonignored untracked paths from the merge base', t => {
  const caller = mkdtempSync(join(tmpdir(), 'crew-caller-'))
  t.after(() => rmSync(caller, { recursive: true, force: true }))
  const { git, write, list } = fixture(t, {
    ...process.env, GIT_DIR: join(caller, '.git'), GIT_WORK_TREE: caller, GIT_INDEX_FILE: join(caller, 'index'),
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgSign', GIT_CONFIG_VALUE_0: 'true',
  })
  write('base-only', '')
  git('add', 'base-only')
  git('commit', '-m', 'base advanced')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  git('switch', '--detach', 'HEAD^')
  // A later branch change can be reverted in the index without disappearing from the plan.
  write('README.md', 'committed')
  write('docs/committed-only.md', 'branch')
  write('docs/unstaged.md', 'original')
  git('add', 'README.md', 'docs')
  git('commit', '-m', 'branch change')
  write('README.md', 'initial')
  git('add', 'README.md')
  write('docs/unstaged.md', 'working copy')
  write('docs/staged-only.md', 'index')
  git('add', 'docs/staged-only.md')
  write('factory/test/with\nspaces.test.js', 'throw new Error("list ran tests")')
  write('ignored', '')
  const plan = list('--suite', 'factory')
  assert.equal(plan.base, 'origin/main')
  assert.deepEqual(plan.changes, [
    'README.md', 'docs/committed-only.md', 'docs/staged-only.md', 'docs/unstaged.md', 'factory/test/with\nspaces.test.js',
  ])
  assert.equal(plan.factory.full, false)
  assert.deepEqual(plan.factory.files, ['factory/test/audit-workflow.test.js', 'factory/test/with\nspaces.test.js'])
  assert.equal(plan.framework, undefined)
  assert.deepEqual(readdirSync(caller), [])
})

test('missing or empty changes, renamed paths and unsafe types fall back to full tests', t => {
  const { root, git, list, run } = fixture(t)
  assert.match(list().framework.reasons[0], /no changes/)
  assert.match(list('--base', 'missing').framework.reasons[0], /could not resolve base/)
  const unrelated = git('commit-tree', 'HEAD^{tree}', '-m', 'unrelated root').trim()
  assert.match(list('--base', unrelated).framework.reasons[0], /could not find a merge base/)
  symlinkSync('README.md', join(root, 'link'))
  assert.match(list().factory.reasons[0], /unsafe file type/)
  rmSync(join(root, 'link'))
  renameSync(join(root, 'README.md'), join(root, 'docs/renamed.md'))
  git('add', '-A')
  const plan = list()
  assert.deepEqual(plan.changes, ['README.md', 'docs/renamed.md'])
  assert.equal(plan.framework.full, true)
  assert.equal(plan.factory.full, true)
  assert.match(plan.framework.reasons[0], /deleted path.*README/)
  const result = run()
  assert.equal(result.status, 7, result.stderr)
  assert.match(result.stdout, /npm run test:framework/)
  assert.match(result.stdout, /npm run test:factory/)
})

test('a glob-ambiguous test path lists and runs the full suite', t => {
  const { list, run, write } = fixture(t)
  write('factory/test/[name].test.js', '')
  const plan = list('--suite', 'factory')
  assert.equal(plan.factory.full, true)
  assert.match(plan.factory.reasons.at(-1), /glob syntax/)
  assert.ok(plan.factory.files.includes('factory/test/unrelated.test.js'))
  const result = run('--suite', 'factory')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /npm run test:factory/)
})

test('targeted factory tests run from factory and propagate failures', t => {
  const { root, run, write } = fixture(t)
  const path = 'factory/test/with\nspaces.test.js'
  write(path, `
    import assert from 'node:assert/strict'
    assert.equal(process.cwd(), ${JSON.stringify(join(root, 'factory'))})
    console.log('targeted factory test ran')
    throw new Error('expected test failure')
  `)
  const result = run('--suite', 'factory')
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stdout, /targeted factory test ran/)
  assert.match(result.stdout, /expected test failure/)
  assert.doesNotMatch(result.stdout, /npm run test:|unrelated test ran/)
})

test('malformed CLI options fail before running tests', t => {
  const { run } = fixture(t)
  for (const args of [['--base'], ['--base', '--list'], ['--suite', 'other'], ['--other']]) {
    const result = run(...args)
    assert.equal(result.status, 2)
    assert.match(result.stderr, /Usage:/)
    assert.equal(result.stdout, '')
  }
})
