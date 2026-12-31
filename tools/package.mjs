#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// The package comes from a commit and carries it, so an installed copy can say what it is without git.
const root = fileURLToPath(new URL('..', import.meta.url))
const [output = 'dist', ...extra] = process.argv.slice(2)
if (extra.length || output.startsWith('-')) {
  console.error('Uso: npm run package -- [directorio]')
  process.exit(1)
}
const git = (...args) => execFileSync('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024 })
if (git('status', '--porcelain').length) {
  console.error('El checkout tiene cambios sin confirmar.')
  process.exit(1)
}
const commit = git('rev-parse', 'HEAD').toString().trim()
const work = mkdtempSync(join(tmpdir(), 'crew-package-'))
try {
  execFileSync('tar', ['-xf', '-', '-C', work], { input: git('archive', '--format=tar', commit) })
  const manifestFile = join(work, 'package.json')
  const meta = JSON.parse(readFileSync(manifestFile, 'utf8'))
  writeFileSync(manifestFile, JSON.stringify({ ...meta, gitHead: commit }, null, 2) + '\n')
  const [{ filename, version }] = JSON.parse(execFileSync('npm',
    ['pack', '--json', '--ignore-scripts', '--offline'], { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }))
  const bytes = readFileSync(join(work, filename))
  const file = filename.replace(/\.tgz$/, '-' + commit.slice(0, 12) + '.tgz')
  const manifest = { version, commit, sha256: createHash('sha256').update(bytes).digest('hex'), file }
  const target = resolve(output)
  mkdirSync(target, { recursive: true })
  // The manifest is replaced last, so it always names a complete package.
  for (const [name, content] of [[file, bytes], ['crew.json', JSON.stringify(manifest, null, 2) + '\n']]) {
    writeFileSync(join(target, name + '.tmp'), content)
    renameSync(join(target, name + '.tmp'), join(target, name))
  }
  console.log(JSON.stringify(manifest))
} finally {
  rmSync(work, { recursive: true, force: true })
}
