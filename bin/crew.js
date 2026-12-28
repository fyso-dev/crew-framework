#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { codex } from '../src/codex.js'
import { claude } from '../src/claude.js'
import { showUsage } from '../src/usage.js'
import { showRuns, watchRun } from '../src/events.js'
import { approveRun, diffRun, pauseRun, recoverRuns, resumeRun, startRun, steerRun } from '../src/supervisor.js'

const help = `Crew Factory

Uso: crew <comando>
  run <tarea.json>   Ejecutar una tarea local de confianza desde HEAD
  status             Mostrar el último evento de cada ejecución
  usage [id] [--watch]  Ver tokens y costos informados por tarea y modelo
  watch [id]         Seguir todas las ejecuciones o una por ID
  approve <id>       Aprobar el plan e iniciar la implementación
  pause <id>         Solicitar una pausa
  steer <id> <texto> Guardar una instrucción para el próximo intento
  resume <id>        Retomar el trabajo existente en el worktree
  diff <id>          Mostrar el diff del worktree
  -h, --help         Mostrar esta ayuda
  -v, --version      Mostrar la versión`

const agents = { codex, claude }
const runAgent = input => agents[input.task.provider](input)

async function main(args) {
  const [command, input, instruction] = args
  if (!args.length || (args.length === 1 && ['-h', '--help'].includes(command))) {
    return console.log(help)
  }
  if (args.length === 1 && ['-v', '--version'].includes(command)) {
    const manifest = new URL('../package.json', import.meta.url)
    return console.log(JSON.parse(readFileSync(manifest, 'utf8')).version)
  }
  const arity = new Map([
    ['run', [2]], ['status', [1]], ['usage', [1, 2, 3]], ['watch', [1, 2]], ['pause', [2]],
    ['steer', [3]], ['resume', [2]], ['approve', [2]], ['diff', [2]],
  ])
  if (!arity.get(command)?.includes(args.length)) throw Error('Uso inválido. Consultá crew --help.')

  const gitPath = (...flags) => execFileSync('git', ['rev-parse', ...flags], { encoding: 'utf8' }).trim()
  const directory = resolve(gitPath('--git-common-dir'), 'crew-runs')
  if (command === 'usage') return showUsage(directory, args.slice(1))
  const root = gitPath('--show-toplevel')
  if (command === 'status') {
    await recoverRuns(directory)
    return showRuns(directory)
  }
  if (command === 'watch') return watchRun(directory, input, () => recoverRuns(directory, input))
  if (command === 'pause') return pauseRun(directory, input)
  if (command === 'steer') return steerRun(directory, input, instruction)
  if (command === 'diff') return diffRun(directory, root, input)
  if (command === 'approve') {
    process.exitCode = await approveRun({ directory, root, id: input, agent: runAgent })
  } else if (command === 'resume') {
    process.exitCode = await resumeRun({ directory, root, id: input, agent: runAgent })
  } else {
    const task = JSON.parse(readFileSync(input, 'utf8'))
    process.exitCode = await startRun({ directory, root, task, agent: runAgent })
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
