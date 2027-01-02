// A project's Factory checks, run once on its unchanged base before any task starts. A base that fails them would make
// every task fail the same way, after the model work was already spent.
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {constants, rmSync} from 'node:fs'
import {lstat, mkdtemp, open, realpath, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {spawnGroup} from '../factory/src/process-group.js'
import {writeJson} from './operator.mjs'
import {git} from './placement.mjs'
import {redact} from './redact.mjs'

/** How the block of a stage starts when the base fails. The autopilot tells such a flow by it. */
export const baseChecksFailed = 'Los controles fallan en la base sin cambios: '

const minutes = 60
const keptOutput = 4000

const folderOf = state => join(state,'base-checks')
const fileName = name => name.replace(/[^A-Za-z0-9_.-]/g,'_') + '.json'
/** Where the record is, as a person finds it from the project. */
export const recordName = name => '.crew/base-checks/' + fileName(name)

const keyOf = (name, commit, checks) => createHash('sha256').update(JSON.stringify([name,commit,checks])).digest('hex')

/** The checks the gate runs for this policy, or null when there are none or the project turned the gate off. */
// The setup runs first, so the unchanged base is checked the way a run checks its worktree.
export const baseChecksOf = policy => policy.baseChecks === 'off' || !policy.task.checks?.length ? null
  : [...policy.task.setup ?? [], ...policy.task.checks]

async function refuseLink(path, directory = false) {
  const info = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (info && (directory ? !info.isDirectory() : !info.isFile())) throw Error('No se admite un enlace simbólico: ' + path)
}

// A record that cannot be understood is no record: the checks run again.
async function readRecord(state, name) {
  await refuseLink(folderOf(state),true)
  const path = join(folderOf(state),fileName(name))
  await refuseLink(path)
  const file = await open(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => { if (error.code !== 'ENOENT') throw error })
  if (!file) return null
  try {
    const record = JSON.parse(await file.readFile('utf8'))
    return typeof record?.key === 'string' && typeof record.ok === 'boolean' ? record : null
  } catch (error) {
    if (error instanceof SyntaxError) return null
    throw error
  } finally { await file.close() }
}

const save = (state, name, record) => writeJson(join(folderOf(state),fileName(name)),record)

const result = record => record.ok ? {ok:true}
  : {ok:false,command:record.command,exitCode:record.exitCode,status:record.status,output:record.output,at:record.at}

/** The commit of the base branch in origin, asked without writing a ref: a stale local one would hide a fixed base. */
export async function originCommit(source, base, {fetch = true} = {}) {
  // The reason Git gives may quote a credential.
  const unread = () => { throw Error('No se pudo consultar la rama ' + base + ' en origin') }
  const listed = await git(source,['ls-remote','--heads','origin','refs/heads/' + base],{timeout:15_000}).catch(unread)
  const head = listed.split('\n').map(row => row.split('\t')).find(([,ref]) => ref === 'refs/heads/' + base)?.[0]
  if (!/^[0-9a-f]{40,64}$/.test(head ?? '')) unread()
  if (!fetch) return head
  const present = () => git(source,['cat-file','-e',head + '^{commit}']).then(() => true,() => false)
  if (await present()) return head
  await git(source,['fetch','--quiet','--no-tags','--no-write-fetch-head','--refmap=','origin','refs/heads/' + base],
    {timeout:120_000}).catch(unread)
  if (!await present()) unread()
  return head
}

// One command, with the tail of what it printed.
async function runCommand([program,...args], cwd, env, signal) {
  const {child,completion} = spawnGroup(program,args,{cwd,env,withStderr:true,control:{signal,setGroup() {}}})
  let output = ''
  for (const stream of [child.stdout,child.stderr])
    stream.setEncoding('utf8').on('data',text => { output = (output + text).slice(-keptOutput * 4) })
  // A supervisor that fails says nothing about the project: it fails the pass or the stage, and nothing is recorded.
  const ended = await completion.catch(error => { if (!signal.aborted) throw error; return {} })
  return {...ended,output}
}

// The commands in order, in a fresh worktree of the commit like the one Factory works in, until one fails.
async function run({source,commit,checks,env,timeoutMs}) {
  const folder = await mkdtemp(join(await realpath(tmpdir()),'crew-base-checks-'))
  const checkout = join(folder,'checkout')
  const control = new AbortController()
  let late = false, added = false
  const timer = setTimeout(() => { late = true; control.abort() },timeoutMs)
  // Synchronous: whoever else listens for the signal may exit right after.
  const cleanUp = () => {
    control.abort()
    if (added) try {
      execFileSync('git',['-C',source,'worktree','remove','--force',checkout],{stdio:'ignore'})
    } catch { /* Git reports it as a leftover worktree. */ }
    rmSync(folder,{recursive:true,force:true})
  }
  const signals = ['SIGTERM','SIGINT']
  const interrupted = signal => {
    cleanUp()
    for (const name of signals) process.removeListener(name,interrupted)
    if (!process.listenerCount(signal)) process.kill(process.pid,signal)
  }
  for (const name of signals) process.on(name,interrupted)
  try {
    // A failure here is one of the pass or the stage, never a result of the checks.
    await git(source,['worktree','add','--detach','--quiet',checkout,commit])
    added = true
    for (const check of checks) {
      const ended = late ? {output:''} : await runCommand(check,checkout,env,control.signal)
      const status = late ? 'superó el límite de ' + minutes + ' minutos de los controles'
        : ended.error ? 'no se pudo ejecutar (' + ended.error + ')'
          : ended.signal ? 'terminó con la señal ' + ended.signal
            : ended.code !== 0 ? 'salió con código ' + ended.code : ''
      if (status) return {ok:false,command:redact(check.join(' ')),exitCode:late ? null : ended.code ?? null,status,
        output:redact(ended.output).slice(-keptOutput).trim()}
    }
    return {ok:true}
  } finally {
    clearTimeout(timer)
    for (const name of signals) process.removeListener(name,interrupted)
    if (added) await git(source,['worktree','remove','--force',checkout]).catch(() => { /* Reported by Git. */ })
    await rm(folder,{recursive:true,force:true,maxRetries:3})
  }
}

/**
 * {ok:true} when `commit` passes `checks`, or {ok:false, command, exitCode, status, output, at}. A result is reused for
 * the same repository, commit and check list. A failed one runs again with `recheck`, or when a task that was already
 * told about it asks again, which is a retry.
 */
export async function ensureBaseChecks({state,name,source,commit,checks,task,recheck = false,env = process.env,
  timeoutMs = minutes * 60_000,onRun}) {
  const key = keyOf(name,commit,checks)
  const prior = await readRecord(state,name)
  const told = prior?.tasks ?? []
  if (prior?.key === key && (prior.ok || (!recheck && !told.includes(task)))) {
    if (!prior.ok && task) await save(state,name,{...prior,tasks:[...told,task].slice(-50)})
    return result(prior)
  }
  onRun?.()
  const record = {version:1,key,commit,...await run({source,commit,checks,env,timeoutMs}),at:new Date().toISOString(),
    tasks:[...new Set([...prior?.key === key ? told : [],...task ? [task] : []])].slice(-50)}
  await save(state,name,record)
  return result(record)
}

/** What is already known, running nothing: {status: 'verified' | 'failing' | 'unchecked', failure?}. */
export async function knownBaseChecks({state,name,commit,checks}) {
  const record = await readRecord(state,name)
  if (record?.key !== keyOf(name,commit,checks)) return {status:'unchecked'}
  return record.ok ? {status:'verified'} : {status:'failing',failure:result(record)}
}

/** Drops a passing record, so that the next start checks the base again. */
export async function forgetBaseChecks(state, name) {
  if ((await readRecord(state,name))?.ok) await rm(join(folderOf(state),fileName(name)),{force:true})
}

// Reaches a terminal, a notification and a flow's handoff.
const inert = text => String(text ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu,' ').trim()

/** The command, how it ended and its last lines, short enough for a notice and a handoff. */
export function describeFailure({command,status,output}, name, outputLimit = 300) {
  const tail = inert(output).slice(-outputLimit)
  return '`' + inert(command).slice(0,150) + '` ' + inert(status) + '.' + (tail ? ' Salida: ' + tail : '') +
    ' Registro: ' + recordName(name) + '.'
}
