import { spawnGroup } from './process-group.js'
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

export class ScopeError extends Error {
  constructor(files) {
    super('Out of scope: ' + files.join(', '))
    this.files = files
  }
}

function checkScope(workspace, allowed, log) {
  const files = changedFiles(workspace)
  log({ type: 'scope', files })
  const unexpected = files.filter(file => !allowed.has(file))
  if (unexpected.length) throw new ScopeError(unexpected)
  if (!files.length) throw new Error('No changes to review')
  return files
}

async function check(cwd, [program, ...args], control) {
  const { child, completion } = spawnGroup(program, args, { cwd, withStderr: true, control })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8')
    stream.on('data', text => { output = (output + text).slice(-4096) })
  }
  const { code, signal, error } = await completion
  control?.signal.throwIfAborted()
  if (code !== 0) throw new Error('Check failed: ' + program + ' (' + (error ?? signal ?? code) + ')\n' + output)
  return output
}

export function resolveTask(task) {
  validate(task)
  const provider = task.provider === undefined ? 'codex' : task.provider
  const models = modelsByProvider.get(provider)
  if (!models) throw new Error('Proveedor inválido. Usá codex o claude.')
  const model = task.model === undefined ? models[0] : task.model
  if (!models.includes(model)) {
    const name = provider === 'codex' ? 'Codex' : 'Claude'
    throw new Error('Modelo de ' + name + ' inválido. Usá ' + models.join(', ') + '.')
  }
  return { id: task.id, title: task.title, files: task.files, checks: task.checks, provider, model }
}

export function logPlan(task, log) {
  const { title, files, checks, provider, model } = task
  log({ type: 'plan', title, files, checks, provider, model })
}

export async function runAttempt({ task, workspace, agent, log, control, checkInterruption = () => {} }) {
  const allowed = new Set(task.files)
  const { cwd, branch } = workspace
  checkInterruption()
  await agent({ cwd, task: structuredClone(task), log, control })
  checkInterruption()
  let files = checkScope(workspace, allowed, log)
  for (const command of task.checks) {
    checkInterruption()
    log({ type: 'check', command })
    const output = await check(cwd, command, control)
    checkInterruption()
    files = checkScope(workspace, allowed, log)
    log({ type: 'checked', command, output })
  }
  return { cwd, branch, files }
}

export async function runTask({ root, task, agent, log }) {
  task = resolveTask(task)
  logPlan(task, log)
  const workspace = createWorkspace(root, task.id)
  log({ type: 'workspace', cwd: workspace.cwd, branch: workspace.branch })
  return runAttempt({ task, workspace, agent, log })
}
