import { lstatSync, realpathSync } from 'node:fs'
import { basename, resolve, sep } from 'node:path'
import { spawnGroup } from './process-group.js'
import { captureCandidate, requireSameCandidate } from './candidate.js'
import { noChangeMarker, validateRolePrompts } from './agent-process.js'
import { checkOutputCollector } from './check-output.js'
import { plainOutput, redactOutput } from './redact.js'
import { validateDelivery } from './delivery.js'
import { validatePullRequest } from './pull-request.js'
import { createWorkspace } from './git.js'
import { trackScopeBoundary, trackUnchangedInputs } from './scope-monitor.js'
import { networkPolicy, resolveAgent, resolveWorkflow } from './workflow.js'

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
  // A pull request can be validated even when the policy lets nobody edit it.
  if (!Array.isArray(task.files) || (!task.files.length && task.pullRequest === undefined) || !task.files.every(validPath)) {
    throw new Error('Expected relative file paths in task.files')
  }
  if (!Array.isArray(task.checks) || !task.checks.length || !task.checks.every(validCommand)) {
    throw new Error('Expected at least one command in task.checks')
  }
  if (task.setup !== undefined &&
      (!Array.isArray(task.setup) || !task.setup.length || !task.setup.every(validCommand))) {
    throw new Error('task.setup debe ser una lista no vacía de comandos')
  }
}

// Setup and checks decide what a worker may not edit.
export const controlCommands = ({ setup = [], checks }) => [...setup, ...checks]

export class ScopeError extends Error {
  constructor(files) {
    super('Out of scope: ' + files.join(', '))
    this.files = files
  }
}

// An allowed path can become a link during the work. Its target must stay in the worktree.
export function linksOutside(cwd, file) {
  const path = resolve(cwd, file)
  try {
    if (!lstatSync(path).isSymbolicLink()) return false
  } catch (error) {
    // The path was deleted, or a file replaced its directory.
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return false
    throw error
  }
  try {
    return !realpathSync(path).startsWith(realpathSync(cwd) + sep)
  } catch {
    // A missing target can still sit behind another link, so its location is unknown.
    return true
  }
}

export function snapshot(workspace, allowed, log) {
  const captured = captureCandidate(workspace)
  const { files } = captured
  log({ type: 'scope', files })
  const unexpected = files.filter(file => !allowed.has(file) || linksOutside(workspace.cwd, file))
  if (unexpected.length) throw new ScopeError(unexpected)
  return captured
}

function failureDiagnostic(captures) {
  const streams = new Map()
  for (const { stream, output } of captures) {
    streams.set(stream, (streams.get(stream) ?? '') + output)
  }
  const outputs = [...streams.values()]
  const matches = pattern => outputs.some(output => pattern.test(output))
  if (matches(/\b(?:AssertionError|ERR_ASSERTION)\b/i)) return 'AssertionError: a test assertion failed.'
  if (matches(/\b(?:MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND)\b/i)) return 'MODULE_NOT_FOUND: a module import failed.'
  if (matches(/\bSyntaxError\b/)) return 'SyntaxError: the check could not parse its input.'
  if (matches(/\bTypeError\b/)) return 'TypeError: the check encountered an invalid value or operation.'
  if (matches(/\bENOENT\b/)) return 'ENOENT: a file or directory was not found.'
  if (matches(/\bENOTDIR\b/)) return 'ENOTDIR: a path component was not a directory.'
  if (matches(/^\s*not ok \d+/m)) return 'not ok: the test runner reported a failing test.'
  return 'The command exited nonzero. Run the referenced check to locate the failure.'
}

