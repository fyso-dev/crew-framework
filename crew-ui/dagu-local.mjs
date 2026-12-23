import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { daguKind, externalDagu } from './dagu-external.mjs'

const unavailable = message => Object.assign(Error(message), {code:'unavailable'})
const validPort = port => Number.isInteger(port) && port >= 1 && port <= 65535

export async function requireDaguDirectory(path, forbiddenMode, create = false) {
  if (create) await mkdir(path,{mode:0o700}).catch(error => { if (error.code !== 'EEXIST') throw error })
  const info = await lstat(path)
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & forbiddenMode))
    throw Error('Unsafe Dagu project directory')
}

export async function daguHome(state, create = false) {
  const path = resolve(state)
  const canonicalState = join(await realpath(dirname(path)), basename(path))
  const scheduler = join(canonicalState,'scheduler')
  const home = join(scheduler,'dagu')
  await requireDaguDirectory(canonicalState,0o022)
  await requireDaguDirectory(scheduler,0o022,create)
  await requireDaguDirectory(home,0o077,create)
  return home
}

export async function daguConnection(state) {
  try {
    const external = externalDagu()
    if (external) return external
    if (daguKind(state) === 'external') throw Error('The external Dagu settings are not available here')
    const home = await daguHome(state)
    const file = await open(join(home, 'connection.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await file.stat()
      if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid() || (info.mode & 0o7777) !== 0o600 || info.size > 1024)
        throw Error('Unsafe Dagu connection file')
      const {port, password} = JSON.parse(await file.readFile('utf8'))
      if (!validPort(port) || typeof password !== 'string' || !/^[a-f0-9]{64}$/.test(password))
        throw Error('Invalid Dagu connection file')
      return {url:`http://127.0.0.1:${port}/api/v1`, authorization:`Basic ${Buffer.from(`crew:${password}`).toString('base64')}`}
    } finally {
      await file.close()
    }
  } catch {
    throw unavailable('Dagu project connection is unavailable')
  }
}
