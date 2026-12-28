import { spawn } from 'node:child_process'
import { changedFiles, createWorkspace } from './git.js'

const modelsByProvider = new Map([
  ['codex', ['gpt-6.2-sol', 'gpt-6-luna']],
  ['claude', ['sonnet', 'opus', 'haiku']],
])

function validPath(file) {
  return typeof file === 'string' && !/[\\\x00-\x1f:]/.test(file) &&
    file.split('/').every(part => !['', '.', '..', '.git'].includes(part.toLowerCase()))
}

function validCommand(command) {
  return Array.isArray(command) && command.length > 0 &&
    command.every(arg => typeof arg === 'string' && !arg.includes('\0')) &&
    command[0].trim().length > 0
}

function validate(task) {
  if (typeof task?.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(task.id)) {
    throw new Error('Invalid task id')
  }
  if (typeof task.title !== 'string' || !task.title.trim()) throw new Error('Missing task title')
  if (!Array.isArray(task.files) || !task.files.length || !task.files.every(validPath)) {
    throw new Error('Expected relative file paths in task.files')
  }
  if (!Array.isArray(task.checks) || !task.checks.length || !task.checks.every(validCommand)) {
    throw new Error('Expected at least one command in task.checks')
  }
}

function checkScope(workspace, allowed, log) {
  const files = changedFiles(workspace)
  log({ type: 'scope', files })
  const unexpected = files.filter(file => !allowed.has(file))
  if (unexpected.length) throw new Error('Out of scope: ' + unexpected.join(', '))
  if (!files.length) throw new Error('No changes to review')
  return files
}

function check(cwd, [program, ...args]) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8')
      stream.on('data', text => { output = (output + text).slice(-4096) })
    }
    child.on('error', reject)
    child.on('close', (code, signal) => {
      if (code === 0) resolve(output)
      else reject(new Error('Check failed: ' + program + ' (' + (signal || code) + ')\n' + output))
    })
  })
}

export async function runTask({ root, task, agent, log }) {
  validate(task)
  const provider = task.provider === undefined ? 'codex' : task.provider
  const models = modelsByProvider.get(provider)
  if (!models) throw new Error('Proveedor inválido. Usá codex o claude.')
  const model = task.model === undefined ? models[0] : task.model
  if (!models.includes(model)) {
    const name = provider === 'codex' ? 'Codex' : 'Claude'
    throw new Error('Modelo de ' + name + ' inválido. Usá ' + models.join(', ') + '.')
  }
  log({ type: 'plan', title: task.title, files: task.files, checks: task.checks, provider, model })
  const allowed = new Set(task.files)
  const workspace = createWorkspace(root, task.id)
  const { cwd, branch } = workspace
  log({ type: 'workspace', cwd, branch })
  await agent({ cwd, task: structuredClone({ ...task, provider, model }), log })
  let files = checkScope(workspace, allowed, log)
  for (const command of task.checks) {
    log({ type: 'check', command })
    const output = await check(cwd, command)
    files = checkScope(workspace, allowed, log)
    log({ type: 'checked', command, output })
  }
  return { cwd, branch, files }
}