function failureExcerpt(captures, allowed, cwd) {
  const diagnostic = failureDiagnostic(captures)
  const partial = new Map()
  for (const { stream, output, startsMidLine } of captures) {
    const lines = (partial.get(stream) ?? (startsMidLine ? ' ' : '')) + output
    partial.set(stream, lines.slice(lines.lastIndexOf('\n') + 1))
    // Consider locations in the order their terminating newlines arrived.
    for (const [, file, line, column] of lines.matchAll(/(?:^|\n)test at ([^\p{Cc}\p{Cf}\p{Zl}\p{Zp}:]+):([1-9][0-9]{0,5}):([1-9][0-9]{0,5})(?=\r?\n)/gu)) {
      if (validPath(file) && allowed.has(file)) return diagnostic + ' test at ' + file + ':' + line + ':' + column
    }
  }
  // Keep only locations that map unambiguously to the approved file list.
  for (const stream of new Set(captures.map(chunk => chunk.stream))) {
    const chunks = captures.filter(chunk => chunk.stream === stream)
    const output = (chunks[0].startsMidLine ? ' ' : '') + chunks.map(chunk => chunk.output).join('')
    for (const [, importer] of output.matchAll(/(?:^|\n)[ \t]*Error \[ERR_MODULE_NOT_FOUND\]: [^\r\n]+ imported from ([^\r\n]+)\r?\n/gu)) {
      const path = importer.startsWith(cwd + sep) ? importer.slice(cwd.length + 1) : ''
      if (validPath(path) && allowed.has(path)) return diagnostic + ' Importing file: ' + path
    }
    for (const [, path] of output.matchAll(/(?:^|\n)[ \t]*FAIL[ \t]+([^\s\p{Cc}\p{Cf}:]+)(?:[ \t]+[^\n]*)?\r?\n/gu)) {
      if (!validPath(path)) continue
      const matches = [...allowed].filter(file => file === path || file.endsWith('/' + path))
      if (matches.length === 1) return diagnostic + ' Failing suite: ' + matches[0]
    }
  }
  return diagnostic
}

// npm's own error line. A test that quotes it inside other text does not match.
const environmentLine = /^npm (?:error|ERR!) code (ENOTCACHED|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|E401|E403)\r?$/m

// Only the matched code leaves this function, never the output around it.
function environmentCode(tails) {
  for (const tail of tails) {
    // A clipped tail starts mid-line, so its first line cannot count.
    const lines = tail.length > 4096 ? tail.slice(tail.indexOf('\n') + 1) : tail
    const code = environmentLine.exec(lines)?.[1]
    if (code) return code
  }
}

export function environmentMessage({ checkNumber, environment }) {
  return 'El control ' + checkNumber + ' falló por un problema del entorno (npm ' + environment +
    ': dependencias, red o autenticación), no por el cambio de código. Corregí el entorno'
}

function captureRepairStream(stream, capture) {
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
  const validator = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true })
  stream.on('data', bytes => {
    let output = ''
    for (let start = 0; start < bytes.length;) {
      const newline = bytes.indexOf(0x0a, start)
      const end = newline === -1 ? bytes.length : newline + 1
      const fragment = bytes.subarray(start, end)
      const options = { stream: newline === -1 }
      const text = decoder.decode(fragment, options)
      try {
        validator.decode(fragment, options)
        output += text
      } catch {
        // Keep the capture length while making this line ineligible for a location.
        output += text.replaceAll('\uFFFD', '\0')
      }
      start = end
    }
    if (output) capture(output)
  })
  stream.on('end', () => {
    const tail = decoder.decode()
    if (tail) capture(tail)
  })
}

async function check(cwd, [program, ...args], control, collectOutput, repairChecks) {
  const { child, completion } = spawnGroup(program, args, { cwd, withStderr: true, control })
  let capturedLength = 0
  const captures = []
  // Each stream keeps its own tail, so the other one cannot push an npm error out of it.
  const tails = new Map()
  const collector = checkOutputCollector()
  for (const stream of [child.stdout, child.stderr]) {
    if (collectOutput) {
      let startsMidLine = false
      const capture = text => {
        if (repairChecks) collector.add(stream, text)
        tails.set(stream, ((tails.get(stream) ?? '') + text).slice(-4097))
        captures.push({ stream, output: text, startsMidLine })
        startsMidLine = !text.endsWith('\n')
        capturedLength += text.length
        while (capturedLength > 4096) {
          const first = captures[0]
          const discard = Math.min(capturedLength - 4096, first.output.length)
          capturedLength -= discard
          if (discard === first.output.length) captures.shift()
          else {
            first.startsMidLine = first.output[discard - 1] !== '\n'
            first.output = first.output.slice(discard)
          }
        }
      }
      if (repairChecks) captureRepairStream(stream, capture)
      else stream.setEncoding('utf8').on('data', capture)
    } else {
      stream.resume()
    }
  }
  const { code, signal, error } = await completion
  control?.signal.throwIfAborted()
  const output = captures.map(chunk => chunk.output).join('')
  // A numeric exit from the guard itself is not an exit from the check.
  return { code, signal, error, output, captures, tails: [...tails.values()], reported: child.exitCode === null,
    failureOutput: () => collector.result([child.stdout, child.stderr]) }
}

