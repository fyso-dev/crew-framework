// Who may reach the UI, and from which origin. Two modes exist. By default the server listens on IPv4 loopback and each
// route trusts only a loopback peer at its loopback origin. Hosted mode listens on a private Unix socket behind a login
// proxy: the identity comes only from that socket, and only admit() can attach it to a request.
import {chmod,lstat,unlink} from 'node:fs/promises'
import {connect} from 'node:net'
import {dirname,isAbsolute} from 'node:path'

const identities = new WeakMap()
const loopbackAddresses = ['127.0.0.1','::ffff:127.0.0.1']

/** The verified person of a hosted request, or null. Headers received over TCP never produce one. */
export const identityOf = req => identities.get(req) ?? null
export const localPeer = req => identities.has(req) || loopbackAddresses.includes(req.socket.remoteAddress)
export const originFor = (req,host) => identities.get(req)?.origin ?? 'http://' + host

export const hostedSettings = ['CREW_UI_SOCKET','CREW_UI_ORIGIN','CREW_UI_ADMIN_GROUP','CREW_UI_APPROVALS']

function bareOrigin(value) {
  let url
  try { url = new URL(value) } catch { return null }
  return ['http:','https:'].includes(url.protocol) && url.origin === value ? url : null
}

/** Null without a socket and an origin. With either one, partial or unsafe settings throw instead of falling back to loopback. */
export function hostedConfig(env = process.env) {
  const {CREW_UI_SOCKET:socket, CREW_UI_ORIGIN:origin, CREW_UI_ADMIN_GROUP:adminGroup, CREW_UI_APPROVALS:approvals} = env
  if (socket === undefined && origin === undefined) return null
  if (!socket || !isAbsolute(socket)) throw Error('Hosted Crew needs CREW_UI_SOCKET with an absolute socket path')
  const url = bareOrigin(origin)
  if (!url) throw Error('Hosted Crew needs CREW_UI_ORIGIN as a bare origin, such as https://crew.example.test')
  if (env.CREW_UI_PORT !== undefined) throw Error('Hosted Crew listens only on its socket: unset CREW_UI_PORT')
  if (!adminGroup || adminGroup !== adminGroup.trim() || adminGroup.includes(',')) throw Error('Hosted Crew needs CREW_UI_ADMIN_GROUP with one group name')
  if (![undefined,'0','1'].includes(approvals)) throw Error('CREW_UI_APPROVALS must be 0 or 1')
  return {socket, origin, host:url.host, adminGroup, approvals:approvals === '1'}
}

/** The request boundary of hosted mode, checked before any routing. Reads need it too. */
export function admit(config,req) {
  const single = name => req.headersDistinct[name]?.length === 1 ? req.headers[name] : undefined
  const user = single('remote-user')
  // Printable ASCII with no surrounding spaces, so the stored person is exactly what the proxy sent.
  if (!user || !/^[!-~](?:[ -~]{0,252}[!-~])?$/.test(user)) return false
  if (!single('remote-groups')?.split(',').some(group => group.trim() === config.adminGroup)) return false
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

/** Removes a socket that a dead run of this user left behind. Anything else at that path stays untouched. */
async function claimSocketPath(path) {
  const uid = process.getuid?.()
  if (uid === undefined) throw Error('Hosted Crew needs Unix sockets and is not available on this system')
  // Longer paths are silently truncated or rejected by the system (104 bytes on macOS, 108 on Linux).
  if (Buffer.byteLength(path) > 103) throw Error('The Crew socket path is too long')
  const parent = await lstat(dirname(path)).catch(() => null)
  if (!parent?.isDirectory() || parent.uid !== uid || (parent.mode & 0o022)) {
    throw Error('The socket parent must be a real directory of this user that others cannot write to')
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
