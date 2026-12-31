// The terminal and dashboard execute the same bound action through the guarded store.
import { spawn } from 'node:child_process'
import { constants as osConstants } from 'node:os'
import { assertHumanActionStep } from './human-action-guard.mjs'
import { targetsOf } from './human-action-paths.mjs'
import { quote } from './human-action-preview.mjs'
import { parseTime } from './human-action-schema.mjs'
import { auditText, finishAction, readEntry, startAction } from './human-action-store.mjs'
import { withoutIssueToken } from './issue-origin.mjs'
import {fallback} from './log-once.mjs'

const checkTimeoutMs = 30000
const outputBuffer = 65536
const gitEnvironment = name => /^GIT_(?:DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|NAMESPACE|CEILING_DIRECTORIES|CONFIG.*)$/.test(name)
const fail = message => Object.assign(Error(message), {code:'invalid-human-action'})

const expiredAt = record => Date.now() >= parseTime(record.expiresAt)
const exitStatus = (code, signal) => code ?? (signal ? 128 + (osConstants.signals[signal] ?? 1) : 1)

function captureCheck(program, args, options) {
  return new Promise(resolve => {
    const child = spawn(program, args, {...options, shell:false, stdio:['ignore','pipe','ignore']})
    const chunks = []
    let bytes = 0
    const finish = outcome => { clearTimeout(timer); resolve(outcome) }
    const stop = code => {
      child.kill('SIGKILL')
      child.stdout.destroy()
      finish({error:{code}})
    }
    const timer = setTimeout(() => stop('ETIMEDOUT'), checkTimeoutMs)
    child.stdout.on('data', chunk => {
      bytes += chunk.length
      if (bytes > 1 << 20) stop('ENOBUFS')
      else chunks.push(chunk)
    })
    child.once('error', error => finish({error}))
    child.once('close', (status, signal) => finish({status,signal,stdout:Buffer.concat(chunks).toString('utf8')}))
  })
}

/** Returns null when the precondition holds, otherwise the reason it does not. */
async function checkPrecondition(check, target, env) {
  const git = check.kind === 'git-head'
  const args = git ? ['rev-parse','--verify','HEAD'] : check.argv.slice(1)
  const result = await captureCheck(target.program,args,{cwd:target.cwd,argv0:git ? 'git' : check.argv[0],
    // The configuration of the checkout can name a program that git runs, so git never gets the Jira token.
    env:git ? Object.fromEntries(Object.entries(env).filter(([name]) => !gitEnvironment(name) && name !== 'JIRA_API_TOKEN')) : env})
  if (git) {
    const head = result.status === 0 ? result.stdout.trim() : null
    if (head === null) return `could not read the git commit in ${quote(check.cwd)}`
    return head === check.sha ? null : `the commit in ${quote(check.cwd)} is ${head}, expected ${check.sha}`
  }
  if (result.error) return `the check could not run (${result.error.code ?? 'error'})`
  if (result.status !== 0) return `the check exited with ${result.status ?? result.signal}`
  if (check.expectedStdout !== undefined && result.stdout.trim() !== check.expectedStdout) {
    return `the check printed ${quote(auditText(result.stdout.trim(), 200))}, expected ${quote(check.expectedStdout)}`
  }
  return null
}

function runCommand(target, argv, {terminal, env}) {
  return new Promise(resolve => {
    // stdin stays the owner's terminal; stdout is copied to the terminal and kept as a bounded, redacted tail.
    const child = spawn(target.program, argv.slice(1), {cwd:target.cwd, argv0:argv[0], env, shell:false,
      stdio:terminal ? ['inherit','pipe','inherit'] : ['ignore','pipe','ignore']})
    let tail = Buffer.alloc(0)
    child.stdout.on('data', chunk => {
      if (terminal) process.stdout.write(chunk)
      tail = Buffer.concat([tail, chunk]).subarray(-outputBuffer)
    })
    const forward = signal => () => { if (child.exitCode === null && child.signalCode === null) child.kill(signal) }
    const handlers = terminal ? {SIGTERM:forward('SIGTERM'),SIGHUP:forward('SIGHUP'),SIGINT:() => {}} : {}
    for (const [signal, handler] of Object.entries(handlers)) process.on(signal, handler)
    const done = value => { for (const [signal, handler] of Object.entries(handlers)) process.off(signal, handler); resolve(value) }
    child.once('error', error => done({exitCode: null, stdout: '', reason: `The program could not start (${error.code ?? 'error'})`}))
    child.once('close', (code, signal) => {
      const exitCode = Math.min(255, exitStatus(code, signal))
      done({exitCode, stdout: tail.toString('utf8'), reason: exitCode === 0 ? undefined : signal ? `Terminated by ${signal}` : `Exited with code ${exitCode}`})
    })
  })
}