export function resolveTask(task) {
  validate(task)
  const { id, title, files, checks, setup } = task
  if (task.workflow === undefined && setup !== undefined) throw new Error('setup requires a workflow')
  const rolePrompts = validateRolePrompts(task.rolePrompts)
  const { context } = task
  if (context !== undefined &&
      (typeof context !== 'string' || !context.trim() || Buffer.byteLength(context, 'utf8') > 12000 || context.includes('\0'))) {
    throw new Error('context debe ser texto no vacío de hasta 12000 bytes UTF-8 y sin caracteres nulos')
  }
  if (task.compressContext !== undefined && typeof task.compressContext !== 'boolean')
    throw new Error('compressContext debe ser booleano')
  if (task.persistCodexSessions !== undefined && typeof task.persistCodexSessions !== 'boolean')
    throw new Error('persistCodexSessions debe ser booleano')
  const instructions = {
    ...(rolePrompts && { rolePrompts }),
    ...(context !== undefined && { context }),
    ...(task.compressContext !== undefined && { compressContext: task.compressContext }),
    ...(task.persistCodexSessions !== undefined && { persistCodexSessions: task.persistCodexSessions }),
  }
  if (task.workflow === undefined) {
    if (Object.hasOwn(task, 'delivery')) throw new Error('Delivery requires a workflow')
    if (Object.hasOwn(task, 'pullRequest')) throw new Error('pullRequest requires a workflow')
    const agent = resolveAgent(task)
    return { id, title, files, checks, ...agent, ...networkPolicy(agent.provider, task.network), ...instructions }
  }
  if (task.provider !== undefined || task.model !== undefined) {
    throw new Error('Configurá el proveedor y modelo en workflow.worker')
  }
  if (task.network !== undefined) throw new Error('Configurá network en workflow.worker')
  const pullRequest = Object.hasOwn(task, 'pullRequest') ? validatePullRequest(task.pullRequest) : undefined
  const workflow = resolveWorkflow(task.workflow, { pullRequest: !!pullRequest })
  const delivery = Object.hasOwn(task, 'delivery') ? validateDelivery(task.delivery) : undefined
  if (delivery?.base === 'crew/' + id) throw new Error('Delivery base must differ from the Crew head')
  if (pullRequest) {
    if (delivery || workflow.blocks || !workflow.flow) {
      throw new Error('pullRequest requiere workflow.flow y no se combina con delivery ni workflow.blocks')
    }
    if (pullRequest.source.branch === 'crew/' + id) throw new Error('La rama del PR no puede ser la rama de Crew')
    if (!files.every(file => pullRequest.source.files.includes(file))) {
      throw new Error('task.files debe estar entre los archivos que cambia el PR')
    }
  }
  const { provider, model } = workflow.worker
  return {
    id, title, files, checks, ...(setup && { setup }), provider, model, workflow, ...instructions,
    ...(delivery && { delivery }), ...(pullRequest && { pullRequest }),
  }
}

export function logPlan(task, log) {
  const { title, files, checks, setup, provider, model, network, workflow, delivery, pullRequest } = task
  log({
    type: 'plan', title, files, checks, ...(setup && { setup }), provider, model, ...(network !== undefined && { network }),
    ...(workflow && { workflow }), ...(delivery && { delivery }), ...(pullRequest && { pullRequest }),
  })
}

// Protected files are compared across every step of an attempt.
export function scopeGuard(workspace, allowed, checkInterruption = () => {}) {
  const boundary = trackScopeBoundary(workspace, allowed)
  return {
    fingerprint: boundary.fingerprint,
    ancestors: boundary.ancestors,
    verify() {
      checkInterruption()
      const unexpected = boundary.advance()
      if (unexpected.length) throw new ScopeError(unexpected)
    },
  }
}

// The worker's last message, fit to be recorded: redacted before it is cut.
export function workerExplanation(message) {
  if (typeof message !== 'string') return
  const text = redactOutput(plainOutput(message)).replace(/\s+/g, ' ').trim()
  return text.length > 1000 ? text.slice(0, 999) + '…' : text || undefined
}

