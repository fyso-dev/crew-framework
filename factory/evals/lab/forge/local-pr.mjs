// Publish an immutable, verified native delivery in a disposable loopback forge.
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpathSync, renameSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { verifyDelivery } from '../evidence/delivery.mjs'
import { checkedFactoryExecution } from '../evidence/factory-execution.mjs'
import { privateDirectory, readPrivateJson, revalidateOperatorRun } from '../evidence/operator-record.mjs'
import { readSnapshot, trustedSeed } from '../evidence/snapshot.mjs'
import { fixedNames, sourceNames, verifyCandidateSources } from '../evidence/source.mjs'
import { fingerprint, flatTree, save, sha } from '../isolation.mjs'
import { ticket } from '../inventory/case.mjs'
import { startLocalForge } from './gitea.mjs'

const oid = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)
const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const acceptance = ticket('T05').acceptance
const controls = Object.keys(acceptance).sort()
const gitEnv = {
  PATH: '/usr/bin:/bin', LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ALLOW_PROTOCOL: '', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0',
}

export function readCommit(project, delivery) {
  if (!privateDirectory(project) || !privateDirectory(join(project, '.git'))) throw Error()
  const git = (...args) => execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: project, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 128 * 1024, timeout: 5000,
  }).trimEnd()
  const { head, seed, tree, seedTree } = delivery
  if (realpathSync(git('rev-parse', '--show-toplevel')) !== project || git('rev-parse', '--verify', 'HEAD') !== head ||
      git('rev-parse', '--verify', head + '^{tree}') !== tree || git('rev-parse', '--verify', seed + '^{tree}') !== seedTree ||
      git('remote') || git('ls-files', '--others', '--exclude-standard', '-z')) throw Error()
  // Compare Git entries and the snapshot directly without running status, filters or project hooks.
  const committed = git('ls-tree', '-rz', 'HEAD').replaceAll('100644 blob ', '100644 ').replace(/([0-9a-f]{40})\t/g, '$1 0\t')
  if (git('ls-files', '--stage', '-z') !== committed) throw Error()
  const ignored = git('ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z')
  if (ignored.split('\0').some(name => name && name !== '.crew/')) throw Error()
  git('merge-base', '--is-ancestor', seed, head)
  const changed = git('log', '--format=', '-m', '--name-only', '--no-renames', '--no-ext-diff', '-z', seed + '..' + head)
  if (changed.split('\0').some(name => name && !sourceNames.includes(name))) throw Error()
  const fixed = readSnapshot(trustedSeed, fixedNames)
  const names = head === seed ? fixedNames : [...fixedNames, ...sourceNames]
  if (flatTree(fixed) !== seedTree || flatTree(readSnapshot(project, names)) !== tree) throw Error()
  if (head === seed && (/^parent /m.test(git('cat-file', 'commit', seed).split('\n\n')[0]) ||
      git('symbolic-ref', 'HEAD') !== 'refs/heads/main')) throw Error()
}

// Expose only the fixed protocol before inference. Never attach a remote to the
// operator's checkout or put the forge credentials in the run metadata.
export async function prepareLocalRepository({ root, binary, home, project, seed }) {
  const directory = realpathSync(root)
  if (!privateDirectory(directory) || project !== join(directory, 'proyecto') || !oid(seed)) throw Error()
  const tree = flatTree(readSnapshot(trustedSeed, fixedNames))
  readCommit(project, { head: seed, seed, tree, seedTree: tree })
  const name = 'inventario-' + randomUUID().replaceAll('-', '').slice(0, 12)
  const forge = await startLocalForge({ binary, directory: join(directory, 'gitea'), home, repository: name })
  try {
    await forge.seed({ project, seed })
    const repository = { name, url: forge.url, seed }
    save(join(directory, 'repository.json'), { version: 1, ...repository })
    return { forge, repository }
  } catch (error) {
    await forge.close()
    throw error
  }
}

