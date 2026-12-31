// Validates a contract or a policy file as a run would, without creating
// anything or calling a model.
import { readFileSync } from 'node:fs'
import { resolveTask } from './engine.js'
import { describeFlow } from './flow.js'
import { taskPolicy } from './inbox.js'
import { resolveWorkflow } from './workflow.js'

export function checkFlow(file) {
  const value = JSON.parse(readFileSync(file, 'utf8'))
  const isPolicy = value?.task !== undefined
  const policy = isPolicy ? taskPolicy(value.task) : undefined
  const workflow = isPolicy
    ? resolveWorkflow({ ...policy.workflow, criteria: ['Pedido'] }, { pullRequest: !!policy.pullRequest })
    : resolveTask(value).workflow
  const flow = workflow?.flow
  if (!flow) return 'Válido. Sin workflow.flow se usa el recorrido por defecto.'
  return [
    describeFlow(flow, workflow.maxAttempts),
    ...(isPolicy && !policy.pullRequest && flow.stages[0].type !== 'plan'
      ? ['Sin etapa plan: crew request la rechaza sin --allow-auto, y crew mcp también.'] : []),
  ].join('\n')
}
