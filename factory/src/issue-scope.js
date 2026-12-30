import { execFileSync } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { basename, join } from 'node:path'
import { sectionBullets } from './issue-sections.js'

const filesHeading = /^ {0,3}## +Archivos(?: +#+)? *$/i
const maxPatterns = 100
const maxFiles = 50
const npmFiles = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json']

export class IssueScopeError extends Error {
  constructor() {
    super('Alcance de archivos fuera de política')
    this.name = 'IssueScopeError'
  }
}

function validSegments(value) {
  return value.split('/').every(segment => !['', '.', '..', '.git'].includes(segment.toLowerCase()))
}

function validPattern(value) {
  return typeof value === 'string' && !/[\p{Cc}\p{Cs}\\:?[\]{}()|!]/u.test(value) &&
    validSegments(value) &&
    value.split('/').every(segment => segment === '**' || !segment.includes('**'))
}

function validPath(value) {
  return !/[\s\p{Cc}\p{Cf}\p{Cs}\\:`*?[\]{}()|!]/u.test(value) && validSegments(value)
}

export function validateScope(scope) {
  const invalid = () => new Error('Inbox: invalid scope policy')
  if (scope === null || typeof scope !== 'object' || Array.isArray(scope)) throw invalid()
  const { allow, deny = [], protected: protectedPatterns, ...unknown } = scope
  if (Object.keys(unknown).length) throw invalid()
  for (const patterns of [allow, deny, protectedPatterns]) {
    // Spreading turns holes into undefined, which every() would otherwise skip.
    if (!Array.isArray(patterns) || patterns.length > maxPatterns ||
        ![...patterns].every(validPattern)) throw invalid()
  }
  if (!allow.length || !protectedPatterns.length) throw invalid()
  return { allow: [...allow], deny: [...deny], protected: [...protectedPatterns] }
}

// Only the latest star is retried, so the cost is at most pattern length times value length.
function matchWildcard(pattern, value, star, same) {
  let p = 0
  let v = 0
  let lastStar = -1
  let mark = 0
  while (v < value.length) {
    if (p < pattern.length && pattern[p] === star) {
      lastStar = p++
      mark = v
    } else if (p < pattern.length && same(pattern[p], value[v])) {
      p++
      v++
    } else if (lastStar >= 0) {
      p = lastStar + 1
      v = ++mark
    } else {
      return false
    }
  }
  while (p < pattern.length && pattern[p] === star) p++
  return p === pattern.length
}

function matchGlob(pattern, path) {
  return matchWildcard(pattern.split('/'), path.split('/'), '**', (patternSegment, segment) =>
    matchWildcard(patternSegment, segment, '*', (left, right) => left === right))
}

// Upper-casing last also unifies variants such as the long s and the final sigma.
function fold(value) {
  return value.normalize('NFC').toLowerCase().toUpperCase().normalize('NFC')
}

function checkFiles(checks) {
  const files = checks.flat().map(argument => argument.replace(/^(?:\.\/+)+/, ''))
  const usesNpm = checks.some(([program]) => ['npm', 'npx'].includes(basename(program).toLowerCase()))
  return new Set([...files, ...(usesNpm ? npmFiles : [])].map(fold))
}

function treeEntries(root, tree) {
  let output
  try {
    output = execFileSync('git', ['--no-replace-objects', 'ls-tree', '-z', '--full-tree', tree], {
      cwd: root, encoding: 'utf8', maxBuffer: Infinity, stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    throw new Error('Inbox: unable to inspect the base commit')
  }
  return output.split('\0').filter(Boolean).map(entry => {
    const tab = entry.indexOf('\t')
    const [mode, , id] = entry.slice(0, tab).split(' ')
    const kind = { '040000': 'directory', '100644': 'file', '100755': 'file' }[mode] ?? 'other'
    return { kind, id, name: fold(entry.slice(tab + 1)) }
  })
}

// Follow every case or Unicode alias, since the checkout may treat them as one path.
// Trees are read by object ID because Git on macOS recomposes Unicode in path arguments.
function inspectBase(root, base, path) {
  const segments = path.split('/').map(fold)
  let trees = [base]
  for (const [index, segment] of segments.entries()) {
    const matches = trees.flatMap(tree => treeEntries(root, tree)).filter(({ name }) => name === segment)
    const expected = index < segments.length - 1 ? 'directory' : 'file'
    if (matches.some(({ kind }) => kind !== expected)) throw new IssueScopeError()
    if (!matches.length) return
    trees = matches.map(({ id }) => id)
  }
}

function checkoutKind(root, path) {
  const stat = target => {
    try {
      return lstatSync(target)
    } catch (error) {
      if (error.code === 'ENOENT') return undefined
      if (error.code === 'ENAMETOOLONG') throw new IssueScopeError()
      throw new Error('Inbox: unable to inspect the checkout')
    }
  }
  const target = join(root, path)
  const entry = stat(target)
  if (!entry) return undefined
  if (entry.isFile()) return 'file'
  // A nested .git marks a submodule or another repository.
  return entry.isDirectory() && !stat(join(target, '.git')) ? 'directory' : 'other'
}

// Walk from the root so that nothing below a symlink is ever inspected.
function inspectCheckout(root, path) {
  const segments = path.split('/')
  for (let length = 1; length <= segments.length; length++) {
    const kind = checkoutKind(root, segments.slice(0, length).join('/'))
    if (kind === undefined) return
    if (kind !== (length < segments.length ? 'directory' : 'file')) throw new IssueScopeError()
  }
}

export function resolveIssueFiles({ root, base = 'HEAD', scope, checks, body }) {
  validateScope(scope)
  if (typeof body !== 'string') throw new IssueScopeError()
  // The parser trims every \s character, including U+FEFF. After normalizing CRLF, swap
  // the unusual ones, stray carriage returns included, for a format character that it
  // keeps, so that validPath rejects them. Tabs count only after the list marker.
  const visible = body.replaceAll('\r\n', '\n').replace(/[^\S \t\n]/g, '\u200b')
    .replace(/^([ \t]*(?:[-+*]|[0-9]{1,9}[.)]) +(?:\[[ xX]\] +)?)(.*)$/gm,
      (line, marker, text) => marker + text.replaceAll('\t', '\u200b'))
  const { bullets: files, malformed } = sectionBullets(visible, filesHeading)
  if (malformed) throw new IssueScopeError()
  return resolveFiles({ root, base, scope, checks, files })
}

export function resolveFiles({ root, base, scope, checks, files }) {
  const policy = validateScope(scope)
  if (!files.length || files.length > maxFiles || !files.every(validPath) ||
      new Set(files.map(fold)).size !== files.length) throw new IssueScopeError()

  const excluded = [...policy.deny, ...policy.protected].map(fold)
  const controls = checkFiles(checks)
  for (const file of files) {
    const folded = fold(file)
    if (!policy.allow.some(pattern => matchGlob(pattern, file)) || controls.has(folded) ||
        excluded.some(pattern => matchGlob(pattern, folded))) throw new IssueScopeError()
  }
  for (const file of files) {
    inspectBase(root, base, file)
    inspectCheckout(root, file)
  }
  return files
}
