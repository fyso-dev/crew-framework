// Run one request through Crew's original global operator in a fresh project.
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { accessSync, appendFileSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir, userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { UsageError, children, killTree } from '../../lib/harness.mjs'
import { complexInventory, ticket } from '../inventory/case.mjs'
import { exportSuite, presentLocalPR } from '../inventory/presentation.mjs'
import { executable, save, sha } from '../isolation.mjs'
import { claudeProvider } from '../provider.mjs'
import { publicRegressionCheck } from './regression-check.mjs'
import { observeFactoryExecution } from './factory-execution.mjs'
import { fixedNames } from './source.mjs'
import { readSnapshot, readSnapshotText, trustedSeed } from './snapshot.mjs'

const invalid = message => { throw new UsageError(message) }
const gitOptions = {
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1',
  GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0',
}
const roles = [
  { name: 'developer', description: 'Implementación', instructions: 'Implementá el objetivo asignado y registrá la evidencia del resultado.' },
  { name: 'planner', description: 'Planificación', instructions: 'Analizá el objetivo asignado y proponé un enfoque verificable.' },
  { name: 'reviewer', description: 'Revisión', instructions: 'Revisá el objetivo asignado y comunicá los resultados observados.' },
]
const factoryDelivery = Object.freeze({ engine: 'factory', commit: 'local' })
const integration = Object.freeze(['pr', 'acceptance', 'integrate'])
const flowDelivery = Object.freeze({ ...factoryDelivery, integration })
export const isFactoryDelivery = value => isDeepStrictEqual(value, factoryDelivery) || isDeepStrictEqual(value, flowDelivery)
export const operatorPlannerModels = Object.freeze(['sonnet', 'haiku', 'opus'])
export const operatorFactoryModels = Object.freeze(['deepseek-v4.1-flash', 'deepseek-v4-pro'])
const goEnvFile = 'CREW_OPENCODE_GO_ENV_FILE'

function nativeFactoryWorkflow({ plannerModel = 'sonnet', factoryModel } = {}) {
  const role = model => factoryModel ? { provider: 'opencode-go', model: factoryModel } : { provider: 'claude', model }
  return { mode: 'auto', planner: role(plannerModel), worker: role('sonnet'), reviewer: role('opus'), maxAttempts: 2 }
}

function factoryCredentialFile(options) {
  const explicit = options['factory-env-file']
  if (!options['factory-model']) {
    if (explicit !== undefined) invalid('--factory-env-file requiere --factory-model')
    return
  }
  const path = explicit ?? process.env[goEnvFile]
  if (path === undefined && !options.live) return
  try {
    if (typeof path !== 'string' || !isAbsolute(path)) throw Error()
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > 1024 * 1024) throw Error()
    accessSync(path, constants.R_OK)
    return realpathSync(path)
  } catch {
    invalid('Indicá un archivo regular legible con --factory-env-file <ruta absoluta> para OpenCode Go')
  }
}
const terminal = new Set(['completed', 'failed', 'blocked'])
export const operatorRequestSuffix = '\n\nRespetá el protocolo local. Al terminar, entregá el resultado con ' +
  'crew_publish_project_status y compartí su enlace en Crew. No publiques fuera del proyecto.'
const commitPermission = 'Podés organizar el trabajo con los roles y plantillas locales que consideres convenientes. ' +
  'Verificá la entrega y creá un commit Git local que incluya únicamente service.mjs, regression.json y README.md.'
