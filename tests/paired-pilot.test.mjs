import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const pilot = fileURLToPath(new URL('./fixtures/paired-pilot.mjs',import.meta.url))

test('live trials require an explicit model before starting a provider', () => {
  for (const CREW_MODEL of ['','fixture','unknown']) {
    const env = {PATH:'',CREW_MODEL}
    const result = spawnSync(process.execPath,[pilot,'--live'],{env,encoding:'utf8'})
    assert.equal(result.status,1)
    assert.equal(result.stdout,'')
    assert.match(result.stderr,/Set CREW_MODEL explicitly/)
  }
})

test('the controlled pilot ignores the role and guards of the calling session', () => {
  const env = {...process.env,CREW_AGENT:'reviewer',CREW_EVOLVING:'1',
    CREW_REQUIRE_CWD_WITHIN:fileURLToPath(new URL('.',import.meta.url))}
  const result = spawnSync(process.execPath,[pilot],{env,encoding:'utf8',timeout:120000})
  assert.equal(result.status,0,result.stderr)
})

test('an external timer sees no treatment and can measure only the current trial', async t => {
  const child = spawn(process.execPath,[pilot,'--observe'],{timeout:120000})
  t.after(() => { if (child.exitCode === null) child.kill() })
  const exit = once(child,'close')
  const trials = []
  let output = ''
  child.stdout.setEncoding('utf8').on('data',data => { output += data })
  let errors = ''
  child.stderr.setEncoding('utf8').on('data',data => { errors += data })
  for await (const line of createInterface({input:child.stderr})) {
    let event
    try { event = JSON.parse(line) }
    catch {
      // An uncaught error in the fixture, not an event: show all of it once it has exited.
      await exit
      assert.fail('The pilot wrote a line that is not an event:\n'+errors)
    }
    assert.equal(output,'')
    if (event.phase === 'start') {
      assert.deepEqual(event,{trial:event.trial,phase:'start',task:'slug'})
      trials.push(event)
      continue
    }
    assert.deepEqual(event,{trial:trials.at(-1).trial,phase:'end',through:event.through})
    trials.at(-1).through = event.through
    const overrides = [
      {},
      {interventions:[{task:'slug',kind:'assistance',seconds:11}]},
      {through:trials[0].through},
      {interventions:undefined},
      {coverage:'partial'},
    ][trials.length-1]
    const reply = {through:event.through,coverage:'complete',interventions:[],...overrides}
    child.stdin.write(JSON.stringify(reply)+'\n')
  }
  assert.equal((await exit)[0],0)
  const rows = output.trim().split('\n').map(JSON.parse)
  assert.deepEqual(rows.map(r => r.trial),trials.map(t => t.trial))
  assert.equal(new Set(rows.map(r => r.through)).size,5)
  assert.deepEqual(rows.map(r => r.humanSecondsPerStart),[0,11,null,null,null])
  assert.ok(rows.every(r => r.correct && r.provider === 'fixture'))
  assert.ok(rows.every(r=>r.status==='complete' && r.measurementSource==='observer' && r.task==='slug'))
  assert.deepEqual(rows.map(r=>r.pilotStatus),['verified','verified','incomplete','incomplete','incomplete'])
  assert.deepEqual(rows.map(r=>r.interventions?.activeSeconds ?? null),[0,11,null,null,null])
  assert.equal(rows[0].stage,'training')
  assert.deepEqual(rows.slice(1).map(r => r.index),[0,0,1,1])
  const modes = rows.slice(1).map(r => r.mode)
  assert.deepEqual(modes.slice(0,2).sort(),['diagnostic','off'])
  assert.deepEqual(modes.slice(2),modes.slice(0,2).reverse())
})
