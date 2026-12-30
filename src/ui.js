import { execFile } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runBlocks } from './defrag.js'
import { events } from './events.js'
import { launch } from './launch.js'
import { pauseReasons } from './monitor.js'
import { touchSocket } from './process-group.js'
import { readRequests, requestedRun } from './request.js'
import { pauseRun } from './supervisor.js'

const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))
const settings = ['CREW_UI_SOCKET', 'CREW_UI_ORIGIN', 'CREW_UI_ADMIN_USERS', 'CREW_UI_ADMIN_GROUP', 'CREW_UI_APPROVALS', 'CREW_UI_COMMAND']
const maxDiff = 1024 * 1024
const assets = new Map([
  ['/', ['index.html', 'text/html']], ['/app.js', ['app.js', 'text/javascript']], ['/style.css', ['style.css', 'text/css']],
].map(([path, [file, type]]) => [path, { type, body: readFileSync(new URL('./ui/' + file, import.meta.url)) }]))
const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
}

// The settings are removed so that no process started from here receives them.
export function takeSettings(env = process.env) {
  const [socket, origin, users, group, approvals = '0', command = 'crew'] = settings.map(name => env[name] || undefined)
  for (const name of settings) delete env[name]
  const invalid = name => new Error('Interfaz: ' + name + ' falta o es inválido')
  if (!socket || !isAbsolute(socket) || Buffer.byteLength(socket) > 103) throw invalid('CREW_UI_SOCKET')
  let url
  try {
    url = new URL(origin)
  } catch {
    throw invalid('CREW_UI_ORIGIN')
  }
  const local = url.hostname === 'localhost' || url.hostname.endsWith('.localhost')
  if (url.origin !== origin || (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))) throw invalid('CREW_UI_ORIGIN')
  const admins = users?.split(',') ?? []
  if (admins.some(name => !/^[\x21-\x7e]{1,254}$/.test(name) || /[*?]/.test(name))) throw invalid('CREW_UI_ADMIN_USERS')
  if (group !== undefined && !/^[\x21-\x2b\x2d-\x7e]{1,254}$/.test(group)) throw invalid('CREW_UI_ADMIN_GROUP')
  if (!admins.length && !group) throw new Error('Interfaz: definí CREW_UI_ADMIN_USERS o CREW_UI_ADMIN_GROUP')
  if (!['0', '1'].includes(approvals)) throw invalid('CREW_UI_APPROVALS')
  if (!/^[\w./:-]+( [\w./:-]+)*$/.test(command) || command.length > 100) throw invalid('CREW_UI_COMMAND')
  return { command, socket, origin, host: url.host, admins, group, approvals: approvals === '1' }
}

// Only a private socket of this user that nobody serves can be replaced.
async function claimSocket(path) {
  // Whoever can rename any of these directories could serve another socket there.
  for (let parent = realpathSync(dirname(path)), child; parent !== child; child = parent, parent = dirname(parent)) {
    const { uid, mode } = statSync(parent)
    if (![0, process.getuid()].includes(uid) || (mode & 0o022 && !(mode & 0o1000))) {
      throw new Error('Interfaz: el directorio del socket no es privado')
    }
  }
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (!file) return
  if (!file.isSocket() || file.uid !== process.getuid() || file.mode & 0o077 || await touchSocket(path) ||
      // Another server may have replaced it during the check.
      lstatSync(path, { throwIfNoEntry: false })?.ino !== file.ino) {
    throw new Error('Interfaz: la ruta del socket ya está en uso')
  }
  unlinkSync(path)
}

const failure = (status, message) => Object.assign(new Error(message), { status })

function identify(request, { host, admins, group }) {
  const values = name => request.rawHeaders.filter((_, index) => index % 2 === 0 && request.rawHeaders[index].toLowerCase() === name).length
  const user = request.headers['remote-user']
  if (values('remote-user') !== 1 || values('remote-groups') > 1 || values('host') !== 1 || !user || request.headers.host !== host) return null
  const groups = (request.headers['remote-groups'] ?? '').split(',').map(name => name.trim())
  return admins.includes(user) || (group && groups.includes(group)) ? user : null
}

