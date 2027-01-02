// Owner authorization rows in .crew/board-state.md: an opt-in gate before a flow stage, and the owner's command for the rows.
// Only the owner writes: at a terminal, or through an approved `command` human action. Closed rows move to an archive.
import { realpathSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { isDeepStrictEqual as same } from 'node:util'
import { fileURLToPath } from 'node:url'
import { boardPaths, readBoardFile, replaceBoardFile, withBoardLock } from './board-storage.mjs'
import { assertHumanTerminal } from './human-action-guard.mjs'
import { listHumanActions, proposeHumanAction } from './human-actions.mjs'
import { readEntries } from './human-action-store.mjs'

export const authorizationMissing = 'Owner authorization missing: '
const columns = ['#','Item','Category','Approved action','Evidence','Owner','State']
const archiveColumns = [...columns,'Closed','Closed by','Reason']
const line = cells => '| ' + cells.join(' | ') + ' |'
const tableHead = names => [line(names), '|' + '---|'.repeat(names.length)]
const section = '## Authorizations'
const taskPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/
const repositoryPattern = /^(?=.{1,160}$)[A-Za-z0-9_.][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_.][A-Za-z0-9_.-]*)?$/
const actionPattern = /^[a-z][a-z0-9_-]{0,63}$/
const usage = 'Usage: crew authorizations list [--all] [--json] | check --task T [--repo owner/name]... --action A... [--json] | ' +
  'add --task T [--repo owner/name]... --action A... [--category C] [--note TEXT] | close <row>... --reason TEXT'
const invalid = message => Object.assign(Error(message), {code:'invalid-authorization'})

const cellsOf = text => {
  const trimmed = text.trim()
  return trimmed.startsWith('|') && trimmed.endsWith('|') ? trimmed.slice(1,-1).split(/(?<!\\)\|/).map(cell => cell.trim()) : null
}
// One cell of one line: no separator, line break or comment can come from a value.
const cell = value => String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu,' ').replaceAll('|','\\|').replaceAll('<','&lt;').trim()

