// Build the read-only review evidence from the same base, index and working
// paths the check receipt binds. Generate text patches outside the project so
// a worktree's diff drivers and content filters do not run.
import { execFileSync, spawnSync } from 'node:child_process'
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseEntries } from './candidate.js'
import { candidateInputs } from './git.js'

const maxEvidenceBytes = 48 * 1024
const maxFileBytes = 96 * 1024
const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const fail = () => new Error('No se pudo preparar un diff completo y verificable para la revisión de solo lectura')
const env = {
  PATH: process.env.PATH, LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0',
}

function textBytes(bytes) {
  if (bytes.length > maxFileBytes || bytes.includes(0)) throw fail()
  text.decode(bytes)
  return bytes
}

function worktreeFile(cwd, path) {
  const absolute = join(cwd, path)
  if (!lstatSync(absolute, { throwIfNoEntry: false })) return null
  if (realpathSync(absolute) !== absolute) throw fail()
  const fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > maxFileBytes) throw fail()
    return { mode: stat.mode & 0o100 ? '100755' : '100644', bytes: textBytes(readFileSync(fd)) }
  } finally { closeSync(fd) }
}

function patch(cwd, before, after) {
  if (!before && !after || before?.bytes.equals(after?.bytes ?? Buffer.alloc(0)) && after) return ''
  if (before) writeFileSync(join(cwd, 'before'), before.bytes, { mode: 0o600 })
  if (after) writeFileSync(join(cwd, 'after'), after.bytes, { mode: 0o600 })
  const result = spawnSync('git', ['-c', 'core.attributesFile=/dev/null', 'diff', '--no-index', '--no-ext-diff',
    '--no-textconv', '--no-color', '--no-renames', '--', before ? 'before' : '/dev/null', after ? 'after' : '/dev/null'], {
    cwd, env: { ...env, GIT_CEILING_DIRECTORIES: cwd }, stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: maxEvidenceBytes, timeout: 5000,
  })
  if (result.error || ![0, 1].includes(result.status) || result.stdout.includes(0)) throw fail()
  const diff = text.decode(result.stdout)
  if (/^Binary files /m.test(diff)) throw fail()
  return diff
}

export function reviewDiff(workspace, checked, allowed, unchanged) {
  let temporary
  try {
    const { cwd, base } = workspace
    if (checked.candidate.base !== base || !unchanged() || checked.files.length > 100 ||
        !checked.files.every(file => allowed.includes(file))) throw fail()
    const inputs = candidateInputs(workspace)
    const original = parseEntries(inputs.tree, false)
    const index = parseEntries(inputs.index, true)
    const descriptions = []
    let bytes = 0
    temporary = mkdtempSync(join(tmpdir(), 'crew-review-diff-'))
    const blob = ([mode, oid] = []) => {
      if (mode === undefined) return null
      if (!['100644', '100755'].includes(mode) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) throw fail()
      return { mode, bytes: textBytes(execFileSync('git', ['cat-file', 'blob', oid], {
        cwd, env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: maxFileBytes, timeout: 5000,
      })) }
    }
    for (const path of checked.files) {
      const before = blob(original.get(path))
      const staged = blob(index.get(path))
      const working = worktreeFile(cwd, path)
      const modes = { base: before?.mode ?? null, index: staged?.mode ?? null, worktree: working?.mode ?? null }
      const entry = { path, modes, staged: patch(temporary, before, staged),
        ...(before || staged ? { worktree: patch(temporary, before, working) } : { untracked: true }) }
      const encoded = JSON.stringify(entry)
      bytes += Buffer.byteLength(encoded) + 1
      if (bytes > maxEvidenceBytes) throw fail()
      descriptions.push(encoded)
    }
    if (!unchanged()) throw fail()
    return '[' + descriptions.join(',') + ']'
  } catch {
    throw fail()
  } finally {
    if (temporary) rmSync(temporary, { force: true, recursive: true })
  }
}
