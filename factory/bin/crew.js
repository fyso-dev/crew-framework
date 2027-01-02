#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { codex } from '../src/codex.js'
import { claude } from '../src/claude.js'
import { openCodeGo } from '../src/opencode-go.js'
import { acceptQueue, formatQueueRow, queueDirectory, queueStatus, readManifest, refreshQueueStatus, runQueue, withQueueSlot } from '../src/queue.js'
import { repairRun } from '../src/repair.js'
import { runInbox } from '../src/intake.js'
import { pausedScope, readCiFailure, readRequestPolicy, startPullRequest, startRequest } from '../src/request.js'
import { checkFlow } from '../src/flow-check.js'
import { readProjects, rejectGitOverrides, runProjectsInbox } from '../src/projects.js'
import { showProjectStatus } from '../src/project-status.js'
import { showUsage } from '../src/usage.js'
import { runIds, showRuns, watchRun } from '../src/events.js'
import { acceptRun, approveRun, diffRun, pauseRun, publishRun, recoverRuns, rejectRun, refreshPublications, resumeRun, startRun, steerRun } from '../src/supervisor.js'

const help = `Crew Factory

Uso: crew [-C <ruta>] <comando>
  -C <ruta>          Ejecutar el comando desde ese directorio
  projects inbox <proyectos.json> [--once]  Sincronizar bases y procesar inboxes en serie
  projects status <proyectos.json> [--json]  Leer el estado local de todos los proyectos
  flow check <archivo.json>  Validar el workflow.flow de un contrato o de una política
                     Muestra el recorrido sin crear nada ni llamar a un modelo
  run <tarea.json>   Ejecutar una tarea local de confianza desde HEAD
                     El worker de Codex tiene red. workflow.worker.network: false la quita
                     Sin workflow se usa network en la raíz de la tarea
  request <proyecto.json> <id> <objetivo> [--allow-auto]  Pedir una tarea en texto libre
                     Un agente propone archivos y criterios dentro de task.scope
                     Espera aprobación con crew approve <id>
                     --allow-auto permite avanzar si la política fija workflow.mode en auto
                     Con - como objetivo, lo lee de la entrada estándar
  request <proyecto.json> <id> --pull-request <número> [--allow-auto]  Validar un PR abierto
                     Requiere task.pullRequest. Trae su rama sin tocar las tuyas, corre controles y revisión,
                     y corrige solo con un plan aprobado. Publica únicamente si pullRequest.push es true
                     --ci-failure <archivo> corrige el commit que Crew publicó y quedó con la CI en rojo
  requests [id]      Leer en JSON los pedidos, su avance y la próxima acción, para otra interfaz
  patch <id>         Imprimir el parche del cambio revisado de un pedido, para git apply
                     Falla si el worktree ya no coincide con lo que aprobó la revisión
  mcp <proyecto.json>  Servir pedidos y su estado por MCP (stdio), sin permiso para aprobar
  webhook <webhook.json>  Recibir eventos GitHub firmados en loopback; sin ejecutar por defecto
  inbox <proyecto.json> [--once]  Importar issues a la cola local
                     Lee el JSON una vez al iniciar. Reiniciá para aplicar cambios.
                     Sin --once, espera 60 s después de cada pasada
  queue run <manifiesto.json> [--once]  Procesar la cola local
  queue status       Mostrar tareas y dependencias de la cola
                     Intenta recuperar ejecuciones reservadas y fuerza el refresco de sus PR elegibles
  queue accept <id> <commit>  Aceptar un commit integrado para una tarea local sin entrega
                             Las tareas publicadas requieren un merge de PR verificado
  status             Forzar el refresco de los PR elegibles
                     Mostrar la publicación, el evento de fase terminal o el último evento de la ejecución
                     Omite ejecuciones sin publicación ni eventos legibles
  usage [id] [--watch] [--summary]  Ver tokens y costos informados por tarea y modelo
  watch [id]         Seguir todas las ejecuciones o una por ID
                     Sigue activo durante worker-preparing mientras Crew autoriza el despacho
                     usage todavía no cuenta esa preparación como lanzamiento
                     Sin ID, incluye transiciones de cola y la clave de la issue si está disponible
  watch <id> --details  Mostrar contenido privado en una ejecución importada del inbox
                     Solo si Crew la reconoce como inbox, la vista habitual abrevia título,
                     plan, indicaciones y mensajes de hallazgos
  monitor [--defrag] Ver el avance por bloques en la terminal
                     Cada bloque es un plan, un archivo, un control o una revisión
                     Se actualiza cada segundo. Salí con Ctrl+C
  approve <id>       Aprobar el plan e iniciar la implementación
  accept <id>        Aceptar que no hace falta ningún cambio y cerrar la ejecución, sin controles ni publicación
  reject <id>        Rechazar el plan pendiente, o un resultado sin cambios, y cerrar la ejecución
  pause <id>         Solicitar una pausa
  steer <id> <texto> Guardar una instrucción para el próximo intento
  resume <id>        Retomar el trabajo existente en el worktree
                     Si se confirmó un fallo de arranque del worker, corregí el ejecutable y reintentá
                     Con check-environment, corregí el entorno: repite los controles sin lanzar el worker
                     Con worker-no-changes, corregí la causa que explica el worker: repite los controles sin lanzarlo
                     Con provider-error, repite la etapa que el proveedor dejó sin respuesta
                     Con setup-failed, corregí la causa: repite el setup antes de cualquier worker o control
  publish <id>       Reintentar la publicación o consultar el PR existente
                     delivery.requiredChecks usa {pr} (número) y {baseSha} (SHA reservado) para estados de commit.
                     Si continúa la publicación, repite los controles originales
  repair <id> [--watch]  Reparar CI requerida en el PR original de una ejecución auto
                     Con --watch, seguir la CI y reparar mientras haya intentos elegibles
  clean [id] [--yes]  Liberar espacio borrando los node_modules ignorados por Git de ejecuciones detenidas
                     Sin --yes solo muestra qué borraría. Conserva cambios, ramas, worktrees y registros
                     CREW_MIN_FREE_GB rechaza run, request, approve, resume y la cola con menos GB libres
  diff <id>          Mostrar git diff <base> del worktree y los archivos sin seguimiento que Git no ignora
                     Omite ediciones solo en el índice si el archivo en disco coincide con la base
                     git rm --cached puede hacer que el archivo en disco aparezca como nuevo
  -h, --help         Mostrar esta ayuda
  -v, --version      Mostrar la versión`

