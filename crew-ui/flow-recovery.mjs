// Recovery admits only a first, uninterrupted pass. A retry, grant, return or
// missing event needs independent supervision, not guessed stage ownership.
import {isDeepStrictEqual as same} from 'node:util'
import {join} from 'node:path'
import {uuidPattern} from './operator.mjs'
import {stageEffort, stageModel} from './flow-policy.mjs'
import {processIdentity} from './processes.mjs'

const path = ['context','dev','review','qa','push']
const fields = {dev:['commit','tests','handoff'],review:['commit','verdict','handoff'],
  qa:['commit','tests','handoff'],push:['commit','pr','ci','handoff']}
const failure = "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)"
const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value

// The command list only adds permissions to a launch, and recovery launches with the pinned one: it is not compared.
const withoutCommands = ({agentCommands,...policy}) => policy

export function checkRecoveryRoute(run, workflow) {
  const {task,step,steps,policy,returnRule:rule} = run
  if (Object.hasOwn(run,'ciWait') || Object.hasOwn(run,'ciResume'))
    throw Error('Cannot recover a CI wait or its resumed attempt')
  if (Object.hasOwn(run,'humanWait') || Object.hasOwn(run,'humanResume'))
    throw Error('Cannot recover a wait for a person or its resumed attempt')
  // Recovery reads only the written answer, which carries no structured result.
  if (steps.some(stage => stage.resultSchema)) throw Error('Cannot recover a flow with a resultSchema')
  if (run.adapter !== 'etendo' || run.session !== task || run.retryAllowed !== false ||
      !same(steps.map(s => s.status),path) || !same(run.after,[]) ||
      ['board','approval','grant','needsApproval','ownerFeedback','retryAuthorization','completionJobs'].some(k => Object.hasOwn(run,k)) ||
      !policy?.strict || policy.requireBoard || !same(policy.approvalActions,[]) ||
      !same(withoutCommands(policy),withoutCommands(workflow.flowPolicy)) || !policy.allowedPaths?.some(route => same(route,path)) ||
      Object.entries(fields).some(([key,list]) => !same(policy.requiredEvidence[key],list)) ||
      !rule?.globalFlowLimit || !same(rule,workflow.taskRetry) || rule.to !== 'context' ||
      !rule.from.includes('qa') || steps[3].onRejected !== rule.to ||
      steps.some(s => workflow.taskRoles[s.status] !== s.agent))
    throw Error('Recovery requires the original strict Etendo route without grants or follow-ups')
  const history = workflow.taskHistory[task] ?? []
  if (step === 4 && (history.length >= 10 ||
      1 + history.filter(e => rule.from.includes(e.from) && (e.requested ?? e.status) === rule.to).length >= rule.limit))
    throw Error('Cannot verify remaining return budget')
  const initial = run.timeline[0]
  const timeline = run.engine === 'dagu' ? run.timeline.slice(1) : run.timeline
  if (run.engine === 'dagu' && (run.dagu.iteration !== 0 || !validTime(initial.at) ||
      !same(initial,{at:run.createdAt,event:'starting',step:1,session:task,agent:steps[0].agent,status:'context',
        ...(run.source === 'outside-agent' ? {source:run.source} : {})})))
    throw Error('Invalid Dagu recovery origin')
  if (!Array.isArray(timeline) || timeline.length !== step * 3 || timeline.at(-1).reason !== run.reason ||
      timeline.at(-1).jobId !== run.jobId || timeline.at(-1).sessionId !== run.sessionId ||
      timeline.at(-1).at !== run.updatedAt || initial.at !== run.createdAt || timeline[0].at < initial.at)
    throw Error('Inconsistent blocked attempt')
  const ids = new Set()
  for (const [i,e] of timeline.entries()) {
    const index = Math.floor(i/3)
    const attempt = timeline[index*3]
    const event = i === timeline.length-1 ? 'blocked' : ['queued','running','succeeded'][i%3]
    if (e.step !== index+1 || e.event !== event || e.agent !== steps[index].agent || e.status !== path[index] ||
        e.session !== task || e.jobId !== attempt.jobId || e.attemptId !== e.jobId || e.sessionId !== attempt.sessionId ||
        !validTime(e.at) || (i && e.at < timeline[i-1].at)) throw Error('Inconsistent stage history')
    if (i%3 === 0) for (const id of [e.jobId,e.sessionId]) {
      if (!uuidPattern.test(id) || ids.has(id)) throw Error('Ambiguous stage identity')
      ids.add(id)
    }
  }
  return timeline
}