async function launch({workspace, state}, record, authority) {
  let launcher
  try { ({launchHumanAction: launcher} = await import('./human-action-launch.mjs')) } catch { launcher = undefined }
  if (typeof launcher !== 'function') return {exitCode: null, reason: 'The Crew launcher is unavailable'}
  try {
    // A crew-session also carries its pinned target; the launcher must resolve the same adapter and directory or refuse.
    const result = await launcher({workspace, state, kind: record.kind, payload: structuredClone(record.payload), ...(record.kind === 'crew-session' ? {sessionTarget: structuredClone(record.sessionTarget)} : {})}, authority)
    const id = result && typeof result === 'object' ? result.sessionId ?? result.session_id : undefined
    return {exitCode: 0, stdout: authority === undefined ? (typeof result === 'string' ? result : JSON.stringify(result ?? null)) : '',
      sessionId: typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(id) ? id : undefined}
  } catch (error) {
    return {exitCode:1,reason:authority === undefined ? `Launch failed: ${error?.message ?? error}` : 'Crew could not launch the reviewed action'}
  }
}

/** Runs one approved action against the reviewed targets. Every outcome, including an interruption, is written once as the final record. */
export async function executeApprovedAction(context, entry, reviewed, {terminal = false, manual, authority, env = process.env} = {}) {
  const {workspace, state} = context
  const base = {workspace,state,id:entry.record.id,digest:entry.digest}
  await assertHumanActionStep({...base,targets:reviewed},'prepare',authority)
  const current = readEntry(base)
  if (current.digest !== base.digest || current.record.status !== 'approved' || current.steps.decision?.pid !== process.pid)
    throw fail('The approved action does not belong to this process')
  const {record} = current
  const reviewedJson = JSON.stringify(reviewed)
  let finished = false
  let started = false
  const finish = async (status, outcome) => {
    if (finished) return
    finished = true
    await finishAction({...base, status, outcome}, authority)
  }
  const unchanged = async () => {
    try {
      if (authority === undefined) return JSON.stringify(targetsOf(workspace,record)) === reviewedJson
      const {checkBrowserActionDestination} = await import('./human-action-web.mjs')
      return await checkBrowserActionDestination(context,record,reviewed)
    } catch { return false }
  }
  const stop = async (status, reason) => { await finish(status, {reason}); return {started: false} }
  const interrupt = signal => () => {
    const reason = started ? `Interrupted by ${signal} while the action was running; it may be partly done` : `Interrupted by ${signal} before the action started`
    finish('failed', {reason}).catch(fallback('human action result record')).finally(() => process.exit(128 + osConstants.signals[signal]))
  }
  const handlers = terminal ? ['SIGINT','SIGTERM','SIGHUP'].map(signal => [signal,interrupt(signal)]) : []
  const release = () => { for (const [signal, handler] of handlers) process.off(signal, handler) }
  for (const [signal, handler] of handlers) process.on(signal, handler)
  try {
    // A check and the action are programs an agent proposed: they get what Crew gives the other project commands.
    env = await withoutIssueToken(state, env)
    const changed = 'The reviewed directories or programs changed after approval'
    for (const [index, check] of record.preconditions.entries()) {
      if (expiredAt(record)) return await stop('expired', 'Expired while the preconditions were being checked')
      if (!await unchanged()) return await stop('failed', changed)
      let problem
      try { problem = await checkPrecondition(check, reviewed.checks[index], env) } catch (error) { problem = error.message }
      if (problem) return await stop('failed', `Precondition ${index + 1} failed: ${problem}`)
    }
    if (expiredAt(record)) return await stop('expired', 'Expired before the action started')
    if (!await unchanged()) return await stop('failed', changed)
    if (!await startAction(base, authority)) throw fail('The action is already running')
    // startAction waited for the guard, so the last check is stale: look again, right before launching.
    if (expiredAt(record)) return await stop('expired', 'Expired before the action started')
    if (!await unchanged()) return await stop('failed', changed)
    started = true
    let outcome
    try {
      if (record.kind === 'command') { release(); outcome = await runCommand(reviewed.action, record.payload.argv, {terminal,env}) }
      else outcome = record.kind === 'manual' ? await manual(record) : await launch(context, record, authority)
    } catch (error) { outcome = {exitCode:null,reason:terminal ? `The action could not run: ${error.message}` : 'The reviewed action could not run'} }
    const {success, ...result} = outcome
    const done = record.kind === 'manual' ? success === true : result.exitCode === 0
    await finish(done ? 'done' : 'failed', result)
    return {started: true}
  } catch (error) {
    await finish('failed',{reason:terminal ? `The run stopped: ${error.message}` : 'The reviewed action stopped'}).catch(fallback('human action result record'))
    throw error
  } finally { release() }
}
