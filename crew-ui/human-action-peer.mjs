import {execFile} from 'node:child_process'
import {readFile} from 'node:fs/promises'
import {promisify} from 'node:util'

const run = promisify(execFile)
const uidNumber = value => /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null
const validPort = port => Number.isInteger(port) && port > 0 && port < 65536

function oneUid(matching) {
  return matching.size === 1 ? matching.values().next().value : null
}

/** Match the client side of this exact socket, never the reciprocal server side or another connection. */
export function macLoopbackPeerUid(source, {localPort,remotePort}) {
  const endpoint = `127.0.0.1:${remotePort}->127.0.0.1:${localPort}`
  const matching = new Set()
  let uid = null
  for (const row of source.split('\n')) {
    if (row.startsWith('p')) uid = null
    else if (row.startsWith('u')) uid = uidNumber(row.slice(1))
    else if (row === 'n' + endpoint) matching.add(uid)
  }
  return oneUid(matching)
}

export function linuxLoopbackPeerUid(sources, {localPort,remotePort}) {
  const endpoint = (address,port) => address + ':' + port.toString(16).toUpperCase().padStart(4,'0')
  const matching = new Set()
  for (const source of sources) {
    for (const line of source.split('\n')) {
      const [,from,to,status,,,,uid] = line.trim().split(/\s+/)
      if (status !== '01') continue
      for (const address of ['0100007F','0000000000000000FFFF00000100007F']) {
        if (from === endpoint(address,remotePort) && to === endpoint(address,localPort)) matching.add(uidNumber(uid))
      }
    }
  }
  return oneUid(matching)
}

export async function loopbackPeerUid(socket) {
  const {localPort,remotePort} = socket
  if (!validPort(localPort) || !validPort(remotePort)) return null
  try {
    if (process.platform === 'darwin') {
      const {stdout} = await run('/usr/sbin/lsof',['-nP','-a',`-iTCP@127.0.0.1:${localPort}`,'-sTCP:ESTABLISHED','-Fpucn'],
        {timeout:1500,maxBuffer:96*1024,env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LC_ALL:'C'},shell:false})
      return macLoopbackPeerUid(stdout,socket)
    }
    if (process.platform === 'linux') {
      const signal = AbortSignal.timeout(1000)
      const files = await Promise.allSettled(['/proc/net/tcp','/proc/net/tcp6'].map(file => readFile(file,{encoding:'utf8',signal})))
      return linuxLoopbackPeerUid(files.filter(result => result.status === 'fulfilled').map(result => result.value),socket)
    }
  } catch { /* The peer must be identified before creating an owner session. */ }
  return null
}

export const sameLoopbackOwner = (peerUid, ownerUid) => Number.isSafeInteger(ownerUid) && ownerUid >= 0 && peerUid === ownerUid
