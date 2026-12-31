import { readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'

import { git, launchTarget } from './placement.mjs'

export const factoryRepositories = Object.freeze({
  core:'.',
  'schema-forge':'schema-forge',
  schema_forge_core:'schema_forge_core',
  'modules/com.etendoerp.go':'modules/com.etendoerp.go',
})

export async function etendoFactoryTarget(workspace, ticket, repository) {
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

// Checks run with the network, and a cache alone lacks whatever a version bump brought. The shape is the core's to judge.
function requireOnlineChecks(task, repository) {
  const numbered = Array.isArray(task.checks) ? task.checks.map((command,i) => [i+1,command]) : []
  for (const [name,command] of [...numbered,...Object.entries(task.workflow?.blocks?.checks ?? {})])
    if (Array.isArray(command) && command.includes('--offline'))
      throw Error('El control ' + name + (repository === undefined ? '' : ' de ' + repository) +
        ' en .crew/factory.json no puede usar --offline: los controles tienen red. Con npm, usa --prefer-offline.')
}

export async function factoryPolicy(state, repository, ticket) {
  const config = await readFile(join(state,'factory.json'),'utf8').then(JSON.parse).catch(() => null)
  const policies = config?.repositories
  const policy = repository === undefined ? config : policies && Object.hasOwn(policies,repository) ? policies[repository] : null
  if (!policy?.task || typeof policy.task !== 'object' || Array.isArray(policy.task))
    throw Error(repository === undefined
      ? 'Falta .crew/factory.json, o no es válido, con los archivos permitidos y los controles de Crew Factory.'
      : 'Falta la política de Factory para ' + repository + ' en .crew/factory.json.')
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
