// `crew actions`: the owner's terminal for the human action queue.
// list and show are read-only. run and reject need a person at an interactive terminal (assertHumanTerminal), the complete
// action on screen, and a typed confirmation that names it. A decision applies to the reviewed fingerprint only, and the run
// uses exactly the directories and programs that were shown: any difference after approval stops it.
// The only export is humanActionCli: nothing here can be called to execute an action without those steps.
import { spawn, spawnSync } from 'node:child_process'
import { read } from 'node:fs'
import { constants as osConstants } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { assertHumanTerminal } from './human-action-guard.mjs'
import { targetsOf } from './human-action-paths.mjs'
import { escapeText, quote, renderAction, renderOutcome } from './human-action-preview.mjs'
import { parseTime, statuses, validName } from './human-action-schema.mjs'
import { auditText, auditTrail, decideAction, finishAction, isActionId, readEntries, readEntry, startAction } from './human-action-store.mjs'

const usage = 'Usage: crew actions list [--task <name>] [--status <status>] [--json] | show <id> [--json] | run <id> | reject <id>'
const refused = 2
const checkTimeoutMs = 30000
const outputBuffer = 65536
const readByte = promisify(read)
const pause = ms => new Promise(done => setTimeout(done, ms))
const gitEnvironment = name => /^GIT_(?:DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|NAMESPACE|CEILING_DIRECTORIES|CONFIG.*)$/.test(name)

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
const expiredAt = record => Date.now() >= parseTime(record.expiresAt)
const exitStatus = (code, signal) => code ?? (signal ? 128 + (osConstants.signals[signal] ?? 1) : 1)

/** Returns null when the precondition holds, otherwise the reason it does not. `target` is the reviewed directory and program. */
function checkPrecondition(check, target) {
  const base = {cwd: target.cwd, argv0: check.kind === 'git-head' ? 'git' : check.argv[0], encoding: 'utf8', shell: false, timeout: checkTimeoutMs, maxBuffer: 1 << 20, stdio: ['ignore', 'pipe', 'ignore']}
  if (check.kind === 'git-head') {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !gitEnvironment(name)))
    const result = spawnSync(target.program, ['rev-parse', '--verify', 'HEAD'], {...base, env})
    const head = result.status === 0 ? result.stdout.trim() : null
    if (head === null) return `could not read the git commit in ${quote(check.cwd)}`
    return head === check.sha ? null : `the commit in ${quote(check.cwd)} is ${head}, expected ${check.sha}`
  }
  const result = spawnSync(target.program, check.argv.slice(1), base)
  if (result.error) return `the check could not run (${result.error.code ?? 'error'})`
  if (result.status !== 0) return `the check exited with ${result.status ?? result.signal}`
  if (check.expectedStdout !== undefined && result.stdout.trim() !== check.expectedStdout) {
    return `the check printed ${quote(auditText(result.stdout.trim(), 200))}, expected ${quote(check.expectedStdout)}`
  }
  return null
}

function runCommand(target, argv) {
  return new Promise(resolve => {
    // stdin stays the owner's terminal; stdout is copied to the terminal and kept as a bounded, redacted tail.
    const child = spawn(target.program, argv.slice(1), {cwd: target.cwd, argv0: argv[0], shell: false, stdio: ['inherit', 'pipe', 'inherit']})
    let tail = Buffer.alloc(0)
    child.stdout.on('data', chunk => {
      process.stdout.write(chunk)
      tail = Buffer.concat([tail, chunk]).subarray(-outputBuffer)
    })
    const forward = signal => () => { if (child.exitCode === null && child.signalCode === null) child.kill(signal) }
    const handlers = {SIGTERM: forward('SIGTERM'), SIGHUP: forward('SIGHUP'), SIGINT: () => {}}
    for (const [signal, handler] of Object.entries(handlers)) process.on(signal, handler)
    const done = value => { for (const [signal, handler] of Object.entries(handlers)) process.off(signal, handler); resolve(value) }
    child.once('error', error => done({exitCode: null, stdout: '', reason: `The program could not start (${error.code ?? 'error'})`}))
    child.once('close', (code, signal) => {
      const exitCode = Math.min(255, exitStatus(code, signal))
      done({exitCode, stdout: tail.toString('utf8'), reason: exitCode === 0 ? undefined : signal ? `Terminated by ${signal}` : `Exited with code ${exitCode}`})
    })
  })
}

