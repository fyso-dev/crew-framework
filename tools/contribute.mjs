import {
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  realpathSync,
  openSync,
  closeSync,
  fchmodSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

function within(root, path) {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

function readRegularFile(path) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Expected a regular file: ${path}`)
  return readFileSync(path, 'utf8')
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

export function contribute(id, summaryFile) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/u.test(id)) throw new Error('Invalid lesson id')
  if (typeof summaryFile !== 'string' || !summaryFile.trim()) throw new Error('Provide a sanitized summary file')
  const historyPath = join('.crew', 'history', 'tasks.jsonl')
  const records = readRegularFile(historyPath).split(/\r?\n/u).filter(Boolean).map((line, index) => {
    try { return JSON.parse(line) } catch { throw new Error(`Invalid task history at line ${index + 1}`) }
  })
  const matches = records.filter(item => item?.id === id)
  if (matches.length !== 1) throw new Error('Lesson id must identify exactly one record')
  const record = matches[0]
  if (record.status !== 'resolved' || record.lesson?.scope !== 'candidate' || typeof record.lesson?.text !== 'string') {
    throw new Error('Lesson is not a resolved candidate lesson')
  }

  const givenSummaryPath = resolve(summaryFile)
  const summaryStat = lstatSync(givenSummaryPath)
  if (!summaryStat.isFile() || summaryStat.isSymbolicLink()) throw new Error('Summary path must be a regular file')
  const summaryPath = realpathSync(givenSummaryPath)
  const realIfPresent = path => { try { return realpathSync(path) } catch { return path } }
  const privateFilePaths = [historyPath, '.crew/tasks.jsonl', '.crew/live.log'].map(path => realIfPresent(resolve(path)))
  const privateDirs = ['.crew/history', '.crew/sessions', '.crew/debug'].map(path => realIfPresent(resolve(path)))
  const samePrivateFile = privateFilePaths.some(path => {
    try {
      const stat = lstatSync(path)
      return stat.isFile() && stat.dev === summaryStat.dev && stat.ino === summaryStat.ino
    } catch { return false }
  })
  if (privateFilePaths.includes(summaryPath) || samePrivateFile || privateDirs.some(path => within(path, summaryPath))) {
    throw new Error('Summary cannot come from private Crew history or logs')
  }
  const summary = validateSummary(readRegularFile(summaryPath))
  const template = readFileSync(new URL('../templates/contribution.md', import.meta.url), 'utf8')
  if (template.split('{{SUMMARY}}').length !== 2) throw new Error('Contribution template must contain one summary token')
  const content = template.replace('{{SUMMARY}}', () => summary)
  const directory = join('.crew', 'proposals')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const directoryStat = lstatSync(directory)
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new Error(`Unsafe proposal directory: ${directory}`)
  const destination = join(directory, `${id}.md`)
  let fd
  try {
    fd = openSync(destination, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600)
    fchmodSync(fd, 0o600)
    writeFileSync(fd, content)
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`Contribution proposal already exists: ${destination}`)
    throw error
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  return destination
}
