// Guest only. The first work item installs a controlled defect. The first
// review is the real external evaluator, while the run can still request
// changes. Only a second worker may ask the model for one bounded edit.
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { captureCandidate, requireSameCandidate } from '../../../src/candidate.js'
import { readJson } from '../../lib/harness.mjs'
import { grade } from '../cases/reservas/check.mjs'
import { readFiles, save } from '../isolation.mjs'
import { control, finding, rejectedControl } from './control.mjs'
import { digest, files, hash, repairProof, seedCommit, synthetic } from './policy.mjs'

const feedback = 'Continue from the existing worktree and address these review findings within the original scope:'
const fail = () => { throw Error('unexpected-request') }
const snapshot = () => readFiles(process.cwd(), files)
const localEvents = text => [
  { type: 'thread.started', thread_id: randomUUID() },
  { type: 'item.completed', item: { type: 'agent_message', text } },
  { type: 'turn.completed' },
]

export function workerProof(prompt) {
  const marker = 'Use this plan within the authorized file list:\n'
  const start = prompt.indexOf(marker)
  const end = prompt.lastIndexOf('\n' + feedback + '\n')
  if (start < 0 || end <= start + marker.length ||
      prompt.slice(end + feedback.length + 2).split('\n')[0] !== JSON.stringify([finding])) fail()
  return repairProof(prompt.slice(start + marker.length, end))
}

export function recover({ root, recovery }, role, prompt, slot, apply) {
  if (['plan', 'worker', 'review', 'worker', 'review'][slot - 1] !== role) fail()
  const workspace = { cwd: process.cwd(), base: seedCommit, branch: 'crew/' + recovery }
  const path = join(root, 'rejection.json')
  if (slot === 2) {
    if (!isDeepStrictEqual(snapshot(), synthetic().seed) || prompt.includes(feedback)) fail()
    apply(control)
    return localEvents('Controlled defective input installed')
  }
  if (slot === 3) {
    const before = captureCandidate(workspace)
    const data = snapshot()
    if (!isDeepStrictEqual(data, control) || !before.candidate.tree ||
        !isDeepStrictEqual(JSON.parse(prompt.trimEnd().split('\n').at(-1)).candidate, before.candidate)) fail()
    let inputFailure
    const checks = grade(data, detail => { inputFailure = detail })
    requireSameCandidate(before, captureCandidate(workspace))
    if (!rejectedControl(checks, inputFailure)) fail()
    save(path, { runId: recovery, worktree: hash(workspace.cwd), candidate: before.candidate,
      checkedAt: new Date().toISOString(), checks, inputFailure, feedback: digest(finding) })
    return localEvents(JSON.stringify({ verdict: 'changes-requested', findings: [finding] }))
  }
  if (slot === 4) {
    const gate = readJson(path)
    if (gate?.runId !== recovery || gate.worktree !== hash(workspace.cwd) || gate.feedback !== digest(finding) ||
        !rejectedControl(gate.checks, gate.inputFailure) || !isDeepStrictEqual(snapshot(), control) ||
        !isDeepStrictEqual(gate.candidate, captureCandidate(workspace).candidate)) fail()
    return 'worker ' + workerProof(prompt)
  }
}
