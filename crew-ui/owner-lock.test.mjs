import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdir, mkdtemp, readdir, rm, stat, utimes} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'

import {withMutex} from './operator.mjs'

const uuid = '00000000-0000-0000-0000-000000000000'
const gate = () => {
  let open
  const opened = new Promise(done => { open = done })
  return {open, opened}
}

async function fixture(t) {
  const state = await mkdtemp(join(tmpdir(), 'crew-mutex-'))
  t.after(() => rm(state, {recursive:true, force:true}))
  const area = join(state, 'operator-chat')
  return {state, area, lock:join(area, 'test.mutex')}
}

/** A separate process that holds the mutex until it gets a line on stdin, or is killed. */
async function holder(t, state) {
  const script = `
    import {withMutex} from ${JSON.stringify(new URL('./operator.mjs', import.meta.url).href)}
    await withMutex(${JSON.stringify(state)}, 'test', () => new Promise(done => {
      process.stdin.once('data', () => { process.stdin.pause(); done() })
      process.stdout.write('held')
    }))`
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {stdio:['pipe', 'pipe', 'inherit']})
  const exited = once(child, 'exit')
  t.after(() => child.kill('SIGKILL'))
  await Promise.race([once(child.stdout, 'data'), exited.then(([code]) => { throw Error('The holder exited early: ' + code) })])
  return {child, exited, release:() => child.stdin.end('release\n')}
}

test('a critical section longer than 5 s keeps its lock', async t => {
  const {state, lock} = await fixture(t)
  const held = await holder(t, state)
  await delay(5200)
  const refreshed = Date.now() - (await stat(lock)).mtimeMs

  let entered = false
  const waiter = withMutex(state, 'test', async () => { entered = true })
  await delay(300)
  assert.equal(entered, false, 'the waiter entered while the mutex was held')
  assert.ok(refreshed < 4000, 'the holder refreshes its lock')
  held.release()
  await waiter
  assert.equal(entered, true)
  await held.exited
})

test('a late waiter does not remove the lock another waiter just acquired', async t => {
  const {state, lock} = await fixture(t)
  // A live pid that is not the recorded process: it started at another time.
  await mkdir(join(lock, `${process.ppid}.00000000.${uuid}`), {recursive:true})
  const identity = async () => ({started:'another process'})
  const checking = gate(), resume = gate(), acquired = gate(), release = gate()
  const order = []

  const late = withMutex(state, 'test', async () => { order.push('late') }, {identity:async () => {
    checking.open()
    await resume.opened
    return identity()
  }})
  await checking.opened
  const first = withMutex(state, 'test', async () => {
    order.push('first')
    acquired.open()
    await release.opened
  }, {identity})
  await acquired.opened
  const owner = await readdir(lock)

  resume.open()
  await delay(200)
  assert.deepEqual(order, ['first'])
  assert.deepEqual(await readdir(lock), owner)
  release.open()
  await Promise.all([first, late])
  assert.deepEqual(order, ['first', 'late'])
})

test('the lock of a killed holder is recovered by one waiter at a time', async t => {
  const {state, area} = await fixture(t)
  const held = await holder(t, state)
  held.child.kill('SIGKILL')
  await held.exited
  // What a waiter killed before acquiring leaves behind.
  const abandoned = `${held.child.pid}.00000000.${uuid}`
  await mkdir(join(area, 'test.mutex.' + abandoned, abandoned), {recursive:true})

  let inside = 0, finished = 0
  const work = async () => {
    assert.equal(++inside, 1)
    await delay(50)
    inside--
    finished++
  }
  await Promise.all([withMutex(state, 'test', work), withMutex(state, 'test', work)])
  assert.equal(finished, 2)
  assert.deepEqual(await readdir(area), [])
})

test('a lock without an owner entry expires 5 s after its last change', async t => {
  const {state, area, lock} = await fixture(t)
  await mkdir(lock, {recursive:true})

  let entered = false
  const waiter = withMutex(state, 'test', async () => { entered = true })
  await delay(200)
  assert.equal(entered, false)
  const old = new Date(Date.now() - 6000)
  await utimes(lock, old, old)
  await waiter
  assert.equal(entered, true)
  assert.deepEqual(await readdir(area), [])
})
