import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { actionIdentity, channel, serve } from './channel.mjs'
import { groq, observe, paced } from './groq.mjs'
import { learningProof, limits, recoveryLimits, recoveryMode, repairProof, requireDispatch, revisions, synthetic } from './policy.mjs'
import { learningPair, requireCapacity } from './study.mjs'
import { broker, reason } from './protocol.mjs'

// The provider runner never imports or runs a generated solution. The only
// checked-out code used for live requests comes from the reviewed main SHA.
async function provideAnswers(env, dir) {
  const wire = channel(join(env.RUNNER_TEMP, 'lab-wire'), 'provider', env)
  synthetic()
  const recovery = recoveryMode(env)
  const pair = learningPair(env)
  if (pair) learningProof(pair)
  if (recovery) repairProof('')
  let provide
  if (env.LAB_MODE === 'groq') {
    requireDispatch(env)
    requireCapacity(env)
    const send = paced(groq(env.GROQ_API_KEY))
    delete env.GROQ_API_KEY
    const policy = recovery ? recoveryLimits : limits
    provide = record => broker(send, record, (reply, stage, row) => observe(reply, stage, row, policy), recovery, null, pair)
  } else {
    const { loadCases } = await import('../../lib/harness.mjs')
    const { here, revision } = await import('../isolation.mjs')
    const { fixture } = await import('./fixture.mjs')
    const [item] = loadCases(join(here, 'cases'), ['reservas'])
    const answer = fixture(item, revision(process.cwd(), revisions.candidate), recovery ? 'recovery' : 'reference')
    provide = record => broker(answer, record, null, recovery, null, pair)
  }
  await serve(wire, provide, (row, event) => {
    // Strictly typed observations only. Retain indeterminate reservations
    // even if the consumer dies before acknowledging its answer.
    writeFileSync(join(dir, 'api-' + row.index + '.' + event + '.json'), JSON.stringify(row) + '\n',
      { flag: 'wx', flush: true, mode: 0o600 })
  }, recovery)
}

async function main(env) {
  const run = actionIdentity(env, 'provider')
  const dir = join(env.RUNNER_TEMP, 'lab-provider')
  mkdirSync(dir, { mode: 0o700 })
  let outcome = 'completed'
  try {
    await provideAnswers(env, dir)
  } catch (error) {
    outcome = reason(error)
    throw error
  } finally {
    writeFileSync(join(dir, 'api-status.json'), JSON.stringify({ run, outcome }) + '\n',
      { flag: 'wx', flush: true, mode: 0o600 })
  }
}

main(process.env).catch(error => {
  console.error('Adaptador · ' + reason(error) + '. Revisá los recibos antes de continuar.')
  process.exitCode = 2
})
