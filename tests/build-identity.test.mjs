import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { formatBuild, identity } from '../tools/build-identity.mjs'

// A hook that runs the suite must not redirect the fixtures to its own repository.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')))

function repository(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crew-build-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { cwd: root, env, encoding: 'utf8' }).trim()
  const write = (name, content) => writeFileSync(join(root, name), content)
  const commit = () => { git('add', '-A'); git('commit', '-qm', 'fixture'); return git('rev-parse', 'HEAD') }
  git('init', '-q')
  write('package.json', JSON.stringify({ name: 'fixture', version: '1.2.3' }))
  return { root, git, write, commit }
}

test('the build comes from the snapshot, then gitHead, then the checkout', async t => {
  const { root, write, commit } = repository(t)
  const head = commit()
  assert.equal(formatBuild(await identity(root)), '1.2.3+' + head)
  const packaged = 'b'.repeat(40), snapshot = 'c'.repeat(40)
  write('package.json', JSON.stringify({ version: '1.2.3', gitHead: packaged }))
  assert.equal(formatBuild(await identity(root)), '1.2.3+' + packaged)
  write('.crew-snapshot.json', JSON.stringify({ sha: snapshot }))
  assert.equal(formatBuild(await identity(root)), '1.2.3+' + snapshot)
})

test('a modified checkout says so and an unknown commit is never guessed', async t => {
  const { root, write, commit } = repository(t)
  const head = commit()
  write('untracked', 'x')
  assert.equal(formatBuild(await identity(root)), '1.2.3+' + head)
  write('package.json', JSON.stringify({ version: '1.2.3', edited: true }))
  assert.equal(formatBuild(await identity(root)), '1.2.3+' + head + '-dirty')

  // An installed copy inside another repository must not take that repository's commit.
  const installed = join(root, 'node_modules', 'crew')
  mkdirSync(installed, { recursive: true })
  writeFileSync(join(installed, 'package.json'), JSON.stringify({ version: '1.2.3' }))
  assert.equal(formatBuild(await identity(installed)), '1.2.3')
})

test('a package carries its commit and a modified checkout is refused', async t => {
  const { root, write, commit } = repository(t)
  mkdirSync(join(root, 'tools'))
  copyFileSync(fileURLToPath(new URL('../tools/package.mjs', import.meta.url)), join(root, 'tools', 'package.mjs'))
  write('.gitignore', 'dist/\n')
  const head = commit()
  const run = () => spawnSync(process.execPath, [join(root, 'tools', 'package.mjs')], { cwd: root, env, encoding: 'utf8' })
  const result = run()
  assert.equal(result.status, 0, result.stderr)
  const manifest = JSON.parse(readFileSync(join(root, 'dist', 'crew.json'), 'utf8'))
  assert.equal(manifest.commit, head)
  assert.ok(manifest.file.endsWith('-' + head.slice(0, 12) + '.tgz'))
  const installed = join(root, 'dist', 'installed')
  mkdirSync(installed)
  execFileSync('tar', ['-xzf', join(root, 'dist', manifest.file), '-C', installed])
  assert.equal(formatBuild(await identity(join(installed, 'package'))), '1.2.3+' + head)

  write('package.json', JSON.stringify({ name: 'fixture', version: '1.2.4' }))
  const refused = run()
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /cambios sin confirmar/)
})
