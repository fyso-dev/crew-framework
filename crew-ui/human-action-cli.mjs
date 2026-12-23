// `crew actions`: the owner's terminal for the human action queue.
// list and show are read-only. run and reject need a person at an interactive terminal (assertHumanTerminal), the complete
// action on screen, and a typed confirmation that names it. A decision applies to the reviewed fingerprint only, and the run
// uses exactly the directories and programs that were shown: any difference after approval stops it.
// The only export is humanActionCli: nothing here can be called to execute an action without those steps.
import { read } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { assertHumanTerminal } from './human-action-guard.mjs'
import { executeApprovedAction } from './human-action-execute.mjs'
import { targetsOf } from './human-action-paths.mjs'
import { escapeText, quote, renderAction, renderOutcome } from './human-action-preview.mjs'
import { statuses, validName } from './human-action-schema.mjs'
import { auditTrail, decideAction, isActionId, readEntries, readEntry } from './human-action-store.mjs'

const usage = 'Usage: crew actions list [--task <name>] [--status <status>] [--json] | show <id> [--json] | run <id> | reject <id>'
const refused = 2
const readByte = promisify(read)
const pause = ms => new Promise(done => setTimeout(done, ms))

const out = line => process.stdout.write(line + '\n')
const err = line => process.stderr.write(line + '\n')
const refuse = message => { err(`Refused: ${message}`); return refused }
const fail = message => Object.assign(Error(message), {code: 'invalid-human-action'})

function parseArguments(argv) {
  const [action, ...rest] = argv
  const options = {}
  const positional = []
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]
    if (arg === '--json') {
      if (options.json) throw fail(usage)
      options.json = true
    } else if (arg === '--task' || arg === '--status') {
      const key = arg.slice(2)
      if (Object.hasOwn(options, key) || rest[index + 1] === undefined) throw fail(usage)
      options[key] = rest[++index]
    } else if (arg.startsWith('-')) throw fail(usage)
    else positional.push(arg)
  }
  return {action, options, positional}
}

/** Reads one line from the terminal, a byte at a time, so nothing after it is consumed and interactive children keep the rest of stdin. */
async function ask(prompt) {
  process.stdout.write(prompt)
  const bytes = []
  const one = Buffer.alloc(1)
  for (;;) {
    let count
    try { ({bytesRead: count} = await readByte(0, one, 0, 1, null)) } catch (error) {
      if (error.code === 'EAGAIN') { await pause(20); continue }
      if (error.code === 'EOF') return null
      throw error
    }
    if (count === 0) return null
    if (one[0] === 10) break
    if (bytes.length >= 512) return null
    bytes.push(one[0])
  }
  return Buffer.from(bytes).toString('utf8').replace(/\r$/, '').trim()
}

const short = id => id.slice(0, 8)
async function manual(record) {
  const token = `completed ${short(record.id)}`
  const answer = await ask(`\nDo the instructions above. Then type "${token}" to record that you completed them, or anything else to record that you did not: `)
  if (answer === null) return {exitCode: null, reason: 'No confirmation was given'}
  if (answer !== token) return {exitCode: null, reason: 'The owner did not confirm completion'}
  const note = await ask('What did you observe? (optional, one line): ')
  return {exitCode: null, reason: 'The owner confirmed completion', note: note || undefined, success: true}
}

