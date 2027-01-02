// The one rule for free disk space before a start. Without a configured minimum nothing is checked.
import { statfsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'

const GB = 1024 ** 3

// A directory that does not exist yet is on the volume of its nearest existing parent.
export function freeBytes(path, statfs = statfsSync) {
  for (let current = resolve(path); ;) {
    try {
      const { bavail, bsize } = statfs(current)
      return bavail * bsize
    } catch (error) {
      if (error.code !== 'ENOENT' || dirname(current) === current) throw error
      current = dirname(current)
    }
  }
}

function lowDisk(message, cause) {
  return Object.assign(new Error(message, { cause }), { code: 'low_disk', status: 409 })
}

// The text is also shown on the Crew page, so it uses neutral Spanish.
const amount = value => String(value).replace('.', ',') + ' GB'

/** Refuses when the lowest free space of the volumes of `paths` is below `minFreeGb`. */
export function requireDiskSpace(minFreeGb, paths, { statfs } = {}) {
  if (minFreeGb === undefined) return
  let free
  try {
    free = Math.min(...paths.map(path => freeBytes(path, statfs))) / GB
  } catch (error) {
    throw lowDisk('No se pudo medir el espacio libre (' + error.message + '), así que no se inició nada.', error)
  }
  if (free >= minFreeGb) return
  throw lowDisk('No hay espacio libre suficiente: hay ' + amount(Math.floor(free * 10) / 10) + ', el mínimo es ' +
    amount(minFreeGb) + ' y faltan ' + amount(Math.ceil((minFreeGb - free) * 10) / 10) +
    '. No se inició nada. Para liberar espacio, ejecuta en el repositorio crew-factory clean (con --yes, borra).')
}

/** The minimum of the Factory command line, from CREW_MIN_FREE_GB. */
export function envMinFreeGb(env = process.env) {
  const text = env.CREW_MIN_FREE_GB
  if (text === undefined || text === '') return
  const value = Number(text)
  if (!Number.isFinite(value) || value <= 0) throw new Error('CREW_MIN_FREE_GB debe ser un número de GB mayor que cero')
  return value
}

// Worktrees of Factory live in the temporary directory, which can be on another volume.
export const requireFactorySpace = root => requireDiskSpace(envMinFreeGb(), [root, tmpdir()])
