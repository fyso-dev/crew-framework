import { lstat, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'

import { git, launchTarget } from './placement.mjs'

export const factoryRepositories = Object.freeze({
  core:'.',
  'schema-forge':'schema-forge',
  schema_forge_core:'schema_forge_core',
  'modules/com.etendoerp.go':'modules/com.etendoerp.go',
})

// What a light creation writes (bin/worktree --light). The folder is recognised by the directory the script leaves in it.
export const lightRepositories = Object.freeze(['schema-forge','schema_forge_core'])
const lightMarker = 'LIGHT_WORKTREE'

export async function etendoFactoryTarget(workspace, ticket, repository) {
  if (typeof repository !== 'string' || !Object.hasOwn(factoryRepositories,repository))
    throw Error('Choose an explicit Etendo Factory repository: ' + Object.keys(factoryRepositories).join(', '))
  const {worktree} = await launchTarget(workspace,ticket)
  const cwd = join(worktree,factoryRepositories[repository])
  const real = await realpath(cwd).catch(() => null)
  const light = () => lstat(join(worktree,lightMarker)).then(info => info.isDirectory(),() => false)
  // A light folder holds the root of the core, so it would pass as a checkout with most of its files missing.
  if ((real !== cwd || repository === 'core') && await light())
    throw Error(ticket + ' has a light worktree, which does not hold ' + repository + '. Check it for work, remove it as ' +
      'worktrees/' + ticket + '/' + lightMarker + '/README.txt says and create the full one with bin/worktree ' + ticket + '.')
  if (real !== cwd) throw Error('The selected Factory repository is missing or resolves away from its ticket checkout')
  const top = await git(cwd,['rev-parse','--show-toplevel']).then(path => realpath(path.trim())).catch(() => null)
  if (top !== cwd) throw Error('The selected Factory directory is not an independent Git checkout')
  return {root:worktree,worktree,cwd}
}

// Checks run with the network, and a cache alone lacks whatever a version bump brought. The shape is the core's to judge.
function requireOnlineChecks(task, repository) {
  const numbered = Array.isArray(task.checks) ? task.checks.map((command,i) => [i+1,command]) : []
  for (const [name,command] of [...numbered,...Object.entries(task.workflow?.blocks?.checks ?? {})])
    if (Array.isArray(command) && command.includes('--offline'))
      throw Error('El control ' + name + (repository === undefined ? '' : ' de ' + repository) +
        ' en .crew/factory.json no puede usar --offline: los controles tienen red. Con npm, usa --prefer-offline.')
}

// Validating an existing pull request has its own policy beside the development one, under `pullRequest`.
export async function factoryPolicy(state, repository, ticket, {pullRequest = false} = {}) {
  const config = await readFile(join(state,'factory.json'),'utf8').then(JSON.parse).catch(() => null)
  const policies = config?.repositories
  const project = repository === undefined ? config : policies && Object.hasOwn(policies,repository) ? policies[repository] : null
  if (repository !== undefined && project?.worktree !== undefined &&
      (project.worktree !== 'light' || !lightRepositories.includes(repository)))
    throw Error('worktree solo admite "light", y solo en ' + lightRepositories.join(' y ') + ', en .crew/factory.json.')
  const policy = pullRequest ? project?.pullRequest : project
  const kind = pullRequest ? ' de pull request' : ''
  if (!policy?.task || typeof policy.task !== 'object' || Array.isArray(policy.task) || (pullRequest && !policy.task.pullRequest))
    throw Error(repository === undefined
      ? pullRequest ? 'Falta la política de pull request (pullRequest.task.pullRequest) en .crew/factory.json.'
        : 'Falta .crew/factory.json, o no es válido, con los archivos permitidos y los controles de Crew Factory.'
      : 'Falta la política' + kind + ' de Factory para ' + repository + ' en .crew/factory.json.')
  if (Object.hasOwn(policy.task,'delivery'))
    throw Error('.crew/factory.json no puede incluir task.delivery: el flujo publica en otra etapa.')
  requireOnlineChecks(policy.task,repository)
  const approval = repository === undefined || !ticket || !Object.hasOwn(config.ticketOverrides ?? {},ticket)
    ? undefined : config.ticketOverrides[ticket]?.planApproval
  if (approval !== undefined && !['automatic','manual'].includes(approval))
    throw Error('planApproval debe ser automatic o manual en .crew/factory.json.')
  policy.task.workflow = {...policy.task.workflow,mode:approval === 'automatic' ? 'auto' : 'supervised'}
  return policy
}