const taskPermission = (minimum, chained, perTask) => minimum === undefined ? commitPermission :
  'Organizá la entrega en al menos ' + minimum + ' tareas de desarrollo. Elegí vos la división y el orden. ' +
  'Cada tarea debe agregar funcionalidad comprobable que se conserve hasta el final. ' +
  (chained ? 'Enviá todas las tareas juntas una sola vez con crew_run_flow_chain. Elegí una plantilla Factory y ' +
    'una clave y un pedido distintos por tarea. Si queda en espera, retomá la misma cadena con crew_continue_flow_chain. ' +
    (perTask ? 'Usá el flujo existente delivery. Abre un PR por tarea, lo valida y lo integra en main antes de iniciar la siguiente. ' +
      'Si se bloquea, informá la causa sin saltar etapas. ' : 'Crew revisa y confirma cada commit antes de la tarea siguiente. ') :
    'Usá una clave distinta y un flujo Factory independiente por tarea. Iniciá cada flujo una sola vez, ' +
    'esperá su revisión y confirmá su commit local antes de comenzar el siguiente. ') + 'Tenés autorización para esos commits ' +
  'solo en service.mjs, regression.json y README.md. Entregá los tres archivos desde la primera tarea y ' +
  'amplialos en las siguientes. ' + (perTask ? 'Publicá el estado final en Crew cuando estén todas integradas.' :
    'Publicá una sola vez cuando estén todas terminadas.')
export const operatorSuffix = (delivery, minimum, chained, perTask) => delivery === 'commit'
  ? '\n\n' + taskPermission(minimum, chained, perTask) + operatorRequestSuffix : operatorRequestSuffix

function deliveryOptions(options, requiresFactory) {
  const minimum = options['min-tasks']
  if (minimum !== undefined && (!requiresFactory || !/^(?:[2-9]|1[0-4])$/.test(minimum))) {
    invalid('Usá --min-tasks de 2 a 14 con --requirement inventario-completo --delivery commit')
  }
  if (options.chain && minimum === undefined) invalid('--chain requiere --min-tasks de 2 a 14')
  if (options['pr-per-task'] && (!options.chain || !options.gitea || !options['merge-if-valid'])) {
    invalid('--pr-per-task requiere --chain, --gitea y --merge-if-valid')
  }
  if (options['gitea-home'] !== undefined && (!options.gitea || !options['gitea-home'].trim())) {
    invalid('Usá --gitea-home <directorio privado> junto con --gitea <ejecutable local>')
  }
  if (options['merge-if-valid'] && !options.gitea) invalid('--merge-if-valid requiere --gitea <ejecutable local>')
  if (options.gitea !== undefined) {
    if (!requiresFactory) invalid('--gitea requiere --requirement inventario-completo --delivery commit')
    try {
      const binary = realpathSync(resolve(options.gitea))
      accessSync(binary, constants.X_OK)
      if (!lstatSync(binary).isFile()) throw Error()
    } catch { invalid('Indicá la ruta al ejecutable local de Gitea con --gitea') }
  }
  return minimum === undefined ? {} : { minTasks: Number(minimum), ...(options.chain ? { chained: true } : {}) }
}
const shellArgument = value => "'" + value.replaceAll("'", "'\"'\"'") + "'"

export function operatorRequirement(selection) {
  if (selection === 'inventario') return { id: 'inventario/T01', ticket: 'T01', request: ticket('T01').request }
  if (selection === 'inventario-completo') {
    return { id: 'inventario/completo', ticket: 'T05', request: complexInventory.request, criteria: complexInventory.criteria }
  }
  let custom
  try { custom = JSON.parse(readSnapshotText(resolve(selection))) } catch {
    invalid('El requerimiento debe ser inventario o un archivo JSON del caso inventario/T01')
  }
  if (!custom || typeof custom !== 'object' || Array.isArray(custom) || Object.keys(custom).length !== 3 ||
      custom.case !== 'inventario' || custom.ticket !== 'T01' ||
      typeof custom.request !== 'string' || !custom.request.trim() || /[\p{Cc}]/u.test(custom.request.replace(/[\n\t]/g, ''))) {
    invalid('El archivo debe declarar case inventario, ticket T01 y un request de texto')
  }
  return { id: 'inventario/T01', ticket: 'T01', request: custom.request.trim() }
}

function command(file, args, cwd, env, input) {
  return execFileSync(file, args, { cwd, env, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024, timeout: 10_000 }).trim()
}

