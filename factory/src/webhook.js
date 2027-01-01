// GitHub transport only. The input cannot contain a task, command, workflow, provider, or credential.
import { createHash, createHmac, timingSafeEqual, randomUUID } from 'node:crypto'
import { constants, closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { validateInbox } from './inbox.js'
import { git, pushOrigin } from './github.js'

const repoPattern = /^[a-z0-9-]+\/[a-z0-9_.-]+$/i
const deliveryPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const digest = value => createHash('sha256').update(value).digest('hex')
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const need = (value, message) => { if (!value) throw Error(message) }
const maxBody = 256 * 1024
const maxReceipts = 10000
const noLink = constants.O_NOFOLLOW | constants.O_NONBLOCK

export function webhookConfig(raw) {
  try {
    need(record(raw) && Object.keys(raw).every(key => ['repository','secretEnv','port','events','mode','inbox'].includes(key)), 'settings')
    const {repository, secretEnv = 'CREW_WEBHOOK_SECRET', port = 8787, events, mode = 'record', inbox} = raw
    need(typeof repository === 'string' && repository.length <= 200 && repoPattern.test(repository) &&
      !['.','..'].includes(repository.split('/')[1]), 'repository')
    need(typeof secretEnv === 'string' && /^CREW_WEBHOOK_[A-Z0-9_]{1,48}$/.test(secretEnv), 'secret reference')
    need(Number.isInteger(port) && port >= 0 && port <= 65535, 'port')
    need(Array.isArray(events) && events.length <= 1 && events.every(event => event === 'issues.opened'), 'events')
    need(['record','inbox'].includes(mode), 'mode')
    if (mode === 'record') need(inbox === undefined, 'record-only policy')
    else {
      need(events.includes('issues.opened') && inbox?.source?.type === 'github' &&
        inbox.source.repository?.toLowerCase() === repository.toLowerCase(), 'inbox source')
      const policy = validateInbox(inbox)
      // External events do not grant automatic plan approval or another repository's delivery.
      need((policy.workflow.mode ?? 'supervised') === 'supervised' &&
        (!policy.delivery || policy.delivery.repository.toLowerCase() === repository.toLowerCase()), 'inbox authority')
    }
    return {repository:repository.toLowerCase(),secretEnv,port,events:[...events],mode,
      ...(mode === 'inbox' ? {inbox:structuredClone(inbox)} : {})}
  } catch { throw Error('Webhook: configuración inválida') }
}

export function webhookSecret(config, env = process.env) {
  const secret = env[config.secretEnv]
  need(typeof secret === 'string' && Buffer.byteLength(secret) >= 32 && Buffer.byteLength(secret) <= 512,
    'Webhook: configurá el secreto indicado por secretEnv (entre 32 y 512 bytes).')
  return secret
}

export function verifyWebhookProject(root, config) {
  if (config.mode === 'inbox') {
    try {
      const origin = pushOrigin(root,config.repository)
      need(git(root,['remote','get-url','--all','origin']) === origin,'origin')
    } catch { throw Error('Webhook: el origin del proyecto no coincide con el repositorio configurado. Revisá las URL de fetch y push.') }
  }
}

function directoryAt(path, mode, privateOnly = false) {
  try { mkdirSync(path,{mode,recursive:false}) } catch (error) { if (error.code !== 'EEXIST') throw error }
  const info = lstatSync(path)
  need(info.isDirectory() && realpathSync(path) === path &&
    (!privateOnly || (!(info.mode & 0o077) && (process.getuid === undefined || info.uid === process.getuid()))),
  'Webhook: el directorio de estado no es seguro')
}

function syncDirectory(path) {
  const fd = openSync(path,constants.O_RDONLY)
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

// Immutable records appear only after their contents are flushed. Exclusive hard-link creation is the
// inter-process compare-and-set: concurrent deliveries cannot replace a receipt or dispatch reservation.
function createRecord(folder,name,value) {
  const file = join(folder,name), temp = join(folder,'.'+randomUUID()+'.tmp')
  try {
    writeFileSync(temp,JSON.stringify(value)+'\n',{flag:'wx',mode:0o600,flush:true})
    try { linkSync(temp,file) } catch (error) { if (error.code === 'EEXIST') return false; throw error }
    syncDirectory(folder)
    return true
  } finally { rmSync(temp,{force:true}) }
}

function readRecord(folder,name) {
  let fd
  try {
    fd = openSync(join(folder,name),constants.O_RDONLY | noLink)
    const info = fstatSync(fd)
    need(info.isFile() && info.size <= 4096 && !(info.mode & 0o077),'Webhook: registro de evento inválido')
    return JSON.parse(readFileSync(fd,'utf8'))
  } catch (error) { if (error.code === 'ENOENT') return null; throw error }
  finally { if (fd !== undefined) closeSync(fd) }
}

function store(directory) {
  directoryAt(directory,0o700)
  const folder = join(directory,'webhooks')
  directoryAt(folder,0o700,true)
  return {
    create:(name,value) => createRecord(folder,name,value),
    read:name => readRecord(folder,name),
    deliveries:() => readdirSync(folder).filter(name => /^delivery-[a-f0-9-]{36}\.json$/.test(name)),
  }
}

const deliveryFile = id => 'delivery-' + id + '.json'
const effectFile = receipt => 'effect-' + digest(receipt.repository+'#'+receipt.number) + '.json'
const policyId = config => digest(JSON.stringify({repository:config.repository,events:config.events,mode:config.mode,inbox:config.inbox}))
const single = (req,name) => req.headersDistinct[name]?.length === 1 ? req.headers[name] : undefined
const fail = status => Object.assign(Error('Solicitud de webhook rechazada'),{status})
const send = (res,status,name) => {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Connection':'close'})
  res.end(JSON.stringify({status:name}))
}

function body(req) {
  return new Promise((resolve,reject) => {
    let size = 0, chunks = [], finished = false
    const stop = error => { if (finished) return; finished = true; chunks = []; reject(error) }
    req.on('data',chunk => {
      if (finished) return
      size += chunk.length
      if (size > maxBody) stop(fail(413))
      else chunks.push(chunk)
    })
    req.once('end',() => { if (!finished) { finished = true; resolve(Buffer.concat(chunks)) } })
    req.once('aborted',() => stop(fail(400)))
    req.once('error',() => stop(fail(400)))
  })
}

async function receive(req,config,secret) {
  if (req.method !== 'POST' || req.url !== '/webhooks/github') throw fail(404)
  if (single(req,'content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
    req.headers['content-encoding'] !== undefined) throw fail(415)
  if (req.headers['content-length'] !== undefined &&
      (!/^\d+$/.test(single(req,'content-length') ?? '') || Number(req.headers['content-length']) > maxBody)) throw fail(413)
  const signature = single(req,'x-hub-signature-256')
  const id = single(req,'x-github-delivery'), event = single(req,'x-github-event')
  if (!/^sha256=[a-f0-9]{64}$/i.test(signature ?? '') || !deliveryPattern.test(id ?? '') || !event) throw fail(400)
  const raw = await body(req)
  const expected = createHmac('sha256',secret).update(raw).digest()
  if (!timingSafeEqual(expected,Buffer.from(signature.slice(7),'hex'))) throw fail(403)
  let value
  try { value = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw)) } catch { throw fail(400) }
  if (!record(value) || !record(value.repository)) throw fail(400)
  if (typeof value.repository.full_name !== 'string' || value.repository.full_name.toLowerCase() !== config.repository) throw fail(403)
  const ping = event === 'ping'
  if (!ping && (event !== 'issues' || value.action !== 'opened' || !config.events.includes('issues.opened'))) throw fail(403)
  if (!ping && (!record(value.issue) || !Number.isSafeInteger(value.issue.number) || value.issue.number < 1 ||
      value.issue.state !== 'open' || Object.hasOwn(value.issue,'pull_request'))) throw fail(400)
  return {version:1,id:id.toLowerCase(),repository:config.repository,event:ping ? 'ping' : 'issues.opened',
    ...(ping ? {} : {number:value.issue.number}),digest:digest(raw),
    mode:ping ? 'record' : config.mode,policy:policyId(config),receivedAt:new Date().toISOString()}
}

function validReceipt(receipt,filename) {
  return record(receipt) && receipt.version === 1 && deliveryPattern.test(receipt.id ?? '') &&
    filename === deliveryFile(receipt.id) && repoPattern.test(receipt.repository ?? '') &&
    ['ping','issues.opened'].includes(receipt.event) && ['record','inbox'].includes(receipt.mode) &&
    (receipt.event === 'ping' ? receipt.mode === 'record' : Number.isSafeInteger(receipt.number) && receipt.number > 0) &&
    /^[a-f0-9]{64}$/.test(receipt.digest ?? '') && /^[a-f0-9]{64}$/.test(receipt.policy ?? '')
}

export async function startWebhookServer({directory,config,secret,dispatch}) {
  config = webhookConfig(config)
  need(typeof secret === 'string' && Buffer.byteLength(secret) >= 32 && Buffer.byteLength(secret) <= 512,'Webhook: no se configuró un secreto válido')
  need(config.mode === 'record' || typeof dispatch === 'function','Webhook: no está disponible el procesamiento del inbox')
  let receipts
  try { receipts = store(directory) } catch { throw Error('Webhook: no se pudo abrir el directorio privado de estado.') }
  const controller = new AbortController()
  const pending = [], queued = new Set()
  let working = null
  const compatible = receipt => receipt?.mode === 'inbox' && receipt.event === 'issues.opened' &&
    config.mode === 'inbox' && receipt.repository === config.repository && receipt.policy === policyId(config)

  function schedule(receipt) {
    if (!compatible(receipt) || controller.signal.aborted || queued.has(receipt.id)) return
    queued.add(receipt.id)
    pending.push(receipt)
    if (working) return
    working = new Promise(resolve => setImmediate(resolve)).then(async () => {
      while (pending.length && !controller.signal.aborted) {
        const item = pending.shift()
        try {
          // One opening event per repository/issue, even if GitHub sends different delivery IDs.
          // A crash after this durable claim is intentionally ambiguous, never an automatic second launch.
          const effect = effectFile(item)
          if (!receipts.create(effect,{version:1,delivery:item.id,repository:item.repository,number:item.number,
            policy:item.policy,claimedAt:new Date().toISOString()})) continue
          let status = 'pass-failed'
          try {
            await dispatch({number:item.number,signal:controller.signal})
            status = controller.signal.aborted ? 'interrupted' : 'pass-finished'
          } catch { /* The existing native queue owns its run details and recovery. */ }
          receipts.create(effect.replace('.json','-result.json'),{version:1,status,at:new Date().toISOString()})
        } catch { /* Refuse execution if a claim could not be made durable. */ }
        finally { queued.delete(item.id) }
      }
    }).finally(() => { working = null })
  }


  const server = createServer({ requestTimeout:10000,headersTimeout:5000,maxHeaderSize:8192 },async (req,res) => {
    try {
      const receipt = await receive(req,config,secret)
      const file = deliveryFile(receipt.id)
      const old = receipts.read(file)
      if (old) {
        if (!validReceipt(old,file) || old.digest !== receipt.digest || old.event !== receipt.event ||
          old.repository !== receipt.repository || old.number !== receipt.number) throw fail(409)
        send(res,200,'duplicate')
        return
      }
      if (receipts.deliveries().length >= maxReceipts) throw fail(503)
      if (!receipts.create(file,receipt)) {
        const stored = receipts.read(file)
        if (!validReceipt(stored,file) || stored.digest !== receipt.digest || stored.event !== receipt.event ||
          stored.repository !== receipt.repository || stored.number !== receipt.number) throw fail(409)
        send(res,200,'duplicate')
        return
      }
      send(res,202,'received')
      schedule(receipt)
    } catch (error) {
      send(res,error.status ?? 503,'refused')
      req.resume()
    }
  })
  server.setTimeout(10000,socket => socket.destroy())
  // Only loopback. A trusted owner may explicitly reverse-proxy just this route over HTTPS later.
  try {
    await new Promise((resolve,reject) => {
      server.once('error',reject)
      server.listen(config.port,'127.0.0.1',() => { server.off('error',reject); resolve() })
    })
  } catch { controller.abort(); throw Error('Webhook: no se pudo abrir el puerto en loopback. Revisá que esté libre.') }
  // Recover only receipts not yet claimed, for exactly the same local policy. Record-only or changed
  // policy receipts cannot be promoted by restarting. Malformed state never dispatches.
  try {
    for (const file of receipts.deliveries()) {
      try {
        const receipt = receipts.read(file)
        if (validReceipt(receipt,file)) schedule(receipt)
      } catch { /* Invalid receipt: leave it for the owner to inspect. */ }
    }
  } catch {
    controller.abort()
    await new Promise(resolve => server.close(resolve))
    await working
    throw Error('Webhook: no se pudieron recuperar los eventos registrados.')
  }

  return {server,async stop() {
    controller.abort()
    await new Promise(resolve => server.close(resolve))
    await working
  },async idle() { await working }}
}
