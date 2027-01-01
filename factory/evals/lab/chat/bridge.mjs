import { renameSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { readFiles } from '../isolation.mjs'
import { digest, files, hash, parseAnswer, thread } from './policy.mjs'
import { control } from './control.mjs'

// Runs entirely in the networkless guest. Verify the actual plan in Factory's
// worker handoff and the worktree read by its reviewer. Send only proofs.
export function proof(role, prompt) {
  if (role === 'plan') return role
  if (role === 'review') return role + ' ' + digest(readFiles(process.cwd(), files))
  const marker = 'Use this plan within the authorized file list:\n'
  const start = prompt.indexOf(marker)
  const end = prompt.trimEnd().lastIndexOf('\n')
  if (role !== 'worker' || start < 0 || end <= start + marker.length) throw Error('unexpected-request')
  return role + ' ' + hash(prompt.slice(start + marker.length, end))
}

function apply(edits, names = files) {
  for (const name of names) {
    const tmp = '.' + name + '.tmp'
    writeFileSync(tmp, edits[name], { flag: 'wx' })
    renameSync(tmp, name)
  }
}

export async function bridgeEvents(options, role, prompt, slot) {
  const { bridge, recovery } = options
  let message
  if (recovery) {
    const { recover } = await import('./gate.mjs')
    message = recover(options, role, prompt, slot, apply)
    if (Array.isArray(message)) return message
  }
  message ??= proof(role, prompt)
  const socket = createConnection(bridge)
  socket.write(message + '\n')
  let data = ''
  for await (const chunk of socket.setEncoding('utf8')) data += chunk
  const { error, answer, response, receipt } = JSON.parse(data)
  if (error) throw Error(error)
  let text = answer
  if (role === 'worker') {
    const edits = parseAnswer(role, JSON.stringify(answer))
    if (recovery && files.slice(1).some(name => edits[name] !== control[name])) throw Error('invalid-edits')
    apply(edits, recovery ? ['service.mjs'] : files)
    text = 'Edits applied'
  } else if (role === 'review') text = JSON.stringify(answer)
  return [
    { type: 'thread.started', thread_id: thread(response) },
    { type: 'item.completed', item: { type: 'agent_message', text } },
    { type: 'turn.completed', usage: receipt?.total == null ? undefined : {
      input_tokens: receipt.input, cached_input_tokens: receipt.cached, output_tokens: receipt.output,
    } },
  ]
}