// The evidence above a final CREW_NO_CHANGE_NEEDED line. Without evidence it declares nothing.
export function noChangeEvidence(message) {
  if (typeof message !== 'string') return
  const lines = message.trimEnd().split(/\r?\n/)
  if (lines.pop()?.trim() !== noChangeMarker) return
  return workerExplanation(lines.join('\n'))
}

// An empty result keeps its prefix and shows what the worker, or each worker, said last.
export function noChangesError(...messages) {
  const said = messages.map(({ stage, explanation } = {}) => explanation &&
    (stage ? 'Etapa "' + stage + '": ' : '') + '«' + explanation + '»').filter(Boolean)
  return new Error('No changes to review' + (said.length ? '. Último mensaje del worker: ' + said.join(' ') : ''))
}

// The page shows this message as it is, so it uses neutral Spanish and names no command.
export function noChangeMessage(evidence) {
  return 'El worker indica que no hace falta ningún cambio y espera la decisión de una persona. Evidencia: «' + evidence + '».'
}

// The page shows this message as it is, so it uses neutral Spanish and names no command.
export function idleWorkerMessage(explanation) {
  return 'El worker no cambió nada después del control fallido, así que los controles no se repitieron. ' +
    (explanation ? 'Explicación del worker: «' + explanation + '». ' : 'El worker no dio ninguna explicación. ') +
    'Al reanudar, los controles se repiten sin lanzar otro worker.'
}

export async function runWorker({ task, cwd, agent, log, control, reservation, scope }) {
  try {
    return await agent({ cwd, task: structuredClone(task), log, control, reservation })
  } finally {
    try {
      reservation?.reconcile()
    } finally {
      scope.verify()
    }
  }
}

// The files that differ between two captures of a worktree, by content or by having been written.
function writtenSince(before, after) {
  const stamps = ({ files, stamps }) => new Map(files.map((file, index) => [file, String(stamps?.[index])]))
  const [first, last] = [stamps(before), stamps(after)]
  return [...new Set([...first.keys(), ...last.keys()])].filter(file => first.get(file) !== last.get(file))
}

// Installs what the checks need, once per worktree, before any worker or check.
// It is not review evidence. Returns why it failed, or nothing.
export async function ensureSetup({
  state, store, log, control, checkInterruption = () => {}, scope, runCheck = action => action(),
}) {
  const { task, workspace } = state
  if (!task.setup || state.setupReady) return
  const guard = scope ?? scopeGuard(workspace, new Set(task.files), checkInterruption)
  const before = captureCandidate(workspace)
  for (const [index, command] of task.setup.entries()) {
    checkInterruption()
    log({ type: 'activity', message: 'Preparando el worktree: comando de setup ' + (index + 1) })
    const { code, signal, error, tails, reported, failureOutput } = await runCheck(() => {
      checkInterruption()
      return check(workspace.cwd, command, control, true, true)
    })
    const name = 'El comando de setup ' + (index + 1)
    const after = captureCandidate(workspace)
    const written = writtenSince(before, after)
    if (written.length || before.candidate.digest !== after.candidate.digest) {
      return {
        commandNumber: index + 1,
        message: name + ' modificó archivos versionados o no ignorados: ' +
          (written.slice(0, 10).join(', ') || 'el índice de Git') + (written.length > 10 ? ' y otros' : '') +
          '. Restaura esos archivos y ajusta el comando para que no escriba en ellos.',
      }
    }
    guard.verify()
    if (error || signal || !reported || code !== 0) {
      const environment = environmentCode(tails)
      return {
        commandNumber: index + 1,
        ...(Number.isInteger(code) && code !== 0 && { exitCode: code }),
        ...(environment ? { environment } : failureOutput()),
        message: name + (error ? ' no se pudo ejecutar (' + error + ')'
          : signal ? ' terminó con la señal ' + signal
            : !reported ? ' no terminó' : ' salió con código ' + code) +
          (environment ? ' por un problema del entorno (npm ' + environment + ': dependencias, red o autenticación)' : '') + '.',
      }
    }
  }
  state.setupReady = true
  store.save(state)
}

