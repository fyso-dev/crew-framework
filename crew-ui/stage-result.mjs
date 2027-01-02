// Why a flow is blocked, as a code, and the result a stage agent submits through crew_submit_result. A submission is a
// claim of the agent, like its final line: it never grants anything and never replaces a check of Crew.
import { constants } from 'node:fs'
import { open, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { callerAttempt, submitsResult } from './flow-policy.mjs'
import { uuidPattern, writeJson } from './operator.mjs'
import { dataProblem, toolSchema } from './result-schema.mjs'

/** Every code of a blocked event, and who it is blocked on. */
export const blockCodes = Object.freeze({
  'owner-authorization':'owner',
  'design-decision':'owner',
  'base-drift':'agent',
  ci:'ci',
  'external-access':'external',
  'quality-gate':'agent',
  framework:'framework',
  'no-result':'agent',
  'invalid-result':'agent',
  unspecified:'agent',
})
// Crew alone sets the last three: they describe an answer it could not read.
const crewOnly = ['no-result','invalid-result','unspecified']
export const agentBlockCodes = Object.keys(blockCodes).filter(code => !crewOnly.includes(code))

// The stop reasons of flows.mjs that are not a fault of Crew, Dagu or the project's storage.
const reasonCodes = new Map(Object.entries({
  'Missing or ambiguous result':'no-result',
  'CREW_RESULT: BLOCKED':'unspecified',
  'CREW_RESULT: REJECTED':'quality-gate',
  'Missing or invalid structured evidence':'invalid-result',
  'Could not verify remote stage evidence':'invalid-result',
  'Missing rejection evidence':'invalid-result',
  'Invalid CI wait request':'invalid-result',
  'Another CI wait needs a failed check':'invalid-result',
  'Another CI wait must be for the same pull request':'invalid-result',
  'CI was already waited on for this commit':'invalid-result',
  'CI wait limit reached':'ci',
  'Invalid human wait request':'invalid-result',
  'Invalid approval request':'invalid-result',
  'Fresh approval required':'owner-authorization',
  'Invalid approval grant':'owner-authorization',
  'Approval rejected':'owner-authorization',
  'Approval HEAD changed or target ambiguous':'owner-authorization',
  'The plan has no valid approval':'design-decision',
  'The approved plan changed':'design-decision',
  'CI wait stopped because the pull request head changed':'ci',
  'CI wait stopped because the pull request closed':'ci',
  'Return limit reached':'quality-gate',
  'Invalid return target':'quality-gate',
}))
export const blockCodeFor = reason => reasonCodes.get(reason) ?? 'framework'

export function evidenceFields(run) {
  const status = run.steps[run.step-1].status
  return [...new Set(['summary', ...(run.board?.type === 'PullRequest' ? ['head'] : []),
    ...(run.policy?.requiredEvidence?.[status] ?? [])])]
}

/** The rules of stage evidence, for the CREW_EVIDENCE line and for a submission. An error names the wrong field. */
export function checkEvidence(run, data, accepted) {
  const fields = evidenceFields(run)
  if (!data || Array.isArray(data) || typeof data !== 'object')
    throw Error('Missing required evidence: an object with ' + fields.join(', '))
  for (const key of Object.keys(data))
    if (!fields.includes(key)) throw Error('Missing required evidence: unknown field ' + key.slice(0,80))
  for (const key of fields)
    if (!Object.hasOwn(data,key) || typeof data[key] !== 'string' || !data[key].trim() ||
        /^<[^<>\n]+>$/.test(data[key].trim()) || data[key].length > 1000)
      throw Error('Missing required evidence: ' + key + ' needs 1 to 1000 characters and no placeholder')
  if (Object.hasOwn(data,'verdict') && data.verdict !== (accepted ? 'approved' : 'rejected'))
    throw Error('Inconsistent review verdict: verdict must be ' + (accepted ? 'approved' : 'rejected'))
  if (Object.hasOwn(data,'tests') && data.tests !== 'passed' && (accepted || data.tests !== 'failed'))
    throw Error('Inconsistent test outcome: tests must be ' + (accepted ? 'passed' : 'passed or failed'))
  if (run.board?.type === 'PullRequest' && !/^[a-f0-9]{40}$/.test(data.head))
    throw Error('Invalid head format: head must be a 40-character SHA')
  if (Object.hasOwn(data,'commit') && (!/^[a-f0-9]{40}$/.test(data.commit) ||
      (run.board?.type === 'PullRequest' && data.commit !== data.head)))
    throw Error('Inconsistent commit: commit must be a 40-character SHA, the same as head')
  return data
}

const results = ['OK','BLOCKED','REJECTED']
export const submitResultDefinition = {name:'crew_submit_result',
  description:'Submit the result of this flow stage. An error says what to correct: call it again. A later valid call replaces the earlier one. It grants nothing and Crew still runs every check. Not for a CI wait, which is written as lines only.',
  inputSchema:{type:'object', additionalProperties:false, required:['result'], properties:{
    result:{type:'string', enum:results},
    blockCode:{type:'string', enum:agentBlockCodes, description:'Required for BLOCKED, refused otherwise'},
    evidence:{type:'object', additionalProperties:{type:'string'},
      description:'The fields of CREW_EVIDENCE: required for OK and REJECTED when the stage prompt asks for them, refused otherwise'},
  }}}

/** The tool as one stage sees it: with a `resultSchema`, that schema is the one of `data`. */
export function resultDefinition(stage) {
  if (!stage.resultSchema) return submitResultDefinition
  const {inputSchema} = submitResultDefinition
  return {...submitResultDefinition, inputSchema:{...inputSchema, properties:{...inputSchema.properties,
    data:{...toolSchema(stage.resultSchema), description:'The structured result of this stage: required for OK, refused otherwise'}}}}
}

function checkSubmission(run, {result, blockCode, evidence, data}) {
  if (!results.includes(result)) throw Error(`result must be one of ${results.join(', ')}`)
  if (result === 'BLOCKED') {
    if (!agentBlockCodes.includes(blockCode))
      throw Error(`BLOCKED needs a blockCode, one of ${agentBlockCodes.join(', ')}`)
  } else if (blockCode !== undefined) throw Error(`blockCode is only for BLOCKED`)
  if (run.policy?.strict && result !== 'BLOCKED') checkEvidence(run,evidence,result === 'OK')
  else if (evidence !== undefined) throw Error(`This result takes no evidence`)
  const schema = run.steps?.[run.step-1].resultSchema
  if (!schema || result !== 'OK') {
    if (data !== undefined) throw Error(`This result takes no data`)
    return
  }
  if (data === undefined) throw Error(`OK needs data: the structured result of this stage, as the schema of data says`)
  const problem = dataProblem(schema,data)
  if (problem) throw Object.assign(Error(problem), {dataProblem:problem})
}

// One file per attempt, so a submission never speaks for another one.
const submissionPath = (state, jobId) => join(state,'operator-chat','stage-results',jobId + '.json')
// Why the last `data` of an attempt was refused, so that the run can say it.
const refusalPath = (state, jobId) => join(state,'operator-chat','stage-results',jobId + '.refused.json')

export async function submitResult({state, ticket, currentCaller, args}) {
  const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {}
  const unknown = Object.keys(input).find(key =>
    key !== 'data' && !Object.hasOwn(submitResultDefinition.inputSchema.properties,key))
  if (unknown !== undefined) throw Error(`Unknown argument: ${unknown.slice(0,80)}`)
  const run = await callerAttempt(state,ticket,currentCaller)
  const attempt = {jobId:run.jobId, sessionId:run.sessionId, step:run.step}
  try { checkSubmission(run,input) }
  catch (error) {
    if (error.dataProblem) await writeJson(refusalPath(state,run.jobId), {...attempt, problem:error.dataProblem})
    throw error
  }
  const {result, blockCode, evidence, data} = input
  await writeJson(submissionPath(state,run.jobId), {...attempt, result,
    ...(blockCode ? {blockCode} : {}), ...(evidence ? {evidence} : {}), ...(data ? {data} : {})})
  await rm(refusalPath(state,run.jobId), {force:true})
  return {submitted:result, next:'End your answer with the line CREW_RESULT: ' + result}
}

// A file this exact attempt wrote, without its identity, or null.
async function attemptFile(path, run) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > 65536) return null
    const {jobId, sessionId, step, ...content} = JSON.parse(await file.readFile('utf8'))
    return jobId === run.jobId && sessionId === run.sessionId && step === run.step ? content : null
  } finally { await file.close() }
}

