// Compare two sealed native experiments using the current offline evaluator.
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { parseArgs, isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'
import { UsageError } from '../../lib/harness.mjs'
import { fingerprint } from '../isolation.mjs'
import { ticket } from '../inventory/case.mjs'
import { verifyDelivery } from './delivery.mjs'
import { normalizedRegressionChecks } from './regression-check.mjs'
import { checkedFactoryExecution } from './factory-execution.mjs'
import { comparisonRoles, readComparisonMetrics, readMetricsText } from './comparison-metrics.mjs'
import { privateDirectory, readPrivateJson, revalidateOperatorRun } from './operator-record.mjs'

const invalid = message => { throw new UsageError(message) }
const roles = { operator: 'Operador', scope: 'Alcance', plan: 'Planificación', worker: 'Implementación', review: 'Revisión' }
const labels = { input: 'Tokens de entrada con caché', cached: 'Tokens leídos de caché', output: 'Tokens de salida',
  elapsedMs: 'Tiempo (ms)', attempts: 'Intentos', toolCalls: 'Llamadas a herramientas', toolErrors: 'Errores de herramienta' }
const oid = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)
const nodeVersion = value => typeof value === 'string' && /^v\d+\.\d+\.\d+$/.test(value)
const providerVersion = value => typeof value === 'string' && /^\d+\.\d+\.\d+ \(Claude Code\)$/.test(value)
const inside = (path, root) => path === root || path.startsWith(root + sep)
const same = isDeepStrictEqual

function inspectConditions({ project, manifest, originalConfig }, report) {
  const planned = manifest.plannerModel ?? 'sonnet'
  const config = report.config
  if (manifest.requirement !== 'inventario/completo' || manifest.delivery !== 'commit' ||
      originalConfig?.requirement !== manifest.requirement || originalConfig?.delivery !== manifest.delivery ||
      originalConfig.crewCommit !== manifest.crewCommit || originalConfig.seedTree !== config.seedTree ||
      !nodeVersion(originalConfig.node) || !providerVersion(originalConfig.providerVersion) || !oid(config.seedTree)) {
    invalid('La corrida no tiene una entrega integral sellada con runtime y semilla verificables')
  }
  const state = join(project, '.crew')
  if (!privateDirectory(state)) invalid('No se pudo verificar la política del proyecto')
  const factory = readPrivateJson(join(state, 'factory.json'), 64 * 1024)
  const workflow = readPrivateJson(join(state, 'workflow.json'), 64 * 1024)
  const goal = readMetricsText(join(state, 'goal.md'), 64 * 1024)
  const task = factory?.task
  const checks = normalizedRegressionChecks(task?.checks, manifest.regressionCheck)
  const requiredDelivery = { engine: 'factory', commit: 'local' }
  if (!same(factory?.operatorDelivery, requiredDelivery) || !same(manifest.operatorDelivery, requiredDelivery) ||
      !same(originalConfig.operatorDelivery, requiredDelivery) ||
      factory?.planApproval !== 'automatic' || task?.workflow?.mode !== 'auto' || task.workflow.maxAttempts !== 2 ||
      task.workflow.planner?.provider !== 'claude' || task.workflow.planner.model !== planned ||
      !same(task.workflow.worker, { provider: 'claude', model: 'sonnet' }) ||
      !same(task.workflow.reviewer, { provider: 'claude', model: 'opus' }) ||
      typeof task.context !== 'string' || !task.context.trim() || !goal ||
      !checks || (manifest.regressionCheck && report.runs[0]?.evidence?.factory?.proof?.checkCount !== checks.length) ||
      !same(task.scope, { allow: ['service.mjs', 'regression.json', 'README.md'], deny: [], protected: ['AGENTS.md', 'verify.mjs'] }) ||
      !same(workflow, { flowPolicy: { agentCommands: ['node verify.mjs'] } })) invalid('La política no coincide con el caso integral')
  const frozen = structuredClone(factory)
  delete frozen.task.workflow.planner.model
  frozen.task.checks = checks
  return { planned, checkProfile: manifest.regressionCheck ? 'http-sqlite' : 'historical', crewCommit: manifest.crewCommit, node: originalConfig.node, revalidatorNode: config.node,
    claudeVersion: originalConfig.providerVersion, seedTree: config.seedTree,
    contractDigest: fingerprint({ factory: frozen, workflow, goalDigest: fingerprint(goal), requestDigest: manifest.requestDigest,
      sourceEvidence: config.sourceEvidence }) }
}

function toolTotals(roles) {
  return Object.fromEntries(Object.entries(roles).map(([role, evidence]) => [role, {
    ...evidence, toolCalls: evidence.tools?.reduce((total, row) => total + row.calls, 0) ?? null,
    toolErrors: evidence.tools?.reduce((total, row) => total + row.errors, 0) ?? null,
  }]))
}