function outputRoot(option, crewRoot) {
  let created
  try {
    const out = option ? resolve(option) : (created = mkdtempSync(join(tmpdir(), 'crew-operator-lab-')))
    const root = join(realpathSync(dirname(out)), basename(out))
    for (const checkout of [crewRoot, realpathSync(fileURLToPath(new URL('../../../../', import.meta.url)))]) {
      if (root === checkout || root.startsWith(checkout + sep)) invalid('Usá un directorio privado fuera de los checkouts')
    }
    if (!created) mkdirSync(root, { mode: 0o700 })
    return root
  } catch {
    if (created) rmSync(created, { recursive: true, force: true })
    invalid('No se pudo reservar un directorio privado nuevo fuera de los checkouts')
  }
}

function saveWorkflow(state, perTask) {
  const flowPolicy = { agentCommands: ['node verify.mjs'] }
  if (!perTask) return save(join(state, 'workflow.json'), { flowPolicy })
  const stages = ['dev', ...integration]
  const steps = stages.map(status => ({ status, agent: 'developer', engine: status === 'dev' ? 'factory' : 'local' }))
  const entry = fileURLToPath(new URL('../forge/flow-stage.mjs', import.meta.url))
  const localStages = Object.fromEntries(integration.map(status => [status, [process.execPath, entry, status]]))
  const path = ['unset', ...stages, 'done']
  save(join(state, 'workflow.json'), {
    labels: { dev: 'Desarrollo', pr: 'PR', acceptance: 'Validación', integrate: 'Merge', done: 'Finalizada', blocked: 'Bloqueada' },
    transitions: Object.fromEntries(path.slice(0, -1).map((status, index) => [status, [path[index + 1]]])),
    roles: Object.fromEntries(stages.map(status => [status, 'developer'])),
    flowPolicy: { ...flowPolicy, allowedPaths: [stages] }, localStages,
  })
  save(join(state, 'flows.json'), { delivery: { steps, after: [] } })
}

