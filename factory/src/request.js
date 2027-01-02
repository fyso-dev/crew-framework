import { readFileSync, realpathSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { proposeReadOnly } from './codex.js'
import { requireFactorySpace } from './disk-space.js'
import { hasEvents, ownerIsLive, runIds } from './events.js'
import { controlCommands } from './engine.js'
import { taskPolicy } from './inbox.js'
import { IssueScopeError, resolveFiles } from './issue-scope.js'
import { isClaudeReportedModel } from './usage.js'
import { readOnlyRole, resolveWorkflow } from './workflow.js'
import { describeFlow } from './flow.js'
import { groupAlive, stopOrphan } from './process-group.js'
import { ProviderError } from './provider-error.js'
import { publicationStatus } from './publication.js'
import { ciReturnStage, pullRequestContract, readPullRequest } from './pull-request.js'
import { runState, validateId, withRunBase } from './run-state.js'
import { recoverRuns, startRun } from './supervisor.js'

export const maxGoal = 4000
const maxOpen = 3
// A person has to act on these, or Crew is working on them.
const open = new Set(['scoping', 'starting', 'active', 'awaiting-approval'])

export const requestDirectory = directory => join(directory, '..', 'crew-requests')

export function readRequestPolicy(path, { allowAuto = false } = {}) {
  let config
  try {
    config = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error('Pedido: ' + (error instanceof SyntaxError ? 'JSON de configuración inválido' : 'no se pudo leer la configuración'))
  }
  const policy = taskPolicy(config?.task)
  if (!policy.scope) throw new Error('Pedido: la política requiere task.scope')
  // MCP and plain CLI requests always require human approval.
  if (!allowAuto || policy.workflow.mode !== 'auto') policy.workflow.mode = 'supervised'
  if (policy.pullRequest?.ci && !ciReturnStage(policy.workflow.flow)) {
    throw new Error('Pedido: task.pullRequest.ci requiere en workflow.flow una etapa checks con onRejected')
  }
  // A flow that is valid as auto can lack the plan that the approval needs.
  if (policy.workflow.flow) {
    resolveWorkflow({ ...policy.workflow, criteria: ['Pedido'] }, { pullRequest: !!policy.pullRequest })
  }
  return policy
}

export function validateGoal(goal) {
  if (typeof goal !== 'string') throw new Error('Pedido: el objetivo debe ser texto')
  const text = goal.replace(/\r\n?/g, '\n').replace(/[\p{Cc}\p{Cf}]/gu, character => /[\n\t]/.test(character) ? character : '').trim()
  if (!text || text.length > maxGoal) throw new Error('Pedido: el objetivo debe tener entre 1 y ' + maxGoal + ' caracteres')
  return text
}

function parseProposal(text) {
  const invalid = () => new Error('Pedido: la propuesta de alcance es inválida')
  const isText = (value, limit) => typeof value === 'string' && value.trim() && value.length <= limit
  const isList = (value, limit, length) => Array.isArray(value) && value.length > 0 && value.length <= limit &&
    Array.from(value).every(item => isText(item, length))
  let proposal
  try {
    proposal = JSON.parse(text.trim().replace(/^```(?:json)?\n([^]*)\n```$/, '$1'))
  } catch {
    // The parser message quotes the answer, so it is not propagated.
    throw invalid()
  }
  if (proposal === null || typeof proposal !== 'object' || Array.isArray(proposal)) throw invalid()
  const { title, files, criteria, ...unknown } = proposal
  if (Object.keys(unknown).length || !isText(title, 120) || !isList(files, 50, 1024) || !isList(criteria, 12, 500)) throw invalid()
  return { title: title.replace(/\s+/g, ' ').trim(), files, criteria }
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

function removeWorktree(root, cwd) {
  try {
    git(root, 'worktree', 'remove', '--force', cwd)
  } catch {
    // A registered worktree that Git keeps, such as a locked one, belongs to the operator.
    if (git(root, 'worktree', 'list', '--porcelain', '-z').split('\0').includes('worktree ' + cwd)) return false
    rmSync(cwd, { recursive: true, force: true })
  }
  return true
}

const taskTitle = ({ title, goal }) => title + '\nRequest: ' + goal

// Another source can use the same ID after a request that never created its run.
function ownRun(directory, id, request) {
  const run = runState(directory, id).read()
  return run && request?.title && run.workspace?.base === request.base && run.task?.title === taskTitle(request) &&
    isDeepStrictEqual([run.task.files, run.task.workflow?.criteria], [request.files, request.criteria]) ? run : null
}

export const requestedRun = (directory, id) => ownRun(directory, id, runState(requestDirectory(directory), id).read())

export function requestUsage(directory, id) {
  const { usage, scopeAgent } = runState(requestDirectory(directory), id).read() ?? {}
  const { provider, model } = scopeAgent ?? readOnlyRole
  return usage ? [{ ...usage, provider, model, kind: 'scope', attempt: 1, status: 'completed' }] : []
}

async function requestStatus(directory, id) {
  const requests = requestDirectory(directory)
  const request = runState(requests, id).read()
  const run = ownRun(directory, id, request)
  // A published fix of a pull request is as finished as a reviewed change.
  const publication = publicationStatus(run)?.status
  if (run) return publication === undefined || publication === 'published' ? run.phase : publication
  const { phase } = request ?? {}
  if (phase !== 'scoping' && phase !== 'starting') return phase
  return await ownerIsLive(requests, id) ? phase : 'interrupted'
}

async function requireCapacity(directory) {
  const ids = runIds(requestDirectory(directory))
  const statuses = await Promise.all(ids.map(id => requestStatus(directory, id)))
  // The caller already recorded its own request.
  if (statuses.filter(status => open.has(status)).length > maxOpen) {
    throw new Error('Pedido: ya hay ' + maxOpen + ' pedidos sin terminar. Aprobá, pausá o esperá alguno antes de iniciar otro.')
  }
}

// An ID is free when no run and no branch use it. A dead request can leave a worktree.
async function claimRequest(directory, root, id, store) {
  if (runState(directory, id).read() || hasEvents(directory, id) || git(root, 'branch', '--list', 'crew/' + id)) {
    throw new Error('Pedido: el ID ya existe. Elegí otro.')
  }
  const previous = store.read()
  if (previous?.group) await stopOrphan(previous.group)
  if (previous?.cwd && !removeWorktree(root, previous.cwd)) {
    throw new Error('Pedido: Git no pudo quitar el worktree anterior: ' + previous.cwd)
  }
}

async function startRequestedRun({ directory, root, store, state, task, agent, pullRequest, ciReturn }) {
  try {
    return await withRunBase(directory, state.id, state.base,
      () => startRun({ directory, root, task, agent, pullRequest, ciReturn }))
  } catch (error) {
    if (!runState(directory, state.id).read()) store.save({ ...state, phase: 'failed', reason: error.message })
    throw error
  }
}

const maxCiChecks = 5

// What a red CI left for the correction: the published commit, the request that published it and the failed checks.
export function readCiFailure(path) {
  let value
  try {
    value = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new Error('Pedido: no se pudo leer el fallo de CI')
  }
  const { sha, previous, checks } = value ?? {}
  const text = (item, limit) => typeof item === 'string' && item.length > 0 && item.length <= limit
  if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha) || !text(previous, 200) || !Array.isArray(checks) ||
      !checks.length || checks.length > maxCiChecks || !checks.every(check => text(check?.name, 150) &&
        (check.url === undefined || text(check.url, 500)) &&
        (check.outputTail === undefined || text(check.outputTail, 2000)) &&
        (check.failures === undefined || (Array.isArray(check.failures) && check.failures.length <= 10 &&
          check.failures.every(line => text(line, 200)))))) {
    throw new Error('Pedido: el fallo de CI es inválido')
  }
  return { sha, previous, checks: checks.map(({ name, url, failures, outputTail }) => ({
    name, ...(url && { url }), ...(failures && { failures }), ...(outputTail && { outputTail }),
  })) }
}