function summarize(record, report) {
  const conditions = inspectConditions(record, report)
  const [run] = report.runs
  const controls = Object.keys(ticket('T05').acceptance).sort()
  if (run.ticket !== 'T05' || controls.length !== 16 ||
      !same(Object.keys(run.checks ?? {}).sort(), controls) ||
      controls.some(name => typeof run.checks[name] !== 'boolean')) invalid('Falta la verificación completa de los 16 controles')
  const evidence = run.evidence
  if (report.config.minTasks !== undefined && evidence.taskChain?.status !== 'confirmed') {
    invalid('La comparación requiere confirmar todas las tareas de desarrollo solicitadas')
  }
  const factory = checkedFactoryExecution(evidence.factory, run.candidate?.tree)
  if (factory.status !== 'confirmed') invalid('La comparación requiere que Factory haya terminado sobre el árbol de ambas entregas')
  const checks = controls.filter(name => run.checks[name]).length
  const commit = oid(run.commit) && run.commit !== report.config.seed && oid(run.candidate?.tree)
  const regression = evidence.validations.find(row => row.id === 'external')?.trace
    .find(row => row.channel === 'agent-regression' && row.counts === 'observed')
  const usage = readComparisonMetrics(record, evidence)
  const rolesWithTools = toolTotals(usage.roles)
  return { conditions, functional: { passed: checks, total: controls.length, accepted: run.accepted === true },
    factory: factory.status, commit, accepted: run.accepted === true && factory.status === 'confirmed' && commit,
    elapsedMs: factory.elapsedMs, flowMs: factory.proof?.elapsedMs ?? null,
    regressions: { scenarios: regression?.scenarioCount ?? null, responses: regression?.stepCount ?? null },
    roles: rolesWithTools, tokens: usage.total, factoryCoverage: usage.factoryCoverage }
}

export function difference(before, after) {
  if (before == null || after == null) return { difference: null, percent: null }
  return { difference: after - before, percent: before > 0 ? Math.round((after - before) / before * 1000) / 10 : null }
}

function compareValues(before, after) {
  return { before, after, ...difference(before, after) }
}

export function compareReports(baseline, candidate) {
  if (baseline.factory !== 'confirmed' || candidate.factory !== 'confirmed') {
    invalid('La comparación requiere que Factory haya terminado sobre el árbol de ambas entregas')
  }
  const { planned: beforeModel, ...before } = baseline.conditions
  const { planned: afterModel, ...after } = candidate.conditions
  if (before.checkProfile !== after.checkProfile) invalid('Las corridas usan perfiles distintos de controles de Factory')
  if (!same(before, after)) invalid('La semilla, el pedido, la política o el runtime difieren entre las corridas')
  if (beforeModel === afterModel) invalid('Las dos corridas usan el mismo modelo configurado para alcance y planificación')
  const heldRoles = ['operator', 'worker', 'review']
  for (const role of heldRoles) {
    if (baseline.roles[role].models && candidate.roles[role].models &&
        !same(baseline.roles[role].models, candidate.roles[role].models)) {
      invalid('Un modelo efectivo fuera de alcance y planificación difiere entre las corridas')
    }
  }
  const roleChanges = Object.fromEntries(comparisonRoles.map(role => {
    const a = baseline.roles[role], b = candidate.roles[role]
    return [role, Object.fromEntries(Object.keys(labels).map(key => [key,
      compareValues(a.tokens[key] ?? a[key] ?? null, b.tokens[key] ?? b[key] ?? null)]))]
  }))
  const totals = { ...Object.fromEntries(Object.keys(baseline.tokens).map(key => [key,
    compareValues(baseline.tokens[key], candidate.tokens[key])])),
    elapsedMs: compareValues(baseline.elapsedMs, candidate.elapsedMs), flowMs: compareValues(baseline.flowMs, candidate.flowMs) }
  return { version: 1, samples: { baseline: 1, candidate: 1 }, conditions: before, baseline, candidate, roleChanges, totals }
}

const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const display = value => value == null ? 'Sin dato' : typeof value === 'number' ? new Intl.NumberFormat('es-AR').format(value) : escape(value)
const status = value => value ? 'Sí' : 'No'