// A board monitor batch numbers its own rows from 1. It runs from its heading to its decision comments.
const batchStart = /^## Board monitor (?:approval|rejection) batch · /
const batchEnd = /^(?:## |<!-- crew-board-decision )/

/** The numbered rows of every table with these columns outside board monitor batches, each with its line number. */
function rowsOf(text, names = columns) {
  const found = []
  let inTable = false, inBatch = false
  text.split('\n').forEach((raw, index) => {
    if (batchStart.test(raw)) inBatch = true
    else if (batchEnd.test(raw)) inBatch = false
    const cells = cellsOf(raw)
    if (!cells || inBatch) inTable = false
    else if (cells[0] === '#') inTable = cells.join('|') === names.join('|')
    else if (inTable && cells.length === names.length && /^[1-9]\d{0,7}$/.test(cells[0]))
      found.push({row:Number(cells[0]), cells, index})
  })
  return found
}

const tokens = text => new Set(text.split(/[^A-Za-z0-9_./-]+/).map(token => token.replace(/\.+$/,'')).filter(Boolean))

/** Whether one approved row names the task, every repository and every action. */
export function coverage(text, {task, repositories = [], actions}) {
  const rows = rowsOf(text)
  const matches = rows.filter(({cells}) => {
    const item = tokens(cells[1]), action = tokens(cells[3]), both = tokens(cells[1] + ' ' + cells[3])
    return cells[6] === 'approved' && item.has(task) && repositories.every(name => both.has(name)) && actions.every(name => action.has(name))
  })
  const unique = matches.filter(match => rows.filter(row => row.row === match.row).length === 1)
  const chosen = unique.find(match => tokens(match.cells[3]).has('base-refresh')) ?? unique[0]
  if (chosen) {
    const named = tokens(chosen.cells[3])
    return {covered:true, row:chosen.row, actions:[...new Set([...actions, ...(named.has('base-refresh') ? ['base-refresh'] : [])])]}
  }
  const wanted = task + (repositories.length ? ' in ' + repositories.join(', ') : '') + ' to ' + actions.join(', ')
  return {covered:false, reason:matches.length
    ? 'row number ' + matches[0].row + ' is used twice in board-state.md, so it cannot authorize ' + wanted
    : 'no approved board-state row authorizes ' + wanted}
}

async function ledger(paths) {
  return (await readBoardFile(paths.decisions))?.text ?? ''
}

// The gate applies from its stage on, so closing the row also stops the later ones.
const gateIndex = run => run.policy?.authorization ? run.steps.findIndex(step => step.status === run.policy.authorization.before) : -1
export const gateApplies = run => gateIndex(run) >= 0 && run.step - 1 >= gateIndex(run)

/** A stage before the gate reports the repositories the task touches. */
export function captureRepositories(run, evidence) {
  const field = run.policy?.authorization?.repositoriesFrom
  if (field && run.step - 1 < gateIndex(run) && typeof evidence[field] === 'string')
    run.authorizationRepositories = [...new Set(evidence[field].split(',').map(name => name.trim()).filter(Boolean))]
}

function gateScope(run) {
  const {repositoriesFrom} = run.policy.authorization
  if (repositoriesFrom && gateIndex(run) > 0) {
    const repositories = run.authorizationRepositories
    if (!repositories?.length || !repositories.every(name => repositoryPattern.test(name)))
      return {problem:'no earlier stage reported valid repositories in "' + repositoriesFrom + '"'}
    return {repositories}
  }
  const known = run.board?.ref?.split('#')[0] ?? run.factoryRepository
  return known ? {repositories:[known]} : {repositories:[], note:' (no repository is known, so only the task was checked)'}
}

/** The coverage of the current stage of a run. It only reads. */
export async function checkRun(state, run) {
  const scope = gateScope(run)
  if (scope.problem) return {covered:false, reason:scope.problem}
  let result
  try {
    const text = (await readBoardFile(join(state,'board-state.md')))?.text ?? ''
    result = coverage(text,{task:run.task, repositories:scope.repositories, actions:run.policy.authorization.actions})
  } catch (error) { return {covered:false, reason:'board-state.md cannot be read: ' + error.message} }
  return result.covered ? {...result, repositories:scope.repositories}
    : {...result, reason:result.reason + (scope.note ?? ''), repositories:scope.repositories, missing:true}
}

/** Files the one human action that adds the missing row. Returns what to add to the block reason. */
export async function requestAuthorization(state, run) {
  const result = await checkRun(state,run)
  if (!result.missing) return ''
  try {
    const workspace = await realpath(dirname(state))
    const where = {workspace, state:join(workspace,'.crew')}
    const argv = [process.execPath, fileURLToPath(new URL('../crew.mjs',import.meta.url)), 'authorizations', '--state-root', workspace,
      'add', '--task', run.task, ...result.repositories.flatMap(name => ['--repo',name]),
      ...run.policy.authorization.actions.flatMap(name => ['--action',name])]
    // The store's duplicate check includes the expiry, so an open request is looked for first.
    const open = (await listHumanActions({...where, task:run.task})).some(record =>
      ['proposed','approved','running'].includes(record.status) && record.kind === 'command' && same(record.payload.argv,argv))
    if (!open) await proposeHumanAction({...where, createdBy:{session:run.task, role:'crew'}, args:{
      task:run.task, title:'Authorize ' + run.task.slice(0,60) + ' to continue',
      why:'The flow stopped because no owner authorization covers this task. Accepting adds the row, and the stage then continues.',
      kind:'command', payload:{argv, cwd:'.'},
      expectedProof:'board-state.md has an approved row for ' + run.task,
      expiresAt:new Date(Date.now() + 14 * 86_400_000).toISOString()}})
    return '. Accept the pending human action; the stage then continues by itself.'
  } catch (error) { return '. The human action could not be filed (' + error.message + '). Add the row with crew authorizations add; the stage then continues by itself.' }
}

function parse(argv) {
  const [verb, ...rest] = argv
  const allowed = {list:['--all','--json'], check:['--task','--repo','--action','--json'],
    add:['--task','--repo','--action','--category','--note'], close:['--reason']}[verb]
  if (!allowed) throw invalid(usage)
  const options = {repo:[], action:[]}, rows = []
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]
    if (!arg.startsWith('--')) {
      if (verb !== 'close' || !/^[1-9]\d{0,7}$/.test(arg)) throw invalid(usage)
      rows.push(Number(arg))
      continue
    }
    const key = arg.slice(2)
    if (!allowed.includes(arg)) throw invalid(usage)
    if (key === 'all' || key === 'json') { options[key] = true; continue }
    const value = rest[++index]
    if (!value?.trim() || value.startsWith('--')) throw invalid(usage)
    if (key === 'repo' || key === 'action') options[key].push(value)
    else if (Object.hasOwn(options,key)) throw invalid(usage)
    else options[key] = value
  }
  if ((verb === 'check' || verb === 'add') && (!taskPattern.test(options.task ?? '') || !options.action.length ||
      !options.action.every(name => actionPattern.test(name)) || !options.repo.every(name => repositoryPattern.test(name))))
    throw invalid(usage)
  if (verb === 'close' && (!rows.length || !options.reason)) throw invalid(usage)
  return {verb, options, rows:[...new Set(rows)]}
}