function originalDelivery(root, report) {
  const project = join(root, 'proyecto')
  const output = join(root, 'informe')
  if (!privateDirectory(output)) throw Error()
  const { sha256, ...sealed } = readPrivateJson(join(output, 'delivery.json'), 2 * 1024 * 1024)
  if (!hash(sha256) || sha256 !== fingerprint(sealed) || sha256 !== fingerprint(report)) throw Error()
  const manifest = readPrivateJson(join(root, 'operator.json'), 64 * 1024)
  const { config, runs, complete } = sealed
  const [run] = runs ?? []
  const { seed, minTasks, seedTree } = config ?? {}
  const head = run?.commit
  const tree = run?.candidate?.tree
  if (manifest.version !== 1 || manifest.mode !== 'operator-live' || manifest.provider !== 'claude' ||
      manifest.requirement !== 'inventario/completo' || manifest.delivery !== 'commit' ||
      manifest.project !== project || manifest.report !== join(output, 'report.html') ||
      manifest.seed !== seed || manifest.minTasks !== minTasks || manifest.chained !== config?.chained ||
      (manifest.chained !== undefined && (manifest.chained !== true || minTasks === undefined)) || !oid(manifest.crewCommit) ||
      manifest.crewCommit !== config?.crewCommit || !hash(manifest.requestDigest) ||
      typeof config.request !== 'string' || sha(config.request) !== manifest.requestDigest ||
      !isDeepStrictEqual(config.operatorDelivery, manifest.operatorDelivery) ||
      !isDeepStrictEqual(config.regressionCheck, manifest.regressionCheck) ||
      config.plannerModel !== manifest.plannerModel || config.factoryModel !== manifest.factoryModel || complete !== true || runs.length !== 1 || run.ticket !== 'T05' || config.suite !== 'inventario' ||
      config.provider !== 'operator' || config.native !== true || config.delivery !== 'commit' ||
      config.requirement !== manifest.requirement || config.published !== true || config.nativeStatus !== 'completed' ||
      !hash(config.jobDigest) || ![head, seed, tree, seedTree].every(oid) || head === seed ||
      (minTasks !== undefined && (!Number.isSafeInteger(minTasks) || minTasks < 2 || minTasks > 14)) ||
      run.candidate.digest !== fingerprint({ head, tree })) throw Error()
  verifyCandidateSources(config, run.candidate, run.evidence?.files)
  const delivery = { project, seed, seedTree, head, tree, minTasks, config, run }
  readCommit(project, delivery)
  return delivery
}

function sameDelivery(report, delivery) {
  const { config, runs, complete } = report ?? {}
  const [run] = runs ?? []
  return complete === true && runs.length === 1 && config?.revalidated === true && config.published === true &&
    config.nativeStatus === 'completed' && config.provider === 'operator' && config.requirement === delivery.config.requirement &&
    config.delivery === 'commit' && config.seed === delivery.seed && config.seedTree === delivery.seedTree &&
    config.jobDigest === delivery.config.jobDigest && config.crewCommit === delivery.config.crewCommit &&
    config.minTasks === delivery.minTasks && config.chained === delivery.config.chained && config.request === delivery.config.request &&
    isDeepStrictEqual(config.operatorDelivery, delivery.config.operatorDelivery) &&
    isDeepStrictEqual(config.regressionCheck, delivery.config.regressionCheck) &&
    config.plannerModel === delivery.config.plannerModel && config.factoryModel === delivery.config.factoryModel &&
    run.ticket === 'T05' && run.commit === delivery.head &&
    run.candidate?.tree === delivery.tree && run.candidate.digest === delivery.run.candidate.digest
}

function passed(run) {
  return run.accepted === true && run.visible === true && controls.length === 16 &&
    isDeepStrictEqual(Object.keys(run.checks ?? {}).sort(), controls) && controls.every(name => run.checks[name] === true)
}

