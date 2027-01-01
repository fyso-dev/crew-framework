// Release notes live as one file per change in changes/, so pull requests do not conflict on CHANGELOG.md.
// check validates them, show prints the Unreleased section they make, release moves them into CHANGELOG.md.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const usage = 'Usage: node tools/changelog.mjs check | show | release [X.Y.Z]'
const slug = /^[a-z0-9][a-z0-9._-]*\.md$/
const semver = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/

function statOrNull(path) {
  try { return lstatSync(path) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

// Links are written relative to the repository root, where CHANGELOG.md lives.
function linkProblems(root, text) {
  const problems = []
  for (const [, target] of text.replace(/`[^`\n]*`/g, '').matchAll(/\]\(\s*<?([^)\s>]*)/g)) {
    if (/^([a-z][a-z0-9+.-]*:|#)/i.test(target)) continue
    let path = target.split(/[?#]/)[0]
    try { path = decodeURIComponent(path) } catch { /* A malformed escape: check the path as written. */ }
    const inside = relative(root, resolve(root, path))
    if (!path || path.startsWith('/') || inside === '..' || inside.startsWith('..' + sep))
      problems.push(`link "${target}" must be a path inside the repository, relative to its root`)
    else if (!existsSync(resolve(root, path))) problems.push(`broken link "${target}"`)
  }
  return problems
}

export function readFragments(root) {
  const directory = join(root, 'changes')
  const fragments = [], problems = []
  const stat = statOrNull(directory)
  if (!stat) return { fragments, problems }
  if (!stat.isDirectory()) return { fragments, problems: ['changes: must be a directory'] }
  for (const name of readdirSync(directory).sort()) {
    // Dot files such as .DS_Store are not entries; a hidden .md file is reported, not skipped.
    if (name === 'README.md' || (name.startsWith('.') && !name.endsWith('.md'))) continue
    const path = join(directory, name)
    const report = problem => problems.push(`changes/${name}: ${problem}`)
    if (!slug.test(name) || !lstatSync(path).isFile()) {
      report('expected a regular file named <slug>.md in lower case')
      continue
    }
    const text = readFileSync(path, 'utf8').replace(/\r\n/g, '\n').trim()
    if (!text.startsWith('- ') || text.split('\n').some(line => line && !/^(- |\s)/.test(line)))
      report('write one or more "- " bullets, with continuation lines indented and no headings')
    linkProblems(root, text).forEach(report)
    fragments.push({ path, text })
  }
  return { fragments, problems }
}

function validFragments(root) {
  const { fragments, problems } = readFragments(root)
  if (problems.length) throw new Error(problems.join('\n'))
  return fragments
}

// Puts the entries at the top of the Unreleased section, or of the version being released.
export function assemble(changelog, entries, version) {
  const lines = changelog.split('\n')
  const find = title => lines.findIndex(line => line.trimEnd() === `## ${title}`)
  let at = find('Unreleased')
  if (version) {
    const released = find(version)
    if (released >= 0 && at >= 0) throw new Error(`CHANGELOG.md has both Unreleased and ${version}`)
    if (released >= 0) at = released
    else if (at >= 0) lines[at] = `## ${version}`
  }
  // A release with nothing pending must not leave an empty version section.
  if (!entries.length) return lines.join('\n')
  if (at < 0) {
    const first = lines.findIndex(line => line.startsWith('## '))
    at = first < 0 ? lines.length : first
    lines.splice(at, 0, `## ${version || 'Unreleased'}`, '')
  }
  let next = at + 1
  while (next < lines.length && !lines[next].trim()) next++
  const rest = lines.slice(next)
  const gap = rest[0]?.startsWith('## ') ? [''] : []
  return [...lines.slice(0, at + 1), '', ...entries.join('\n').split('\n'), ...gap, ...rest].join('\n')
    .replace(/\n*$/, '\n')
}

function readChangelog(root) {
  const path = join(root, 'CHANGELOG.md')
  if (!statOrNull(path)?.isFile()) throw new Error('CHANGELOG.md must be a regular file')
  return { path, text: readFileSync(path, 'utf8') }
}

export function unreleased(root) {
  const text = assemble(readChangelog(root).text, validFragments(root).map(fragment => fragment.text))
  const section = text.match(/^## Unreleased[^\S\n]*$[\s\S]*?(?=^## |(?![\s\S]))/m)?.[0]
  return (section ?? '## Unreleased').trimEnd() + '\n'
}

export function release(root, version) {
  if (version !== undefined && !semver.test(version)) throw new Error(`Invalid version "${version}"\n${usage}`)
  const fragments = validFragments(root)
  const { path, text } = readChangelog(root)
  const updated = assemble(text, fragments.map(fragment => fragment.text), version)
  if (updated !== text) {
    const temporary = `${path}.${process.pid}.tmp`
    writeFileSync(temporary, updated, { flag: 'wx' })
    renameSync(temporary, path)
  }
  for (const fragment of fragments) unlinkSync(fragment.path)
  return fragments.length
}

function main([command, version, ...extra], root) {
  if (extra.length || (version !== undefined && command !== 'release')) throw new Error(usage)
  if (command === 'check') console.log(`${validFragments(root).length} changelog fragments are valid`)
  else if (command === 'show') process.stdout.write(unreleased(root))
  else if (command === 'release') console.log(`Moved ${release(root, version)} changelog fragments into CHANGELOG.md`)
  else throw new Error(usage)
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    main(process.argv.slice(2), fileURLToPath(new URL('..', import.meta.url)))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
