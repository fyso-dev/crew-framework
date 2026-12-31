// What a person's stop and relaunch of a flow rest on: ending the agent of a run, and the instruction a relaunch
// carries to its stages. flows.mjs holds the state changes.
import {setTimeout as delay} from 'node:timers/promises'
import {quoted} from './human-wait.mjs'
import {readLaunchRecord} from './operator.mjs'
import {processGone, processIdentity, processesForSession, sameProcess} from './processes.mjs'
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

/**
 * Ends the agent of the run's current attempt. Returns '' once that is proven, else why it is not. Only the process
 * group of the recorded launch is signalled, and only after its leader is shown to be that launch.
 */
export async function endAgent(state, run, {graceMs = 10000, killMs = 5000, pollMs = 100, kill = process.kill,
  identity = processIdentity} = {}) {
  const {session, sessionId} = run
  if (!session || !sessionId) return ''
  const launch = await readLaunchRecord(state,session,sessionId)
  if (launch?.pid) {
    const {pid} = launch
    const gone = () => processGone(launch,{identity,kill})
    if (!await gone()) {
      const proven = launch.ticket === session && launch.sessionId === sessionId && sameProcess(launch,await identity(pid))
      if (!proven) return 'Processes remain in process group ' + pid +
        ' and Crew cannot prove they belong to this flow. None was signalled.'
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
  // Without a launch record, or outside its group, something may still work on the conversation. Never signalled.
  const lock = await classifyLock(state,run.adapter === 'etendo' ? session : 'session-' + session)
  if (lock && lock.state !== 'stale' && lock.sessionId === sessionId) return 'The session lock of the agent is still held'
  const others = await processesForSession(sessionId)
  if (others.length) return 'Another process still uses the agent conversation (pid ' +
    others.map(item => item.pid).join(', ') + ') and Crew cannot prove it belongs to this flow'
  return ''
}
