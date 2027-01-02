import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdtemp,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {delimiter,join} from 'node:path'
import {test} from 'node:test'

import {processIdentity,processSnapshot,stopRecordedProcess} from './processes.mjs'

const lstart = pid => execFileSync('ps',['-o','lstart=','-p',String(pid)],{env:{...process.env,LC_ALL:'C',LANG:'C'},encoding:'utf8'}).trim()

async function sleeper(t, label = 'two  spaces') {
  const child = spawn(process.execPath,['-e','setInterval(() => {},1000)',label],{stdio:'ignore'})
  await once(child,'spawn')
  t.after(() => child.kill('SIGKILL'))
  return child
}

test('an identity keeps the start time exactly as ps prints it, and the command', async t => {
  const child = await sleeper(t)
  const identity = await processIdentity(child.pid)
  assert.equal(identity.started,lstart(child.pid))
  assert.ok(identity.command.endsWith('two  spaces'),identity.command)
  const exited = once(child,'exit')
  child.kill('SIGKILL')
  await exited
  assert.equal(await processIdentity(child.pid),null)
})

// A sleeper named by a session id, with the launch record that describes it. `stubborn` ignores SIGTERM.
async function recorded(t, {stubborn = false} = {}) {
  const sessionId = randomUUID()
  const code = (stubborn ? 'process.on("SIGTERM",() => {});' : '') + 'process.stdout.write("ready");setInterval(() => {},1000)'
  const child = spawn(process.execPath,['-e',code,'--',sessionId],{stdio:['ignore','pipe','ignore']})
  t.after(() => child.kill('SIGKILL'))
  await once(child.stdout,'data')
  const {started} = await processIdentity(child.pid)
  const sent = []
  // Signal 0 is only a question; the rest are the signals a stop sends.
  const kill = (pid,signal) => { if (signal) sent.push(signal); return process.kill(pid,signal) }
  return {child,sent,kill,record:{pid:child.pid,started,sessionId}}
}
const alive = pid => { try { process.kill(pid,0); return true } catch { return false } }
const unreadable = async () => null

test('#209 a live process whose identity cannot be read is unverified, and is not signalled', async t => {
  const {child,sent,kill,record} = await recorded(t)
  assert.deepEqual(await stopRecordedProcess(record,{kill,identity:unreadable}),{state:'unverified',signals:[]})
  assert.deepEqual(sent,[])
  assert.equal(alive(child.pid),true)
})

test('#209 a check that fails after SIGTERM ends within the limit, without SIGKILL', async t => {
  const {child,sent,kill,record} = await recorded(t,{stubborn:true})
  const identity = async pid => sent.length ? null : processIdentity(pid)
  const result = await stopRecordedProcess(record,{graceMs:200,pollMs:20,kill,identity})
  assert.deepEqual(result,{state:'unverified',signals:['SIGTERM']})
  assert.deepEqual(sent,['SIGTERM'])
  assert.equal(alive(child.pid),true)
})

test('#209 a process that is really gone is reported as gone even when its identity cannot be read', async t => {
  const first = await recorded(t)
  const identity = async pid => first.sent.length ? null : processIdentity(pid)
  assert.deepEqual(await stopRecordedProcess(first.record,{pollMs:20,kill:first.kill,identity}),{state:'stopped',signals:['SIGTERM']})
  assert.deepEqual(await stopRecordedProcess(first.record,{identity:unreadable}),{state:'not_running',signals:[]})
  const second = await recorded(t)
  assert.deepEqual(await stopRecordedProcess(second.record,{pollMs:20,kill:second.kill}),{state:'stopped',signals:['SIGTERM']})
})

test('#209 a reused pid is not running, and is never signalled', async t => {
  const {child,sent,kill,record} = await recorded(t)
  const other = {...record,started:'Thu Jan  1 00:00:00 1970'}
  assert.deepEqual(await stopRecordedProcess(other,{kill}),{state:'not_running',signals:[]})
  assert.deepEqual(sent,[])
  assert.equal(alive(child.pid),true)
})

test('#209 when ps fails, the session list is null and a live process is unverified', async t => {
  const {child,record} = await recorded(t)
  const bin = await mkdtemp(join(tmpdir(),'ps-'))
  t.after(() => rm(bin,{recursive:true,force:true}))
  await writeFile(join(bin,'ps'),'#!/bin/sh\nexit 1\n',{mode:0o755})
  // A child process, because the module copies the environment when it is imported.
  const script = `const {processesForSession,stopRecordedProcess} = await import(${JSON.stringify(new URL('./processes.mjs',import.meta.url).href)})
const record = ${JSON.stringify(record)}
console.log(JSON.stringify([await processesForSession(record.sessionId), (await stopRecordedProcess(record)).state]))`
  const output = execFileSync(process.execPath,['--input-type=module','-e',script],
    {env:{...process.env,PATH:bin + delimiter + process.env.PATH},encoding:'utf8'})
  assert.deepEqual(JSON.parse(output),[null,'unverified'])
  assert.equal(alive(child.pid),true)
})

test('a snapshot shares one table and never reports a death from old data', async t => {
  const first = await sleeper(t)
  const identity = processSnapshot({ttlMs:60000})
  const [mine,theirs] = await Promise.all([identity(process.pid),identity(first.pid)])
  assert.equal(mine.started,lstart(process.pid))
  assert.deepEqual(theirs,await processIdentity(first.pid))
  assert.equal(await identity(first.pid),theirs,'the same row of the same table')

  const later = await sleeper(t,'started after the table was read')
  assert.equal((await identity(later.pid)).started,lstart(later.pid),'a missing pid is looked up again')
  const looked = await identity(first.pid,() => false)
  assert.notEqual(looked,theirs,'a rejected row is looked up again')
  assert.deepEqual(looked,theirs)
})
