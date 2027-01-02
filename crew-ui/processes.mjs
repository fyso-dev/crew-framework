// Process identity for scoped stops. A pid alone is never enough: it can be reused after the process exits.
// A signal is only sent while the live process still matches the pid, start time and session id Crew recorded at launch.
// It reads processes with `ps`, so it works on POSIX systems (macOS, Linux) only.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import './dagu-external.mjs' // Before psEnv: it takes the Dagu credentials out of the environment.

const run = promisify(execFile)
const psEnv = {...process.env, LC_ALL:'C', LANG:'C'}
const wait = ms => new Promise(done => setTimeout(done, ms))
// A hung ps must not hold the scheduler's scan forever. A timeout behaves like any other failed ps.
const ps = (args, maxBuffer) => run('ps', args, {env:psEnv, maxBuffer, timeout:30000}).then(({stdout}) => stdout)
// The five fields of lstart ("Thu Dec  3 10:00:00 2026"), then the command. `started` keeps the spacing of ps:
// it is compared with what launch records and claims already hold.
const identityLine = /^\s*(\S+\s+\S+\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(\S[\s\S]*?)\s*$/

/** {started, command} of a live process, or null when it does not exist or ps could not read it. */
export async function processIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null
  try {
    const match = identityLine.exec((await ps(['-o', 'lstart=', '-o', 'command=', '-p', String(pid)], 1 << 20)).trim())
    return match ? {started:match[1], command:match[2]} : null
  } catch { return null }
}

/**
 * An identity lookup for many pids that shares one `ps` table for `ttlMs`. The table may only confirm that a process is
 * alive: after a failed read, a missing pid or a row that `matches` rejects, the pid is looked up again, so old data
 * never proves a death.
 */
export function processSnapshot({ttlMs = 1000} = {}) {
  let table, expires = 0
  const read = () => {
    if (table && Date.now() < expires) return table
    expires = Infinity // Callers share the read in flight.
    return table = ps(['-axo', 'pid=,lstart=,command='], 8 << 20).then(stdout => {
      expires = Date.now() + ttlMs
      return new Map(stdout.split('\n').flatMap(line => {
        const row = /^\s*(\d+)\s+(.*)$/.exec(line), match = row && identityLine.exec(row[2])
        return match ? [[Number(row[1]), {started:match[1], command:match[2]}]] : []
      }))
    }, () => { expires = 0; return new Map() })
  }
  return async (pid, matches = () => true) => {
    const row = Number.isSafeInteger(pid) && pid > 1 ? (await read()).get(pid) : undefined
    return row && matches(row) ? row : processIdentity(pid)
  }
}

/** True only when `identity` (the live process) is the very process the launch record describes. */
export const sameProcess = (record, identity) => Boolean(record?.started && identity &&
  record.started === identity.started && typeof record.sessionId === 'string' && identity.command.includes(record.sessionId))

/**
 * Live processes whose command line mentions the session id (excluding this process), or null when they cannot be listed.
 * Used to refuse, never to kill.
 */
export async function processesForSession(sessionId, own = process.pid) {
  try {
    const stdout = await ps(['-axo', 'pid=,command='], 8 << 20)
    return stdout.split('\n').flatMap(line => {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line)
      return match && Number(match[1]) !== own && match[2].includes(sessionId) ? [{pid:Number(match[1]), command:match[2].slice(0, 200)}] : []
    })
  } catch { return null }
}

/** The live processes of a process group, as {pid, started, command}. Empty when they cannot be listed. */
export async function groupProcesses(group) {
  try {
    const {stdout} = await run('ps', ['-axo', 'pid=,pgid='], {env:psEnv, maxBuffer:8 << 20})
    const pids = stdout.split('\n').map(line => line.trim().split(/\s+/).map(Number))
      .filter(([pid, pgid]) => pgid === group && pid > 1).map(([pid]) => pid)
    const found = await Promise.all(pids.map(async pid => ({pid, ...await processIdentity(pid)})))
    return found.filter(item => item.command)
  } catch { return [] }
}

/**
 * 'live', 'gone' or 'unverified' for a recorded process. A failed ps reads like a missing process, so without an
 * identity only signal 0 may prove that the process is gone.
 */
export async function recordedProcessState(record, {identity = processIdentity, kill = process.kill} = {}) {
  const {pid} = record
  if (!Number.isSafeInteger(pid) || pid <= 1) return 'gone' // Never pass such a pid to kill.
  const found = await identity(pid)
  if (found) return sameProcess(record, found) ? 'live' : 'gone'
  try { kill(pid, 0); return 'unverified' }
  catch (error) { return error.code === 'ESRCH' ? 'gone' : 'unverified' }
}

/**
 * Stops exactly the recorded process: SIGTERM, then SIGKILL after a grace period. The identity is re-verified before
 * every signal, so a process that exited (and a pid that was reused) in between is never signalled.
 * Returns {state:'not_running'|'stopped'|'still_running'|'unverified', signals}. 'unverified' means the process could not
 * be checked: it may or may not be running, and `signals` lists what was already sent to it.
 */
export async function stopRecordedProcess(record, {graceMs = 10000, pollMs = 100, kill = process.kill, identity = processIdentity} = {}) {
  const signals = []
  const check = () => recordedProcessState(record, {identity, kill})
  let state = await check()
  if (state !== 'live') return {state:state === 'gone' ? 'not_running' : state, signals}
  for (const [signal, limit] of [['SIGTERM', graceMs], ['SIGKILL', 5000]]) {
    state = await check()
    if (state === 'gone') return {state:'stopped', signals}
    if (state === 'unverified') return {state, signals}
    try { kill(record.pid, signal); signals.push(signal) } catch (error) {
      if (error.code === 'ESRCH') return {state:'stopped', signals}
      throw error
    }
    // A wall-clock limit, not a poll count: each failing ps can take its whole timeout.
    const deadline = Date.now() + limit
    do {
      await wait(pollMs)
      state = await check()
      if (state === 'gone') return {state:'stopped', signals}
    } while (Date.now() < deadline)
  }
  return {state:state === 'live' ? 'still_running' : state, signals}
}

/** True only when the recorded runner and every process of its group are proven gone. Signals nothing. */
export async function processGone({pid,started}, {identity = processIdentity, kill = process.kill} = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false
  // A pid is not reused while its process group has members. So a process with this pid that started at another
  // time proves that the recorded runner is gone, and its group with it.
  const live = await identity(pid)
  if (live && started) return live.started !== started
  // The runner leads its own process group, and a background command it started can outlive it.
  try { kill(-pid,0); return false }
  catch (error) { if (error.code !== 'ESRCH') return false }
  try { kill(pid,0) }
  catch (error) { return error.code === 'ESRCH' }
  return false
}