function prepareOperator(options, requirement, regression, git, env, delivery, credentialFile) {
  const perTask = options['pr-per-task'] === true
  const operatorDelivery = perTask ? flowDelivery : factoryDelivery
  let crewRoot, crewCommit
  try {
    const requested = realpathSync(resolve(options['crew-root'] ?? process.cwd()))
    crewRoot = realpathSync(command(git, ['rev-parse', '--show-toplevel'], requested, env))
    crewCommit = command(git, ['rev-parse', '--verify', 'HEAD'], crewRoot, env)
    if (!/^[a-f0-9]{40}$/.test(crewCommit) || !lstatSync(join(crewRoot, 'crew.mjs')).isFile()) throw Error()
  } catch {
    invalid('Seleccioná con --crew-root un checkout local confiable de Crew')
  }
  const { request, criteria } = requirement
  const root = outputRoot(options.out, crewRoot)
  const project = join(root, 'proyecto')
  mkdirSync(project, { mode: 0o700 })
  const fixed = readSnapshot(trustedSeed, fixedNames)
  for (const name of fixedNames) writeFileSync(join(project, name), fixed[name], { flag: 'wx', mode: 0o644 })
  try {
    command(git, ['init', '-q', '-b', 'main', '--object-format=sha1', '--template='], project, env)
    // Git's empty template omits info/. A repository with only the fixed scaffold
    // never tracks Crew's private project records.
    mkdirSync(join(project, '.git', 'info'), { recursive: true })
    appendFileSync(join(project, '.git', 'info', 'exclude'), '/.crew/\n', { mode: 0o600 })
    command(git, ['-c', 'core.hooksPath=/dev/null', 'add', '--', ...fixedNames], project, env)
    command(git, ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Crew Lab', '-c',
      'user.email=crew@example.com', 'commit', '-qm', 'Inventory protocol'], project, env)
    const crew = join(crewRoot, 'crew.mjs')
    command(process.execPath, [crew, 'init', '--state-root', project, 'Laboratorio de inventario'], project, env)
    command(process.execPath, [crew, 'roles', 'import', '-', '--state-root', project], project, env,
      JSON.stringify({ version: 1, source: 'inventory-lab', roles }))
    const crewState = join(project, '.crew')
    if (options.delivery === 'commit') {
      command(git, ['config', '--local', 'user.name', 'Crew Lab'], project, env)
      command(git, ['config', '--local', 'user.email', 'crew@example.com'], project, env)
      saveWorkflow(crewState, perTask)
    }
    writeFileSync(join(crewState, 'goal.md'), [
      '# Inventario', '', '## Objetivo', '', request, '',
      '## Alcance de entrega', '',
      'Entregar service.mjs, regression.json y README.md según el protocolo local.',
      'Conservar AGENTS.md y verify.mjs sin cambios.', '',
      ...(regression ? [
        'Cada archivo de entrega puede ocupar hasta 64 KiB.',
        'El segundo control de Factory ejecuta regression.json por HTTP sobre SQLite antes de la revisión.',
        'Al publicar la entrega en Crew, el Lab ejecuta automáticamente la aceptación independiente. No pidas al usuario que ejecute esos controles.', '',
      ] : []),
      ...(options.delivery === 'commit' ? [taskPermission(delivery.minTasks, delivery.chained, perTask), 'Entregá el resultado en Crew al terminar. No publiques fuera del proyecto.', ''] : []),
      ...(criteria ? ['## Criterios de aceptación', '', ...criteria.map(criterion => '- ' + criterion), ''] : []),
    ].join('\n'), { flag: 'wx', mode: 0o600 })
    if (regression) {
      save(join(crewState, 'factory.json'), {
        // The inventory seed contains the verifier but no implementation yet.
        baseChecks: 'off',
        planApproval: 'automatic',
        operatorDelivery,
        task: {
          scope: { allow: ['service.mjs', 'regression.json', 'README.md'], deny: [], protected: ['AGENTS.md', 'verify.mjs'] },
          checks: regression.checks,
          workflow: nativeFactoryWorkflow({ plannerModel: options['planner-model'], factoryModel: options['factory-model'] }),
          context: [...(delivery.minTasks ? [
            'Implement only the current task. The project goal and AGENTS.md describe the final contract across several tasks.',
            'Deliver working service.mjs, README.md and executable regression.json for this increment. Preserve all prior behavior.',
          ] : criteria), 'Each delivered file must be at most 64 KiB.',
          ...(options['factory-model'] ? [
            'Make targeted edits to regression.json and preserve the formatting and assertions of existing scenarios.',
            'Add new cases without reformatting the suite. Keep the review diff under 48 KiB.',
          ] : [])].join('\n'),
        },
      })
    }
    const bootstrap = join(root, 'preparacion')
    mkdirSync(bootstrap, { mode: 0o700 })
    for (const name of ['live.log', 'sessions']) {
      const source = join(crewState, name)
      if (lstatSync(source, { throwIfNoEntry: false })) renameSync(source, join(bootstrap, name))
    }
  } catch {
    invalid('No se pudo inicializar el proyecto privado con el checkout seleccionado')
  }
  const report = join(root, 'informe')
  const manifest = { version: 1, mode: options.live ? 'operator-live' : 'prepare-only', requirement: requirement.id,
    ...delivery,
    ...(options.gitea ? { localForge: { engine: 'gitea', mergeIfValid: options['merge-if-valid'] === true,
      ...(perTask ? { perTask: true } : {}) } } : {}),
    ...(options.delivery === 'commit' ? { delivery: 'commit' } : {}),
    ...(regression ? { operatorDelivery, regressionCheck: regression.profile } : {}),
    ...(options['planner-model'] !== undefined ? { plannerModel: options['planner-model'] } : {}),
    ...(options['factory-model'] !== undefined ? { factoryModel: options['factory-model'] } : {}),
    requestDigest: sha(request), provider: 'claude', crewCommit, seed: command(git, ['rev-parse', 'HEAD'], project, env),
    project, report: join(report, 'report.html'),
    reopen: 'CREW_UI_PORT=0 ' + (credentialFile ? goEnvFile + '=' + shellArgument(credentialFile) + ' ' : '') +
      [process.execPath, join(crewRoot, 'crew.mjs')].map(shellArgument).join(' ') +
      ' ui --global --claude --state-root ' + shellArgument(project) }
  save(join(root, 'operator.json'), manifest)
  return { crewRoot, root, project, report, manifest }
}

