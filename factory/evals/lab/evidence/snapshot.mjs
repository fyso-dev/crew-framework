import { spawnSync } from 'node:child_process'
import { constants, closeSync, fstatSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { UsageError } from '../../lib/harness.mjs'
import { sourceNames, visibleCommand } from './source.mjs'

export const trustedSeed = fileURLToPath(new URL('../inventory/project/seed/', import.meta.url))

export function readSnapshotText(file, { executable = false } = {}) {
  let fd
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024 || (!executable && (stat.mode & 0o111))) throw Error()
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(fd))
  } catch {
    throw new UsageError('La copia debe contener archivos de texto regulares y no ejecutables')
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export const readSnapshot = (dir, names) =>
  Object.fromEntries(names.map(name => [name, readSnapshotText(join(dir, name))]))

export function verifyVisible(files) {
  const cwd = mkdtempSync(join(tmpdir(), 'crew-source-visible-'))
  try {
    for (const name of sourceNames) writeFileSync(join(cwd, name), files[name], { flag: 'wx', mode: 0o600 })
    const result = spawnSync(process.execPath, [join(trustedSeed, 'verify.mjs')], {
      cwd, env: { PATH: '/usr/bin:/bin', TMPDIR: cwd, LANG: 'C' }, stdio: 'ignore', timeout: 10_000,
    })
    if (result.error || ![0, 1].includes(result.status)) throw new UsageError('No se pudo ejecutar el verificador fijo')
    return { id: 'factory-visible', tools: ['Node.js'], command: [...visibleCommand],
      status: result.status === 0 ? 'passed' : 'failed' }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}