// The process that runs an approved `command` human action is this command's parent, with exactly these arguments.
function approvedAction(workspace) {
  const {entries} = readEntries({workspace, state:join(workspace,'.crew')})
  const entry = entries.find(({record, steps}) => record.status === 'running' && record.kind === 'command' &&
    steps.running.pid === process.ppid && same(record.payload.argv.slice(1), process.argv.slice(1)))
  return entry?.steps.decision.actor.user
}

/** Who decided this write. Refuses everyone but the owner. */
async function ownerAuthority(workspace, summary, token) {
  const person = approvedAction(workspace)
  if (person) return person
  await assertHumanTerminal(join(workspace,'.crew'))
  const terminal = createInterface({input:process.stdin, output:process.stdout})
  try {
    const answer = await terminal.question(summary + '\nType "' + token + '" to confirm, or anything else to leave it unchanged: ')
    if (answer.trim() !== token) throw Object.assign(Error('Not confirmed. Nothing was changed.'), {code:'human-terminal-required'})
  } finally { terminal.close() }
  return userInfo().username
}

const archivePath = paths => join(paths.project,'board-state-archive.md')

async function addRow(paths, options, person) {
  return withBoardLock(paths, async () => {
    const file = await readBoardFile(paths.decisions)
    const archive = await readBoardFile(archivePath(paths))
    const text = file?.text ?? '# Board state\n'
    const row = 1 + Math.max(0, ...rowsOf(text).map(item => item.row), ...rowsOf(archive?.text ?? '',archiveColumns).map(item => item.row))
    const repositories = [...new Set(options.repo)]
    const added = line([row, cell([options.task, ...repositories].join(' · ')), cell(options.category ?? 'authorization'),
      cell([...new Set(options.action)].join(', ') + (options.note ? ' · ' + options.note : '')),
      'Added ' + new Date().toISOString(), cell(person), 'approved'])
    const lines = text.split('\n')
    const start = lines.findIndex(value => value.trim() === section)
    let last = -1
    for (let index = start + 1; start >= 0 && index < lines.length && !lines[index].startsWith('## '); index++) {
      if (lines[index].trim() === line(columns)) last = index + 1
      else if (last >= 0 && index === last + 1 && cellsOf(lines[index])) last = index
    }
    const next = last >= 0 ? [...lines.slice(0,last+1), added, ...lines.slice(last+1)].join('\n')
      : text + (text.endsWith('\n') ? '' : '\n') + ['', section, '', ...tableHead(columns), added, ''].join('\n')
    await replaceBoardFile(paths.decisions, next, file?.stat ?? null)
    return row
  })
}