function startCrew({ crewRoot, project, root }, env) {
  const log = join(root, 'crew-local.log')
  const fd = openSync(log, 'wx', 0o600)
  let child
  try {
    child = spawn(process.execPath, [join(crewRoot, 'crew.mjs'), 'ui', '--global', '--claude', '--state-root', project], {
      cwd: project, env: { ...env, CREW_UI_PORT: '0', CREW_THREAD_SUMMARIES: '0' },
      detached: true, stdio: ['ignore', fd, 'ignore'],
    })
  } finally { closeSync(fd) }
  if (child.pid) children.add(child.pid)
  const available = (async () => {
    let failed = false
    child.once('error', () => { failed = true })
    const deadline = Date.now() + 15_000
    const bytes = Buffer.alloc(64 * 1024)
    const reader = openSync(log, 'r')
    try {
      while (!failed && child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
        const count = readSync(reader, bytes, 0, bytes.length, 0)
        const url = /^Crew · \d+ proyectos guardados · (http:\/\/127\.0\.0\.1:\d{1,5}\/)$/m.exec(bytes.toString('utf8', 0, count))?.[1]
        if (url) return url
        await delay(100)
      }
    } finally { closeSync(reader) }
    throw new UsageError('Crew no publicó una URL local a tiempo')
  })()
  return {
    child, available,
    close({ keepOpen = false } = {}) {
      if (!child.pid) return
      children.delete(child.pid)
      if (keepOpen) child.unref()
      else if (child.exitCode === null && child.signalCode === null) killTree(child.pid)
    },
  }
}

function privateEntries(dir) {
  const state = lstatSync(dir, { throwIfNoEntry: false })
  if (!state) return []
  if (!state.isDirectory() || state.uid !== process.getuid?.() || (state.mode & 0o022)) throw Error()
  const entries = readdirSync(dir, { withFileTypes: true })
  if (entries.length > 100) throw Error()
  return entries
}

function nativeRunState(path, maxBytes = 2 * 1024 * 1024) {
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes ||
        stat.uid !== process.getuid?.() || (stat.mode & 0o022)) throw Error()
    return JSON.parse(readFileSync(fd, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  } finally { if (fd !== undefined) closeSync(fd) }
}

export function nativeWorkPending(project) {
  const state = join(project, '.crew')
  try {
    const chat = join(state, 'operator-chat')
    if (privateEntries(chat).length) {
      const jobs = nativeRunState(join(chat, 'jobs.json'), 32 * 1024 * 1024)
      if (jobs && (jobs.workspace !== project || !Array.isArray(jobs.jobs))) return true
      if (jobs?.jobs.some(job => ['queued', 'running'].includes(job?.status))) return true
    }
    const flows = join(state, 'flows')
    for (const entry of privateEntries(flows)) {
      if (!entry.name.endsWith('.json')) continue
      const flow = nativeRunState(join(flows, entry.name))
      if (!flow) continue
      if (!['completed', 'stopped', 'blocked'].includes(flow.status) ||
          flow.completionJobs?.some(job => ['pending', 'queued'].includes(job.status))) return true
    }
    const scheduler = join(state, 'scheduler')
    if (privateEntries(scheduler).length &&
        ['pending', 'claimed'].some(dir => privateEntries(join(scheduler, dir)).some(entry => entry.name.endsWith('.json')))) return true
    const requests = join(project, '.git', 'crew-requests')
    for (const entry of privateEntries(requests)) {
      if (!entry.isDirectory() || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(entry.name)) continue
      const job = nativeRunState(join(requests, entry.name, 'state.json'))
      if (!job) continue
      const run = nativeRunState(join(project, '.git', 'crew-runs', entry.name, 'state.json'))
      const bound = run?.task?.id === entry.name && run.workspace?.base === job.base
      const phase = bound ? run.phase : job.phase
      if (['scoping', 'starting', 'active', 'awaiting-approval', 'planned', 'planning'].includes(phase)) return true
    }
    return false
  } catch { return true }
}

async function projectUrl(server) {
  const response = await fetch(server, { redirect: 'manual', signal: AbortSignal.timeout(3000) })
  const path = response.headers.get('location')
  if (response.status !== 302 || !/^\/projects\/[a-f0-9]{16}\/$/.test(path ?? '')) {
    invalid('Crew no abrió el proyecto nuevo en el operador global')
  }
  return new URL(path, server).href
}

