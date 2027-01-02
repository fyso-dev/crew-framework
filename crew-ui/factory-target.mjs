import { readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'

import { git, launchTarget } from './placement.mjs'

export const factoryRepositories = Object.freeze({
  core:'.',
  'schema-forge':'schema-forge',
  schema_forge_core:'schema_forge_core',
  'modules/com.etendoerp.go':'modules/com.etendoerp.go',
})

/** The checkout of one Factory repository inside a ticket folder, complete or not. To run in it, use etendoFactoryTarget. */
export async function etendoCheckout(workspace, ticket, repository) {
  if (typeof repository !== 'string' || !Object.hasOwn(factoryRepositories,repository))
    throw Error('Choose an explicit Etendo Factory repository: ' + Object.keys(factoryRepositories).join(', '))
  const {worktree} = await launchTarget(workspace,ticket)
  const cwd = join(worktree,factoryRepositories[repository])
  const real = await realpath(cwd).catch(() => null)
  if (real !== cwd) throw Error('The selected Factory repository is missing or resolves away from its ticket checkout')
  const top = await git(cwd,['rev-parse','--show-toplevel']).then(path => realpath(path.trim())).catch(() => null)
  if (top !== cwd) throw Error('The selected Factory directory is not an independent Git checkout')
  return {root:worktree,worktree,cwd}
}

export async function etendoFactoryTarget(workspace, ticket, repository) {
  const target = await etendoCheckout(workspace,ticket,repository)
  const {cwd} = target
  if ((await git(cwd,['config','--type=bool','--default=false','--get','core.sparseCheckout'])).trim() === 'true')
    throw Error('The selected Factory repository is a sparse checkout, so some of its files are missing. Use a complete checkout')
  return target
}

// Checks run with the network, and a cache alone lacks whatever a version bump brought. The shape is the core's to judge.
export function requireOnlineChecks(task, repository) {
  const numbered = Array.isArray(task.checks) ? task.checks.map((command,i) => [i+1,command]) : []
  const setup = Array.isArray(task.setup) ? task.setup.map((command,i) => ['setup ' + (i+1),command]) : []
  for (const [name,command] of [...setup,...numbered,...Object.entries(task.workflow?.blocks?.checks ?? {})])
    if (Array.isArray(command) && command.includes('--offline'))
      throw Error('El control ' + name + (repository === undefined ? '' : ' de ' + repository) +
        ' en .crew/factory.json no puede usar --offline: los controles tienen red. Con npm, usa --prefer-offline.')
}

// Validating an existing pull request has its own policy beside the development one, under `pullRequest`.
export async function factoryPolicy(state, repository, ticket, {pullRequest = false} = {}) {
  const config = await readFile(join(state,'factory.json'),'utf8').then(JSON.parse).catch(() => null)
  const policies = config?.repositories
  const project = repository === undefined ? config : policies && Object.hasOwn(policies,repository) ? policies[repository] : null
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
  // Only the owner turns the check of the unchanged base off; no request can.
  if (policy.baseChecks !== undefined && policy.baseChecks !== 'off')
    throw Error('baseChecks solo admite "off" en .crew/factory.json.')
  // Only the owner's private file preauthorizes a plan: the ticket's override, else the default
  // beside the policy in use, else manual. No policy inherits another's default.
  const override = ticket && Object.hasOwn(config.ticketOverrides ?? {},ticket)
    ? config.ticketOverrides[ticket]?.planApproval : undefined
  if ([policy.planApproval,override].some(value => value !== undefined && !['automatic','manual'].includes(value)))
    throw Error('planApproval debe ser automatic o manual en .crew/factory.json.')
  const approval = override === undefined ? policy.planApproval : override
  policy.task.workflow = {...policy.task.workflow,mode:approval === 'automatic' ? 'auto' : 'supervised'}
  return policy
}
