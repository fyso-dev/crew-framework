import {constants} from 'node:fs'
import {lstat, open} from 'node:fs/promises'
import {basename, dirname, resolve} from 'node:path'
import {liveTail} from '../tools/live-log.mjs'
import {codexThreadId} from '../tools/state-root.mjs'
import {identityPattern as identityPart, projectSessionNames} from './operator.mjs'
import {taskOwners} from './flow-policy.mjs'

export const maxBytes = 512 * 1024
export const row = /^(\S+) {2}(\S+) {2}(\S+) {2}(\S+) {2}(.*)$/

export async function recentLines(log, {privateFile = false} = {}) {
  // live.log continues from its previous segment; every other log is one file.
  if (basename(log) === 'live.log') {
    const tail = await liveTail(dirname(log),maxBytes,{privateFile})
      .catch(error => { if (error.code === 'ENOENT') return {text:''}; throw error })
    const lines = tail.text.split('\n')
    if (tail.truncated) lines.shift()
    lines.pop()
    return lines
  }
  let file
  try { file = await open(log, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) }
  catch (error) { if (error.code === 'ENOENT') return []; throw error }
  try {
    const stat = await file.stat()
    if (!stat.isFile()) throw new Error('Expected a regular log file')
    if (privateFile && (stat.nlink !== 1 || (stat.mode & 0o077))) return []
    const start = Math.max(0, stat.size - maxBytes)
    const buffer = Buffer.alloc(stat.size - start)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start)
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n')
    if (start) lines.shift()
    lines.pop()
    return lines
  } finally { await file.close() }
}

export async function projectBindings(state) {
  const bindings = new Map()
  const directory = resolve(state,'sessions')
  if (!(await lstat(directory).catch(() => null))?.isDirectory()) return bindings
  const lines = await recentLines(resolve(directory,'codex-links.jsonl'), {privateFile:true}).catch(() => [])
  for (const line of lines) {
    let binding
    try { binding = JSON.parse(line) } catch { continue }
    if (typeof binding?.id !== 'string' || !codexThreadId.test(binding.id) ||
        typeof binding.session !== 'string' || !identityPart.test(binding.session) ||
        typeof binding.agent !== 'string' || !identityPart.test(binding.agent) ||
        typeof binding.started !== 'string' || !Number.isFinite(Date.parse(binding.started))) continue
    const id = binding.id.toLowerCase()
    const prior = bindings.get(id)
    if (prior === null) continue
    if (prior && (prior.session !== binding.session || prior.agent !== binding.agent)) {
      bindings.set(id,null)
      continue
    }
    if (prior) prior.starts.add(binding.started)
    else bindings.set(id,{id,session:binding.session,agent:binding.agent,starts:new Set([binding.started])})
  }
  for (const [id, binding] of bindings) if (!binding) bindings.delete(id)
  return bindings
}

// Resolve from project records only. Never turn a browser/MCP argument into
// proof of ownership by adding it to the catalog before looking it up.
export async function operatorTask(state, task, markers=[]) {
  if (typeof task !== 'string' || !identityPart.test(task))
    throw Object.assign(Error('Invalid task'),{status:400})
  const [owners, names, bindings, lines] = await Promise.all([
    taskOwners(state),projectSessionNames(state),projectBindings(state),recentLines(resolve(state,'live.log')),
  ])
  const key = owners.key(task)
  const observed = new Set([...names,...owners.tasks,...markers.map(event=>event.session)])
  for (const {session} of bindings.values()) observed.add(session)
  for (const line of lines.slice(-2000)) {
    const match = row.exec(line)
    if (match && (match[4]!=='say' || /^MODEL \S+ MESSAGE /.test(match[5]))) observed.add(match[2])
  }
  if (!observed.has(task) && (key!==task || ![...observed].some(name=>identityPart.test(name) && owners.key(name)===key)))
    throw Object.assign(Error('Unknown task in this project'),{status:404})
  return key
}