// Only a commit that Crew published, and that is still the head, is corrected: within the returns its flow allows.
function ciCorrection(directory, task, source, { sha, previous, checks }) {
  validateId(previous)
  const run = requestedRun(directory, previous)
  const published = validation(run)
  if (!published.pushed || published.validated !== sha || run.task.pullRequest.source.number !== source.number ||
      run.task.pullRequest.repository.toLowerCase() !== task.pullRequest.repository.toLowerCase()) {
    throw new Error('Pedido: Crew no publicó ese commit en el PR con el pedido ' + previous)
  }
  if (source.head !== sha) throw new Error('Pedido: el commit con la CI en rojo ya no es el head del PR')
  // The resolved flow has the default maxReturns of a stage that does not set it.
  const stage = ciReturnStage(resolveWorkflow(task.workflow, { pullRequest: true }).flow)
  if (!stage) throw new Error('Pedido: el flujo no tiene una etapa checks con onRejected para corregir la CI')
  const count = (run.flow?.rejections[stage.id] ?? 0) + 1
  if (count > stage.maxReturns) {
    throw new Error('Pedido: la etapa "' + stage.id + '" alcanzó maxReturns (' + stage.maxReturns + ') con la CI en rojo.')
  }
  return { stage: stage.id, target: stage.onRejected, count, failure: { sha, checks } }
}