const actionFor = run => run?.phase === 'awaiting-approval' ? 'approve'
  : ['active', 'starting'].includes(run?.phase) ? 'pause'
  : ['paused', 'interrupted'].includes(run?.phase) && !run.repair ? 'resume' : null

export async function serveUi({ directory, root }, options) {
  const present = row => {
    const run = requestedRun(directory, row.task)
    const blocks = run ? runBlocks(events(directory, row.task)) : []
    const reason = run?.outcome?.message ?? pauseReasons[row.reason] ?? row.reason
    return { ...row, reason, action: actionFor(run), hasChanges: Boolean(run?.workspaceReady), blocks }
  }
  // Every open page shares one read, which may also recover interrupted runs.
  let reading
  const list = () => reading ??= readRequests(directory).then(rows => rows.map(present)).finally(() => { reading = undefined })

  async function find(id) {
    const [row] = await readRequests(directory, id)
    if (!row) throw failure(404, 'No hay un pedido con esa clave.')
    return present(row)
  }

  const diff = id => new Promise((resolve, reject) => {
    execFile(process.execPath, [cli, 'diff', id], { cwd: root, maxBuffer: maxDiff, timeout: 30_000 }, (error, stdout) => {
      const truncated = error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
      if (error && !truncated) reject(failure(409, 'No se pudieron leer los cambios. El worktree puede haberse quitado o modificado.'))
      else resolve({ diff: stdout, truncated })
    })
  })

  async function act(id, action, user) {
    if (action === 'approve' && !options.approvals) {
      throw failure(403, 'La aprobación desde el navegador está desactivada. Ejecutá ' + options.command + ' approve ' + id + ' en una terminal.')
    }
    const { action: available } = await find(id)
    if (available !== action) throw failure(409, 'El estado cambió y esa acción ya no corresponde.')
    console.log(new Date().toISOString() + ' ' + action + ' ' + id + ' por ' + user)
    const seen = events(directory, id).length
    // Crew also records why it refused to start.
    const started = () => events(directory, id).slice(seen).some(({ type }) => !['paused', 'interrupted', 'failed'].includes(type))
    try {
      if (action === 'pause') pauseRun(directory, id)
      else await launch([action, id], { cwd: root, started })
    } catch (error) {
      throw failure(409, error.message)
    }
    return {}
  }

  async function route(request, user) {
    const { method, url } = request
    if (method === 'GET' && url === '/api/tasks') return { user, approvals: options.approvals, command: options.command, tasks: await list() }
    const [, id, , operation] = /^\/api\/tasks\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})(\/([a-z]+))?$/.exec(url) ?? []
    if (!id) throw failure(404, 'No existe.')
    if (method === 'GET' && !operation) return find(id)
    if (method === 'GET' && operation === 'diff') {
      if (!(await find(id)).hasChanges) throw failure(409, 'Todavía no hay cambios.')
      return diff(id)
    }
    if (method === 'POST' && ['approve', 'pause', 'resume'].includes(operation)) return act(id, operation, user)
    throw failure(404, 'No existe.')
  }

  const server = createServer(async (request, response) => {
    const send = (status, type, body) => {
      response.writeHead(status, { ...headers, 'Content-Type': type + '; charset=utf-8' })
      response.end(body)
    }
    request.resume()
    try {
      const user = identify(request, options)
      if (!user) throw failure(403, 'Sin permiso.')
      // A browser cannot send this header or this origin from another site.
      if (request.method !== 'GET' &&
          (request.headers.origin !== options.origin || request.headers['x-crew-request'] !== '1')) throw failure(403, 'Sin permiso.')
      const asset = request.method === 'GET' && assets.get(request.url)
      if (asset) return send(200, asset.type, asset.body)
      send(200, 'application/json', JSON.stringify(await route(request, user)))
    } catch (error) {
      if (!error.status) console.error(error.message)
      send(error.status ?? 500, 'application/json', JSON.stringify({ error: error.status ? error.message : 'No se pudo leer el estado.' }))
    }
  })

  await claimSocket(options.socket)
  const mask = process.umask(0o177)
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(options.socket, resolve)
    })
  } finally {
    process.umask(mask)
  }
  console.log('Interfaz lista en ' + options.origin)
  const stop = () => {
    server.close()
    server.closeAllConnections()
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, stop)
  await new Promise(resolve => server.once('close', resolve))
}
