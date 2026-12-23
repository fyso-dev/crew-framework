// The local UI decides. Workers may request an action but cannot mint a grant.
import {randomUUID} from 'node:crypto'
import {lstat, readFile} from 'node:fs/promises'
import {dirname, join} from 'node:path'
import {verifyApprovalHead} from './approval-head.mjs'
import {policyFor} from './flow-policy.mjs'
import {writeJson} from './operator.mjs'
import {redact} from './redact.mjs'

export const staleHead = 'Approval HEAD changed or target ambiguous'
const fields = ['action','target','commit','summary','risk']
const conflict = message => { throw Object.assign(Error(message),{status:409}) }
const clean = (value,max) => typeof value === 'string' && value.trim() && value.length <= max &&
  !/[\u0000-\u001f\u007f]/.test(value) && value === value.trim()

export function parseApproval(run,lines) {
  const records = lines.filter(line => /^\s*CREW_APPROVAL_REQUEST\b/.test(line))
  if (!records.length) return null
  const line = records[0]
  if (records.length !== 1 || line !== lines.filter(x=>x.trim()).at(-1) ||
      !line.startsWith('CREW_APPROVAL_REQUEST: ') || line.length > 3000 ||
      lines.some(x => /^\s*CREW_EVIDENCE:/.test(x))) conflict('Invalid approval request')
  const data = JSON.parse(line.slice('CREW_APPROVAL_REQUEST: '.length))
  if (!data || Object.keys(data).length !== fields.length ||
      !fields.every(k => Object.hasOwn(data,k) && clean(data[k],k==='target' ? 240 : 500)) ||
      !run.policy?.approvalActions?.includes(data.action) || !/^[a-f0-9]{40}$/i.test(data.commit) ||
      redact(data.target) !== data.target) conflict('Invalid approval request')
  return {...data,commit:data.commit.toLowerCase(),summary:redact(data.summary),risk:redact(data.risk),requestId:randomUUID(),
    attemptId:run.jobId,at:new Date().toISOString()}
}

export async function verifyRequest(state,run,request) {
  if (!run.policy?.approvalActions?.includes(request.action) ||
      !(await policyFor(state)).approvalActions?.includes(request.action)) conflict('Action not allowed')
  await verifyApprovalHead({workspace:dirname(state),task:run.task,adapter:run.adapter,
    target:request.target,commit:request.commit})
}

const path = (state,task) => join(state,'approvals',task+'.json')
async function ledger(state,task) {
  const file = path(state,task)
  try {
    if (!(await lstat(dirname(file))).isDirectory()) conflict('Invalid approval directory')
    const info = await lstat(file)
    if (!info.isFile() || info.size > 4194304) conflict('Invalid approval history')
    const history = JSON.parse(await readFile(file,'utf8'))
    if (!Array.isArray(history)) conflict('Invalid approval history')
    return history
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

// Caller holds the task claim. Persist the decision before publishing a job.
// A failed publication may resume only that same decision, never replace it.
export async function auditDecision(state,run,decision,comment,person) {
  const {requestId,attemptId,action,target,commit} = run.approval
  const entry = {requestId,attemptId,action,target,commit,decision,comment:redact(comment),by:'local-ui',
    ...(person ? {person} : {})}
  const history = await ledger(state,run.task)
  const matches = history.filter(e => e.requestId === requestId || e.attemptId === attemptId)
  if (matches.length) {
    if (matches.length !== 1 || !Object.keys(entry).every(k => entry[k] === matches[0][k]))
      conflict('Approval already decided')
    return matches[0]
  }
  entry.at = new Date().toISOString()
  await writeJson(path(state,run.task),[...history,entry])
  return entry
}

export function approvalPrompt(grant) {
  const {requestId,task,action,target,commit} = grant
  return 'CREW_APPROVAL_GRANT: '+JSON.stringify({requestId,task,action,target,commit})+
    '\nRequire a matching crew_status().grant before acting. Only this attempt may perform the exact approved action under project rules. Recheck HEAD immediately before acting. If changed, stop and request approval again. Never infer additional permissions.'
}

export async function verifyApprovalGrant(state,run,job) {
  const grant = run.grant
  const marker = /^\s*CREW_APPROVAL_GRANT\b/gm
  const count = job.prompt?.match(marker)?.length ?? 0
  if (!grant && !count) return
  if (!grant || !['queued','running'].includes(run.status) || count !== 1 || !job.prompt.startsWith(approvalPrompt(grant)+'\n') ||
      grant.task !== run.task || grant.jobId !== job.id || run.jobId !== job.id ||
      grant.sessionId !== job.nativeId || run.sessionId !== job.nativeId ||
      grant.step !== run.step || grant.attemptId === job.id) conflict('Invalid approval grant')
  const entries = (await ledger(state,run.task)).filter(e => e.requestId === grant.requestId)
  if (entries.length !== 1 || entries[0].decision !== 'authorize' || entries[0].by !== 'local-ui' ||
      !['attemptId','action','target','commit'].every(k=>entries[0][k] === grant[k]))
    conflict('Unverified approval grant')
  await verifyRequest(state,run,grant)
}