/** What this exact attempt submitted, checked again, or null. A damaged or foreign file is no result. */
export async function readSubmission(state, run) {
  if (!submitsResult(run) || !uuidPattern.test(run.jobId ?? '')) return null
  try {
    const submitted = await attemptFile(submissionPath(state,run.jobId), run)
    if (submitted) checkSubmission(run,submitted)
    return submitted
  } catch { return null }
}

/** The path and rule the last `data` of this attempt was refused for, or ''. */
export async function readRefusal(state, run) {
  if (!uuidPattern.test(run.jobId ?? '')) return ''
  try {
    const problem = (await attemptFile(refusalPath(state,run.jobId), run))?.problem
    return typeof problem === 'string' ? problem.slice(0,300) : ''
  } catch { return '' }
}

const verdictLine = /^[\s>*_`#-]*CREW_RESULT\s*:\s*(OK|BLOCKED|REJECTED|WAIT_CI|WAIT_HUMAN)\b/i

/** Whether the answer says something else than what the agent submitted. */
export function contradicts({result}, lines) {
  return lines.some(line => {
    const verdict = verdictLine.exec(line)?.[1].toUpperCase()
    if ((verdict && verdict !== result) || /^\s*CREW_WAIT_CI\b/i.test(line)) return true
    // Permission is only asked by a stage that stops.
    if (/^\s*CREW_APPROVAL_REQUEST\b/.test(line)) return result !== 'BLOCKED'
    if (!/^\s*CREW_EVIDENCE\s*:/.test(line)) return false
    let data
    try { data = JSON.parse(line.slice(line.indexOf(':')+1)) }
    catch { return false }
    const said = value => typeof value === 'string' ? value.trim().toLowerCase() : ''
    return (said(data?.verdict) === 'rejected' && result === 'OK') || (said(data?.verdict) === 'approved' && result !== 'OK') ||
      (said(data?.tests) === 'failed' && result === 'OK')
  })
}