function rejection(delivery, repeated) {
  if (!sameDelivery(repeated, delivery)) return 'delivery-changed'
  const [run] = repeated.runs
  if (![delivery.run, run].every(passed)) return 'acceptance-failed'
  const original = checkedFactoryExecution(delivery.run.evidence?.factory, delivery.tree)
  const verified = checkedFactoryExecution(run.evidence?.factory, delivery.tree)
  if (original.status !== 'confirmed' || verified.status !== 'confirmed' ||
      !isDeepStrictEqual(original.proof, verified.proof)) return 'factory-unconfirmed'
  if (delivery.minTasks !== undefined) {
    const chain = run.evidence?.taskChain
    const tasks = Array.isArray(chain?.tasks) ? chain.tasks : []
    const last = tasks.at(-1)
    if ((delivery.config.chained && (!hash(run.evidence?.chainId) || run.evidence.chainId !== delivery.run.evidence?.chainId)) ||
        chain?.status !== 'confirmed' || chain.minTasks !== delivery.minTasks ||
        !Number.isSafeInteger(chain.contributingTasks) || chain.contributingTasks < delivery.minTasks ||
        tasks.length < chain.contributingTasks || tasks[0].base !== delivery.seed ||
        last?.commit !== delivery.head || last.tree !== delivery.tree ||
        !isDeepStrictEqual(chain, delivery.run.evidence?.taskChain)) return 'task-chain-unconfirmed'
  }
  return null
}

function expectedRefs(pull, base, delivery) {
  return pull.state === 'open' && pull.merged === false && pull.headRef === 'delivery' && pull.baseRef === 'main' &&
    pull.head === delivery.head && pull.base === delivery.seed &&
    base.commit === delivery.seed && base.tree === delivery.seedTree
}

// A flow has already integrated these PRs. This audit cannot write any remote ref.
export async function auditFlowDelivery(directory, report, tasks) {
  const delivery = originalDelivery(directory, report)
  const chain = delivery.run.evidence?.taskChain
  if (!delivery.config.operatorDelivery?.integration || !tasks.length || chain?.tasks?.length !== tasks.length ||
      tasks.some((task, index) => {
        const row = chain.tasks[index]
        return task.state !== 'merged' || task.index !== index + 1 || task.total !== tasks.length ||
          task.chainId !== delivery.run.evidence.chainId || task.task !== row.task || task.runId !== row.runId ||
          task.base !== row.base || task.head !== row.commit || task.tree !== row.tree ||
          task.checksPassed !== row.checksPassed || !isDeepStrictEqual(task.gained, row.gained) ||
          task.passed.length !== row.passed || !isDeepStrictEqual(task.proof, { commit: row.commit, tree: row.tree, parents: [row.base] })
      })) throw Error('unconfirmed-flow-delivery')
  const output = join(dirname(directory), basename(directory) + '-pr-revalidation-' + randomUUID())
  const repeated = await revalidateOperatorRun(directory, output, verifyDelivery)
  if (!privateDirectory(output)) throw Error('unconfirmed-revalidation')
  const { sha256, ...verified } = readPrivateJson(join(output, 'delivery.json'), 2 * 1024 * 1024)
  if (sha256 !== fingerprint(verified) || sha256 !== fingerprint(repeated) || rejection(delivery, repeated)) {
    throw Error('unconfirmed-acceptance')
  }
  readCommit(delivery.project, delivery)
  return output
}

const recordPath = 'pull-request.json'

function pullBody({ run, head, minTasks }) {
  const tasks = run.evidence?.taskChain?.tasks
  const rows = minTasks && Array.isArray(tasks) ? tasks.filter(row => oid(row?.commit)) : []
  const lines = [
    'Entrega de Crew Lab sobre ' + head + '. El control de este PR repite la aceptación sobre el mismo commit.',
    ...(minTasks ? ['', '## Tareas de desarrollo', '', 'Mínimo de tareas con aportes funcionales · ' + minTasks,
      ...rows.map((row, index) => {
        const gains = controls.filter(key => Array.isArray(row.gained) && row.gained.includes(key))
        return '- Tarea ' + (index + 1) + ' · ' + row.commit + ' · ' + gains.length + ' criterios nuevos conservados'
      })] : []),
    '', '## Primera verificación del Lab', '',
    ...Object.entries(acceptance).map(([key, label]) => '- [' + (run.checks?.[key] === true ? 'x' : ' ') + '] ' + label),
  ]
  return lines.join('\n')
}

