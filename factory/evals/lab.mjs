#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { children, killTree, loadCases, positive, readJson, UsageError } from './lib/harness.mjs'
import { exportEvidence } from './lab/export.mjs'
import { executable, fingerprint, harness, here, revision, rubric, sha } from './lab/isolation.mjs'
import { claudeModels, claudeProvider, liveProvider, model } from './lab/provider.mjs'
import { heldOutCases, lessonText, registration } from './lab/chat/study.mjs'
import { claudeMemory, claudeSettings } from './lab/learning.mjs'
import { compare, createPair, executePair, summary } from './lab/report.mjs'
import { contract, interrupt, measure, rehearse } from './lab/run.mjs'

const help = 'Laboratorio de Crew Factory\n' + [
  'node factory/evals/lab.mjs --baseline <SHA> --candidate <SHA> --out <directorio nuevo>',
  'node factory/evals/lab.mjs --claude-learning <1|2|3|4> --out <directorio nuevo> [--fixture reference|holdout-miss|false-positive]',
  '  --claude-learning      Ensayo sin inferencia del plan con y sin lección. Incompatible con --live y --ui',
  'node factory/evals/lab.mjs --suite inventario --revision <SHA> --out <directorio nuevo>',
  'node factory/evals/lab.mjs --operator --provider claude --requirement inventario|inventario-completo|<archivo.json> [--live|--prepare-only]',
  '  --prepare-only         Preparar el proyecto y la apertura en Crew sin iniciar inferencia (predeterminado)',
  '  --factory-model deepseek-v4.1-flash|deepseek-v4-pro   OpenCode Go para todos los roles de Factory',
  '  --factory-env-file <ruta absoluta>   Referencia al archivo de credencial de OpenCode Go',
  '  --planner-model sonnet|haiku|opus   Alcance y plan para inventario completo con commit',
  '  --delivery commit     Exige una entrega versionada en Git local',
  '  --min-tasks <2–14>     Mínimo de tareas con aportes funcionales verificados en inventario completo con commit',
  '  --chain                Requiere que el operador lance todas las tareas de --min-tasks en un solo envío',
  '  --gitea <ejecutable>   Crea un repositorio por corrida en vivo y vuelve a validar la entrega en un PR local',
  '  --gitea-home <ruta>    Comparte la instancia local de Gitea entre pruebas con repositorios independientes',
  '  --merge-if-valid       Integra el PR de --gitea solo si pasa la verificación independiente',
  '  --pr-per-task          Ejecuta PR, validación y merge en cada flujo de --chain con --gitea y --merge-if-valid',
  '  --crew-root <ruta>     Otro checkout local de Crew. Por defecto usa el actual',
  '  --playwright-path <ruta> --channel chrome   Navegador del operador real',
  '  --timeout <segundos>   Espera total del operador (1800, máximo 3600)',
  '  --live                 El operador pide aprobación manual cuando la política del proyecto la exige',
  'node factory/evals/lab.mjs --report <directorio> [--observations <archivo>] [--export <directorio nuevo>]',
  '  --repo <directorio>    Checkout de Crew con los dos commits locales confiables',
  '  --case <id>            Requerimiento versionado (reservas)',
  '  --fixture <escenario>  reference (predeterminado), false-positive, invalid-input o repair. Suite: reference o memory-miss',
  '  --repeat <n>           De 1 a 10 pares simulados, alternando el orden',
  '  --ui                   Abrir la tarea en Crew y seguir las etapas en vivo desde el navegador',
  '  --live                 Para un par, hasta 3 llamadas por lado por defecto',
  '  --provider <nombre>    En un par real: codex (predeterminado) o claude (suscripción de Claude.ai)',
  '                         En inventario real: --live --provider claude fuera de CI, 6 sesiones, hasta 18 llamadas',
  '                         La suite no acepta --attempts, --repeat ni --approved-memory',
  '  --attempts <n>         1 o 2 intentos por lado (1 real, 2 simulados). Con 2 hay hasta 5 llamadas',
  '  --timeout <segundos>   Límite de Factory por lado del par (180, máximo 300)',
  '  --approved-memory <archivo> --memory-sha256 <digest>    Lección aprobada para ambos lados',
  '  --json                 Imprimir el informe completo',
  '  --export <directorio>  Guardar HTML autónomo, resumen Markdown y evidencia JSON para compartir',
].join('\n')