export async function verifiedBounds(state, attempt, job, receipt, interrupted, readJson) {
  const {task,sessionId,step,timeline} = attempt
  const model = stageModel(attempt), effort = stageEffort(attempt)
  const {exit,launch,events} = receipt
  const cwd = join(state,'..','worktrees',task)
  if (!exit || job.flow !== true || job.error || job.completion || job.nativeId !== sessionId ||
      job.target.model !== model || job.target.effort !== effort || job.prompt?.includes('CREW_APPROVAL_') ||
      !job.prompt?.includes(attempt.prompt) || launch.adapter !== 'etendo' || launch.model !== model || launch.effort !== effort ||
      launch.cwd !== cwd || launch.worktree !== cwd || launch.resume !== false || !launch.started ||
      !Number.isSafeInteger(launch.pid) || launch.pid <= 1 || !uuidPattern.test(exit.execution) ||
      exit.status !== (interrupted ? 'failed' : 'success') || (await processIdentity(launch.pid))?.started === launch.started)
    throw Error('Unverified stage dispatch or exit')
  const edges = events.filter(e => /^(START|END|FAIL)\b/.test(e.message))
  const [start,end] = edges
  const times = [timeline[step*3-3].at, job.dispatchStartedAt, launch.at, start?.at, end?.at, timeline[step*3-1].at]
  if (edges.length !== 2 || edges.some(e => e.label !== exit.label) ||
      times.some((at,i) => !validTime(at) || (i && at < times[i-1])) ||
      !(interrupted ? /^FAIL exit=1 / : /^END exit=0 /).test(end.message) ||
      end.message.split(' exit=').length !== 2 || exit.endedAt !== end.at)
    throw Error('Missing or ambiguous execution interval')
  if (exit.label !== launch.label) {
    const binding = await readJson(join('optimization','launches',exit.label.slice(-32)+'.json'))
    if (binding.conversationId !== sessionId || binding.session !== task ||
        binding.action !== launch.label || binding.provider !== 'claude') throw Error('Invalid execution binding')
  }
  return {startedAt:start.at,endedAt:end.at,execution:exit.execution}
}

export function terminalEvidence(attempt,text,commit,parseEvidence) {
  const lines = text.replace(/\r?\n$/, '').split(/\r?\n/)
  const rejected = attempt.step === 4 && attempt.step === attempt.timeline.length/3
  if (attempt.step === 5) {
    if (lines.length !== 1 || lines[0] !== failure) throw Error('Not an isolated API DNS interruption')
    return
  }
  if (lines.pop() !== (rejected ? 'CREW_RESULT: REJECTED' : 'CREW_RESULT: OK') ||
      !lines.at(-1)?.startsWith('CREW_EVIDENCE: ') || (text.match(/CREW_(?:EVIDENCE|RESULT|APPROVAL)/gi) ?? []).length !== 2 ||
      (text.match(/\b[a-f0-9]{40}\b/gi) ?? []).some(sha => sha !== commit))
    throw Error('Missing or contradictory terminal result')
  const raw = lines.at(-1).slice('CREW_EVIDENCE: '.length)
  if (raw.length > 7985) throw Error('Oversized recovery evidence')
  const data = JSON.parse(raw)
  // Only this exact flat string schema is recoverable. Count keys before
  // normalizing so JSON.parse cannot silently replace a duplicate verdict.
  const keys = raw.match(/"(?:[^"\\]|\\.)*"\s*:/g) ?? []
  if (keys.length !== Object.keys(data).length || data.commit !== commit) throw Error('Ambiguous commit or evidence')
  if (rejected) {
    if (data.verdict !== 'rejected' || data.tests !== 'failed') throw Error('Explicit QA failure required')
    delete data.verdict
  }
  return parseEvidence(attempt,['CREW_EVIDENCE: '+JSON.stringify(data)],!rejected)
}
