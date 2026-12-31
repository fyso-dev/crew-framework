// Process identity for scoped stops. A pid alone is never enough: it can be reused after the process exits.
// A signal is only sent while the live process still matches the pid, start time and session id Crew recorded at launch.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import './dagu-external.mjs' // Before psEnv: it takes the Dagu credentials out of the environment.

const run = promisify(execFile)
const psEnv = {...process.env, LC_ALL:'C', LANG:'C'}
const wait = ms => new Promise(done => setTimeout(done, ms))

/** {started, command} of a live process, or null when it does not exist. */
export async function processIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null
  try {
    const [started, command] = await Promise.all(['lstart=', 'command='].map(column =>
      run('ps', ['-o', column, '-p', String(pid)], {env:psEnv, maxBuffer:1 << 20}).then(({stdout}) => stdout.trim())))
    return started && command ? {started, command} : null
  } catch { return null }
}

/** True only when `identity` (the live process) is the very process the launch record describes. */
export const sameProcess = (record, identity) => Boolean(record?.started && identity &&
  record.started === identity.started && typeof record.sessionId === 'string' && identity.command.includes(record.sessionId))

/** Live processes whose command line mentions the session id (excluding this process). Used to refuse, never to kill. */
export async function processesForSession(sessionId, own = process.pid) {
  try {
    const {stdout} = await run('ps', ['-axo', 'pid=,command='], {env:psEnv, maxBuffer:8 << 20})
    return stdout.split('\n').flatMap(line => {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line)
      return match && Number(match[1]) !== own && match[2].includes(sessionId) ? [{pid:Number(match[1]), command:match[2].slice(0, 200)}] : []
    })
  } catch { return [] }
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
 * Stops exactly the recorded process: SIGTERM, then SIGKILL after a grace period. The identity is re-verified before
 * every signal, so a process that exited (and a pid that was reused) in between is never signalled.
 * Returns {state:'not_running'|'stopped'|'still_running', signals}.
 */
export async function stopRecordedProcess(record, {graceMs = 10000, pollMs = 100, kill = process.kill, identity = processIdentity} = {}) {
  const signals = []
  const owned = async () => sameProcess(record, await identity(record.pid))
  if (!(await owned())) return {state:'not_running', signals}
  for (const [signal, limit] of [['SIGTERM', graceMs], ['SIGKILL', 5000]]) {
    if (!(await owned())) return {state:'stopped', signals}
    try { kill(record.pid, signal); signals.push(signal) } catch (error) {
      if (error.code === 'ESRCH') return {state:'stopped', signals}
      throw error
    }
    for (let waited = 0; waited < limit; waited += pollMs) {
      await wait(pollMs)
      if (!(await owned())) return {state:'stopped', signals}
    }
  }
  return {state:'still_running', signals}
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
