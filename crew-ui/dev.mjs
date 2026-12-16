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
  const server = await startGlobalUi(workspace, {mode:'--claude', dev:true})
  await restart
  await server.drain()
  if (process.connected) process.disconnect()
} else {
  let child, timer, restarting = false
  function start() {
    child = fork(fileURLToPath(import.meta.url), [workspace, '--serve'])
    child.once('exit', () => {
      child = null
      if (restarting) {
        restarting = false
        start()
      } else console.error('Crew dev detenido. Guardá un cambio para reintentar.')
    })
  }
  watch(new URL('./', import.meta.url), {recursive:true}, (_, name) => {
    if (!name || !/\.(html|mjs|js)$/.test(name) || name.endsWith('.test.mjs')) return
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
