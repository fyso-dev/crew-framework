// Capability for the project's three local stages. Nothing in the operator
// wait loop can publish, validate or merge a PR. Only the active Dagu step can.
import { randomUUID } from 'node:crypto'
import { mkdtempSync, renameSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { ticket } from '../inventory/case.mjs'
import { flatTree, save } from '../isolation.mjs'
import { readPendingChain } from '../evidence/activity.mjs'
import { privateDirectory, readPrivateJson } from '../evidence/operator-record.mjs'
import { readSnapshot, trustedSeed } from '../evidence/snapshot.mjs'
import { fixedNames } from '../evidence/source.mjs'
import { auditFlowDelivery, readCommit } from './local-pr.mjs'

const stages = ['pr', 'acceptance', 'integrate']
const criteria = ticket('T05').acceptance
const keys = Object.keys(criteria)
const oid = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)
const requireProof = ok => { if (!ok) throw Error('unverified-flow-operation') }

export function acceptanceResult({ checks, visible, checksPassed, index, total }, previous) {
  if (visible !== true || checksPassed !== 2 || !checks || Object.keys(checks).length !== keys.length ||
      !keys.every(key => typeof checks[key] === 'boolean') || !checks['regression-suite']) return { reason: 'checks-failed' }
  const passed = keys.filter(key => checks[key])
  const gained = passed.filter(key => !['documentation', 'regression-suite'].includes(key) && !previous.includes(key))
  if (previous.some(key => !passed.includes(key))) return { reason: 'regression' }
  if (!gained.length) return { reason: 'no-contribution' }
  if (index === total && passed.length !== keys.length) return { reason: 'incomplete-final' }
  return { passed, gained }
}

const reasons = {
  'checks-failed': 'Faltan verificaciones o falló la regresión pública.',
  regression: 'Se perdió un criterio que había pasado en una tarea anterior.',
  'no-contribution': 'La tarea no sumó un criterio funcional.',
  'incomplete-final': 'La última tarea no cumple todos los criterios.',
  'proof-changed': 'Cambió la evidencia entre la validación y el merge.',
  'unverified-stage': 'No se pudo confirmar la etapa, su autorización o el commit.',
}

// Only start work for the one attempt selected by the scheduler. The operator
// and its project configuration must still authorize the stage at each write.
async function authorizeStage({ project, jobId, crew, commands }, request) {
  const { stage, task, runId, attempt, session } = request
  const step = stages.indexOf(stage) + 2
  if (step < 2 || !/^[a-z0-9][a-z0-9_.-]{0,79}$/i.test(task ?? '')) return false
  const state = join(project, '.crew')
  const data = readPrivateJson(join(state, 'operator-chat', 'jobs.json'), 32 * 1024 * 1024)
  const job = data.jobs.find(job => job.id === jobId)
  if (data.workspace !== project || job?.scope !== 'global' || job.status !== 'running' || job.spawned !== true ||
      job.cancelling || job.delegated || job.scheduled || job.autopilot || job.actionId || job.task ||
      !crew.sameProcess(job, await crew.processIdentity(job.pid))) return false
  const flow = readPrivateJson(join(state, 'flows', task + '.json'), 2 * 1024 * 1024)
  const policy = await crew.operatorDelivery(state)
  if (!isDeepStrictEqual(policy?.integration, stages) || flow.flow !== 'delivery' || flow.task !== task ||
      flow.engine !== 'dagu' || flow.dagu?.runId !== runId || flow.dagu.status !== 'waiting' ||
      flow.dagu.stepId !== 'stage_' + step || flow.dagu.pending || flow.status !== 'running' || flow.step !== step ||
      flow.jobId !== attempt || flow.sessionId !== session || !isDeepStrictEqual(flow.localStages, commands)) return false
  await crew.checkDeliveryFlow(state, flow, commands)
  const chain = readPendingChain(project, jobId)
  const active = chain?.tasks[chain.index - 1]
  return active?.status === 'running' && active.task === task && active.runId === runId && chain.templateVersion === flow.version
}

