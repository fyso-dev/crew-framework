import {
  constants as fsConstants,
  accessSync,
  fchmodSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmdirSync,
  rmSync,
  realpathSync,
  openSync,
  closeSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { readStateFile, stateDirectory } from './state-root.mjs'

function within(root, path) {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

function readRegularFile(path, links = 1) {
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== links) throw new Error('Unsafe regular file')
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

function writeProposal(path, content) {
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600)
  try {
    fchmodSync(fd, 0o600)
    writeFileSync(fd, content)
  } finally {
    closeSync(fd)
  }
}

function matchesInstalledProposal(destination, content, stagePrefix) {
  const installed = lstatSync(destination)
  if (!installed.isFile() || (installed.mode & 0o077) || ![1, 2].includes(installed.nlink) ||
      !readRegularFile(destination, installed.nlink).equals(content)) return false
  if (installed.nlink === 1) return true

  // A crash after linkSync can leave a second name inside this candidate's private staging directory.
  const directory = dirname(destination)
  for (const name of readdirSync(directory)) {
    if (!name.startsWith(stagePrefix)) continue
    const stage = join(directory, name)
    const stagedDirectory = lstatSync(stage, { throwIfNoEntry: false })
    if (!stagedDirectory?.isDirectory() || (stagedDirectory.mode & 0o077)) continue
    const draft = join(stage, 'proposal.md')
    const staged = lstatSync(draft, { throwIfNoEntry: false })
    if (!staged?.isFile() || staged.nlink !== 2 || staged.dev !== installed.dev || staged.ino !== installed.ino) continue
    try { unlinkSync(draft) } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    try { rmdirSync(stage) } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error
    }
    return readRegularFile(destination).equals(content)
  }
  return false
}

function privateDirectories(root) {
  const realIfPresent = path => { try { return realpathSync.native(path) } catch { return path } }
  return [...new Set([resolve(root, '.crew'), resolve('.crew')])].flatMap(path => [path, realIfPresent(path)])
}

export function evolutionSummaryPath(summaryFile, root) {
  // Resolve the parent so the operator can authorize a file that does not exist yet.
  const name = basename(summaryFile)
  if (!name.trim() || name === '.' || name === '..' || summaryFile.endsWith(sep) ||
      /[\u0000-\u001f\u007f-\u009f]/u.test(summaryFile)) {
    throw new Error('Invalid summary path')
  }
  const given = resolve(summaryFile)
  const workspace = realpathSync.native('.')
  const parent = realpathSync.native(dirname(summaryFile))
  const destination = join(parent, name)
  const isPrivate = path => relative(workspace, path).toLowerCase().split(sep).includes('.crew') ||
    privateDirectories(root).some(directory => within(directory, path))
  if (!within(workspace, given) || !within(workspace, destination) || isPrivate(given) || isPrivate(destination)) {
    throw new Error('Summary must be inside the workspace and outside private Crew state')
  }
  let stat
  try { stat = lstatSync(destination) } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Summary must be a regular file with one link')
  accessSync(stat ? destination : parent, fsConstants.W_OK | (stat ? fsConstants.R_OK : fsConstants.X_OK))
  return destination
}

function validateSummary(summary) {
  const value = summary.trim()
  if (!value) throw new Error('Contribution summary cannot be empty')
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) throw new Error('Contribution summary contains control characters')
  if (/(?:\b[A-Z]:\\|\\\\[^\\]+\\|\/(?:Users|home|private|tmp)\/|\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b)/u.test(value)) {
    throw new Error('Contribution summary must not contain local paths or email addresses')
  }
  return value
}

export function contribute(id, summaryFile, root = '.', { replay = false } = {}) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/u.test(id)) throw new Error('Invalid lesson id')
  if (typeof summaryFile !== 'string' || !summaryFile.trim()) throw new Error('Provide a sanitized summary file')
  const state = stateDirectory(join(root, '.crew'))
  const historyDirectory = stateDirectory(join(state, 'history'))
  const historyPath = join(historyDirectory, 'tasks.jsonl')
  const records = readStateFile(historyPath).split(/\r?\n/u).filter(Boolean).map((line, index) => {
    try { return JSON.parse(line) } catch { throw new Error(`Invalid task history at line ${index + 1}`) }
  })
  const matches = records.filter(item => item?.id === id)
  if (matches.length !== 1) throw new Error('Lesson id must identify exactly one record')
  const record = matches[0]
  const verified = record.status === 'checkpoint' && record.evolution?.status === 'verified'
  if ((!verified && record.status !== 'resolved') || record.lesson?.scope !== 'candidate' || typeof record.lesson?.text !== 'string') {
    throw new Error('Lesson is not a resolved candidate lesson')
  }

  const givenSummaryPath = resolve(summaryFile)
  const summaryStat = lstatSync(givenSummaryPath)
  if (!summaryStat.isFile() || summaryStat.isSymbolicLink()) throw new Error('Summary path must be a regular file')
  const summaryPath = realpathSync.native(givenSummaryPath)
  if (summaryStat.nlink !== 1 || privateDirectories(root).some(path => within(path, summaryPath))) {
    throw new Error('Summary cannot come from private Crew state or a hard-linked file')
  }
  if (replay && !within(realpathSync.native('.'), summaryPath)) throw new Error('Summary left the workspace')
  const summary = validateSummary(readRegularFile(givenSummaryPath).toString('utf8'))
  const template = readFileSync(new URL('../templates/contribution.md', import.meta.url), 'utf8')
  if (template.split('{{SUMMARY}}').length !== 2) throw new Error('Contribution template must contain one summary token')
  const content = template.replace('{{SUMMARY}}', () => summary)
  const directory = join(state, 'proposals')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const directoryStat = lstatSync(directory)
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new Error(`Unsafe proposal directory: ${directory}`)
  const destination = join(directory, `${id}.md`)
  const existingProposal = () => new Error(`Contribution proposal already exists: ${destination}`)
  if (!replay) {
    try { writeProposal(destination, content) } catch (error) {
      if (error.code === 'EEXIST') throw existingProposal()
      throw error
    }
    return destination
  }
  const stagePrefix = `.draft-${id}-`
  const staging = mkdtempSync(join(directory, stagePrefix))
  try {
    const draft = join(staging, 'proposal.md')
    writeProposal(draft, content)
    try {
      // Install the fully written draft atomically without replacing an existing entry.
      linkSync(draft, destination)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      if (!matchesInstalledProposal(destination, Buffer.from(content), stagePrefix)) {
        throw existingProposal()
      }
    }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
  return destination
}