function memory(values) {
  const file = values['approved-memory']
  const digest = values['memory-sha256']
  if (file === undefined && digest === undefined) return { mode: 'off' }
  try {
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.size > 16000) throw Error()
    const bytes = readFileSync(file)
    if (sha(bytes) !== digest) throw Error()
    const { approved, approvedBy, evidence, lesson, scope } = JSON.parse(bytes)
    // A scoped experimental grant cannot authorize shared context across arms.
    if (scope === 'reservas:planner-only') throw Error()
    if (approved !== true || ![approvedBy, evidence, lesson].every(text =>
      typeof text === 'string' && text.trim() && !text.includes('\0')) || Buffer.byteLength(lesson) > 12000) throw Error()
    return { mode: 'approved', digest, lesson }
  } catch {
    throw new UsageError('Se requiere una lección aprobada con evidencia y SHA-256 exacto')
  }
}

function options(args) {
  const text = { type: 'string' }
  const flag = { type: 'boolean' }
  let values
  try {
    values = parseArgs({ args, options: {
      help: { ...flag, short: 'h' }, baseline: text, candidate: text, suite: text, revision: text, out: text, case: text, repo: text,
      repeat: text, attempts: text, live: flag, provider: text, ui: flag, operator: flag, requirement: text, delivery: text,
      'min-tasks': text, chain: flag, gitea: text, 'gitea-home': text, 'merge-if-valid': flag, 'pr-per-task': flag,
      'crew-root': text, 'playwright-path': text, 'planner-model': text, 'factory-model': text, 'factory-env-file': text,
      'prepare-only': flag, channel: text, fixture: text, timeout: text, json: flag, report: text, observations: text,
      export: text, 'claude-learning': text,
      'approved-memory': text, 'memory-sha256': text,
    } }).values
  } catch {
    throw new UsageError(help)
  }
  if (values.help) return values
  if (values['claude-learning'] !== undefined) {
    if (values.live) throw new UsageError('Ensayo sin inferencia. Falta verificar autorización, aislamiento y capacidad incluida para seis turnos de Claude sin cargos adicionales.')
    if (!/^[1-4]$/.test(values['claude-learning']) || !values.out ||
        Object.keys(values).some(k => !['claude-learning', 'out', 'fixture', 'json'].includes(k)) ||
        !['reference', 'holdout-miss', 'false-positive'].includes(values.fixture ?? 'reference')) throw new UsageError(help)
    const { commit } = registration().engine
    return { ...values, pair: Number(values['claude-learning']), baseline: commit, candidate: commit,
      repeat: 1, attempts: claudeSettings.attemptsPerArm, timeout: claudeSettings.secondsPerArm }
  }
  if (values.report && Object.keys(values).every(key => ['report', 'observations', 'json', 'export'].includes(key))) return values
  if (values.operator) {
    if (values['planner-model'] !== undefined &&
        (!['sonnet', 'haiku', 'opus'].includes(values['planner-model']) ||
          values.requirement !== 'inventario-completo' || values.delivery !== 'commit')) {
      throw new UsageError('Usá --planner-model sonnet|haiku|opus solo con --requirement inventario-completo --delivery commit')
    }
    if (values.live && values['prepare-only']) throw new UsageError('Elegí --live o --prepare-only')
    const allowed = ['operator', 'provider', 'requirement', 'out', 'live', 'prepare-only', 'crew-root',
      'playwright-path', 'channel', 'timeout', 'json', 'delivery', 'planner-model', 'factory-model', 'factory-env-file', 'min-tasks', 'chain', 'gitea', 'gitea-home', 'merge-if-valid', 'pr-per-task']
    if (!Object.keys(values).every(key => allowed.includes(key)) || values.provider !== 'claude' ||
        !values.requirement || (values.delivery !== undefined && values.delivery !== 'commit') || (values.channel !== undefined && values.channel !== 'chrome') ||
        (values.live && (process.env.CI || process.env.GITHUB_ACTIONS))) {
      throw new UsageError('Usá --operator --provider claude con un requerimiento del Lab. --live solo fuera de CI')
    }
    return { ...values, timeout: positive(values.timeout, '--timeout', 1800, 3600) }
  }
  if (['requirement', 'crew-root', 'playwright-path', 'channel', 'delivery', 'planner-model', 'factory-model', 'factory-env-file', 'prepare-only', 'min-tasks', 'chain', 'gitea', 'gitea-home', 'merge-if-valid', 'pr-per-task']
    .some(key => values[key] !== undefined)) throw new UsageError(help)
  if (values.suite !== undefined || values.revision !== undefined) {
    const allowed = ['suite', 'revision', 'out', 'repo', 'ui', 'json', 'fixture', 'live', 'provider']
    if (values.suite !== 'inventario' || !values.revision || !values.out ||
        !Object.keys(values).every(key => allowed.includes(key)) ||
        !['reference', 'memory-miss'].includes(values.fixture ?? 'reference') ||
        (values.live ? values.provider !== 'claude' || values.fixture !== undefined || process.env.CI || process.env.GITHUB_ACTIONS
          : values.provider !== undefined)) throw new UsageError(help)
    return values
  }
  if (!values.baseline || !values.candidate || !values.out || values.observations !== undefined || values.export !== undefined ||
      values.report !== undefined || !['reference', 'false-positive', 'invalid-input', 'repair'].includes(values.fixture ?? 'reference')) {
    throw new UsageError(help)
  }
  if (values.live && (process.env.CI || process.env.GITHUB_ACTIONS || values.fixture !== undefined || values.repeat !== undefined)) {
    throw new UsageError('La ejecución real requiere una sola pareja fuera de CI, sin fixtures ni repeticiones')
  }
  if (values.provider !== undefined && (!values.live || !['claude', 'codex'].includes(values.provider))) {
    throw new UsageError('Usá --live --provider claude o --live --provider codex')
  }
  return { ...values, repeat: positive(values.repeat, '--repeat', 1, 10),
    attempts: positive(values.attempts, '--attempts', values.live ? 1 : 2, 2),
    timeout: positive(values.timeout, '--timeout', 180, 300) }
}