// A pull request is judged as it is, so a person needs to know which check writes to it.
// The page shows this message as it is, so it uses neutral Spanish.
function checkWrote(checkNumber, command, files, sameContent) {
  const line = [basename(command[0]), ...command.slice(1)].join(' ').replace(/\s+/g, ' ')
  const names = files.slice(0, 10).join(', ') + (files.length > 10 ? ' y otros' : '') || 'el worktree'
  return new Error('El candidato cambió durante la verificación: el control ' + checkNumber + ' (' +
    (line.length > 200 ? line.slice(0, 199) + '…' : line) + ') ' +
    (sameContent ? 'escribió en ' + names + ', aunque el contenido quedó igual' : 'modificó ' + names) +
    '. La validación no se publica. Ajusta el control para que no escriba en los archivos del PR e inicia otra validación.')
}

export async function runChecks({
  task, workspace, expected, scope, log, control, checkInterruption = () => {},
  onCheckBoundary, repairChecks = false, runCheck = action => action(),
}) {
  const allowed = new Set(task.files)
  const { cwd, branch } = workspace
  const { candidate, files } = expected
  // A pull request is validated as it is, so its candidate can have no changes yet.
  if (!files.length && !task.pullRequest) throw new Error('No changes to review')
  const captureInputs = trackUnchangedInputs(workspace, allowed, files)
  for (const [index, command] of task.checks.entries()) {
    checkInterruption()
    log({ type: 'check', command, candidate })
    requireSameCandidate(expected, captureCandidate(workspace))
    const inputsChanged = captureInputs()
    let result
    try {
      result = await runCheck(() => {
        checkInterruption()
        return check(cwd, command, control, !task.workflow || repairChecks, task.workflow && repairChecks)
      })
    } finally {
      scope.verify()
      onCheckBoundary?.(scope.ancestors())
    }
    const { code, signal, error, output, captures, tails, reported, failureOutput } = result
    const checked = snapshot(workspace, allowed, log)
    try {
      requireSameCandidate(expected, checked)
    } catch (changed) {
      if (!task.pullRequest) throw changed
      const sameContent = expected.candidate.digest === checked.candidate.digest
      throw checkWrote(index + 1, command, writtenSince(expected, checked), sameContent)
    }
    if (error || signal || !reported || code !== 0) {
      if (task.workflow) {
        const checkNumber = index + 1
        if (!error && !signal && reported && Number.isInteger(code) && code !== 0) {
          if (repairChecks) {
            const environment = environmentCode(tails)
            return {
              checkFailure: {
                checkNumber, exitCode: code, excerpt: failureExcerpt(captures, allowed, workspace.cwd),
                // An environment failure already has its cause, so its output is not recorded.
                ...(environment ? { environment } : failureOutput()),
              },
              expected,
            }
          }
          throw new Error('Check ' + checkNumber + ' failed with exit code ' + code)
        }
        throw new Error('Check ' + checkNumber + ' could not complete (' + (error ?? signal ?? 'process guard') + ')')
      }
      throw new Error('Check failed: ' + command[0] + ' (' + (error ?? signal ?? code) + ')\n' + output)
    }
    const written = inputsChanged()
    if (written) {
      if (task.pullRequest) throw checkWrote(index + 1, command, written, true)
      throw new Error('Candidate changed during verification')
    }
    log({ type: 'checked', command, ...(!task.workflow && { output }), candidate })
  }
  requireSameCandidate(expected, captureCandidate(workspace))
  return { cwd, branch, ...expected }
}

export async function runAttempt({
  task, workspace, agent, log, control, checkInterruption = () => {},
  onExecuting, onVerifying, onCheckBoundary, repairChecks, runCheck, failedCandidate, explainEmpty = true,
}) {
  const allowed = new Set(task.files)
  checkInterruption()
  const scope = scopeGuard(workspace, allowed, checkInterruption)
  const reservation = onExecuting?.(scope.fingerprint(), scope.ancestors())
  const message = await runWorker({ task, cwd: workspace.cwd, agent, log, control, reservation, scope })
  onVerifying?.(scope.ancestors())
  const expected = snapshot(workspace, allowed, log)
  // The same content would fail the same check again.
  if (failedCandidate && expected.candidate.digest === failedCandidate.digest) {
    return { unchanged: true, expected, explanation: workerExplanation(message) }
  }
  if (!expected.files.length && !task.pullRequest) {
    const evidence = task.allowNoChange && noChangeEvidence(message)
    if (evidence) return { noChange: true, expected, evidence }
    throw noChangesError(explainEmpty ? { explanation: workerExplanation(message) } : undefined)
  }
  return runChecks({
    task, workspace, expected, scope, log, control, checkInterruption, onCheckBoundary, repairChecks, runCheck,
  })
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
