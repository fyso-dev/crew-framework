import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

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

export async function codex({ cwd, task, log }) {
  const args = ['exec', '--json', '--sandbox', 'workspace-write', '--ephemeral']
  if (task.model) args.push('--model=' + task.model)
  const prompt = [
    'Implement the task in this worktree. Edit only the listed files.',
    'Do not commit, push, publish, delegate or change branches. Crew runs the checks after your turn.',
    JSON.stringify({ id: task.id, title: task.title, files: task.files, checks: task.checks }),
  ].join('\n')

  // Only emit known summaries. Raw events and diagnostics may contain private data.
  const child = spawn('codex', [...args, '-'], { cwd, stdio: ['pipe', 'pipe', 'ignore'] })
  const closed = new Promise(resolve => {
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  let failure
  child.on('error', error => { failure = new Error('No se pudo ejecutar Codex: ' + error.code) })
  child.stdin.on('error', () => { failure ??= new Error('No se pudo enviar la tarea a Codex') })
  const events = createInterface({ input: child.stdout })
  child.stdin.end(prompt)

  let completed = false
  try {
    for await (const line of events) {
      if (!line.trim()) continue
      let event
      try {
        event = JSON.parse(line)
      } catch {
        throw new Error('Codex devolvió un evento JSON inválido')
      }
      if (event.type === 'turn.failed') failure = new Error('Codex informó que falló la tarea')
      if (event.type === 'turn.completed') completed = true
      const message = activity(event)
      if (message) log({ type: 'activity', message })
    }
  } catch (error) {
    child.kill()
    await closed
    throw error
  }
  const { code, signal } = await closed
  if (failure) throw failure
  if (code !== 0) throw new Error('Codex terminó con error: ' + (signal ?? code))
  if (!completed) throw new Error('Codex finalizó sin confirmar la tarea')
}