function preflight(provider) {
  const home = mkdtempSync(join(tmpdir(), 'crew-preflight-'))
  try {
    return provider === 'claude' ? claudeProvider(home) : liveProvider(home)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

function outputDirectory(repo, out) {
  const target = resolve(out)
  if (!lstatSync(dirname(target), { throwIfNoEntry: false })) throw new UsageError('El directorio padre debe existir')
  const dir = join(realpathSync(dirname(target)), basename(target))
  if ([repo, join(here, '../../..')].some(root => dir.startsWith(realpathSync(root) + sep))) {
    throw new UsageError('Guardá los recibos fuera de los checkouts de Crew')
  }
  if (lstatSync(dir, { throwIfNoEntry: false })) throw new UsageError('Ya existe la reserva. Consultá --report.')
  return dir
}

function reserveDirectory(dir) {
  try {
    mkdirSync(dir, { mode: 0o700 })
  } catch {
    throw new UsageError('Usá un directorio nuevo con padre existente. Ante una reserva previa consultá --report.')
  }
}

function restrictEnvironment(git) {
  // Only affects this CLI process and its verification helpers.
  process.env = { PATH: dirname(git) + ':/usr/bin:/bin', TMPDIR: tmpdir(), LANG: 'C',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '' }
}

async function experiment(options) {
  const [item] = loadCases(join(here, 'cases'), [options.case ?? 'reservas'])
  const repo = resolve(options.repo ?? join(here, '../../..'))
  const { lesson, ...snapshot } = options.pair ? claudeMemory(options.pair) : memory(options)
  if (options.pair) {
    lessonText()
    heldOutCases()
    if (fingerprint(item.task) !== registration().requirement) throw new UsageError('Requerimiento incompatible')
  }
  const revisions = { baseline: revision(repo, options.baseline), candidate: revision(repo, options.candidate) }
  const dir = outputDirectory(repo, options.out)
  const live = options.live && preflight(options.provider)
  const ui = options.ui && await import('./lab/ui.mjs')
  reserveDirectory(dir)
  const maxAttempts = options.attempts
  const task = contract(item, maxAttempts, lesson)
  const git = executable('git')
  const provider = live?.provider === 'claude' ? { provider: 'claude', model: claudeModels.worker, models: claudeModels }
    : { provider: 'codex', model }
  const browser = ui && ui.browserCommand()
  restrictEnvironment(git)
  const config = {
    case: item.id, seed: item.base, task: fingerprint(task), criteria: fingerprint(item.task.criteria),
    rubric: rubric(item), harness: harness(item), node: process.version,
    git: execFileSync(git, ['--version'], { encoding: 'utf8' }).trim(),
    platform: process.platform, arch: process.arch,
    memory: snapshot, maxAttempts, maxCalls: 1 + 2 * maxAttempts, timeoutSeconds: options.timeout,
    ...(options.pair && { exercise: 'claude-learning', settings: claudeSettings }),
    ...(live ? { ...provider, interface: 'text-only', version: live.version, binary: live.binary }
      : { provider: 'fixture', model: null, scenario: options.fixture ?? 'reference' }),
  }
  const plan = createPair(dir, config, revisions, options.repeat)
  if (options.pair) return executePair(dir, slot =>
    rehearse(item, revisions[slot.arm], { id: slot.runId, ...task }, config, slot.condition))
  const monitor = ui ? await ui.openLab(dir, item, plan, browser) : null
  try {
    const report = await executePair(dir, slot =>
      measure(item, revisions[slot.arm], { id: slot.runId, ...task }, config, live, monitor?.start(slot)),
    monitor?.received)
    await monitor?.finish(report)
    return report
  } finally {
    monitor?.close()
  }
}

function inventoryConfig(git, live, scenario) {
  return {
    timeoutSeconds: live ? 300 : 180, node: process.version,
    git: execFileSync(git, ['--version'], { encoding: 'utf8' }).trim(),
    ...(live ? { provider: 'claude', model: claudeModels.worker, models: claudeModels, scenario: null,
      interface: 'text-only', version: live.version, binary: live.binary }
      : { provider: 'fixture', model: null, scenario: scenario ?? 'reference' }),
  }
}

async function inventoryExperiment(options) {
  const git = executable('git')
  const repo = resolve(options.repo ?? join(here, '../../..'))
  const engine = revision(repo, options.revision)
  const suite = await import('./lab/inventory/suite.mjs')
  const ui = options.ui && await import('./lab/ui.mjs')
  const dir = outputDirectory(repo, options.out)
  const live = options.live && preflight('claude')
  const browser = ui && ui.browserCommand()
  restrictEnvironment(git)
  const config = inventoryConfig(git, live, options.fixture)
  reserveDirectory(dir)
  const report = await suite.runSuite(dir, engine, config, live, ui && ((item, plan) => ui.openLab(dir, item, plan, browser)))
  if (!ui) {
    const { exportSuite } = await import('./lab/inventory/presentation.mjs')
    exportSuite(report, join(dir, 'informe'))
  }
  return report
}

function isInventoryReport(dir) {
  const manifest = join(dir, 'manifest.json')
  const stat = lstatSync(manifest, { throwIfNoEntry: false })
  return stat?.isFile() && stat.nlink === 1 && stat.size < 1024 * 1024 &&
    readJson(manifest)?.config?.suite === 'inventario'
}

async function main(args) {
  const config = options(args)
  if (config.help) return console.log(help)
  if (config.operator) {
    const { operatorExperiment } = await import('./lab/evidence/operator.mjs')
    const result = await operatorExperiment(config)
    if (config.json) console.log(JSON.stringify(result, null, 2))
    else {
      console.log(config.live ? 'Operador nativo · ' + (result.complete ? result.accepted ? 'Aceptado' : 'Rechazado' : 'Incompleto')
        : 'Proyecto de inventario preparado sin inferencia')
      if (result.factoryModel) console.log('Factory · OpenCode Go / ' + result.factoryModel)
      if (config.live && result.operatorDelivery) {
        console.log('Autonomía de Factory · ' + (result.autonomous === true ? 'Confirmada' : 'Sin confirmar'))
      }
      if (result.taskChain) console.log('Tareas con aporte funcional · ' + result.taskChain.contributingTasks + ' de ' + result.minTasks + ' requeridas')
      if (result.repository) console.log('Repositorio · ' + result.repository.url)
      for (const pull of result.localPR?.tasks ?? (result.localPR ? [result.localPR] : [])) {
        console.log('PR local · ' + [pull.task, pull.state, pull.reason, pull.url].filter(Boolean).join(' · '))
      }
      console.log('Proyecto · ' + result.project)
      console.log('Informe · ' + result.report)
      console.log('Reabrir · ' + result.reopen)
    }
    const accepted = result.operatorDelivery ? result.autonomous === true : result.accepted === true
    const delivered = !config.gitea || result.localPR?.state === (config['merge-if-valid'] ? 'merged' : 'validated')
    const incomplete = !result.complete || result.localPR?.state === 'error' || result.localPR?.reportUpdateFailed
    process.exitCode = !config.live ? 0 : incomplete ? 2 : accepted && delivered ? 0 : 1
    return
  }
  const observations = config.observations === undefined ? [] : readJson(config.observations)
  if (!Array.isArray(observations)) throw new UsageError('Observaciones ilegibles')
  if (config.suite || (config.report && isInventoryReport(config.report))) {
    if (config.observations !== undefined) throw new UsageError('La suite no acepta observaciones de un par')
    const { readSuite } = await import('./lab/inventory/suite.mjs')
    const { suiteSummary, exportSuite } = await import('./lab/inventory/presentation.mjs')
    const { withoutSourceFiles } = await import('./lab/evidence/source.mjs')
    const report = config.report ? readSuite(config.report) : await inventoryExperiment(config)
    if (config.export !== undefined) exportSuite(report, config.export)
    console.log(config.json ? JSON.stringify(withoutSourceFiles(report), null, 2) : suiteSummary(report))
    const unknown = report.runs.some(run => run.accepted === null && run.reason !== 'not-started')
    process.exitCode = unknown ? 2 : report.runs.some(run => run.accepted === false) ? 1 : report.complete ? 0 : 2
    return
  }
  const report = config.report ? compare(config.report, observations) : await experiment(config)
  if (config.export !== undefined) exportEvidence(report, config.export)
  console.log(config.json ? JSON.stringify(report, null, 2) : summary(report))
  process.exitCode = !report.comparison && !report.recovery?.complete && !report.learning?.complete
    ? 2 : report.runs.every(run => run.accepted) ? 0 : 1
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.once(signal, () => {
    for (const pid of children) killTree(pid)
    interrupt()
    process.exit(130)
  })
}
main(process.argv.slice(2)).catch(error => {
  console.error(error instanceof UsageError ? error.message : 'Falló el laboratorio. Verificá los recibos con --report.')
  process.exitCode = error instanceof UsageError ? 3 : 2
})
