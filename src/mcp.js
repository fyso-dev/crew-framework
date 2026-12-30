import { fork } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { maxGoal, readRequests, validateGoal } from './request.js'
import { validateId } from './run-state.js'

const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const id = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' }

const tools = [{
  name: 'crew_status',
  description: 'Read the Crew tasks requested through this server: status, stage, reason and pull request. Pass task to also read its goal, files, criteria and plan. A task in review is not merged or released.',
  inputSchema: { type: 'object', properties: { task: { ...id, description: 'Task key.' } }, additionalProperties: false },
  annotations: { readOnlyHint: true },
}, {
  name: 'crew_start',
  description: 'Request development work. Use it only when a person asks for that work. Crew proposes files and criteria, then a plan, and waits for a person to approve them in a terminal. There is no tool to approve.',
  inputSchema: {
    type: 'object',
    properties: {
      task: { ...id, description: 'New short key, such as app-42.' },
      goal: { type: 'string', minLength: 1, maxLength: maxGoal, description: 'What to do and how to know it is done. Never include credentials or personal data.' },
    },
    required: ['task', 'goal'], additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
}]

// The request outlives this server, which ends with the session of its client.
function launch({ root, config, task, goal }) {
  return new Promise((resolve, reject) => {
    const child = fork(cli, ['request', config, task, '-'], {
      cwd: root, detached: true, stdio: ['pipe', 'ignore', 'ignore', 'ipc'],
    })
    let settled = false
    const settle = (action, value) => {
      if (settled) return
      settled = true
      if (child.connected) child.disconnect()
      child.unref()
      action(value)
    }
    child.stdin.on('error', () => {})
    child.once('message', ({ accepted, error }) => accepted ? settle(resolve) : settle(reject, new Error(error)))
    child.once('error', () => settle(reject, new Error('No se pudo iniciar Crew')))
    child.once('exit', () => settle(reject, new Error('Crew terminó sin aceptar el pedido')))
    child.stdin.end(goal)
  })
}

async function call({ directory, root, config }, { name, arguments: input = {} }) {
  const tool = tools.find(item => item.name === name)
  const { properties, required = [] } = tool.inputSchema
  if (input === null || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !Object.hasOwn(properties, key)) || required.some(key => !Object.hasOwn(input, key))) {
    throw new Error('Argumentos inválidos para ' + name)
  }
  const { task } = input
  if (task !== undefined) validateId(task)
  if (name === 'crew_status') {
    const rows = await readRequests(directory, task)
    if (task !== undefined && !rows.length) throw new Error('No hay un pedido con esa clave')
    return { tasks: rows }
  }
  await launch({ root, config, task, goal: validateGoal(input.goal) })
  return { task, status: 'scoping', next: 'Consultá crew_status. Una persona debe aprobar el alcance y el plan.' }
}

async function respond(options, { method, params }) {
  switch (method) {
    case 'initialize': return {
      protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
      capabilities: { tools: {} },
      serverInfo: { name: 'crew-factory', version: JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version },
    }
    case 'ping': return {}
    case 'tools/list': return { tools }
    case 'tools/call': {
      if (!tools.some(tool => tool.name === params?.name)) throw Object.assign(new Error('Unknown tool'), { code: -32602 })
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await call(options, params)) }] }
      } catch (error) {
        return { content: [{ type: 'text', text: error.message }], isError: true }
      }
    }
  }
  throw Object.assign(new Error('Method not found'), { code: -32601 })
}

export async function serveMcp(options, { input = process.stdin, output = process.stdout } = {}) {
  const send = message => output.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  const pending = new Set()
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (!line.trim()) continue
    let message
    try {
      message = JSON.parse(line)
    } catch {
      send({ id: null, error: { code: -32700, message: 'Parse error' } })
      continue
    }
    if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      // Responses are ignored: this server sends no requests.
      if (message?.method !== undefined || message?.jsonrpc !== '2.0') send({ id: null, error: { code: -32600, message: 'Invalid Request' } })
      continue
    }
    if (message.id === undefined) continue
    if (typeof message.id !== 'string' && !Number.isInteger(message.id)) {
      send({ id: null, error: { code: -32600, message: 'Invalid Request' } })
      continue
    }
    const work = respond(options, message).then(
      result => send({ id: message.id, result }),
      error => send({ id: message.id, error: { code: error.code ?? -32603, message: error.code ? error.message : 'Internal error' } }),
    ).finally(() => pending.delete(work))
    pending.add(work)
  }
  await Promise.all(pending)
}
