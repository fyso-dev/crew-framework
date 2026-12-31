import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const source = fileURLToPath(new URL('..', import.meta.url))

test('the package names its commit and digest and runs without an installation', t => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'crew-package-test-')))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const repo = join(temp, 'repo')
  const root = join(repo, 'factory')
  for (const path of ['bin', 'src', 'scripts', 'package.json', 'README.md', '.gitignore']) {
    cpSync(join(source, path), join(root, path), { recursive: true })
  }
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
  writeFileSync(join(repo, 'unrelated.js'), 'Framework-only file')
  git('init', '-q')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Baseline')
  const pack = output => spawnSync(process.execPath, [join(root, 'scripts/package.mjs'), join(temp, output)], { encoding: 'utf8' })
  const first = pack('one')
  assert.equal(first.status, 0, first.stderr)
  const manifest = JSON.parse(readFileSync(join(temp, 'one/crew.json'), 'utf8'))
  const bytes = readFileSync(join(temp, 'one', manifest.file))
  assert.equal(manifest.commit, git('rev-parse', 'HEAD'))
  // Another commit of the same version never replaces these bytes.
  assert.ok(manifest.file.includes(manifest.commit.slice(0, 12)))
  assert.equal(manifest.sha256, createHash('sha256').update(bytes).digest('hex'))
  assert.equal(pack('two').status, 0)
  assert.equal(JSON.parse(readFileSync(join(temp, 'two/crew.json'), 'utf8')).sha256, manifest.sha256)

  execFileSync('tar', ['-xzf', join(temp, 'one', manifest.file), '-C', temp])
  assert.ok(!existsSync(join(temp, 'package/unrelated.js')))
  const crew = (args, input) => spawnSync(process.execPath, [join(temp, 'package/bin/crew.js'), ...args], { cwd: root, input, encoding: 'utf8' })
  assert.equal(crew(['--version']).stdout.trim(), manifest.version)
  writeFileSync(join(temp, 'project.json'), JSON.stringify({ task: { scope: { allow: ['src/**'], protected: ['test/**'] }, checks: [['true']] } }))
  const served = crew(['mcp', join(temp, 'project.json')], '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n')
  assert.equal(JSON.parse(served.stdout).result.tools.length, 2, served.stderr)

  writeFileSync(join(root, 'src/extra.js'), '')
  const dirty = pack('three')
  assert.equal(dirty.status, 1)
  assert.match(dirty.stderr, /sin confirmar/)
})