// A request to validate an existing pull request. Nothing proposes a scope: the
// pull request says which files changed and the policy which can be edited.
export async function startPullRequest({ directory, root, policy, id, number, agent, ciFailure, onAccepted = () => {} }) {
  validateId(id)
  if (!policy.pullRequest) throw new Error('Pedido: la política no define task.pullRequest')
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('Pedido: --pull-request requiere el número del PR')
  requireFactorySpace(root)
  const store = runState(requestDirectory(directory), id)
  return store.withOwner(async () => {
    await claimRequest(directory, root, id, store)
    const state = {
      id, goal: 'Validar el PR #' + number + ' de ' + policy.pullRequest.repository, pullRequest: { number },
      cwd: null, phase: 'starting', time: new Date().toISOString(), group: null,
    }
    let task, ciReturn
    try {
      store.save(state)
      await requireCapacity(directory)
      onAccepted()
      const source = readPullRequest(root, policy.pullRequest, number)
      const title = 'PR #' + number + ': ' + Array.from(source.title.replace(/\s+/g, ' ')).slice(0, 100).join('')
      task = pullRequestContract({ root, policy, id, title: taskTitle({ title, goal: state.goal }), source })
      if (ciFailure) ciReturn = ciCorrection(directory, task, source, ciFailure)
      Object.assign(state, {
        base: source.head, title, files: task.files, criteria: task.workflow.criteria,
        pullRequest: { number, url: source.url, head: source.head },
      })
    } catch (error) {
      Object.assign(state, { phase: 'failed', reason: error.message })
      throw error
    } finally {
      store.save(state)
    }
    return startRequestedRun({ directory, root, store, state, task, agent, pullRequest: true, ciReturn })
  }, { wait: false, execution: true })
}

// What a resume needs from a request that the provider paused before its run existed.
export function pausedScope(directory, id) {
  const { phase, goal, policy } = runState(requestDirectory(directory), id).read() ?? {}
  return phase === 'paused' && !runState(directory, id).read() ? { id, goal, policy } : null
}