async function launch({workspace, state}, record) {
  let launcher
  try { ({launchHumanAction: launcher} = await import('./human-action-launch.mjs')) } catch { launcher = undefined }
  if (typeof launcher !== 'function') return {exitCode: null, reason: 'The Crew launcher is unavailable'}
  try {
    // A crew-session also carries its pinned target; the launcher must resolve the same adapter and directory or refuse.
    const result = await launcher({workspace, state, kind: record.kind, payload: structuredClone(record.payload), ...(record.kind === 'crew-session' ? {sessionTarget: structuredClone(record.sessionTarget)} : {})})
    const id = result && typeof result === 'object' ? result.sessionId ?? result.session_id : undefined
    return {exitCode: 0, stdout: typeof result === 'string' ? result : JSON.stringify(result ?? null), sessionId: typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(id) ? id : undefined}
  } catch (error) {
    return {exitCode: 1, reason: `Launch failed: ${error?.message ?? error}`}
  }
}

async function manual(record) {
  const token = `completed ${short(record.id)}`
  const answer = await ask(`\nDo the instructions above. Then type "${token}" to record that you completed them, or anything else to record that you did not: `)
  if (answer === null) return {exitCode: null, reason: 'No confirmation was given'}
  if (answer !== token) return {exitCode: null, reason: 'The owner did not confirm completion'}
  const note = await ask('What did you observe? (optional, one line): ')
  return {exitCode: null, reason: 'The owner confirmed completion', note: note || undefined, success: true}
}

/** Runs one approved action against the reviewed targets. Every outcome, including an interruption, is written once as the final record. */
async function execute(context, entry, reviewed) {
  const {workspace, state} = context
  const {record, digest} = entry
  const base = {workspace, state, id: record.id, digest}
  const reviewedJson = JSON.stringify(reviewed)
  let finished = false
  let started = false
  const finish = async (status, outcome) => {
    if (finished) return
    finished = true
    await finishAction({...base, status, outcome})
  }
  const unchanged = () => { try { return JSON.stringify(targetsOf(workspace, record)) === reviewedJson } catch { return false } }
  const stop = async (status, reason) => { await finish(status, {reason}); return {started: false} }
  const interrupt = signal => () => {
    const reason = started ? `Interrupted by ${signal} while the action was running; it may be partly done` : `Interrupted by ${signal} before the action started`
    finish('failed', {reason}).catch(() => {}).finally(() => process.exit(128 + osConstants.signals[signal]))
  }
  const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map(signal => [signal, interrupt(signal)])
  const release = () => { for (const [signal, handler] of handlers) process.off(signal, handler) }
  for (const [signal, handler] of handlers) process.on(signal, handler)
  try {
    const changed = 'The reviewed directories or programs changed after approval'
    for (const [index, check] of record.preconditions.entries()) {
      if (expiredAt(record)) return await stop('expired', 'Expired while the preconditions were being checked')
      if (!unchanged()) return await stop('failed', changed)
      let problem
      try { problem = checkPrecondition(check, reviewed.checks[index]) } catch (error) { problem = error.message }
      if (problem) return await stop('failed', `Precondition ${index + 1} failed: ${problem}`)
    }
    if (expiredAt(record)) return await stop('expired', 'Expired before the action started')
    if (!unchanged()) return await stop('failed', changed)
    if (!await startAction(base)) throw fail('The action is already running')
    // startAction waited for the guard, so the last check is stale: look again, right before launching.
    if (expiredAt(record)) return await stop('expired', 'Expired before the action started')
    if (!unchanged()) return await stop('failed', changed)
    started = true
    let outcome
    try {
      if (record.kind === 'command') { release(); outcome = await runCommand(reviewed.action, record.payload.argv) }
      else outcome = record.kind === 'manual' ? await manual(record) : await launch(context, record)
    } catch (error) { outcome = {exitCode: null, reason: `The action could not run: ${error.message}`} }
    const {success, ...result} = outcome
    const done = record.kind === 'manual' ? success === true : result.exitCode === 0
    await finish(done ? 'done' : 'failed', result)
    return {started: true}
  } catch (error) {
    await finish('failed', {reason: `The run stopped: ${error.message}`}).catch(() => {})
    throw error
  } finally { release() }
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
  const outcome = await execute(context, fresh, reviewed)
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
