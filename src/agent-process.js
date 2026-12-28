import { createInterface } from 'node:readline'
import { spawnGroup } from './process-group.js'

export function taskPrompt(task) {
  return [
    'Implement the task in this worktree. Edit only the listed files.',
    'Do not commit, push, publish, delegate or change branches. Crew runs the checks after your turn.',
    ...((task.steering?.length) ? [
      'Continue from the files already in this worktree. The approved file list still applies.',
      'Operator instructions for this attempt:', ...task.steering,
    ] : []),
    JSON.stringify({ id: task.id, title: task.title, files: task.files, checks: task.checks }),
  ].join('\n')
}

export async function runAgentProcess({ command, name, args, cwd, env, prompt, onEvent, control }) {
  // Provider diagnostics may contain private data. Log only known summaries.
  const { child, completion, stop } = spawnGroup(command, args, { cwd, env, withStdin: true, control })
  let failure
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
    stop()
    await completion
    throw error
  }
  const { code, signal, error } = await completion
  control?.signal.throwIfAborted()
  if (error) throw new Error('No se pudo ejecutar ' + name + ': ' + error)
  if (failure) throw failure
  if (code !== 0) throw new Error(name + ' terminó con error: ' + (signal ?? code))
}