function pullBody(row) {
  return ['Tarea ' + row.index + ' de ' + row.total + ' · ' + row.task,
    '', 'Base ' + row.base, 'Commit revisado ' + row.head,
    '', 'Factory aprobó la revisión y sus ' + row.checksPassed + ' comprobaciones.',
    'El flujo comprueba la regresión pública y exige funcionalidad nueva sin perder criterios anteriores.',
    ...(row.index === row.total ? ['La última tarea también debe cumplir los ' + keys.length + ' criterios.'] : []),
  ].join('\n')
}

async function verifyOpen(control, row, baseTree) {
  const pr = await control.inspect(row.number)
  const main = await control.proof()
  requireProof(!pr.merged && pr.state === 'open' && pr.head === row.head && pr.base === row.base &&
    pr.headRef === 'delivery-' + row.index && pr.baseRef === 'main' && main.commit === row.base && main.tree === baseTree)
}

export function flowOperations(options, { pendingIntegration, authorize = authorizeStage, verifyCommit = readCommit }) {
  const { project, forge, seed, minTasks, regressionCheck, jobId, crew } = options
  const seedTree = flatTree(readSnapshot(trustedSeed, fixedNames))
  const tasks = []
  let current
  const record = join(options.root, 'pull-request.json')
  const result = { version: 1, mode: 'per-task', state: 'in-progress', seed, tasks }
  save(record, result)
  const persist = () => {
    const temporary = record + '.' + randomUUID()
    save(temporary, result)
    renameSync(temporary, record)
  }
  const reply = (accepted, summary) => ({ accepted, summary })

  async function execute(request, connected) {
    const { stage, task, runId } = request
    const allowed = async () => connected() && await authorize(options, request)
    requireProof(await allowed())
    const last = tasks.at(-1)
    const previous = last?.state === 'merged' ? last : tasks.at(-2)
    const index = (previous?.index ?? 0) + 1
    const base = previous?.head ?? seed
    if (stage === 'pr') {
      requireProof(!last || last.state === 'merged' || (last.task === task && last.runId === runId))
      await crew.commitFactoryFlow({ workspace: project, state: join(project, '.crew'), task, runId,
        authorize: allowed, stage: true })
    } else requireProof(last?.task === task && last.runId === runId && last.state !== 'merged' && current)
    const proof = await pendingIntegration(project, { jobId, seed, regressionCheck, minTasks, index, base, stage })
    requireProof(proof && proof.task === task && proof.runId === runId && proof.index === index && proof.base === base &&
      Number.isSafeInteger(proof.total) && proof.total >= Math.max(index, minTasks) && proof.total <= 14 &&
      /^[a-f0-9]{64}$/.test(proof.chainId) && oid(proof.head) && oid(proof.tree) && proof.checksPassed === 2 &&
      (!previous || (proof.chainId === previous.chainId && proof.total === previous.total)))
    const { checks, visible, ...identity } = proof
    const checkLocal = () => verifyCommit(project, { ...identity, seed, seedTree })
    checkLocal()
    requireProof(await allowed())
    if (stage === 'pr' && (!last || last.state === 'merged')) {
      const control = await forge.task({ project, base, head: proof.head, index })
      const pull = await control.open({ title: 'Tarea ' + index + ' · ' + task, body: pullBody(proof) })
      current = { control, identity }
      tasks.push({ ...identity, ...pull, state: 'open' })
      persist()
      console.error('PR local en Gitea · ' + pull.url)
    }
    const row = tasks.at(-1)
    requireProof(current && isDeepStrictEqual(current.identity, identity))
    const { control } = current
    await verifyOpen(control, row, previous?.tree ?? seedTree)
    if (stage === 'pr') {
      requireProof(row.state === 'open')
      await control.status(row.head, 'pending', 'Pendiente de la etapa de validación de Crew.')
      return reply(true, 'PR #' + row.number + ' abierto · ' + row.url)
    }

    const acceptance = acceptanceResult(proof, previous?.passed ?? [])
    const reason = acceptance.reason || (stage === 'integrate' &&
      (!isDeepStrictEqual(current.acceptance, acceptance) || row.state !== 'validated') ? 'proof-changed' : null)
    if (reason) {
      await control.status(row.head, 'failure', reasons[reason])
      Object.assign(row, { state: 'rejected', reason })
      Object.assign(result, { state: 'rejected', reason })
      persist()
      return reply(false, reasons[reason] + ' ' + row.url)
    }
    if (stage === 'acceptance') {
      current.acceptance = acceptance
      const summary = acceptance.passed.length + '/' + keys.length + ' criterios acumulados, ' +
        acceptance.gained.length + ' nuevos y regresiones aprobadas.'
      await control.status(row.head, 'success', summary)
      Object.assign(row, acceptance, { state: 'validated' })
      persist()
      return reply(true, summary + ' ' + row.url)
    }
    requireProof(stage === 'integrate' && await allowed())
    checkLocal()
    const merged = await control.merge(row.number, row.head)
    const main = await control.proof()
    requireProof(merged.merged === true && merged.head === row.head && merged.mergeCommit === row.head &&
      isDeepStrictEqual(main, { commit: row.head, tree: row.tree, parents: [base] }))
    checkLocal()
    Object.assign(row, { state: 'merged', proof: main })
    persist()
    console.error('Merge del flujo · ' + row.url + ' · ' + main.commit)
    return reply(true, 'PR #' + row.number + ' integrado en main · ' + main.commit + ' · ' + row.url)
  }

  async function dispatch(request, connected = () => true) {
    if (result.state !== 'in-progress') return reply(false, reasons[result.reason] ?? reasons['unverified-stage'])
    try {
      return await execute(request, connected)
    } catch {
      const row = tasks.at(-1)
      if (row?.task === request.task && row.state !== 'merged') {
        row.state = 'error'
        row.reason = 'unverified-stage'
        await current.control.status(row.head, 'error', reasons[row.reason]).catch(() => { /* Preserve the failed stage. */ })
      }
      Object.assign(result, { state: 'error', reason: 'unverified-stage' })
      persist()
      return reply(false, reasons['unverified-stage'])
    }
  }

  async function finish(report) {
    if (result.state !== 'in-progress') return result
    try {
      const last = tasks.at(-1)
      requireProof(last?.state === 'merged' && last.total === tasks.length &&
        isDeepStrictEqual(await current.control.proof(), last.proof))
      const revalidation = await auditFlowDelivery(options.root, report, tasks)
      requireProof(isDeepStrictEqual(await current.control.proof(), last.proof))
      Object.assign(result, { state: 'merged', head: last.head, tree: last.tree, revalidation })
    } catch {
      Object.assign(result, { state: 'error', reason: 'flow-audit-unconfirmed' })
    }
    persist()
    return result
  }
  return { dispatch, finish, result }
}

