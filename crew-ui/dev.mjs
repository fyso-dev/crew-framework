// The supervisor survives syntax errors so the next edit can bring the page back.
import { fork } from 'node:child_process'
import { watch } from 'node:fs'
import { fileURLToPath } from 'node:url'

const workspace = process.argv[2] ?? process.cwd()
process.env.CREW_UI_PORT ??= '55125'

if (process.argv[3] === '--serve') {
  const restart = new Promise(resolve => {
    process.once('message', resolve)
    process.once('disconnect', resolve)
  })
  const { startGlobalUi } = await import('./server.mjs')
  // Older supervisors pass no project IDs and ignore changes. Never wait for an IPC acknowledgement.
  const server = await startGlobalUi(workspace, {mode:'--claude', dev:true,
    devProjects:new Set(process.argv.slice(4)),
    onDevScheduler:(id, enabled) => {
      if (process.connected) process.send({type:'scheduler',id,enabled}, () => {})
    }})
  await restart
  await server.drain()
  if (process.connected) process.disconnect()
} else {
  const enabledProjects = new Set()
  let child, timer, restarting = false
  function start() {
    child = fork(fileURLToPath(import.meta.url), [workspace, '--serve', ...enabledProjects])
    child.on('message', message => {
      if (message?.type !== 'scheduler' || !/^[a-f0-9]{16}$/.test(message.id)) return
      if (message.enabled === true) enabledProjects.add(message.id)
      else enabledProjects.delete(message.id)
    })
    child.once('exit', () => {
      child = null
      if (restarting) {
        restarting = false
        start()
      } else console.error('Crew dev detenido. Guarda un cambio para reintentar.')
    })
  }
  watch(new URL('./', import.meta.url), {recursive:true}, (_, name) => {
    if (!name || !/\.(html|mjs|js|css)$/.test(name) || name.endsWith('.test.mjs')) return
    clearTimeout(timer)
    timer = setTimeout(() => {
      if (!child) return start()
      if (restarting) return
      restarting = true
      if (child.connected) child.send('drain', () => {})
    }, 200)
  })
  start()
}
