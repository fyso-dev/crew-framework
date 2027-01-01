// Owner records of directory locks. A lock directory holds one empty directory named `<pid>.<start hash>.<uuid>`:
// that name says who holds it, so there is no record to write or half-read.
import { createHash } from 'node:crypto'
import { rmdir } from 'node:fs/promises'

export const startHash = started => createHash('sha256').update(started ?? '').digest('hex').slice(0, 8)
export const missingStartHash = startHash()
export const ownerPattern = /^(\d+)\.([a-f0-9]{8})\.[a-f0-9-]{36}$/

export function pidMayBeAlive(pid) {
  try { process.kill(pid, 0); return true }
  catch (error) { return error.code !== 'ESRCH' }
}

export async function claimOwnerMayBeAlive(pid, hash, identity) {
  const owner = await identity(pid, live => startHash(live.started) === hash)
  if (owner?.started && hash !== missingStartHash) return startHash(owner.started) === hash
  // A failed ps lookup cannot prove the owner exited. Signal 0 checks only
  // whether the PID still exists, without interrupting a running job.
  return pidMayBeAlive(pid)
}

export async function removeOwner(path) {
  try { await rmdir(path) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}
