import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {test} from 'node:test'

import {processIdentity,processSnapshot} from './processes.mjs'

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
