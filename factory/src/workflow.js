import { resolveBlocksPolicy } from './block-plan.js'
import { resolveFlow } from './flow.js'

const modelsByProvider = new Map([
  ['codex', ['gpt-6.2-sol', 'gpt-6-luna']],
  ['claude', ['sonnet', 'opus', 'haiku']],
  ['opencode-go', ['deepseek-v4.1-flash', 'glm-5.3-flash', 'deepseek-v4-pro']],
])

export const readOnlyRole = Object.freeze({ provider: 'codex', model: 'gpt-6.2-sol', sandbox: 'read-only' })

export function resolveAgent({ provider = 'codex', model }, workflow = false) {
  const models = modelsByProvider.get(provider)
  if (!models) throw new Error('Proveedor inválido. Usá codex, claude u opencode-go.')
  model = model === undefined ? (workflow && provider === 'codex' ? 'gpt-6-luna' : models[0]) : model
  if (!models.includes(model)) {
    const name = { codex: 'Codex', claude: 'Claude', 'opencode-go': 'OpenCode Go' }[provider]
    throw new Error('Modelo de ' + name + ' inválido. Usá ' + models.join(', ') + '.')
  }
  return { provider, model }
}

// Only the Codex worker runs a shell. Other workers have no network tool.
export function networkPolicy(provider, network = true, name = 'network') {
  if (typeof network !== 'boolean') throw new Error(name + ' debe ser booleano')
  return provider === 'codex' ? { network } : {}
}

function validateFields(value, name, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !fields.includes(key))) {
    throw new Error('Configuración inválida en ' + name + '. Campos permitidos: ' + fields.join(', '))
  }
}

function resolveReadOnlyRole(role, name) {
  if (role === undefined) return readOnlyRole
  validateFields(role, name, ['provider', 'model'])
  if (!['claude', 'opencode-go'].includes(role.provider) || typeof role.model !== 'string') {
    throw new Error(name + ' requiere provider claude u opencode-go y un modelo explícito')
  }
  return resolveAgent(role)
}

export function resolveWorkflow(workflow, { pullRequest = false } = {}) {
  validateFields(workflow, 'workflow', ['criteria', 'mode', 'planner', 'worker', 'reviewer', 'maxAttempts', 'blocks', 'flow'])
  const { criteria, mode = 'supervised', worker = {}, maxAttempts = 2 } = workflow
  if (!Array.isArray(criteria) || !criteria.length ||
      !Array.from(criteria).every(criterion => typeof criterion === 'string' && criterion.trim())) {
    throw new Error('workflow.criteria requiere al menos un criterio de aceptación no vacío')
  }
  if (!['supervised', 'auto'].includes(mode)) throw new Error('workflow.mode debe ser supervised o auto')
  // A flow spends one launch per work stage, so it needs a larger budget.
  const attemptLimit = workflow.flow === undefined ? 5 : 12
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > attemptLimit) {
    throw new Error('workflow.maxAttempts debe ser un entero entre 1 y ' + attemptLimit)
  }
  validateFields(worker, 'workflow.worker', ['provider', 'model', 'network'])
  const agent = resolveAgent(worker, true)
  const policy = networkPolicy(agent.provider, worker.network, 'workflow.worker.network')
  const flow = workflow.flow === undefined ? undefined : resolveFlow(workflow.flow, {
    mode, maxAttempts, blocks: workflow.blocks, worker: { ...agent, network: worker.network }, pullRequest,
  })
  const planner = resolveReadOnlyRole(workflow.planner, 'workflow.planner')
  const reviewer = resolveReadOnlyRole(workflow.reviewer, 'workflow.reviewer')
  if (pullRequest && reviewer.provider !== 'codex') {
    throw new Error('La revisión de pull requests requiere un revisor con acceso al diff Git completo')
  }
  return {
    criteria: criteria.map(criterion => criterion.trim()),
    mode, worker: { ...agent, ...policy }, maxAttempts,
    ...(workflow.blocks !== undefined && { blocks: resolveBlocksPolicy(workflow.blocks) }),
    ...(flow && { flow }),
    planner, reviewer,
  }
}