async function waitForDelivery(activity, project, jobId, child, timeout) {
  const deadline = Date.now() + timeout * 1000
  let last
  let activityError = false
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    try {
      const found = await activity({ project, jobId })
      if (found.status !== last?.status) console.error('Operador global · ' + found.status)
      last = found
      activityError = false
      if (terminal.has(found.status) && !nativeWorkPending(project)) return found
    } catch {
      if (!activityError) console.error('Operador global · actividad pendiente de verificación')
      activityError = true
    }
    await delay(1500)
  }
  const reason = Date.now() >= deadline ? 'operator-timeout' : 'operator-local-ui-stopped'
  return { ...last, status: 'incomplete', delivered: false, reason }
}

function incomplete(report, native, reason, roles, factory, pullRequests) {
  const agentTools = roles?.flatMap(({ role, tools }) => tools.map(({ name, calls, ok, errors }) =>
    ({ role, name, calls, ok, errors }))) ?? null
  const run = { runId: null, ticket: native.requirement === 'inventario/completo' ? 'T05' : 'T01', memory: 'off', accepted: null, reason,
    checks: null, visible: null, attempts: [], reviews: [], recall: false,
    evidence: { origin: 'operator', files: null, agentTools, validations: [], factory } }
  const data = { experiment: randomUUID(), config: { suite: 'inventario', provider: 'operator', native: true, ...native },
    complete: false, runs: [run] }
  exportSuite(data, report)
  if (pullRequests) presentLocalPR(data, report, pullRequests)
}

function resultMetadata(native) {
  const { request, ...metadata } = native
  return metadata
}

export function providerEnvironment(provider, localCommit = false, credentialFile) {
  return {
    HOME: homedir(), USER: userInfo().username, LANG: 'C.UTF-8', TMPDIR: tmpdir(),
    PATH: process.env.PATH, CREW_CLAUDE_BIN: provider.path, DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: '1', CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: '1',
    ...(localCommit ? gitOptions : {}),
    ...(credentialFile ? { [goEnvFile]: credentialFile } : {}),
  }
}

export async function verifyFactoryPolicy({ crewRoot, project, plannerModel, factoryModel, regressionCheck, manifest }) {
  const load = path => import(pathToFileURL(join(crewRoot, path)).href)
  try {
    const [factory, request, workflow, delivery] = await Promise.all([
      load('crew-ui/factory-target.mjs'), load('factory/src/request.js'), load('factory/src/workflow.js'),
      load('crew-ui/operator-delivery.mjs'),
    ])
    const state = join(project, '.crew')
    const expected = manifest?.localForge?.perTask ? flowDelivery : factoryDelivery
    if (!isDeepStrictEqual(await delivery.operatorDelivery(state), expected)) throw Error()
    if (expected.integration) {
      const { flowSpec } = await load('crew-ui/flows.mjs')
      await delivery.checkDeliveryFlow(state, await flowSpec(state, 'delivery'))
    }
    const ui = await factory.factoryPolicy(state)
    const policy = request.readRequestPolicy(join(state, 'factory.json'), { allowAuto: true })
    const currentCheck = publicRegressionCheck()
    const resolved = workflow.resolveWorkflow({ ...policy.workflow, criteria: ['Inventory contract'] })
    const expectedWorkflow = nativeFactoryWorkflow({ plannerModel, factoryModel })
    if (factoryModel && (await load('factory/src/opencode-go.js')).openCodeGoEnvFile !== goEnvFile) throw Error()
    if ((regressionCheck !== undefined && !isDeepStrictEqual(regressionCheck, currentCheck.profile)) ||
        !isDeepStrictEqual(ui.task.checks, currentCheck.checks) || !isDeepStrictEqual(policy.checks, currentCheck.checks) ||
        !isDeepStrictEqual(ui.task.workflow, expectedWorkflow) || resolved.mode !== 'auto' ||
        resolved.maxAttempts !== expectedWorkflow.maxAttempts ||
        ['planner', 'worker', 'reviewer'].some(role => !isDeepStrictEqual(resolved[role], expectedWorkflow[role]))) throw Error()
  } catch {
    invalid('El checkout de Crew no confirmó entrega local por Factory, aprobación automática y todos los roles con ' +
      (factoryModel ? 'OpenCode Go / ' + factoryModel : 'Claude'))
  }
}

