// Who may reach the UI, and from which origin. Two modes exist. By default the server listens on IPv4 loopback and each
// route trusts only a loopback peer at its loopback origin. Hosted mode listens on a private Unix socket behind a login
// proxy: the identity comes only from that socket, and only admit() can attach it to a request.
import {chmod,lstat,stat,unlink} from 'node:fs/promises'
import {connect} from 'node:net'
import {dirname,isAbsolute} from 'node:path'

const identities = new WeakMap()
const loopbackAddresses = ['127.0.0.1','::ffff:127.0.0.1']

/** The verified person of a hosted request, or null. Headers received over TCP never produce one. */
export const identityOf = req => identities.get(req) ?? null
export const localPeer = req => identities.has(req) || loopbackAddresses.includes(req.socket.remoteAddress)
export const originFor = (req,host) => identities.get(req)?.origin ?? 'http://' + host

export const hostedSettings = ['CREW_UI_SOCKET','CREW_UI_ORIGIN','CREW_UI_ADMIN_GROUP','CREW_UI_ADMIN_USERS','CREW_UI_APPROVALS']

// Printable ASCII with no surrounding spaces, so the stored person is exactly what the proxy sent.
const userName = /^[!-~](?:[ -~]{0,252}[!-~])?$/

// The routes require Sec-Fetch-* headers, which browsers send only to a secure context.
function secureOrigin(value) {
  let url
  try { url = new URL(value) } catch { return null }
  if (url.origin !== value) return null
  const local = url.protocol === 'http:' && /^(?:[^.]+\.)*localhost$/.test(url.hostname)
  return url.protocol === 'https:' || local ? url : null
}

/** Null when no hosted setting exists. With any of them, partial or unsafe settings throw instead of falling back to loopback. */
export function hostedConfig(env = process.env) {
  if (hostedSettings.every(name => env[name] === undefined)) return null
  const {CREW_UI_SOCKET:socket, CREW_UI_ORIGIN:origin, CREW_UI_ADMIN_GROUP:adminGroup,
    CREW_UI_ADMIN_USERS:users, CREW_UI_APPROVALS:approvals} = env
  if (!socket || !isAbsolute(socket)) throw Error('Hosted Crew needs CREW_UI_SOCKET with an absolute socket path')
  const url = secureOrigin(origin)
  if (!url) {
    // A password written into the origin must not reach the logs.
    const shown = (JSON.stringify(origin) ?? 'undefined').replace(/^("(?:[a-z]+:\/\/)?).*@/i,'$1***@')
    throw Error(`Hosted Crew refuses CREW_UI_ORIGIN ${shown}: use a bare https:// origin, or http:// on localhost or a *.localhost name`)
  }
  if (env.CREW_UI_PORT !== undefined) throw Error('Hosted Crew listens only on its socket: unset CREW_UI_PORT')
  if (adminGroup !== undefined && (!adminGroup || adminGroup !== adminGroup.trim() || adminGroup.includes(','))) {
    throw Error('CREW_UI_ADMIN_GROUP must be one group name')
  }
  const adminUsers = users?.split(',') ?? []
  if (adminUsers.some(user => !userName.test(user) || /[*?]/.test(user)) || new Set(adminUsers).size !== adminUsers.length) {
    throw Error('CREW_UI_ADMIN_USERS must be comma-separated exact user names, without wildcards, duplicates or empty entries')
  }
  if (users === undefined && adminGroup === undefined) throw Error('Hosted Crew needs CREW_UI_ADMIN_USERS or CREW_UI_ADMIN_GROUP')
  if (![undefined,'0','1'].includes(approvals)) throw Error('CREW_UI_APPROVALS must be 0 or 1')
  return {socket, origin, host:url.host, adminGroup, adminUsers, approvals:approvals === '1'}
}

/** The request boundary of hosted mode, checked before any routing. Reads need it too. */
export function admit(config,req) {
  const single = name => req.headersDistinct[name]?.length === 1 ? req.headers[name] : undefined
  const user = single('remote-user')
  if (!user || !userName.test(user)) return false
  if (req.headersDistinct['remote-groups']?.length > 1) return false
  const inGroup = () => config.adminGroup !== undefined &&
    single('remote-groups')?.split(',').some(group => group.trim() === config.adminGroup)
  if (!config.adminUsers.includes(user) && !inGroup()) return false
  if (single('host') !== config.host) return false
  if (!['GET','HEAD'].includes(req.method) && single('origin') !== config.origin) return false
  identities.set(req,{user, origin:config.origin, approvals:config.approvals})
  return true
}

const answers = path => new Promise((resolve,reject) => {
  const client = connect(path)
  client.once('connect',() => { client.destroy(); resolve(true) })
  client.once('error',error => error.code === 'ECONNREFUSED' || error.code === 'ENOENT' ? resolve(false) : reject(error))
})

/**
 * A socket goes in a directory of this user that others cannot write to, or in a sticky directory of root such as /tmp,
 * where other users cannot replace the file. `entry` is the parent itself and `target` what it resolves to. Only root may
 * own a link to a shared directory: its owner could repoint it.
 */
export function safeSocketParent(entry,target,uid) {
  if (!entry || !target?.isDirectory()) return false
  if (entry.isDirectory() && entry.uid === uid && !(entry.mode & 0o022)) return true
  return (entry.isDirectory() || entry.uid === 0) && target.uid === 0 && Boolean(target.mode & 0o1000)
}

/** Removes a socket that a dead run of this user left behind. Anything else at that path stays untouched. */
async function claimSocketPath(path) {
  const uid = process.getuid?.()
  if (uid === undefined) throw Error('Hosted Crew needs Unix sockets and is not available on this system')
  // Longer paths are silently truncated or rejected by the system (104 bytes on macOS, 108 on Linux).
  if (Buffer.byteLength(path) > 103) throw Error('The Crew socket path is too long')
  const parent = await lstat(dirname(path)).catch(() => null)
  const resolved = parent?.isSymbolicLink() ? await stat(dirname(path)).catch(() => null) : parent
  if (!safeSocketParent(parent,resolved,uid)) {
    throw Error('The socket parent must be a directory of this user that others cannot write to, or a sticky directory of root such as /tmp')
  }
  const found = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (!found) return
  if (!found.isSocket() || found.uid !== uid || (found.mode & 0o077)) throw Error('Refusing to replace a file that is not a private socket of this user')
  if (await answers(path)) throw Error('The Crew socket is already in use')
  await unlink(path)
}

/** Listens on the private socket. Node removes the file when the server closes. */
export async function listenHosted(server,{socket}) {
  await claimSocketPath(socket)
  await new Promise((ready,fail) => {
    server.once('error',fail)
    // The socket is bound synchronously inside listen(): the mask leaves no moment with wider permissions.
    const mask = process.umask(0o177)
    try { server.listen(socket,() => { server.off('error',fail); ready() }) }
    finally { process.umask(mask) }
  })
  await chmod(socket,0o600)
}
