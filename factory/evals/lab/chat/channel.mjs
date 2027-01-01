import { createCipheriv, createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from 'node:crypto'
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { limits, recoveryLimits, recoveryMode, requireDispatch } from './policy.mjs'
import { reason } from './protocol.mjs'
import { learningPair } from './study.mjs'

// The two runners have ephemeral X25519 keys. The only cleartext request
// is the fixed smoke handshake. Neither the link key nor the provider key
// goes through Actions outputs. Artifact origin is scoped to this run.
function pack(key, name, data) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(name))
  const payload = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), payload])
}

function unpack(key, name, bytes) {
  const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
  cipher.setAAD(Buffer.from(name))
  cipher.setAuthTag(bytes.subarray(12, 28))
  return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]))
}

export function actionIdentity(env, side) {
  recoveryMode(env)
  if (env.LAB_MODE === 'groq') requireDispatch(env)
  else if (env.LAB_MODE !== 'offline' || env.GITHUB_EVENT_NAME !== 'pull_request') throw Error('untrusted-dispatch')
  if (side && (env.LAB_SIDE !== side || (env.LAB_MODE === 'groq' && env.GITHUB_JOB !== side) ||
      ((side !== 'provider' || env.LAB_MODE !== 'groq') && 'GROQ_API_KEY' in env))) throw Error('untrusted-dispatch')
  if (!/^[1-9]\d*$/.test(env.GITHUB_RUN_ID) || !/^[1-9]\d*$/.test(env.GITHUB_RUN_ATTEMPT) ||
      !/^[0-9a-f]{40}$/.test(env.LAB_TRUSTED_SHA)) throw Error('untrusted-dispatch')
  const pair = learningPair(env)
  return env.GITHUB_RUN_ID + '-' + env.GITHUB_RUN_ATTEMPT + '-' + env.LAB_TRUSTED_SHA +
    (pair ? '-learning-' + pair : recoveryMode(env) ? '-recovery' : '')
}

export function channel(dir, side, env) {
  const identity = actionIdentity(env, side)
  const cap = recoveryMode(env) ? recoveryLimits.calls : limits.calls
  if (!['factory', 'provider'].includes(side)) throw Error('channel-unconfirmed')
  const pair = generateKeyPairSync('x25519')
  const publicBytes = pair.publicKey.export({ type: 'spki', format: 'der' })
  let key
  const peer = side === 'factory' ? 'provider' : 'factory'
  const label = (from, slot) => 'tmp-' + identity + '-' + from + '-' + slot + '.bin'
  const out = join(dir, 'out')
  mkdirSync(out, { mode: 0o700, recursive: true })
  let sent = 0
  let received = 0
  function send(data) {
    if (++sent > cap) throw Error('unexpected-request')
    const name = label(side, sent)
    const path = join(out, name)
    const hello = sent === 1 && side === 'factory'
    if (hello && (data.message !== 'smoke' || data.arm !== 'smoke' ||
        !/^[0-9a-f]{64}$/.test(data.manifest))) throw Error('unexpected-request')
    const payload = hello ? Buffer.from(data.manifest) : pack(key, name, data)
    const frame = sent === 1 ? Buffer.concat([publicBytes, payload]) : payload
    writeFileSync(path + '.partial', frame, { mode: 0o600, flag: 'wx' })
    linkSync(path + '.partial', path)
  }
  async function receive() {
    if (++received > cap) throw Error('unexpected-request')
    const name = label(peer, received)
    const file = join(dir, 'in', name)
    const end = performance.now() + 185000
    while (!existsSync(file)) {
      if (performance.now() > end || existsSync(join(dir, 'stop'))) throw Error('channel-unconfirmed')
      await delay(100)
    }
    try {
      const stat = lstatSync(file)
      if (!stat.isFile() || stat.size > 128 * 1024) throw Error()
      let bytes = readFileSync(file)
      if (received === 1) {
        const publicKey = createPublicKey({ key: bytes.subarray(0, publicBytes.length), format: 'der', type: 'spki' })
        const shared = diffieHellman({ privateKey: pair.privateKey, publicKey })
        key = Buffer.from(hkdfSync('sha256', shared, identity, 'crew-lab-v1', 32))
        bytes = bytes.subarray(publicBytes.length)
        if (side === 'provider') return { manifest: bytes.toString(), arm: 'smoke', message: 'smoke' }
      }
      return unpack(key, name, bytes)
    } catch {
      throw Error('channel-unconfirmed')
    }
  }
  return { send, receive }
}

// The consumer never receives credentials. The only outbound data are the
// sealed experiment ID, the arm and a fixed stage with an optional digest.
export function client(link, manifest, record) {
  let calls = 0
  async function exchange(arm, message) {
    link.send({ manifest, arm, message })
    const reply = await link.receive()
    if (reply.manifest !== manifest) throw Error('channel-unconfirmed')
    return reply
  }
  async function invoke(arm, message) {
    const claim = { index: ++calls, arm, stage: message.split(' ')[0] }
    record(claim, 'claim')
    const { error, result, receipt } = await exchange(arm, message)
    if (!receipt || Object.keys(claim).some(k => receipt[k] !== claim[k])) throw Error('channel-unconfirmed')
    record(receipt, 'result')
    if (error || receipt.outcome !== 'ok') throw Error(reason({ message: error }))
    if (result?.response !== receipt.response) throw Error('channel-unconfirmed')
    return { ...result, receipt }
  }
  async function finish(arm, outcome) {
    if (outcome === 'check-exhausted' && !(await exchange(arm, 'skip-review')).skipped) {
      throw Error('channel-unconfirmed')
    }
  }
  return { invoke, finish }
}

// A fixed four- or seven-slot protocol, even if a failed visible check precludes a
// review. A skipped review consumes no call and cannot count as approval.
export async function serve(link, createBroker, persist, recovery = false) {
  let manifest
  let receipt
  const provider = createBroker((row, event) => {
    persist({ manifest, ...row }, event)
    receipt = { ...row }
  })
  const cap = recovery ? recoveryLimits.calls : limits.calls
  for (let slot = 1; slot <= cap; slot++) {
    const packet = await link.receive()
    manifest ??= packet.manifest
    const arm = slot === 1 ? 'smoke' : slot <= 4 && !recovery ? 'baseline' : 'candidate'
    const review = slot === 4 || slot === 7
    receipt = null
    try {
      if (packet.arm !== arm || typeof manifest !== 'string' || !/^[0-9a-f]{64}$/.test(manifest) ||
          packet.manifest !== manifest || typeof packet.message !== 'string') throw Error('unexpected-request')
      if (review && packet.message === 'skip-review') {
        provider.finish(arm, 'check-exhausted')
        link.send({ manifest, skipped: true })
        continue
      }
      const { answer, response } = await provider.invoke(arm, packet.message)
      if (review) provider.finish(arm, 'reviewed')
      link.send({ manifest, result: { answer, response }, receipt })
    } catch (error) {
      link.send({ manifest, error: reason(error), receipt })
      throw error
    }
  }
}