function html(report) {
  const { baseline, candidate, totals, roleChanges } = report
  const summary = [
    ['Modelo configurado para alcance y plan', baseline.conditions.planned, candidate.conditions.planned],
    ['Resultado conjunto', status(baseline.accepted), status(candidate.accepted)],
    ['Controles funcionales', baseline.functional.passed + '/16', candidate.functional.passed + '/16'],
    ['Factory y Dagu', baseline.factory === 'confirmed' ? 'Confirmada' : 'Sin confirmar', candidate.factory === 'confirmed' ? 'Confirmada' : 'Sin confirmar'],
    ['Commit de entrega verificado', status(baseline.commit), status(candidate.commit)],
    ['Escenarios de regresión con reset', baseline.regressions.scenarios, candidate.regressions.scenarios],
    ['Respuestas HTTP en regresiones', baseline.regressions.responses, candidate.regressions.responses],
  ]
  const outcome = summary.map(([label, a, b]) => '<tr><th scope="row">' + label + '</th><td>' + display(a) +
    '</td><td>' + display(b) + '</td></tr>').join('')
  const table = (entries, elapsedLabel = labels.elapsedMs) => '<table><thead><tr><th>Métrica</th><th>Base</th><th>Candidata</th><th>Diferencia</th><th>Cambio</th></tr></thead><tbody>' +
    Object.entries(entries).map(([key, row]) => '<tr><th scope="row">' + (key === 'elapsedMs' ? elapsedLabel : labels[key] ?? 'Tiempo del flujo (ms)') +
      '</th><td>' + display(row.before) + '</td><td>' + display(row.after) + '</td><td>' + display(row.difference) +
      '</td><td>' + display(row.percent) + (row.percent === null ? '' : ' %') + '</td></tr>').join('') + '</tbody></table>'
  const tools = recorded => recorded?.map(tool => escape(tool.name) + ' × ' + tool.calls + ' (' + tool.errors + (tool.errors === 1 ? ' error)' : ' errores)')).join(', ') ?? 'Sin dato'
  const details = comparisonRoles.map(role => {
    const a = baseline.roles[role], b = candidate.roles[role]
    return '<details><summary>' + roles[role] + '</summary><p>Modelo efectivo · Base ' + display(a.models?.join(', ')) +
      ' · Candidata ' + display(b.models?.join(', ')) + '</p>' + table(roleChanges[role], role === 'scope' ? 'Intervalo hasta planificación, incluido el arranque (ms)' : undefined) +
      '<p>Herramientas de la base · ' + tools(a.tools) + '</p><p>Herramientas de la candidata · ' + tools(b.tools) + '</p></details>'
  }).join('')
  const partial = [baseline, candidate].some(run => run.factoryCoverage === 'partial')
    ? '<p>Una corrida registró varias ejecuciones de Factory. Los datos por etapa corresponden a la ejecución vinculada con la entrega. Su consumo total queda sin confirmar.</p>' : ''
  const css = readFileSync(new URL('../report.css', import.meta.url), 'utf8')
  return '<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'">' +
    '<title>Comparación de inventario</title><style>' + css + '</style><body><main>' +
    '<section class="panel"><h1>Comparación de inventario</h1><p>Una corrida por variante. Las diferencias corresponden a estas dos corridas.</p>' +
    '<table><thead><tr><th>Resultado</th><th>Base</th><th>Candidata</th></tr></thead><tbody>' + outcome + '</tbody></table></section>' +
    '<section class="panel"><h2>Consumo y tiempo</h2><p>El total incluye el operador y las etapas de Factory. Los datos faltantes quedan sin estimar.</p>' +
    partial + table(totals) + '</section><section class="panel"><h2>Evidencia por etapa</h2>' + details + '</section></main></body></html>'
}

export async function compareOperatorRuns({ baseline, candidate, out }) {
  const roots = [baseline, candidate].map(path => {
    const absolute = resolve(path)
    if (!privateDirectory(absolute)) invalid('Indicá directorios privados de corridas cerradas')
    return realpathSync(absolute)
  })
  if (inside(roots[0], roots[1]) || inside(roots[1], roots[0])) invalid('Indicá dos corridas distintas')
  const target = join(realpathSync(dirname(resolve(out))), basename(resolve(out)))
  if (roots.some(root => inside(target, root)) || lstatSync(target, { throwIfNoEntry: false })) {
    invalid('Guardá la comparación en un directorio privado nuevo fuera de las corridas')
  }
  const temporaryParent = realpathSync(tmpdir())
  if (roots.some(root => inside(temporaryParent, root))) invalid('El directorio temporal debe quedar fuera de las corridas')
  const temporary = mkdtempSync(join(temporaryParent, 'crew-operator-compare-'))
  try {
    const observed = []
    for (const [index, root] of roots.entries()) {
      await revalidateOperatorRun(root, join(temporary, String(index)), verifyDelivery, {
        inspect: (record, report) => observed.push(summarize(record, report)),
      })
    }
    const comparison = compareReports(...observed)
    mkdirSync(target, { mode: 0o700 })
    const options = { flag: 'wx', mode: 0o600 }
    try {
      writeFileSync(join(target, 'comparison.json'), JSON.stringify(comparison, null, 2) + '\n', options)
      writeFileSync(join(target, 'report.html'), html(comparison), options)
    } catch (error) {
      rmSync(target, { recursive: true, force: true })
      throw error
    }
    return comparison
  } finally { rmSync(temporary, { recursive: true, force: true }) }
}

async function main(args) {
  const string = { type: 'string' }
  let options
  try { options = parseArgs({ args, options: { baseline: string, candidate: string, out: string } }).values }
  catch { invalid('Usá --baseline <corrida> --candidate <corrida> --out <directorio privado nuevo>') }
  if (!options.baseline || !options.candidate || !options.out) {
    invalid('Usá --baseline <corrida> --candidate <corrida> --out <directorio privado nuevo>')
  }
  await compareOperatorRuns(options)
  console.log('Comparación guardada en ' + join(resolve(options.out), 'report.html'))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof UsageError ? error.message : 'No se pudo comparar las corridas')
    process.exitCode = error instanceof UsageError ? 3 : 2
  })
}
