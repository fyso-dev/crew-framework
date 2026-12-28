import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

export function taskPrompt(task) {
  return [
    'Implement the task in this worktree. Edit only the listed files.',
    'Do not commit, push, publish, delegate or change branches. Crew runs the checks after your turn.',
    JSON.stringify({ id: task.id, title: task.title, files: task.files, checks: task.checks }),
  ].join('\n')
}

export async function runAgentProcess({ command, name, args, cwd, env, prompt, onEvent }) {
  // Provider diagnostics may contain private data. Log only known summaries.
  const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] })
  const closed = new Promise(resolve => {
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  let failure
  child.on('error', error => { failure = new Error('No se pudo ejecutar ' + name + ': ' + error.code) })
  child.stdin.on('error', () => { failure ??= new Error('No se pudo enviar la tarea a ' + name) })
  const events = createInterface({ input: child.stdout, crlfDelay: Infinity })
  child.stdin.end(prompt)

  try {
    for await (const line of events) {
      if (!line.trim()) continue
      let event
      try {
        event = JSON.parse(line)
        if (!event || typeof event.type !== 'string') throw new Error()
      } catch {
        throw new Error(name + ' devolvió un evento JSON inválido')
      }
      onEvent(event)
    }
  } catch (error) {
    child.kill()
    await closed
    throw error
  }
  const { code, signal } = await closed
  if (failure) throw failure
  if (code !== 0) throw new Error(name + ' terminó con error: ' + (signal ?? code))
}
