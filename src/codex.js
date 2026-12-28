import { runAgentProcess, taskPrompt } from './agent-process.js'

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

export async function codex({ cwd, task, log, control }) {
  const args = ['exec', '--json', '--sandbox', 'workspace-write', '--ephemeral', '--model=' + task.model, '-']
  let completed = false
  await runAgentProcess({
    command: 'codex', name: 'Codex', args, cwd, control, prompt: taskPrompt(task),
    onEvent(event) {
      if (event.type === 'turn.failed') throw new Error('Codex informó que falló la tarea')
      if (event.type === 'turn.completed') completed = true
      const message = activity(event)
      if (message) log({ type: 'activity', message })
    },
  })
  if (!completed) throw new Error('Codex finalizó sin confirmar la tarea')
}