export async function startRequest({ directory, root, policy, id, goal, agent, onAccepted = () => {} }) {
  validateId(id)
  if (policy.pullRequest) throw new Error('Pedido: esta política valida PR existentes; usá --pull-request <número>')
  goal = validateGoal(goal)
  requireFactorySpace(root)
  const store = runState(requestDirectory(directory), id)
  return store.withOwner(async () => {
    await claimRequest(directory, root, id, store)
    const base = git(root, 'rev-parse', '--verify', 'HEAD^{commit}')
    const cwd = join(realpathSync(tmpdir()), 'crew-request-' + id + '-' + randomUUID())
    const { provider, model } = policy.workflow.planner ?? readOnlyRole
    const state = { id, goal, base, cwd, phase: 'scoping', time: new Date().toISOString(), group: null,
      scopeAgent: { provider, model } }
    const abort = new AbortController()
    const stop = () => abort.abort(new Error('Pedido: se interrumpió la propuesta de alcance'))
    const signals = ['SIGINT', 'SIGTERM']
    const release = () => signals.forEach(signal => process.off(signal, stop))
    for (const signal of signals) process.on(signal, stop)
    let task
    try {
      store.save(state)
      await requireCapacity(directory)
      onAccepted()
      // A clean worktree keeps private untracked files away from the proposal.
      git(root, 'worktree', 'add', '--detach', cwd, base)
      const { scope, ...fixed } = policy
      const { title, files, criteria } = parseProposal(await proposeReadOnly({
        planner: policy.workflow.planner,
        cwd, goal, scope, context: policy.context, instructions: policy.rolePrompts?.scope,
        persistCodexSessions: policy.persistCodexSessions,
        log(event) {
          if (event.type === 'usage') state.usage = event
          if (event.type === 'activity' && provider === 'claude' && event.role === 'scope' &&
              isClaudeReportedModel(event.reportedModel)) state.scopeAgent.model = event.reportedModel
          if (event.type === 'tool' && ['claude', 'opencode-go'].includes(provider) && event.role === 'scope' &&
              ['Read', 'Glob', 'Grep'].includes(event.name) && ['ok', 'error', 'unknown'].includes(event.status)) {
            state.scopeTools ??= []
            if (state.scopeTools.length < 300) state.scopeTools.push({ name: event.name, status: event.status })
          }
          if (event.type === 'agent-session') {
            state.session = event
            store.save(state)
          }
        },
        control: {
          signal: abort.signal,
          setGroup(group) {
            state.group = group
            store.save(state)
          },
        },
      }))
      abort.signal.throwIfAborted()
      task = {
        ...structuredClone(fixed), id,
        title: taskTitle({ title, goal }),
        files: resolveFiles({ root, base, scope, checks: controlCommands(fixed), files }),
        workflow: { ...fixed.workflow, criteria },
      }
      Object.assign(state, { phase: 'starting', title, files, criteria })
    } catch (error) {
      // No run exists yet, so the request keeps what a resume needs to propose the scope again.
      if (error instanceof ProviderError) {
        const reason = error.message + (error.attempts > 1 ? ' (' + error.attempts + ' intentos)' : '') +
          '. Usa crew resume ' + id + ' para repetir la propuesta de alcance.'
        Object.assign(state, { phase: 'paused', reason, policy })
        throw new Error('Pedido: ' + reason)
      }
      state.phase = 'failed'
      state.reason = error instanceof IssueScopeError
        ? 'La propuesta pide archivos fuera de la política del proyecto.' : error.message
      throw error instanceof IssueScopeError ? new Error('Pedido: ' + state.reason) : error
    } finally {
      release()
      if (removeWorktree(root, cwd)) state.cwd = null
      state.group = null
      store.save(state)
    }
    return startRequestedRun({ directory, root, store, state, task, agent })
  }, { wait: false, execution: true })
}

// Whoever approves a plan also sees the stages that will run after it.
function shownPlan(run) {
  const { flow, maxAttempts } = run?.task?.workflow ?? {}
  if (!run?.plan) return null
  if (!flow) return run.plan
  // A code block keeps every instruction as written where the plan is rendered as Markdown.
  const route = describeFlow(flow, maxAttempts)
  const fence = '~'.repeat(Math.max(3, ...(route.match(/~+/g) ?? []).map(run => run.length + 1)))
  return [run.plan, '', fence, route, fence].join('\n')
}

