// Inspect an operator's existing delivery. Git and the working project stay read-only.
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { UsageError } from '../../lib/harness.mjs'
import { grade, ticket } from '../inventory/case.mjs'
import { exportSuite } from '../inventory/presentation.mjs'
import { executable, fingerprint, flatTree } from '../isolation.mjs'
import { seal } from '../report.mjs'
import { observeFactoryExecution, observeTaskChain } from './factory-execution.mjs'
import { checkedOperatorActivity, readOperatorActivity } from './activity.mjs'
import { fixedNames, makeSourceEvidence, sourceManifest, sourceNames } from './source.mjs'
import { readSnapshot, trustedSeed, verifyVisible } from './snapshot.mjs'

const invalid = message => { throw new UsageError(message) }
const allNames = [...fixedNames, ...sourceNames]

function gitState(root, binding, seed, seedTree) {
  const git = executable('git')
  const env = { PATH: '/usr/bin:/bin', LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_ALLOW_PROTOCOL: '' }
  const read = (...args) => execFileSync(git, ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024, timeout: 5000,
  })
  let head, entries, index, others
  try {
    if (realpathSync(read('rev-parse', '--show-toplevel').trim()) !== root) throw Error()
    head = read('rev-parse', '--verify', 'HEAD').trim()
    entries = read('ls-tree', '-rz', 'HEAD')
    index = read('ls-files', '--stage', '-z')
    others = read('ls-files', '--others', '--exclude-standard', '-z')
  } catch {
    invalid('Usá la raíz de un proyecto Git local con un commit inicial')
  }
  function checkRows(records, pattern) {
    const blobs = new Map()
    for (const record of records.split('\0').filter(Boolean)) {
      const row = pattern.exec(record)
      if (!row || !allNames.includes(row[2]) || blobs.has(row[2])) invalid('Git contiene archivos o modos ajenos al proyecto T01')
      blobs.set(row[2], row[1])
    }
    if (fixedNames.some(name => blobs.get(name) !== binding.fixed[name])) invalid('Los archivos fijos no coinciden con la semilla')
  }
  if (!/^[a-f0-9]{40}$/.test(head)) invalid('Se requiere un commit Git local verificable')
  checkRows(entries, /^100644 blob ([a-f0-9]{40})\t([^\t]+)$/)
  checkRows(index, /^100644 ([a-f0-9]{40}) 0\t([^\t]+)$/)
  if (others.split('\0').filter(Boolean).some(name => !sourceNames.includes(name))) {
    invalid('El proyecto tiene archivos no versionados fuera de la entrega T01')
  }
  const state = { head, entries, index, others }
  if (!seed) return state
  if (head === seed) return { ...state, commitReason: 'operator-commit-missing' }
  const unverified = { ...state, commitReason: 'operator-commit-unverified' }
  try {
    if (!/^[a-f0-9]{40}$/.test(seed) || read('rev-parse', '--verify', seed + '^{tree}').trim() !== seedTree ||
        read('remote').trim() || others) return unverified
    read('merge-base', '--is-ancestor', seed, head)
    const ignored = read('ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z')
    if (ignored.split('\0').filter(Boolean).some(name => name !== '.crew/')) return unverified
    const changed = read('log', '--format=', '-m', '--name-only', '--no-renames', '-z', seed + '..' + head)
    if (changed.split('\0').filter(Boolean).some(name => !sourceNames.includes(name))) return unverified
    const committedTree = read('rev-parse', '--verify', head + '^{tree}').trim()
    const committed = entries.replaceAll('100644 blob ', '100644 ').replace(/([a-f0-9]{40})\t/g, '$1 0\t')
    if (committed !== index || entries.split('\0').filter(Boolean).length !== allNames.length) return unverified
    return { ...state, committedTree }
  } catch { return unverified }
}

function outputPath(project, output) {
  const absolute = resolve(output)
  const target = join(realpathSync(dirname(absolute)), basename(absolute))
  if (target === project || target.startsWith(project + sep) || lstatSync(target, { throwIfNoEntry: false })) {
    invalid('Guardá el informe en un directorio privado nuevo fuera del proyecto')
  }
  return target
}