async function decide(context, id, verb) {
  await assertHumanTerminal(context.state)
  if (!isActionId(id)) throw fail(usage)
  const entry = readEntry({...context, id})
  if (entry.record.status !== 'proposed') return refuse(`Action ${short(id)} is ${entry.record.status} and cannot be ${verb === 'run' ? 'run' : 'rejected'} again. Propose a fresh action instead`)
  if (verb === 'run' && entry.record.kind === 'crew-session' && !entry.record.sessionTarget) return refuse('This session proposal has no recorded adapter and directory. Nothing was changed. Ask for a fresh proposal')
  let reviewed
  try { reviewed = targetsOf(context.workspace, entry.record, verb === 'reject') } catch (error) { return refuse(`${error.message}. Nothing was changed.`) }
  out(renderAction(entry, reviewed))
  out(verb === 'run'
    ? '\nRunning applies to this action only, exactly as shown above. Confirming also runs every precondition above. An agent cannot confirm this.'
    : '\nRejecting applies to this action only and cannot be undone.')
  const token = `${verb} ${short(id)}`
  const answer = await ask(`Type "${token}" to ${verb} it, or anything else to leave it unchanged: `)
  if (answer !== token) return refuse('Not confirmed. Nothing was changed.')
  const reason = verb === 'reject' ? await ask('Reason (optional, one line): ') || undefined : undefined
  const fresh = readEntry({...context, id})
  if (fresh.record.status === 'expired') return refuse('The action expired while you were reading it. Nothing was changed.')
  if (fresh.digest !== entry.digest || fresh.record.status !== 'proposed') return refuse('The action changed or was decided while you were reading it. Nothing was changed.')
  if (!await decideAction({...context, id, digest: entry.digest, decision: verb === 'run' ? 'approved' : 'rejected', reason})) {
    // Lost the race: the guard or another owner got there first. Say which, from a fresh read.
    const now = readEntry({...context, id}).record.status
    return refuse(now === 'expired' ? 'The action expired before the decision was recorded. Nothing was changed.' : 'Another process decided this action first.')
  }
  if (verb === 'reject') { out(`Rejected ${id}.`); return 0 }
  const outcome = await executeApprovedAction(context, fresh, reviewed, {terminal:true, manual})
  const final = readEntry({...context, id}).record
  for (const line of renderOutcome(final)) out(line)
  out(`\nAction ${id} is ${final.status}. This records the outcome of the action only; check the expected proof separately before closing the task.`)
  if (!outcome.started) return refused
  return final.status === 'done' ? 0 : 1
}

function listActions(context, options) {
  if (options.task !== undefined) validName(options.task, 'task')
  if (options.status !== undefined && !statuses.includes(options.status)) throw fail(`Status must be one of ${statuses.join(', ')}`)
  const {entries, problems} = readEntries(context)
  const records = entries.map(entry => entry.record).filter(record => (options.task === undefined || record.task === options.task) && (options.status === undefined || record.status === options.status))
  if (options.json) out(JSON.stringify(records, null, 2))
  else {
    for (const record of records) out([record.id, record.status.padEnd(8), record.kind.padEnd(12), record.expiresAt, quote(record.task), quote(record.title)].join('  '))
    if (!records.length) out('No human actions.')
  }
  for (const problem of problems) err(`Unreadable entry ${escapeText(problem.id)}: ${escapeText(problem.reason)}`)
  return 0
}

function showAction(context, id, options) {
  if (!isActionId(id)) throw fail(usage)
  const entry = readEntry({...context, id})
  if (options.json) out(JSON.stringify({...entry.record, history: auditTrail(entry)}, null, 2))
  else {
    out(renderAction(entry, targetsOf(context.workspace, entry.record, true)))
    for (const line of renderOutcome(entry.record)) out(line)
    out('History:')
    for (const item of auditTrail(entry)) out(`  ${item.at}  ${item.event}  ${quote(item.actor.user ?? item.actor.session)}`)
  }
  return 0
}

/** Entry point of `crew actions`. Returns the process exit code: 0 success, 1 failure or usage, 2 refused. */
export async function humanActionCli(workspace, argv) {
  const context = {workspace, state: join(workspace, '.crew')}
  try {
    const {action, options, positional} = parseArguments(argv)
    if (action === 'list' && !positional.length) return listActions(context, options)
    if (positional.length !== 1 || options.task !== undefined || options.status !== undefined) throw fail(usage)
    if (action === 'show') return showAction(context, positional[0], options)
    if ((action === 'run' || action === 'reject') && !options.json) return await decide(context, positional[0], action)
    throw fail(usage)
  } catch (error) {
    if (error?.code === 'human-terminal-required') return refuse(error.message)
    if (error?.code !== 'invalid-human-action') throw error
    err(error.message)
    return 1
  }
}
