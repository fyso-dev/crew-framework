import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { actionIdentity } from './channel.mjs'
import { learningProof, recoveryLimits, recoveryMode, repairProof, requireDispatch, synthetic } from './policy.mjs'
import { learningPair, requireCapacity } from './study.mjs'

// This helper has no API credentials or model transport. Repeating an
// artifact lookup never repeats a provider operation.
const env = process.env
const base = join(env.RUNNER_TEMP, 'lab-wire')
const done = join(base, 'done')
const [mode, index] = process.argv.slice(2)
const output = (key, value) => appendFileSync(env.GITHUB_OUTPUT, key + '=' + value + '\n')
const pending = state => appendFileSync(env.GITHUB_ENV, 'LAB_PENDING=' + state + '\n')

async function wait(path) {
  const until = performance.now() + 135000
  while (!existsSync(path)) {
    if ((path !== done && existsSync(done) && !existsSync(path)) || performance.now() > until) throw Error()
    await delay(200)
  }
}

async function relay() {
  const identity = actionIdentity(env)
  const side = env.LAB_SIDE
  if (mode === 'verify') {
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
    if (git('rev-parse', 'HEAD') !== env.LAB_TRUSTED_SHA || git('status', '--porcelain')) throw Error()
    if (env.LAB_MODE === 'groq') {
      requireDispatch(env)
      requireCapacity(env)
      if (git('rev-parse', 'refs/remotes/origin/main') !== env.GITHUB_SHA) throw Error()
    }
    synthetic()
    const pair = learningPair(env)
    if (pair) learningProof(pair)
    if (recoveryMode(env)) repairProof('')
    mkdirSync(base, { mode: 0o700 })
    return
  }
  if (mode === 'stop') {
    writeFileSync(join(base, 'stop'), 'stop')
    return
  }
  if (mode === 'finish') {
    await wait(done)
    if (readFileSync(done, 'utf8').trim() !== '0') throw Error()
    return
  }
  if (!['factory', 'provider'].includes(side) || !/^[1-7]$/.test(index) ||
      (recoveryMode(env) && Number(index) > recoveryLimits.calls)) throw Error()
  const name = from => 'tmp-' + identity + '-' + from + '-' + index + '.bin'
  const peer = name(side === 'factory' ? 'provider' : 'factory')
  const incoming = join(base, 'download-' + index)
  if (mode === 'send') {
    const path = join(base, 'out', name(side))
    await wait(path)
    output('path', path)
  } else if (mode === 'route') {
    appendFileSync(env.GITHUB_ENV, 'LAB_PEER=' + peer + '\nLAB_INCOMING=' + incoming + '\n')
    pending('yes')
  } else if (mode === 'collect') {
    const outcome = env.LAB_DOWNLOAD_OUTCOME
    const target = join(base, 'in', peer)
    if (env.LAB_PENDING !== 'yes' || env.LAB_PEER !== peer || env.LAB_INCOMING !== incoming || existsSync(target) ||
        !['success', 'failure'].includes(outcome) || !/^[0-6]$/.test(process.argv[4])) throw Error()
    const entries = existsSync(incoming) ? readdirSync(incoming) : []
    // A transient lookup failure with no local bytes uses the existing
    // polling budget. A failed download with any bytes is never consumed.
    if (entries.length === 0) {
      const poll = Number(process.argv[4])
      const ms = [2000, 6000, 15000, 22000, 30000, 40000][poll]
      if (!ms || existsSync(done)) throw Error()
      if (outcome === 'failure') console.log('Artefacto sin descargar. Se repetirá solo la lectura de esta etapa.')
      await delay(ms)
      return
    }
    if (outcome !== 'success' || entries.length !== 1) throw Error()
    const file = join(incoming, entries[0])
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.size === 0 || stat.size > 128 * 1024) throw Error()
    mkdirSync(join(base, 'in'), { mode: 0o700, recursive: true })
    // Atomically publish the verified frame. Never replace an earlier one.
    linkSync(file, target)
    unlinkSync(file)
    pending('no')
  } else throw Error()
}

relay().catch(error => {
  console.error(error.message === 'capacity-unconfirmed' ?
    'Falta una medición reciente para el par completo de memoria. No se inició la inferencia.' :
    'No se verificó la revisión o el intercambio de esta etapa. Conservá los recibos sin relanzar.')
  process.exitCode = 2
})
