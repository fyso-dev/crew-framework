import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// Each fixture owns this state directory. Publication of argv can precede exit.
// release() removes the pid, its identity and finally the mutex, in that order.
export async function waitForLaunchCleanup(state) {
  for (let n = 0; n < 400; n++) {
    let files
    try { files = await readdir(join(state, 'operator-chat')) }
    catch (error) { if (error.code === 'ENOENT') return; throw error }
    if (!files.some(name => /\.lock$|\.lockmeta\.json$|^lock-.*\.mutex$/.test(name))) return
    await delay(25)
  }
  throw Error('The fixture launch did not finish releasing its lock')
}