// Which commit of a pull request is known to be good, and whether Crew wrote it.
function validation(run) {
  if (run?.phase !== 'review') return { validated: null, pushed: false }
  // Without fixes the head itself passed. Unpublished fixes are not a commit yet.
  if (!run.outcome.candidate.tree) return { validated: run.task.pullRequest.source.head, pushed: false }
  const pushed = run.publication?.stage === 'published'
  const { prePush } = run.task.pullRequest
  return { validated: pushed ? run.pullRequestDelivery.sha : null, pushed, ...(pushed && prePush && { prePush }) }
}

// Every process group a request or its run recorded: the scope agent's and the worker's.
const recordedGroups = (directory, id) => [
  runState(requestDirectory(directory), id).read()?.group, runState(directory, id).read()?.group,
].filter(Boolean)

/** Whether a process of the request may still be running. It throws when that cannot be read. */
export async function requestGroupsAlive(directory, id) {
  for (const group of recordedGroups(directory, id)) if (await groupAlive(group)) return true
  return false
}

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

// The receipt of a pause that holds no process: nothing executes it until a person answers. Any doubt gives null.
async function settledReceipt(directory, id, request, run, status) {
  // An interrupted request waits for a person too: it offers Reanudar.
  if (!['paused', 'interrupted', 'awaiting-approval'].includes(status)) return null
  try {
    const requests = requestDirectory(directory)
    if (await ownerIsLive(requests, id) || (run && await ownerIsLive(directory, id))) return null
    if (await requestGroupsAlive(directory, id)) return null
    const { checkpoint, attempt = 0, outcome } = run ?? {}
    if (checkpoint?.reservation &&
        runState(directory, id).workerStatus(checkpoint.attempt, attempt, checkpoint.reservation).status === 'launching') return null
    return {
      phase: status,
      reason: run ? outcome?.reason ?? outcome?.type ?? null : 'provider-error',
      attempt,
      stage: checkpoint?.stage ?? null,
      candidate: outcome?.candidate?.digest ?? run?.environmentCheck?.digest ?? checkpoint?.evidence?.candidate?.digest ??
        run?.flow?.checked?.candidate?.digest ?? null,
      checkpoint: hash(run ? [checkpoint, run.flow, outcome, run.plan, run.workerAttempts] : [request.goal, request.reason, request.time]),
    }
  } catch {
    return null
  }
}

export async function readRequests(directory, id) {
  const requests = requestDirectory(directory)
  const known = runIds(requests)
  const ids = id === undefined ? known : known.filter(name => name === id)
  const rows = []
  for (const name of ids) {
    const request = runState(requests, name).read()
    // An owner can be admitted before it records the request.
    if (!request) continue
    if (ownRun(directory, name, request)) await recoverRuns(directory, name)
    const run = ownRun(directory, name, request)
    const status = await requestStatus(directory, name)
    const checkpoint = run?.checkpoint
    rows.push({
      task: name, status, title: request.title ?? null, time: request.time,
      stage: checkpoint?.stage ?? null, attempt: run?.workerAttempts ?? null,
      // Fixes that could not reach the pull request branch say why.
      reason: (request.pullRequest && status === 'blocked' && publicationStatus(run)?.reason) ||
        (run?.outcome?.reason ?? run?.outcome?.message ?? request.reason ?? null),
      pr: publicationStatus(run)?.url ?? null,
      ...(request.pullRequest && { pullRequest: { ...request.pullRequest } }),
      ...(id !== undefined && request.pullRequest && {
        pullRequest: { ...request.pullRequest, ...validation(run) },
      }),
      ...(id !== undefined && {
        goal: request.goal, files: request.files ?? null, criteria: request.criteria ?? null, plan: shownPlan(run),
        settled: await settledReceipt(directory, name, request, run, status),
      }),
      ...(status === 'awaiting-approval' && { next: 'Una persona debe revisar los archivos y el plan, y ejecutar: crew approve ' + name }),
    })
  }
  return rows.sort((a, b) => b.time.localeCompare(a.time)).slice(0, 20)
}
