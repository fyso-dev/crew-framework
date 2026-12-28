#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runTask } from '../src/engine.js'
import { codex } from '../src/codex.js'
import { claude } from '../src/claude.js'
import { openRun, showRuns, watchRun } from '../src/events.js'

const help = `Crew Factory

Uso: crew <comando>
  run <tarea.json>   Ejecutar una tarea local de confianza desde HEAD
  status             Mostrar el último evento de cada ejecución
  watch <id>         Seguir una ejecución hasta que termine
  -h, --help         Mostrar esta ayuda
  -v, --version      Mostrar la versión`

const agents = { codex, claude }
const runAgent = input => agents[input.task.provider](input)

async function main(args) {
  const [command, input] = args
  if (!args.length || (args.length === 1 && ['-h', '--help'].includes(command))) {
    return console.log(help)
  }
  if (args.length === 1 && ['-v', '--version'].includes(command)) {
    const manifest = new URL('../package.json', import.meta.url)
    return console.log(JSON.parse(readFileSync(manifest, 'utf8')).version)
  }
  const arity = new Map([['run', 2], ['status', 1], ['watch', 2]])
  if (args.length !== arity.get(command)) throw Error('Uso inválido. Consultá crew --help.')

  const gitPath = flag => execFileSync('git', ['rev-parse', flag], {encoding:'utf8'}).trim()
  const state = resolve(gitPath('--git-common-dir'), 'crew-runs')
  if (command === 'status') return showRuns(state)
  if (command === 'watch') return watchRun(state, input)

  const task = JSON.parse(readFileSync(input, 'utf8'))
  const log = openRun(state, task.id)
  try {
    const result = await runTask({root:gitPath('--show-toplevel'), task, agent:runAgent, log})
    log({type:'review', ...result})
  } catch (error) {
    log({type:'failed', message:error.message})
    process.exitCode = 1
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
