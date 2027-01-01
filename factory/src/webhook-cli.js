import { fork } from 'node:child_process'
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { startWebhookServer, verifyWebhookProject, webhookConfig, webhookSecret } from './webhook.js'

export function readWebhookSettings(path) {
  let config, fd
  try {
    fd = openSync(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    if (!info.isFile() || info.size > 256 * 1024) throw Error('Configuración inválida')
    const raw = readFileSync(fd)
    if (raw.length > 256 * 1024) throw Error('La configuración supera el tamaño permitido')
    config = webhookConfig(JSON.parse(raw.toString('utf8')))
  } catch { throw Error('Webhook: no se pudo leer una configuración válida. Revisá el archivo JSON.') }
  finally { if (fd !== undefined) closeSync(fd) }
  const secret = webhookSecret(config)
  // The receiver alone holds these credentials. Git, gh and agents spawned afterwards never inherit them.
  for (const key of Object.keys(process.env)) if (key.startsWith('CREW_WEBHOOK_')) delete process.env[key]
  return {config,secret}
}

function childDispatch({root,directory,config}, {number,signal}) {
  return new Promise((resolve,reject) => {
    if (signal.aborted) return reject(Error('Webhook: se interrumpió el procesamiento'))
    const child = fork(new URL('./webhook-dispatch.js',import.meta.url),[],{
      stdio:['ignore','ignore','ignore','ipc'],execArgv:[],
      env:Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.startsWith('CREW_WEBHOOK_'))),
    })
    const abort = () => child.kill('SIGTERM')
    signal.addEventListener('abort',abort,{once:true})
    const cleanup = () => signal.removeEventListener('abort',abort)
    child.once('error',() => { cleanup(); reject(Error('Webhook: no se pudo iniciar el procesamiento')) })
    child.once('exit',code => {
      cleanup()
      if (code === 0) resolve()
      else reject(Error('Webhook: no se completó la pasada del inbox'))
    })
    child.send({root,directory,config,number},error => {
      if (error) { child.kill('SIGTERM'); cleanup(); reject(Error('Webhook: no se pudo iniciar el procesamiento')) }
    })
  })
}

export async function serveWebhook({root,directory,config,secret}) {
  verifyWebhookProject(root,config)
  const webhook = await startWebhookServer({directory,config,secret,
    dispatch:input => childDispatch({root,directory,config},input)})
  console.log('Webhook: http://127.0.0.1:'+webhook.server.address().port+'/webhooks/github')
  const signals = ['SIGINT','SIGTERM']
  let stopping
  const close = () => { stopping ??= webhook.stop().finally(() => signals.forEach(signal => process.off(signal,close))) }
  for (const signal of signals) process.once(signal,close)
}
