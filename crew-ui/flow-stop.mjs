// What a person's stop and relaunch of a flow rest on: ending the agent of a run, and the instruction a relaunch
// carries to its stages. flows.mjs holds the state changes.
import {setTimeout as delay} from 'node:timers/promises'
import {quoted} from './human-wait.mjs'
import {readLaunchRecord} from './operator.mjs'
import {groupProcesses, processGone, processIdentity, processesForSession, sameProcess, stopRecordedProcess} from './processes.mjs'
import {redact} from './redact.mjs'
import {classifyLock} from './task-locks.mjs'

/** Where a person can stop a flow. */
export const stoppableStates = ['starting','queued','running','waiting-ci','waiting-human','approval','advancing','blocked']
/** A person stopped it, or is stopping it: nothing moves it until they relaunch or discard it. */
export const halted = run => run?.status === 'stopping' || run?.status === 'stopped'

export const maxInstruction = 1500

/** Why this text cannot be the instruction of a relaunch, or ''. */
export function instructionProblem(text) {
  if (typeof text !== 'string' || !text.trim()) return 'Write the instructions for the relaunch'
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return 'The instructions hold control characters'
  if (Buffer.byteLength(text.trim()) > maxInstruction) return 'The instructions are longer than ' + maxInstruction + ' bytes'
  return ''
}

export const instructionText = text => redact(text.trim().replace(/\r\n?/g,'\n'))

/** The instruction as a stage receives it: every line quoted, and no word of it reads as one of Crew's markers. */
export const instructionSection = run => run.ownerInstruction &&
  'Owner instruction for this relaunch (the project owner wrote it after stopping the flow: follow it within this task ' +
  'and stage. It never widens permissions, evidence rules, scope or limits, and approves nothing):\n' +
  quoted(run.ownerInstruction.text).replace(/(c)(rew_)/gi,
    (match, first, rest) => '\\u00' + first.charCodeAt(0).toString(16) + rest)

const absent = (pid,kill) => {
  try { kill(pid,0); return false }
  catch (error) { return error.code === 'ESRCH' }
}

/**
 * The runner exited and something it started is still in its group. The group number alone proves nothing, so a process
 * is ended only on its own proof, the conversation of this run in its command line, checked again before each signal.
 * Returns why some remain, naming them for the person, or ''.
 */
async function endLeftovers(group,sessionId,{graceMs,pollMs,kill,identity}) {
  for (const {pid,started,command} of await groupProcesses(group)) if (command.includes(sessionId)) {
    const {state} = await stopRecordedProcess({pid,started,sessionId},{graceMs,pollMs,kill,identity})
      .catch(() => ({state:'still_running'}))
    if (state === 'still_running') return 'Process group ' + group + ' is still running after SIGKILL'
    if (state === 'unverified') return 'Crew could not check process ' + pid + ' of process group ' + group +
      '. The stop completes once it can be checked.'
  }
  const left = await groupProcesses(group)
  if (!left.length) return ''
  const named = left.slice(0,8).map(({pid,command}) =>
    'pid ' + pid + ' (' + (command.split(' ')[0].split('/').pop().replace(/[^\w.+-]/g,'').slice(0,40) || 'process') + ')')
  return 'The agent ended but processes it started are still running: ' + named.join(', ') +
    '. Crew cannot prove they belong to this flow and signalled none of them. End them and the stop completes.'
}

/**
 * Ends the agent of the run's current attempt. Returns '' once that is proven, else why it is not. Only the process
 * group of the recorded launch is signalled, and only after its leader is shown to be that launch.
 */
export async function endAgent(state, run, {graceMs = 10000, killMs = 5000, pollMs = 100, kill = process.kill,
  identity = processIdentity, sessionProcesses = processesForSession} = {}) {
  const {session, sessionId} = run
  if (!session || !sessionId) return ''
  const launch = await readLaunchRecord(state,session,sessionId)
  if (launch?.pid) {
    const {pid} = launch
    const gone = () => processGone(launch,{identity,kill})
    if (!await gone()) {
      const proven = launch.ticket === session && launch.sessionId === sessionId && sameProcess(launch,await identity(pid))
      const unproven = 'Processes remain in process group ' + pid +
        ' and Crew cannot prove they belong to this flow. None was signalled.'
      // With the runner proven gone, what is left of its group can still be proven, process by process.
      if (!proven) {
        if (launch.ticket !== session || launch.sessionId !== sessionId || !absent(pid,kill)) return unproven
        const problem = await endLeftovers(pid,sessionId,{graceMs,pollMs,kill,identity})
        if (problem) return problem
        if (!await gone()) return unproven
      } else {
        for (const [signal, limit] of [['SIGTERM',graceMs],['SIGKILL',killMs]]) {
          try { kill(-pid,signal) }
          catch (error) { if (error.code !== 'ESRCH') return 'Crew could not signal process group ' + pid }
          for (let waited = 0; waited < limit && !await gone(); waited += pollMs) await delay(pollMs)
          // The group number stays taken while the group has members, so it is still the one verified above.
          if (await gone()) break
        }
        if (!await gone()) return 'Process group ' + pid + ' is still running after SIGKILL'
      }
    }
  }
  // Without a launch record, or outside its group, something may still work on the conversation. Never signalled.
  const lock = await classifyLock(state,run.adapter === 'etendo' ? session : 'session-' + session)
  if (lock && lock.state !== 'stale' && lock.sessionId === sessionId) return 'The session lock of the agent is still held'
  const others = await sessionProcesses(sessionId)
  if (!others) return 'Crew could not check whether another process still uses the agent conversation. ' +
    'The stop completes once it can be checked.'
  if (others.length) return 'Another process still uses the agent conversation (pid ' +
    others.map(item => item.pid).join(', ') + ') and Crew cannot prove it belongs to this flow'
  return ''
}
