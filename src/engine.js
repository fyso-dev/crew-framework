import { spawnGroup } from './process-group.js'
import { captureCandidate, requireSameCandidate } from './candidate.js'
import { createWorkspace } from './git.js'
import { resolveAgent, resolveWorkflow } from './workflow.js'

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

function snapshot(workspace, allowed, log) {
  const captured = captureCandidate(workspace)
  const { files } = captured
  log({ type: 'scope', files })
  const unexpected = files.filter(file => !allowed.has(file))
  if (unexpected.length) throw new ScopeError(unexpected)
  return captured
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
  const { id, title, files, checks } = task
  if (task.workflow === undefined) {
    return { id, title, files, checks, ...resolveAgent(task) }
  }
  if (task.provider !== undefined || task.model !== undefined) {
    throw new Error('Configurá el proveedor y modelo en workflow.worker')
  }
  const workflow = resolveWorkflow(task.workflow)
  return { id, title, files, checks, ...workflow.worker, workflow }
}

export function logPlan(task, log) {
  const { title, files, checks, provider, model, workflow } = task
  log({ type: 'plan', title, files, checks, provider, model, ...(workflow && { workflow }) })
}

export async function runAttempt({ task, workspace, agent, log, control, checkInterruption = () => {}, onVerifying }) {
  const allowed = new Set(task.files)
  const { cwd, branch } = workspace
  checkInterruption()
  await agent({ cwd, task: structuredClone(task), log, control })
  checkInterruption()
  onVerifying?.()
  const expected = snapshot(workspace, allowed, log)
  const { candidate, files } = expected
  if (!files.length) throw new Error('No changes to review')
  for (const command of task.checks) {
    checkInterruption()
    log({ type: 'check', command, candidate })
    requireSameCandidate(expected, captureCandidate(workspace))
    const output = await check(cwd, command, control)
    checkInterruption()
    requireSameCandidate(expected, snapshot(workspace, allowed, log))
    log({ type: 'checked', command, output, candidate })
  }
  requireSameCandidate(expected, captureCandidate(workspace))
  return { cwd, branch, ...expected }
}

export async function runTask({ root, task, agent, log }) {
  task = resolveTask(task)
  if (task.workflow) throw new Error('Las tareas con workflow requieren el supervisor de Crew')
  logPlan(task, log)
  const workspace = createWorkspace(root, task.id)
  log({ type: 'workspace', cwd: workspace.cwd, branch: workspace.branch })
  const { cwd, branch, files, candidate } = await runAttempt({ task, workspace, agent, log })
  return { cwd, branch, files, candidate }
}
