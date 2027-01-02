// Revalidate a closed native run without opening Crew, submitting a job or
// modifying the original checkout, job journal, or sealed delivery.
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { UsageError } from '../../lib/harness.mjs'
import { fingerprint, sha } from '../isolation.mjs'
import { readActivity } from './activity.mjs'
import { isRegressionProfile } from './regression-check.mjs'
import { isFactoryDelivery, operatorFactoryModels, operatorPlannerModels, operatorSuffix } from './operator.mjs'

const invalid = () => { throw new UsageError('La corrida del operador no tiene una entrega original verificable') }
const gitId = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

export function privateDirectory(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  return stat?.isDirectory() && stat.uid === process.getuid?.() && !(stat.mode & 0o022)
}

export function readPrivateJson(path, maxBytes) {
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() ||
        (stat.mode & 0o077) || stat.size > maxBytes) invalid()
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd)))
  } catch {
    invalid()
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export async function revalidateOperatorRun(directory, out, verifyDelivery, { inspect } = {}) {
  const root = realpathSync(resolve(directory))
  const project = join(root, 'proyecto')
  const operator = join(project, '.crew', 'operator-chat')
  const previousReport = join(root, 'informe')
  const receiptPath = join(previousReport, 'delivery.json')
  const target = join(realpathSync(dirname(resolve(out))), basename(resolve(out)))
  if (target === root || target.startsWith(root + sep)) {
    throw new UsageError('Guardá la revalidación fuera de la corrida original')
  }
  if (![root, project, join(project, '.crew'), operator].every(privateDirectory)) invalid()
  const manifest = readPrivateJson(join(root, 'operator.json'), 64 * 1024)
  if (!manifest || manifest.version !== 1 || manifest.mode !== 'operator-live' ||
      !['inventario/T01', 'inventario/completo'].includes(manifest.requirement) ||
      (manifest.delivery !== undefined && manifest.delivery !== 'commit') ||
      (manifest.operatorDelivery !== undefined && (!isFactoryDelivery(manifest.operatorDelivery) ||
        manifest.requirement !== 'inventario/completo' || manifest.delivery !== 'commit')) ||
      (manifest.regressionCheck !== undefined &&
        (!isRegressionProfile(manifest.regressionCheck) || !isFactoryDelivery(manifest.operatorDelivery))) ||
      (manifest.minTasks !== undefined && (!Number.isSafeInteger(manifest.minTasks) ||
        manifest.minTasks < 2 || manifest.minTasks > 14 || !isRegressionProfile(manifest.regressionCheck))) ||
      (manifest.chained !== undefined && (manifest.chained !== true || manifest.minTasks === undefined)) ||
      (Boolean(manifest.operatorDelivery?.integration) !== (manifest.localForge?.perTask === true)) ||
      (manifest.localForge?.perTask && (manifest.chained !== true || manifest.localForge.mergeIfValid !== true ||
        manifest.localForge.engine !== 'gitea')) ||
      (manifest.plannerModel !== undefined && (!operatorPlannerModels.includes(manifest.plannerModel) ||
        manifest.requirement !== 'inventario/completo' || manifest.delivery !== 'commit')) ||
      (manifest.factoryModel !== undefined && (!operatorFactoryModels.includes(manifest.factoryModel) ||
        manifest.plannerModel !== undefined || manifest.requirement !== 'inventario/completo' || manifest.delivery !== 'commit')) ||
      manifest.provider !== 'claude' || manifest.project !== project || manifest.report !== join(previousReport, 'report.html') ||
      !digest(manifest.requestDigest) || !gitId(manifest.crewCommit) || !gitId(manifest.seed)) invalid()

  const state = readPrivateJson(join(operator, 'jobs.json'), 32 * 1024 * 1024)
  if (!state || state.workspace !== project || !Array.isArray(state.jobs) || state.jobs.length > 100) invalid()
  const roots = state.jobs.filter(job => job?.scope === 'global' && [job.task, job.parentId, job.replyTo, job.actionId].every(value => value == null) &&
    !job.delegated && !job.scheduled && !job.autopilot)
  if (roots.length !== 1) invalid()
  const [job] = roots
  const suffix = operatorSuffix(manifest.delivery, manifest.minTasks, manifest.chained, manifest.localForge?.perTask)
  if (typeof job.text !== 'string' || !job.text.endsWith(suffix)) invalid()
  const request = job.text.slice(0, -suffix.length)
  if (sha(request) !== manifest.requestDigest) invalid()
  const activity = await readActivity({ project, jobId: job.id })
  if (activity.status !== 'completed' || !activity.delivered) invalid()

  let expectedTree, expectedCommit, originalConfig
  if (lstatSync(receiptPath, { throwIfNoEntry: false })) {
    if (!privateDirectory(previousReport)) invalid()
    const { sha256, ...original } = readPrivateJson(receiptPath, 2 * 1024 * 1024)
    if (sha256 !== fingerprint(original) || original.config?.provider !== 'operator' ||
        original.config.jobDigest !== sha(job.id) || original.config.plannerModel !== manifest.plannerModel ||
        original.config.factoryModel !== manifest.factoryModel ||
        original.config.minTasks !== manifest.minTasks || original.config.chained !== manifest.chained ||
        !isDeepStrictEqual(original.config.operatorDelivery, manifest.operatorDelivery) ||
        !isDeepStrictEqual(original.config.regressionCheck, manifest.regressionCheck) || original.runs?.length !== 1 ||
        original.runs[0].ticket !== (manifest.requirement === 'inventario/completo' ? 'T05' : 'T01') || !gitId(original.runs[0].candidate?.tree)) invalid()
    expectedTree = original.runs[0].candidate.tree
    if (manifest.delivery === 'commit') {
      expectedCommit = original.runs[0].commit
      if (!gitId(expectedCommit)) invalid()
    }
    originalConfig = original.config
  }

  const report = await verifyDelivery({ project, out: target, observedRoles: activity.roles, expectedTree, expectedCommit, origin: 'revalidated',
    factoryActivity: { jobId: job.id, links: activity.factoryLinks, commits: activity.commits, chainId: activity.chainId },
    native: { crewCommit: manifest.crewCommit, seed: manifest.seed, request, published: true,
      nativeStatus: 'completed', revalidated: true, jobDigest: sha(job.id), requirement: manifest.requirement,
      ...(manifest.delivery === 'commit' ? { delivery: 'commit' } : {}),
      ...(manifest.minTasks !== undefined ? { minTasks: manifest.minTasks } : {}),
      ...(manifest.chained ? { chained: true } : {}),
      ...(manifest.operatorDelivery ? { operatorDelivery: manifest.operatorDelivery } : {}),
      ...(manifest.regressionCheck ? { regressionCheck: manifest.regressionCheck } : {}),
      ...(manifest.plannerModel !== undefined ? { plannerModel: manifest.plannerModel } : {}),
      ...(manifest.factoryModel !== undefined ? { factoryModel: manifest.factoryModel } : {}) } })
  if (inspect) await inspect({ project, manifest, job, activity, originalConfig }, report)
  return report
}