// Keep the authenticated Gitea transport out of the checkout and of every
// launched agent. The stage can name its own attempt, never a repo or SHA.
export async function startFlowForge(options) {
  const { project, root, crewRoot } = options
  const state = join(project, '.crew')
  const git = join(project, '.git')
  requireProof(project === join(root, 'proyecto') && [root, project, state, git].every(privateDirectory))
  const load = name => import(pathToFileURL(join(crewRoot, 'crew-ui', name + '.mjs')).href)
  const crew = Object.assign({}, ...await Promise.all(['factory-commit', 'operator-delivery', 'processes'].map(load)))
  const { pendingIntegration } = await import('../evidence/factory-execution.mjs')
  requireProof(typeof pendingIntegration === 'function')
  const { localStages: commands } = readPrivateJson(join(state, 'workflow.json'), 64 * 1024)
  const operations = flowOperations({ ...options, crew, commands }, { pendingIntegration })
  const folder = mkdtempSync('/tmp/crew-flow-')
  const socket = join(folder, 'forge.sock')
  let busy = false
  const server = createServer(async (request, response) => {
    const length = Number(request.headers['content-length'])
    if (busy || request.method !== 'POST' || !Number.isInteger(length) || length < 2 || length > 1024 ||
        !stages.some(name => request.url === '/' + name)) return response.writeHead(403).end()
    busy = true
    try {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      requireProof(request.url === '/' + body.stage && await authorizeStage({ ...options, crew, commands }, body))
      const payload = await operations.dispatch(body, () => !response.destroyed)
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload))
    } catch {
      response.writeHead(403).end()
    } finally { busy = false }
  })
  const close = async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve))
    rmSync(folder, { recursive: true, force: true })
  }
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(socket, resolve))
    save(join(git, 'crew-flow-forge.json'), { socket })
    return { finish: operations.finish, result: operations.result, close }
  } catch (error) {
    await close()
    throw error
  }
}