const agents = { codex, claude, 'opencode-go': openCodeGo }
const runAgent = input => agents[input.task.provider](input)

// Present only when a server started this command and waits for its admission.
const notify = message => { if (process.connected) process.send(message, () => {}) }

async function main(args) {
  if (args[0] === '-C') {
    if (!args[1] || args.length < 3 || args[2] === 'projects') throw Error('Uso inválido. Consultá crew --help.')
    rejectGitOverrides()
    try {
      process.chdir(args[1])
    } catch {
      throw new Error('No se pudo abrir el directorio indicado con -C.')
    }
    args = args.slice(2)
  }
  // Only a correction of a red CI carries it, after the pull request it corrects.
  let ciFailure
  const ciFlag = args[0] === 'request' && args[3] === '--pull-request' ? args.indexOf('--ci-failure', 5) : -1
  if (ciFlag !== -1) {
    if (!args[ciFlag + 1]) throw Error('Uso inválido. Consultá crew --help.')
    ciFailure = args[ciFlag + 1]
    args = args.toSpliced(ciFlag, 2)
  }
  const [command, input, instruction] = args
  if (command === 'projects') {
    const flag = args[3]
    const expected = input === 'inbox' ? '--once' : input === 'status' ? '--json' : null
    if (!expected || !instruction || instruction.startsWith('-') ||
        (args.length !== 3 && (args.length !== 4 || flag !== expected))) {
      throw Error('Uso inválido. Consultá crew --help.')
    }
    if (input === 'status') process.env.GIT_NO_LAZY_FETCH = '1'
    const projects = readProjects(instruction)
    if (input === 'status') return showProjectStatus(projects, flag === '--json')
    process.exitCode = await runProjectsInbox(projects, runAgent, flag === '--once')
    return
  }
  if (!args.length || (args.length === 1 && ['-h', '--help'].includes(command))) {
    return console.log(help)
  }
  if (args.length === 1 && ['-v', '--version'].includes(command)) {
    const manifest = new URL('../package.json', import.meta.url)
    return console.log(JSON.parse(readFileSync(manifest, 'utf8')).version)
  }
  const arity = new Map([
    ['flow', [3]], ['run', [2]], ['status', [1]], ['usage', [1, 2, 3, 4]], ['watch', [1, 2, 3]], ['monitor', [1, 2]], ['pause', [2]],
    ['request', [4, 5, 6]], ['requests', [1, 2]], ['patch', [2]], ['mcp', [2]], ['webhook', [2]], ['inbox', [2, 3]], ['queue', [2, 3, 4]], ['steer', [3]], ['resume', [2]], ['approve', [2]], ['accept', [2]], ['reject', [2]], ['publish', [2]], ['repair', [2, 3]], ['diff', [2]], ['clean', [1, 2, 3]],
  ])
  const invalidWatch = command === 'watch' && (input?.startsWith('-') ||
    (args.length === 3 && (!input || instruction !== '--details')))
  if (invalidWatch || !arity.get(command)?.includes(args.length) ||
      (command === 'flow' && input !== 'check') ||
      (command === 'request' && (args[3] === '--pull-request'
        ? args.length < 5 || !/^[1-9][0-9]{0,8}$/.test(args[4]) || (args.length === 6 && args[5] !== '--allow-auto')
        : args.length > 5 || (args.length === 5 && args[4] !== '--allow-auto'))) ||
      (command === 'monitor' && args.length === 2 && input !== '--defrag') ||
      (command === 'clean' && ((args.length === 2 && input.startsWith('-') && input !== '--yes') ||
        (args.length === 3 && (input.startsWith('-') || instruction !== '--yes')))) ||
      (command === 'repair' && (!input || input.startsWith('-') || (args.length === 3 && instruction !== '--watch'))) ||
      (command === 'webhook' && (!input || input.startsWith('-'))) ||
      (command === 'inbox' && (!input || input.startsWith('-') || (args.length === 3 && instruction !== '--once')))) {
    throw Error('Uso inválido. Consultá crew --help.')
  }

  // It only reads the file, so it works outside a repository.
  if (command === 'flow') return console.log(checkFlow(instruction))

  // Remove the webhook secret before spawning even Git; only the receiver retains it.
  if (command === 'webhook') {
    rejectGitOverrides()
    const { readWebhookSettings, serveWebhook } = await import('../src/webhook-cli.js')
    const webhook = readWebhookSettings(input)
    const gitPath = (...flags) => execFileSync('git',['rev-parse',...flags],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
    let root, directory
    try {
      root = gitPath('--show-toplevel')
      directory = resolve(gitPath('--git-common-dir'),'crew-runs')
    } catch { throw Error('Webhook: ejecutá el comando dentro de un repositorio Git.') }
    return serveWebhook({root,directory,...webhook})
  }

  const gitPath = (...flags) => execFileSync('git', ['rev-parse', ...flags], { encoding: 'utf8' }).trim()
  const directory = resolve(gitPath('--git-common-dir'), 'crew-runs')
  if (command === 'usage') return showUsage(directory, args.slice(1))
  const root = gitPath('--show-toplevel')
  if (command === 'monitor') {
    process.env.GIT_NO_LAZY_FETCH = '1'
    const reconcile = async () => {
      for (const id of runIds(directory)) {
        try {
          await recoverRuns(directory, id, { activeOnly: true })
        } catch {
          process.stderr.write(`No se pudo reconciliar la ejecución ${id}.\n`)
        }
      }
    }
    const { startDefrag } = await import('../src/defrag.js')
    process.exitCode = await startDefrag({ root, directory }, { reconcile })
    return
  }
  if (command === 'clean') {
    const { cleanRuns } = await import('../src/clean.js')
    process.exitCode = await cleanRuns({
      directory, root, id: input === '--yes' ? undefined : input, remove: args.at(-1) === '--yes',
    })
    return
  }
  if (command === 'mcp') {
    // The standard output carries only protocol messages.
    console.log = console.error
    const { serveMcp } = await import('../src/mcp.js')
    const config = resolve(input)
    readRequestPolicy(config)
    return serveMcp({ directory, root, config })
  }
  if (command === 'request' && args[3] === '--pull-request') {
    process.exitCode = await startPullRequest({
      directory, root, policy: readRequestPolicy(input, { allowAuto: args[5] === '--allow-auto' }), id: instruction,
      number: Number(args[4]), agent: runAgent, ...(ciFailure && { ciFailure: readCiFailure(ciFailure) }), onAccepted: () => notify({ accepted: true }),
    })
    return
  }
  if (command === 'request') {
    const goal = args[3] === '-' ? readFileSync(0, 'utf8') : args[3]
    process.exitCode = await startRequest({
      directory, root, policy: readRequestPolicy(input, { allowAuto: args[4] === '--allow-auto' }), id: instruction, goal, agent: runAgent,
      onAccepted: () => notify({ accepted: true }),
    })
    return
  }
  if (command === 'requests') {
    const { describeRequests } = await import('../src/request-output.js')
    return console.log(JSON.stringify(await describeRequests(directory, input)))
  }
  if (command === 'patch') {
    const { showPatch } = await import('../src/request-output.js')
    return showPatch(directory, root, input)
  }
  if (command === 'inbox') return runInbox({ directory, root, agent: runAgent }, input, instruction === '--once')
  if (command === 'queue') {
    const options = { directory, root, agent: runAgent }
    const [, subcommand, value, flag] = args
    if (subcommand === 'run' && value && (args.length === 3 || flag === '--once')) {
      return runQueue(options, readManifest(value), { once: flag === '--once' })
    }
    if (subcommand === 'status' && args.length === 2) {
      await refreshQueueStatus(options)
      for (const row of queueStatus(options)) {
        console.log(formatQueueRow(row))
      }
      return
    }
    if (subcommand === 'accept' && args.length === 4) return acceptQueue(options, value, flag)
    throw Error('Uso inválido. Consultá crew --help.')
  }
  if (command === 'status') {
    await recoverRuns(directory)
    await refreshPublications({ directory, root, force: true })
    return showRuns(directory)
  }
  if (command === 'watch') {
    const runs = watchRun(directory, input, async () => {
      await recoverRuns(directory, input)
      await refreshPublications({ directory, root, id: input })
    }, { details: instruction === '--details' })
    return input === undefined ? Promise.all([runs, watchRun(queueDirectory(directory))]) : runs
  }
  if (command === 'repair') {
    process.exitCode = await repairRun({ directory, root, id: input, agent: runAgent, watch: instruction === '--watch' })
    return
  }
  if (command === 'publish') {
    process.exitCode = await publishRun({ directory, root, id: input })
    return
  }
  if (command === 'accept') return acceptRun(directory, root, input)
  if (command === 'reject') return rejectRun(directory, input)
  if (command === 'pause') return pauseRun(directory, input)
  if (command === 'steer') return steerRun(directory, input, instruction)
  if (command === 'diff') return diffRun(directory, root, input)
  if (command === 'approve') {
    process.exitCode = await withQueueSlot(directory, input, () => approveRun({ directory, root, id: input, agent: runAgent }))
  } else if (command === 'resume') {
    // The provider can fail the scope turn of a request, before there is a run to resume.
    const request = pausedScope(directory, input)
    process.exitCode = request
      ? await startRequest({ directory, root, ...request, agent: runAgent })
      : await withQueueSlot(directory, input, () => resumeRun({ directory, root, id: input, agent: runAgent }))
  } else {
    const task = JSON.parse(readFileSync(input, 'utf8'))
    process.exitCode = await startRun({ directory, root, task, agent: runAgent })
  }
}

main(process.argv.slice(2)).catch(error => {
  notify({ error: error.message })
  console.error(error.message)
  process.exitCode = 1
})