export async function verifyDelivery({ project: directory, out, activity, observedRoles, native,
  expectedTree, expectedCommit, factoryActivity, origin = 'operator' }) {
  const project = realpathSync(resolve(directory))
  const target = outputPath(project, out)
  const fixed = readSnapshot(trustedSeed, fixedNames)
  const binding = sourceManifest(fixed)
  const config = { suite: 'inventario', provider: 'operator', native: true,
    sourceEvidence: binding, seedTree: flatTree(fixed), node: process.version }
  const ticketId = native?.requirement === 'inventario/completo' ? 'T05' : 'T01'
  const commitRequired = native?.delivery === 'commit'
  const state = gitState(project, binding, commitRequired && (native.seed ?? 'missing-seed'), config.seedTree)
  if (expectedCommit && state.head !== expectedCommit) invalid('El commit actual difiere de la entrega sellada original')
  const finish = run => {
    const report = { experiment: randomUUID(), config: { ...config, ...native }, complete: true, runs: [run] }
    exportSuite(report, target)
    seal(join(target, 'delivery.json'), report)
    return report
  }
  const seedRun = { runId: null, ticket: ticketId, memory: 'off', commit: state.head, seed: null,
    seedTree: config.seedTree, parentRunId: null, recall: false, attempts: [], reviews: [] }
  const rejectCommit = reason => {
    const toolCounts = observedRoles ? checkedOperatorActivity({ version: 1, projectTree: config.seedTree,
      roles: observedRoles }, config.seedTree) : null
    return finish({ ...seedRun, checks: null, visible: null, accepted: false, reason,
      evidence: { origin, files: null, agentTools: toolCounts, validations: [],
        factory: observeFactoryExecution(project, { ...factoryActivity, regressionCheck: native?.regressionCheck }) } })
  }
  if (state.commitReason) {
    if (expectedTree) invalid('El commit actual difiere de la entrega sellada original')
    return rejectCommit(state.commitReason)
  }
  const snapshot = readSnapshot(project, allNames)
  if (!fixedNames.every(name => snapshot[name] === fixed[name])) invalid('El proyecto modificó los archivos fijos')
  const tree = flatTree(snapshot)
  if (commitRequired && state.committedTree !== tree) {
    if (expectedTree) invalid('El commit actual difiere de la entrega sellada original')
    return rejectCommit('operator-commit-unverified')
  }
  if (expectedTree && tree !== expectedTree) invalid('El árbol actual difiere de la entrega sellada original')
  const files = Object.fromEntries(sourceNames.map(name => [name, snapshot[name]]))
  const agentTools = observedRoles ? checkedOperatorActivity({ version: 1, projectTree: tree, roles: observedRoles }, tree)
    : activity ? readOperatorActivity(resolve(activity), tree) : null

  const visible = verifyVisible(files)
  const { checks, validations } = await grade(ticketId, files, { evidence: true, mode: 'revalidation' })
  const keys = Object.keys(ticket(ticketId).acceptance).sort()
  if (!checks || !isDeepStrictEqual(Object.keys(checks).sort(), keys) || Object.values(checks).some(value => typeof value !== 'boolean')) {
    invalid('La aceptación independiente no se pudo confirmar')
  }
  const taskChain = native?.minTasks === undefined ? undefined : await observeTaskChain(project, {
    ...factoryActivity, seed: native.seed, head: state.head, deliveredTree: tree, regressionCheck: native.regressionCheck,
    minTasks: native.minTasks, chained: native.chained,
  })
  if (!isDeepStrictEqual(gitState(project, binding, commitRequired && native.seed, config.seedTree), state) || !isDeepStrictEqual(readSnapshot(project, allNames), snapshot)) {
    invalid('El proyecto cambió durante la verificación')
  }
  const passed = visible.status === 'passed'
  const accepted = passed && Object.values(checks).every(Boolean)
  const run = { ...seedRun, checks, visible: passed, accepted,
    reason: accepted ? 'accepted' : passed ? 'acceptance-failed' : 'visible-check-failed',
    candidate: { tree, digest: fingerprint({ head: state.head, tree }) } }
  run.evidence = { ...makeSourceEvidence(config, run, files,
    { origin, trace: validations, checks, visible }), agentTools, ...(taskChain ? { taskChain } : {}),
    ...(native?.chained && taskChain?.status === 'confirmed' ? { chainId: factoryActivity.chainId } : {}),
    factory: observeFactoryExecution(project, { ...factoryActivity, deliveredTree: tree,
      regressionCheck: native?.regressionCheck }) }
  return finish(run)
}

async function main(args) {
  const text = { type: 'string' }
  const { values } = parseArgs({ args, options: { project: text, 'operator-run': text, out: text, activity: text } })
  if (!values.out || Boolean(values.project) === Boolean(values['operator-run']) || (values['operator-run'] && values.activity)) {
    invalid('Usá --project <raíz Git de T01> o --operator-run <corrida>, con --out <directorio privado nuevo>')
  }
  const report = values['operator-run']
    ? await (await import('./operator-record.mjs')).revalidateOperatorRun(values['operator-run'], values.out, verifyDelivery)
    : await verifyDelivery(values)
  console.log('Informe de la entrega guardado en ' + join(resolve(values.out), 'report.html'))
  const run = report.runs[0]
  const confirmed = !report.config.minTasks ||
    (run.evidence.factory?.status === 'confirmed' && run.evidence.taskChain?.status === 'confirmed')
  process.exitCode = run.accepted && confirmed ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof UsageError ? error.message : 'No se pudo verificar la entrega')
    process.exitCode = error instanceof UsageError ? 3 : 2
  })
}
