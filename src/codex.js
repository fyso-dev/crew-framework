import { parseReview, reviewPrompt } from './review.js'
import { recordUsage } from './usage.js'
import { architectureContext, runAgentProcess, taskBrief, taskPrompt } from './agent-process.js'

function activity(event) {
  switch (event.type) {
    case 'turn.started': return 'Codex inició la tarea'
    case 'item.started':
      if (event.item?.type === 'command_execution') return 'Ejecutando un comando'
      break
    case 'item.completed':
      if (event.item?.type === 'file_change') {
        const paths = event.item.changes?.map(change => change.path) ?? []
        return 'Codex aplicó cambios: ' + paths.join(', ')
      }
      if (event.item?.type === 'command_execution') {
        return event.item.exit_code === 0 ? 'Comando completado' : 'Comando con error'
      }
      break
    case 'turn.completed': return 'Codex terminó la tarea'
  }
}

export async function codex({ cwd, task, log, control, reservation }) {
  const args = ['exec', '--json', '--sandbox', 'workspace-write', '--ephemeral', '--model=' + task.model, '-']
  let completed = false
  await runAgentProcess({
    command: 'codex', name: 'Codex', args, cwd, control, reservation, prompt: taskPrompt(task),
    onEvent(event) {
      if (event.type === 'turn.failed') throw new Error('Codex informó que falló la tarea')
      if (event.type === 'turn.completed' && !completed) {
        recordUsage(log, 'codex', event)
        completed = true
      }
      const message = activity(event)
      if (message) log({ type: 'activity', message })
    },
  })
  if (!completed) throw new Error('Codex finalizó sin confirmar la tarea')
}

export async function planWithCodex({ cwd, task, control, log }) {
  const { provider, model, sandbox } = task.workflow.planner
  const args = ['exec', '--sandbox', sandbox, '--ephemeral', '--json', '--model=' + model, '-']
  const prompt = [
    'Inspect this worktree and return a short implementation plan as your final message (up to 4096 characters).',
    'Include the objective, criteria, approach, intended files, checks and attempt budget.',
    'Propose edits only to the listed files. Do not edit, delegate, or run the checks. Keep secrets and tool output out of the plan.',
    'Worker attempt budget: ' + task.workflow.maxAttempts,
    ...architectureContext(task.architecture),
    ...(task.steering?.length ? ['Operator instructions:', ...task.steering] : []),
    taskBrief(task),
  ].join('\n')
  let completed = false
  let plan
  await runAgentProcess({
    command: provider, name: 'Codex', args, cwd, control, prompt,
    onEvent(event) {
      if (event.type === 'turn.failed') throw new Error('Codex informó que falló la planificación')
      if (event.type === 'turn.completed' && !completed) {
        recordUsage(log, 'codex', event)
        completed = true
      }
      if (event.type === 'item.completed' && event.item?.type === 'agent_message' &&
          event.item.phase !== 'commentary') {
        const message = event.item.text
        plan = typeof message === 'string' && message.length <= 4096 ? message.trim() : undefined
      }
    },
  })
  if (!completed || !plan) throw new Error('Codex finalizó sin entregar un plan breve')
  return plan
}

export async function reviewWithCodex({ cwd, task, checked, control, log }) {
  const { provider, model, sandbox } = task.workflow.reviewer
  const args = ['exec', '--sandbox', sandbox, '--ephemeral', '--json', '--model=' + model, '-']
  let completed = false
  let response
  await runAgentProcess({
    command: provider, name: 'Codex', args, cwd, control, prompt: reviewPrompt(task, checked),
    onEvent(event) {
      if (event.type === 'turn.failed') throw new Error('Codex informó que falló la revisión')
      if (event.type === 'turn.completed' && !completed) {
        recordUsage(log, provider, event)
        completed = true
      }
      if (event.type === 'item.completed' && event.item?.type === 'agent_message' &&
          event.item.phase !== 'commentary') {
        response = event.item.text
      }
    },
  })
  if (!completed) throw new Error('Codex finalizó sin confirmar la revisión')
  return parseReview(response, task.files)
}