export async function operatorExperiment(options) {
  const plannerModel = options['planner-model']
  const factoryModel = options['factory-model']
  if (options.live && options['prepare-only']) invalid('Elegí --live o --prepare-only')
  if (factoryModel !== undefined && (!operatorFactoryModels.includes(factoryModel) || plannerModel !== undefined ||
      options.requirement !== 'inventario-completo' || options.delivery !== 'commit')) {
    invalid('Usá --factory-model deepseek-v4.1-flash|deepseek-v4-pro con inventario-completo y commit, sin --planner-model')
  }
  const credentialFile = factoryCredentialFile(options)
  if (plannerModel !== undefined && (!operatorPlannerModels.includes(plannerModel) ||
      options.requirement !== 'inventario-completo' || options.delivery !== 'commit')) {
    invalid('Modelo de alcance y plan inválido para este modo de operador')
  }
  const requirement = operatorRequirement(options.requirement)
  const { request } = requirement
  const requiresFactory = requirement.id === 'inventario/completo' && options.delivery === 'commit'
  const delivery = deliveryOptions(options, requiresFactory)
  const message = request + operatorSuffix(options.delivery, delivery.minTasks, delivery.chained, options['pr-per-task'])
  if (Buffer.byteLength(message) > 4000) invalid('El pedido supera el límite del operador global')
  const git = executable('git')
  const env = { PATH: process.env.PATH, TMPDIR: tmpdir(), LANG: 'C', ...gitOptions }
  const regression = requiresFactory ? publicRegressionCheck() : undefined
  const prepared = prepareOperator(options, requirement, regression, git, env, delivery, credentialFile)
  if (requiresFactory && (options.live || factoryModel)) {
    await verifyFactoryPolicy({ ...prepared, plannerModel, factoryModel, regressionCheck: prepared.manifest.regressionCheck })
  }
  if (!options.live) return { ...prepared.manifest, complete: false }
  const temporary = mkdtempSync(join(tmpdir(), 'crew-operator-auth-'))
  let live
  try { live = claudeProvider(temporary) } finally { rmSync(temporary, { recursive: true, force: true }) }
  const { openOperator } = await import('./browser.mjs')
  const { readActivity } = await import('./activity.mjs')
  const { verifyDelivery } = await import('./delivery.mjs')
  const native = { crewCommit: prepared.manifest.crewCommit, seed: prepared.manifest.seed, request,
    ...delivery,
    nativeStatus: 'incomplete', published: false, providerVersion: live.version,
    requirement: requirement.id, ...(options.delivery === 'commit' ? { delivery: 'commit' } : {}),
    ...(regression ? { operatorDelivery: prepared.manifest.operatorDelivery, regressionCheck: regression.profile } : {}),
    ...(plannerModel !== undefined ? { plannerModel } : {}),
    ...(factoryModel !== undefined ? { factoryModel } : {}) }
  const runtime = providerEnvironment(live, options.delivery === 'commit', credentialFile)
  if (delivery.minTasks) runtime.CREW_OPERATOR_MAX_MS = String(options.timeout * 1000)
  let publication
  if (options.gitea) {
    const { prepareLocalRepository } = await import('../forge/local-pr.mjs')
    try {
      publication = await prepareLocalRepository({ root: prepared.root, project: prepared.project,
        seed: native.seed, binary: options.gitea, home: options['gitea-home'] })
    } catch (error) {
      throw new UsageError('No se pudo preparar el repositorio local antes de enviar el pedido. ' +
        (error instanceof UsageError ? error.message : 'Revisá el ejecutable y el directorio privado de Gitea.'))
    }
    native.repository = publication.repository
    console.error('Repositorio en Gitea · ' + native.repository.url)
  }
  const running = startCrew(prepared, runtime)
  let browser, url, job, jobId, localPR, flowForge
  const factoryActivity = () => ({ jobId, links: job?.factoryLinks, commits: job?.commits, chainId: job?.chainId })
  let phase = 'operator-ui-unavailable'
  const incompleteResult = reason => ({
    ...prepared.manifest, url, complete: false, reason, ...resultMetadata(native),
    ...(flowForge ? { localPR: flowForge.result } : {}),
  })
  try {
    url = await projectUrl(await running.available)
    console.error('Crew en vivo · ' + url)
    browser = await openOperator({ url, headless: false, playwrightPath: options['playwright-path'],
      channel: options.channel ?? 'chrome' })
    phase = 'operator-submission-unconfirmed'
    const submission = await browser.submit(message)
    jobId = submission.jobId
    if (prepared.manifest.localForge?.perTask) {
      phase = 'operator-flow-forge-unavailable'
      const { startFlowForge } = await import('../forge/flow-forge.mjs')
      flowForge = await startFlowForge({ ...prepared, forge: publication.forge, jobId, seed: native.seed,
        minTasks: native.minTasks, regressionCheck: native.regressionCheck })
    }
    phase = 'operator-progress-unavailable'
    job = await waitForDelivery(readActivity, prepared.project, jobId, running.child, options.timeout)
    Object.assign(native, { nativeStatus: job.status, published: job.delivered === true, jobDigest: sha(jobId) })
    if (job.status !== 'completed' || !job.delivered) {
      const reason = job.reason ?? (job.status === 'completed' ? 'operator-publication-unconfirmed' : 'operator-' + job.status)
      incomplete(prepared.report, native, reason, job.roles,
        observeFactoryExecution(prepared.project, factoryActivity()), flowForge?.result)
      return incompleteResult(reason)
    }
    phase = 'operator-verification-unavailable'
    const report = await verifyDelivery({ project: prepared.project, out: prepared.report, observedRoles: job.roles,
      factoryActivity: factoryActivity(), native })
    const run = report.runs[0]
    const factoryConfirmed = run.evidence?.factory?.status === 'confirmed'
    const taskChain = run.evidence?.taskChain
    if (options.gitea) {
      phase = 'operator-pull-request-unavailable'
      if (flowForge) localPR = await flowForge.finish(report)
      else {
        const { publishLocalPR } = await import('../forge/local-pr.mjs')
        localPR = await publishLocalPR({ root: prepared.root, binary: options.gitea, preparedForge: publication.forge, report,
          mergeIfValid: prepared.manifest.localForge.mergeIfValid, onOpen: pr => console.error('PR local en Gitea · ' + pr.url) })
      }
      // A presentation failure must not hide an already opened or merged PR.
      try { presentLocalPR(report, prepared.report, localPR) } catch {
        console.error('No se pudo actualizar el informe con el PR. Consultá pull-request.json en la carpeta de la corrida.')
        localPR = { ...localPR, reportUpdateFailed: true }
      }
    }
    const autonomous = factoryConfirmed && run.accepted === true && (!delivery.minTasks || taskChain?.status === 'confirmed') &&
      (!flowForge || localPR.state === 'merged')
    return { ...prepared.manifest, url, complete: true, accepted: run.accepted,
      ...(requiresFactory ? { factoryConfirmed, autonomous } : {}),
      ...(taskChain ? { taskChain } : {}), ...(localPR ? { localPR } : {}),
      ...resultMetadata(native) }
  } catch (error) {
    if (!lstatSync(prepared.report, { throwIfNoEntry: false })) incomplete(prepared.report, native, phase, job?.roles,
      observeFactoryExecution(prepared.project, factoryActivity()), flowForge?.result)
    console.error(error instanceof UsageError ? error.message : 'No se pudo confirmar la entrega del operador')
    return incompleteResult(phase)
  } finally {
    await flowForge?.close()
    await browser?.close().catch(() => {})
    const keepOpen = !!url && (!!publication || nativeWorkPending(prepared.project))
    if (keepOpen) console.error((publication ? 'Crew y Gitea siguen disponibles · ' : 'Crew sigue abierto por trabajo pendiente · ') + url)
    running.close({ keepOpen })
  }
}
