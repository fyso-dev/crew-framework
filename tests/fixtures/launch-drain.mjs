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
    if (!files.some(name => /\.lock$|\.lockmeta\.json$|^lock-.*\.mutex(\..*)?$/.test(name))) return
    await delay(25)
  }
  throw Error('The fixture launch did not finish releasing its lock')
}

/**
 * Shell lines for a fake bin/worktree. Crew records the child's pid in the task lock without awaiting it, and a real
 * creation outlives that write. A script that exits first leaves it running after createTicketWorktree returns, and
 * it recreates operator-chat under a fixture that is being removed. A preview takes no lock.
 */
export const untilLockRecorded = state => `case " $* " in *" --dry-run "*) ;; *)
  n=0
  until grep -qs "\\"pid\\":$$," "${state}/operator-chat/worktree-$1.lockmeta.json"; do
    n=$((n+1)); [ $n -lt 1000 ] || { echo 'worktree fixture: the lock never recorded this pid' >&2; exit 3; }; sleep 0.02
  done
esac
`