export async function publishLocalPR({ root, binary, preparedForge, mergeIfValid = false, report, onOpen },
  { createForge = startLocalForge, revalidate = revalidateOperatorRun } = {}) {
  let directory, receipt, forge, pr, delivery, revalidation, proof
  try {
    const absolute = resolve(root)
    if (!privateDirectory(absolute) || typeof mergeIfValid !== 'boolean') throw Error()
    directory = realpathSync(absolute)
    receipt = join(directory, recordPath)
    save(receipt, { version: 1, state: 'error', reason: 'publication-interrupted' })
  } catch (error) {
    return { state: 'error', reason: error.code === 'EEXIST' ? 'publication-exists' : 'publication-directory-unavailable' }
  }

  const assign = (state, reason) => ({
    ...(pr ? { url: pr.url, number: pr.number } : {}),
    ...(delivery ? { head: delivery.head, seed: delivery.seed, tree: delivery.tree } : {}),
    state, ...(proof ? { proof } : {}), ...(reason ? { reason } : {}), ...(revalidation ? { revalidation } : {}),
  })
  const reject = async reason => {
    await forge.status(delivery.head, 'failure', 'La verificación independiente rechazó la entrega.')
    return assign('rejected', reason)
  }
  let reason = 'delivery-unverified'
  let result
  try {
    delivery = originalDelivery(directory, report)
    if (delivery.config.operatorDelivery?.integration) throw Error('The flow owns delivery')
    reason = 'forge-unavailable'
    forge = preparedForge ?? await createForge({ binary, directory: join(directory, 'gitea') })
    reason = 'push-unverified'
    await forge.push({ project: delivery.project, seed: delivery.seed, head: delivery.head })
    reason = 'pull-request-unverified'
    pr = await forge.open({
      title: 'Servicio de inventario con reservas, cancelaciones y transferencias',
      body: pullBody(delivery),
    })
    if (!expectedRefs(await forge.inspect(pr.number), await forge.proof(), delivery)) {
      result = await reject('refs-changed')
    } else {
      await forge.status(delivery.head, 'pending', 'Revalidando los 16 controles sobre este SHA.')
      await onOpen?.({ ...pr, head: delivery.head, seed: delivery.seed })
      reason = 'revalidation-unconfirmed'
      const output = join(dirname(directory), basename(directory) + '-pr-revalidation-' + randomUUID())
      let repeated
      try {
        repeated = await revalidate(directory, output, verifyDelivery)
        if (privateDirectory(output)) revalidation = output
        if (!revalidation) throw Error()
        const { sha256, ...verified } = readPrivateJson(join(revalidation, 'delivery.json'), 2 * 1024 * 1024)
        if (sha256 !== fingerprint(verified) || sha256 !== fingerprint(repeated)) throw Error()
      } catch {
        if (privateDirectory(output)) revalidation = output
        result = await reject(reason)
      }
      if (!result) {
        const failure = rejection(delivery, repeated)
        if (failure) result = await reject(failure)
        else {
          reason = 'delivery-changed'
          readCommit(delivery.project, delivery)
          reason = 'refs-unverified'
          const pull = await forge.inspect(pr.number)
          if (!expectedRefs(pull, await forge.proof(), delivery)) result = await reject('refs-changed')
          else if (pull.mergeable !== true) result = await reject('mergeability-unconfirmed')
          else {
            await forge.status(delivery.head, 'success', 'Aceptación independiente y revisión de Factory confirmadas.')
            if (!mergeIfValid) result = assign('validated')
            else {
              reason = 'merge-unverified'
              const merged = await forge.merge(pr.number, delivery.head)
              const main = await forge.proof()
              if (merged?.merged !== true || merged.head !== delivery.head || !oid(main.commit) ||
                  main.commit !== merged.mergeCommit || main.tree !== delivery.tree ||
                  !isDeepStrictEqual(main.parents, [delivery.seed, delivery.head])) throw Error()
              proof = { commit: main.commit, tree: main.tree, parents: main.parents }
              result = assign('merged')
            }
          }
        }
      }
    }
  } catch {
    if (pr) await forge.status(delivery.head, 'error', 'La verificación de la entrega quedó sin confirmar.').catch(() => {})
    result = assign('error', reason)
  } finally {
    if (pr || preparedForge) forge?.detach()
    else await forge?.close()
  }
  const temporary = receipt + '.' + randomUUID()
  save(temporary, { version: 1, ...result })
  renameSync(temporary, receipt)
  return result
}