async function closeRows(paths, numbers, reason, person) {
  return withBoardLock(paths, async () => {
    const file = await readBoardFile(paths.decisions)
    const archive = await readBoardFile(archivePath(paths))
    const open = rowsOf(file?.text ?? ''), closed = rowsOf(archive?.text ?? '',archiveColumns)
    const lines = (file?.text ?? '').split('\n')
    const moved = [], removed = new Set()
    for (const number of numbers) {
      const matches = open.filter(item => item.row === number)
      if (matches.length > 1) throw invalid('Row number ' + number + ' is used twice. Renumber one by hand first.')
      if (!matches.length) {
        if (closed.some(item => item.row === number)) continue
        throw invalid('There is no row ' + number)
      }
      const [{cells, index}] = matches
      removed.add(index)
      // A crash after the archive write left the row in both files: it is not archived twice.
      if (!closed.some(item => same(item.cells.slice(0,columns.length), cells)))
        moved.push(line([...cells, new Date().toISOString(), cell(person), cell(reason)]))
    }
    if (moved.length) {
      const before = archive?.text ?? ['# Board state archive', '', ...tableHead(archiveColumns), ''].join('\n')
      await replaceBoardFile(archivePath(paths), before + (before.endsWith('\n') ? '' : '\n') + moved.join('\n') + '\n', archive?.stat ?? null)
    }
    if (removed.size) await replaceBoardFile(paths.decisions, lines.filter((_, index) => !removed.has(index)).join('\n'), file.stat)
    return removed.size
  })
}

/** `crew authorizations`. Exit 0 success or covered, 3 not covered, 2 refused, invalid input or unreadable file. */
export async function authorizationsCli(root, argv) {
  try {
    const {verb, options, rows} = parse(argv)
    const workspace = realpathSync(root)
    const paths = await boardPaths(workspace)
    if (verb === 'list') {
      const found = rowsOf(await ledger(paths)).map(({cells}) => Object.fromEntries(columns.map((name, index) => [name, cells[index]])))
      if (options.all) found.push(...rowsOf((await readBoardFile(archivePath(paths)))?.text ?? '',archiveColumns)
        .map(({cells}) => Object.fromEntries(archiveColumns.map((name, index) => [name, cells[index]]))))
      console.log(options.json ? JSON.stringify(found,null,2) : found.map(row => line(Object.values(row))).join('\n') || 'No rows.')
      return 0
    }
    if (verb === 'check') {
      const result = coverage(await ledger(paths), {task:options.task, repositories:options.repo, actions:options.action})
      console.log(options.json ? JSON.stringify(result,null,2) : result.covered ? 'Covered by row ' + result.row : 'Not covered: ' + result.reason)
      return result.covered ? 0 : 3
    }
    if (verb === 'add') {
      const person = await ownerAuthority(workspace, 'Authorize ' + options.task + ' ' + options.repo.join(', ') + ' to ' +
        options.action.join(', ') + (options.note ? ': ' + cell(options.note) : ''), 'add ' + options.task)
      console.log('Added row ' + await addRow(paths, options, person))
      return 0
    }
    const person = await ownerAuthority(workspace, 'Close row ' + rows.join(', ') + ': ' + cell(options.reason), 'close ' + rows.join(' '))
    console.log('Closed ' + await closeRows(paths, rows, options.reason, person) + ' row(s).')
    return 0
  } catch (error) {
    const refused = error.code === 'human-terminal-required'
    console.error((refused ? 'Refused: ' : '') + error.message)
    return 2
  }
}
