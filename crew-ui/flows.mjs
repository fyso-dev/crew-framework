// Project-local templates and private, immutable-at-launch step sequences.
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readFile, readdir, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { bindBoard, boardView, stageBoard, syncBoard, verifyBoardExit } from './flow-board.mjs'
import { policyFor, withTaskClaim } from './flow-policy.mjs'
import { redact } from './redact.mjs'
import { developmentRoles, uuidPattern, identityPattern, maxText, modelPattern, readLaunchRecord, writeJson } from './operator.mjs'
import { readWorkflow, setTaskStatus, taskView } from './task-status.mjs'
import { classifyLock } from './task-locks.mjs'
import { processIdentity } from './processes.mjs'

const templates = state => join(state, 'flows.json')
const folder = state => join(state, 'flows')
const file = (state, task) => join(folder(state), task + '.json')
const name = s => typeof s === 'string' && identityPattern.test(s) && !Object.hasOwn(Object.prototype, s)
const legacySession = (task, status) => task + '-' + (status === 'docs' ? 'doc' : status)
const missing = error => { if (error.code !== 'ENOENT') throw error; return null }
const read = async path => {
  const info = await lstat(path).catch(missing)
  if (!info) return null
  if (!info.isFile() || info.size > (path.endsWith('/flows.json') ? 262144 : 2097152)) throw Error('Invalid flow file')
  const data = JSON.parse(await readFile(path, 'utf8'))
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Invalid flow data')
  return data
}
const publicStep = ({status, agent, retryable = true, onRejected, maxReturns = 1}) =>
  ({status, agent, retryable, ...(onRejected ? {onRejected} : {}), maxReturns})

const defaults = ['mejora-continua', 'token-saver']
function selection(after = defaults) {
  if (!Array.isArray(after) || after.some(agent => !defaults.includes(agent)) || new Set(after).size !== after.length)
    throw Error('Invalid flow completion roles')
  return defaults.filter(agent => after.includes(agent))
}

export function templateVersion(steps, after) {
  const roles = selection(after)
  const canonical = steps.map(s => ({...publicStep(s), instruction:s.instruction ?? ''}))
  return createHash('sha256').update(JSON.stringify(roles.length === defaults.length ? canonical : {steps:canonical,after:roles})).digest('hex')
}

function record(run, event, reason, source) {
  const at = new Date().toISOString()
  if (!Object.hasOwn(run,'createdAt')) run.createdAt = at
  run.updatedAt = at
  run.version ??= templateVersion(run.steps, run.after)
  const {step, session} = run
  run.timeline ??= []
  run.timeline.push({at, step, session, agent:run.steps[step-1].agent, event, attemptId:run.jobId,
    jobId:run.jobId, sessionId:run.sessionId, status:run.steps[step-1].status,
    ...(reason ? {reason} : {}), ...(source ? {source} : {})})
}

// dispatchStartedAt is written before verifyFlowJob. Only this exact refusal
// proves no launch occurred. Recheck the receipt on every view and retry.
async function refusedBeforeLaunch(state, run) {
  const {task, session, sessionId, jobId, step} = run
  if (run.status !== 'blocked' || run.reason !== 'Stage was not dispatched successfully' ||
      !name(task) || session !== task || !uuidPattern.test(sessionId) || !uuidPattern.test(jobId)) return false
  const stage = run.steps[step-1]
  const events = run.timeline?.filter(e => e.jobId === jobId) ?? []
  if (events.length !== 2 || events[0].event !== 'queued' || events[1].event !== 'blocked' ||
      events.some(e => e.sessionId !== sessionId || e.session !== session || e.step !== step ||
        e.agent !== stage.agent || e.status !== stage.status || e.attemptId !== jobId)) return false
  try {
    const job = JSON.parse(await localText(state,join('scheduler','done',jobId + '.json'),65536))
    if (job?.id !== jobId || job.flow !== true || job.nativeId !== sessionId || job.origin?.session !== task ||
        job.target?.kind !== 'new-session' || job.target.session !== session || job.target.agent !== stage.agent ||
        job.target.model !== run.model || job.status !== 'failed' ||
        !(job.error === 'Task status changed before launch' || (job.error === 'Board synchronization refused before launch' &&
          ['blocked','unknown'].includes(run.board?.status))) ||
        Object.hasOwn(job,'result')) return false
    const stem = session + '-' + sessionId
    const paths = [join('operator-chat','launches',stem + '.json'), join('operator-chat',stem + '.log'),
      join('scheduler','pending',jobId + '.json')]
    for (const path of paths) if (await lstat(join(state,path)).catch(missing)) return false
    return !(await readdir(join(state,'scheduler','claimed'))).some(f => f.startsWith(jobId + '.'))
  } catch { return false }
}

function exhausted(run) {
  return Boolean(run.policy?.strict && run.status === 'blocked' && run.reason === 'Return limit reached')
}

function retryProblem(run, current, refused = false, authorizing = false) {
  if (run.status !== 'blocked') return 'Flow is not blocked'
  if ((!run.retryAllowed && !refused) || !run.jobId) return 'No verified retryable result'
  if (run.timeline?.length >= 3500) return 'Flow history limit reached'
  if (run.steps[run.step-1].retryable === false) return 'Manual retry disabled'
  if (run.version !== templateVersion(run.steps, run.after)) return 'Pinned template changed'
  if (current !== run.steps[run.step-1].status) return 'Task status changed'
  if (!authorizing && exhausted(run) && run.retryAuthorization?.attemptId !== run.jobId)
    return 'Supervisor authorization required for the exhausted return limit'
  return ''
}

function view(run, current = run.steps[run.step-1].status, refused = false) {
  const {task, flow, status, step, steps, session, reason, createdAt, updatedAt, timeline = []} = run
  const retryReason = retryProblem(run, current, refused)
  return {task, flow, board:boardView(run.board), status, step, steps:steps.map(publicStep), session, reason, createdAt, updatedAt,
    returnLimitReached:exhausted(run), retryAuthorization:run.retryAuthorization,
    canAuthorizeRetry:exhausted(run) && run.retryAuthorization?.attemptId !== run.jobId &&
      !retryProblem(run,current,false,true),
    after:selection(run.after), completionJobs:(run.completionJobs ?? []).map(({agent,session,status,reason,at}) => ({agent,session,status,reason,at})),
    sessionId:run.sessionId, version:run.version ?? templateVersion(steps, run.after), timeline, canRetry:!retryReason, retryReason, attemptId:run.jobId ?? null}
}

function shape(flow, steps) {
  if (!name(flow) || !Array.isArray(steps) || !steps.length || steps.length > 12 ||
      steps.some((s,i) => !s || typeof s !== 'object' || !name(s.agent) || !name(s.status) ||
        ['unset','done','merge','merged','blocked'].includes(s.status) ||
        Object.keys(s).some(k => !['agent','status','instruction','retryable','onRejected','maxReturns'].includes(k)) ||
        (s.retryable !== undefined && typeof s.retryable !== 'boolean') ||
        (s.maxReturns !== undefined && (!Number.isInteger(s.maxReturns) || s.maxReturns < 1 || s.maxReturns > 3)) ||
        (s.onRejected !== undefined && !steps.slice(0,i).some(previous => previous.status === s.onRejected)) ||
        (s.instruction !== undefined && (typeof s.instruction !== 'string' || !s.instruction.trim() || s.instruction.length > 500))) ||
      new Set(steps.map(s => legacySession('', s.status))).size !== steps.length) throw Error('Invalid flow definition')
}

async function definitionsFor(state) {
  const definitions = await read(templates(state)) ?? {}
  for (const [flow, spec] of Object.entries(definitions)) {
    if (Array.isArray(spec)) shape(flow, spec)
    else {
      if (!spec || Object.keys(spec).some(k => !['steps','after'].includes(k))) throw Error('Invalid flow options')
      shape(flow, spec.steps)
      selection(spec.after)
    }
  }
  return definitions
}

export async function flowTemplates(state) {
  return Object.fromEntries(Object.entries(await definitionsFor(state)).map(([key,spec]) => [key,spec.steps ?? spec]))
}
export async function flowAfter(state) {
  return Object.fromEntries(Object.entries(await definitionsFor(state)).map(([key,spec]) => [key,selection(spec.after)]))
}
export async function listFlows(state) { return Object.keys(await flowTemplates(state)) }

async function validate(workspace, state, flow, steps) {
  shape(flow, steps)
  const roles = await developmentRoles(workspace)
  const policy = await readWorkflow(state)
  if (policy.taskWorkflowError) throw Error(policy.taskWorkflowError)
  for (const [i, {agent, status}] of steps.entries()) {
    if (!roles.includes(agent) || !Object.hasOwn(policy.taskStatusLabels, status) ||
        (policy.taskRoles[status] && policy.taskRoles[status] !== agent)) throw Error('Unknown or mismatched flow role or status')
    if (steps[i].onRejected && !policy.taskTransitions[status].includes(steps[i].onRejected)) throw Error('Rejection transition not allowed')
    if (i && !policy.taskTransitions[steps[i-1].status].includes(status)) throw Error('Transition not allowed')
  }
}

async function storeTemplate(state, definitions, flow, steps, roles) {
  definitions[flow] = roles.length === defaults.length ? steps : {steps, after:roles}
  if (Buffer.byteLength(JSON.stringify(definitions)) > 262144) throw Error('Flow definitions too large')
  await writeJson(templates(state), definitions)
  return {flow, after:roles, version:templateVersion(steps, roles)}
}

// Supervisors can only select post-completion roles on an existing template.
export async function setFlowAfter({state, flow, after}) {
  if (!name(flow) || !Array.isArray(after)) throw Error('Explicit template and role list required')
  return withTaskClaim(state, ':templates', async () => {
    const definitions = await definitionsFor(state)
    if (!Object.hasOwn(definitions, flow)) throw Error('Unknown template')
    const spec = definitions[flow]
    return storeTemplate(state, definitions, flow, spec.steps ?? spec, selection(after))
  })
}

export async function saveFlow({workspace, state, flow, steps, mode, after}) {
  await validate(workspace, state, flow, steps)
  return withTaskClaim(state, ':templates', async () => {
    const definitions = await definitionsFor(state)
    if (mode !== (Object.hasOwn(definitions, flow) ? 'update' : 'create')) throw Error('Expected explicit create or update mode matching the template')
    const roles = selection(after === undefined ? definitions[flow]?.after : after)
    return {steps, ...await storeTemplate(state, definitions, flow, steps, roles)}
  })
}

const tasks = async state => ((await readdir(folder(state)).catch(missing)) ?? [])
  .filter(f => f.endsWith('.json') && name(f.slice(0,-5))).map(f => f.slice(0,-5))

const runs = async state => Promise.all((await tasks(state)).map(task => read(file(state, task))))

// Older runs have no timeline. Only trust timestamps from their exact job.
async function legacyMetadata(state, run) {
  if (run.createdAt !== undefined || !name(run.jobId)) return
  run.createdAt = null
  for (const dir of ['pending','done']) {
    const job = await read(join(state,'scheduler',dir,run.jobId + '.json')).catch(() => null)
    if (job?.id === run.jobId && job.flow && job.target?.session === run.session &&
        job.origin?.session === run.task && Number.isFinite(Date.parse(job.createdAt))) {
      run.createdAt = job.createdAt
      run.updatedAt ??= job.finishedAt ?? job.createdAt
      break
    }
  }
}

export async function flowViews(state) {
  const all = await runs(state)
  await Promise.all(all.map(run => legacyMetadata(state,run)))
  const blocked = all.filter(run => run.status === 'blocked').map(run => run.task)
  const current = blocked.length ? (await taskView(state, blocked)).taskStatuses : {}
  return Promise.all(all.map(async run => view(run, current[run.task], await refusedBeforeLaunch(state,run))))
}

// Only map actual legacy identities. A planned stage is not a Crew session.
function sessionNames(run) {
  const names = new Set([run.task])
  const aliases = new Set(run.steps.map(s => legacySession(run.task, s.status)))
  for (const session of [run.session, ...(run.timeline ?? []).map(e => e.session)]) {
    if (aliases.has(session) && name(session)) names.add(session)
  }
  return names
}

export async function flowTaskKeys(state) {
  const keys = new Map()
  for (const run of await runs(state)) {
    for (const session of sessionNames(run)) {
      if (keys.has(session)) throw Error('Ambiguous flow session')
      keys.set(session, run.task)
    }
  }
  return keys
}

async function requireIdle(state, run) {
  const sessions = sessionNames(run)
  // Numbered projects may predate flow records entirely.
  if (/-\d+$/.test(run.task)) for (const suffix of ['dev','review','qa','doc']) sessions.add(run.task + '-' + suffix)
  for (const session of sessions) {
    const lock = await classifyLock(state,'session-' + session)
    if (lock && lock.state !== 'stale') throw Object.assign(Error('Task session busy: ' + session), {code:'busy'})
  }
}

async function stop(state, run, reason, retryAllowed = false) {
  run.retryAllowed = retryAllowed
  record(run, 'blocked', reason)
  run.status = 'blocked'
  run.reason = reason
  await writeJson(file(state, run.task), run)
  return view(run)
}

function evidenceFields(run) {
  const status = run.steps[run.step-1].status
  return [...new Set(['summary', ...(run.board?.type === 'PullRequest' ? ['head'] : []),
    ...(run.policy?.requiredEvidence?.[status] ?? [])])]
}

function parseEvidence(run, lines, accepted) {
  const records = lines.filter(line => line.trimStart().startsWith('CREW_EVIDENCE:'))
  if (records.length !== 1 || records[0] !== lines.at(-1) || !records[0].startsWith('CREW_EVIDENCE: ') ||
      records[0].length > 8000) throw Error('Missing or ambiguous evidence')
  const data = JSON.parse(records[0].slice('CREW_EVIDENCE: '.length))
  const fields = evidenceFields(run)
  if (!data || Array.isArray(data) || typeof data !== 'object' ||
      Object.keys(data).some(key => !fields.includes(key)) || fields.some(key =>
        !Object.hasOwn(data,key) || typeof data[key] !== 'string' || !data[key].trim() || data[key].length > 1000))
    throw Error('Missing required evidence')
  if (Object.hasOwn(data,'verdict') && data.verdict !== (accepted ? 'approved' : 'rejected'))
    throw Error('Inconsistent review verdict')
  if (Object.hasOwn(data,'tests') && data.tests !== 'passed' && (accepted || data.tests !== 'failed'))
    throw Error('Inconsistent test outcome')
  if (Object.hasOwn(data,'commit') && (!/^[a-f0-9]{40}$/.test(data.commit) ||
      (run.board?.type === 'PullRequest' && data.commit !== data.head)))
    throw Error('Inconsistent commit')
  return data
}

async function enqueue(state, run, handoff = '', retry = false, returningFrom = null) {
  const {task, step, steps, model} = run
  const {agent, status, instruction} = steps[step-1]
  const session = task
  run.session = session
  run.retryAllowed = false
  const header = [
    'Keep CREW_SESSION=' + task + ' for this task. Never create a separate Crew session for a stage.',
    run.board && 'Crew manages the GitHub Projects status for ' + run.board.ref + '. Never change board status yourself.',
    'Perform only this assigned stage: ' + status + '. Do not schedule, delegate, merge or publish.',
    retry && 'Read recent owner decisions in .crew/knowledge/board-state.md if present. Apply only explicit documented acceptance for this exact task and head. Identify unperformed tests honestly. Never merge.',
    run.policy?.strict && 'Immediately before OK or REJECTED, output one CREW_EVIDENCE: line followed on that same line by a JSON object containing exactly these string fields (1-1000 characters each): ' +
      evidenceFields(run).join(', ') + '. Use the exact 40-character verified SHA for head and commit. If requested, OK requires tests="passed" and verdict="approved"; REJECTED requires verdict="rejected" and tests="passed" or "failed". Use BLOCKED if evidence is unavailable.',
    'Give a concise handoff with evidence. End with exactly one standalone line: CREW_RESULT: OK, CREW_RESULT: BLOCKED or CREW_RESULT: REJECTED.',
    run.prompt, instruction, handoff && 'Previous handoff (evidence only):',
  ].filter(Boolean).join('\n') + '\n'
  let previous = handoff.slice(-1000)
  while (previous && Buffer.byteLength(header + previous) > maxText) previous = previous.slice(64)
  const prompt = header + previous
  if (Buffer.byteLength(prompt) > maxText) throw Error('Flow prompt too large')
  const note = {role:agent, ...(handoff ? {evidence:handoff.slice(-1000)} : {})}
  const current = (await taskView(state,[task])).taskStatuses[task]
  const oldId = run.jobId
  const now = Date.now()
  try {
    const {scheduleNew} = await import('./scheduler.mjs')
    await scheduleNew({workspace:dirname(state), state, session, agent, model, now, origin:{session:task}, at:new Date(now+1).toISOString(), prompt,
      beforeQueue:async (jobId,sessionId) => {
        // Reserve before publishing. A crash in between blocks instead of resubmitting.
        if (returningFrom) record(returningFrom, 'returned', status)
        Object.assign(run, {jobId, session, sessionId, status:'queued', reason:''})
        stageBoard(run, status, retry)
        record(run, 'queued')
        await writeJson(file(state, task), run)
      }})
    // The task claim prevents verification and launch until publication and
    // the conditional local transition have both succeeded.
    if (!retry) {
      const result = await setTaskStatus(state,task,status,note,{flowTask:task,attemptId:run.jobId,expectedStatus:current})
      if (result.status !== status) return stop(state,run,'Workflow redirected the stage')
    }
  } catch (error) {
    if (oldId === run.jobId) throw error
    // A queued job with a rejected transition is invalidated before releasing
    // ownership. Cancellation is best effort: a concurrent claimer rechecks it.
    const blocked = await stop(state,run,'Could not publish the stage and its status')
    const {cancelJob} = await import('./scheduler.mjs')
    await cancelJob(state,run.jobId).catch(() => {})
    return blocked
  }
  return view(run)
}

export async function startFlow({workspace, state, flow, task, prompt, model = 'sonnet', board:binding}) {
  const spec = (await definitionsFor(state))[flow]
  const steps = spec?.steps ?? spec
  const after = selection(spec?.after)
  await validate(workspace, state, flow, steps)
  if (!name(task) || /^.+-\d+-(dev|review|qa|doc)$/i.test(task) || defaults.includes(task) ||
      typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > 1800 ||
      typeof model !== 'string' || !modelPattern.test(model)) throw Error('Invalid flow launch')
  const policy = await policyFor(state)
  if (policy.requireBoard && binding === undefined) throw Error('This project requires a verified board item')
  if (policy.allowedPaths && !policy.allowedPaths.some(path =>
      path.length === steps.length && path.every((status,i) => status === steps[i].status)))
    throw Error('Stage sequence not permitted by this project')
  if (policy.strict && steps.some(s => ['supervisor','operator','crew-steward'].includes(s.agent)))
    throw Error('Management roles cannot execute strict stages')
  const board = await bindBoard(state,binding,steps)
  return withTaskClaim(state, ':reserve', () => withTaskClaim(state, task, async () => {
    const reserved = await flowTaskKeys(state)
    if (reserved.has(task)) throw Error('Task or session already reserved by a flow')
    if (board && (await runs(state)).some(r => r.board?.itemId === board.itemId && r.status !== 'completed'))
      throw Error('Board item already linked to another flow')
    const run = {task, flow, board, policy, steps, after, model, prompt, step:1, session:task}
    await requireIdle(state,run)
    return enqueue(state, run)
  }))
}

// The MCP boundary authenticates the supervisor. This grant covers one
// blocked attempt, never a new return edge, a stage result or a GitHub gate.
export async function authorizeFlowRetry({state,task,attemptId,source,supervisor,reason}) {
  if (source !== 'supervisor' || !name(supervisor) || !name(task) || !uuidPattern.test(attemptId) ||
      typeof reason !== 'string' || reason.trim().length < 10 || reason.length > 500)
    throw Error('A supervisor and a reason are required')
  return withTaskClaim(state,task,async () => {
    const run = await read(file(state,task))
    if (!run || run.task !== task || run.jobId !== attemptId || !exhausted(run) ||
        run.retryAuthorization?.attemptId === attemptId) throw Error('No eligible exhausted attempt')
    const current = (await taskView(state,[task])).taskStatuses[task]
    const problem = retryProblem(run,current,false,true)
    if (problem) throw Error(problem)
    await requireIdle(state,run)
    record(run,'retry-authorized',redact(reason.trim()),source)
    run.timeline.at(-1).supervisor = supervisor
    run.retryAuthorization = {attemptId,reason:redact(reason.trim()),supervisor,at:run.updatedAt}
    await writeJson(file(state,task),run)
    return view(run,current)
  })
}

export async function retryFlow({state, task, attemptId, source}) {
  if (!name(task) || !name(attemptId)) throw Error('Explicit task and attempt required')
  return withTaskClaim(state, task, async () => {
    const run = await read(file(state,task))
    if (!run || run.task !== task || run.jobId !== attemptId) throw Error('Stale flow attempt')
    const current = (await taskView(state,[task])).taskStatuses[task]
    const problem = retryProblem(run, current, await refusedBeforeLaunch(state,run))
    if (problem) throw Error(problem)
    await validate(dirname(state), state, run.flow, run.steps)
    await requireIdle(state,run)
    record(run, 'retry', run.reason, ['ui','operator','mcp'].includes(source) ? source : 'manual')
    return enqueue(state, run, run.handoff, true)
  })
}

// Recheck on each busy retry, before a queued stage can start.
export async function verifyFlowJob(state, job) {
  const task = job.origin?.session
  if (!name(task)) throw Error('Invalid flow owner')
  return withTaskClaim(state,task,() => verifyClaimedJob(state,job))
}

async function verifyClaimedJob(state, job) {
  const task = job.origin?.session
  const run = name(task) && await read(file(state, task))
  if (!run || (run.version && run.version !== templateVersion(run.steps, run.after)) || run.status !== 'queued' || run.jobId !== job.id || run.task !== task ||
      run.session !== job.target.session || run.model !== job.target.model ||
      !sessionNames(run).has(run.session) || job.target.kind !== 'new-session' ||
      (job.nativeId !== undefined && (!uuidPattern.test(job.nativeId) || job.nativeId !== run.sessionId)) ||
      run.steps[run.step-1].agent !== job.target.agent) throw Error('Flow reservation changed')
  await validate(dirname(state), state, run.flow, run.steps)
  if ((await taskView(state, [task])).taskStatuses[task] !== run.steps[run.step-1].status)
    throw Error('Task status changed before launch')
  await requireIdle(state,run)
  if (run.board) {
    // The scheduler holds the sole claim. Never hold a short-lived filesystem
    // mutex across a network request. Recheck the local status before writing.
    await syncBoard(state,run, async () => {
      const current = await read(file(state,task))
      if (current?.jobId !== job.id || current.status !== 'queued') throw Error('Flow reservation changed')
      if (run.board.status === 'syncing' &&
          (await taskView(state,[task])).taskStatuses[task] !== run.steps[run.step-1].status)
        throw Error('Task status changed before launch')
      await writeJson(file(state,task),run)
    })
    if ((await taskView(state,[task])).taskStatuses[task] !== run.steps[run.step-1].status)
      throw Error('Task status changed before launch')
  }
}

async function check(state, run) {
  const {session, task, jobId, step, steps} = run
  if (run.version && run.version !== templateVersion(steps, run.after)) return stop(state,run,'Pinned template changed')
  const scheduler = join(state, 'scheduler')
  if (await lstat(join(scheduler, 'pending', jobId + '.json')).catch(missing)) return
  if ((await readdir(join(scheduler,'claimed')).catch(missing))?.some(f => f.startsWith(jobId + '.'))) return
  const job = await read(join(scheduler, 'done', jobId + '.json'))
  // The claim can move back to pending between the two directory reads.
  if (!job && await lstat(join(scheduler, 'pending', jobId + '.json')).catch(missing)) return
  if (!job || job.status === 'unknown') return stop(state, run, 'Dispatch uncertain. Verify manually.')
  if (job.id !== jobId || job.target?.session !== session || job.status !== 'dispatched' || !job.flow || job.result?.session !== session)
    return stop(state, run, 'Stage was not dispatched successfully')
  const id = job.result.sessionId
  if (!uuidPattern.test(id) || (run.sessionId && run.sessionId !== id) || (job.nativeId && job.nativeId !== id) ||
      job.origin?.session !== task || job.target.agent !== steps[step-1].agent || job.target.kind !== 'new-session')
    return stop(state, run, 'Mismatched stage execution')
  const launch = await readLaunchRecord(state, session, id)
  const {status, agent} = steps[step-1]
  if (!launch || launch.ticket !== session || launch.sessionId !== id || launch.resume || launch.agent !== agent ||
      launch.pid !== job.result.pid || launch.label !== 'claude-' + id.slice(0,8))
    return stop(state, run, 'Unconfirmed launch identity')
  run.sessionId = id
  if (run.status !== 'running') {
    run.status = 'running'
    record(run, 'running')
    await writeJson(file(state,task), run)
  }
  const events = (await readFile(join(state,'live.log'),'utf8')).split('\n').map(line => line.split('  '))
    .filter(([,key,owner,label]) => key === session && owner === 'requested_by=' + agent && label === launch.label)
    .map(parts => parts[4])
  if (events.length < 2 && !events.some(line => line?.startsWith('FAIL '))) {
    const live = await processIdentity(launch.pid)
    if (live && (!launch.started || live.started === launch.started)) {
      return
    }
  }
  const execution = events[0]?.match(/^START .* execution=([a-f0-9-]+)$/)?.[1]
  if (events.length !== 2 || !execution || !events[1].startsWith('END exit=0 ') || !events[1].endsWith(' execution=' + execution))
    return stop(state, run, 'No verified successful stage exit')
  const output = (await readFile(join(state,'operator-chat',session + '-' + id + '.log'),'utf8')).replace(/[\r\n]+$/, '').split(/\r?\n/)
  const last = output.pop()
  if (!['CREW_RESULT: OK','CREW_RESULT: BLOCKED','CREW_RESULT: REJECTED'].includes(last) ||
      output.some(line => line.trimStart().startsWith('CREW_RESULT:')))
    return stop(state, run, 'Missing or ambiguous result')
  if ((await taskView(state,[task])).taskStatuses[task] !== status) return stop(state, run, 'Task status changed')
  run.handoff = output.join('\n').trim().slice(-1000)
  if (last === 'CREW_RESULT: BLOCKED') return stop(state, run, last, true)
  if (run.policy?.strict) {
    let evidence
    try { evidence = parseEvidence(run,output,last === 'CREW_RESULT: OK') }
    catch { return stop(state,run,'Missing or invalid structured evidence') }
    try { await verifyBoardExit(state,run,evidence,last === 'CREW_RESULT: OK') }
    catch (error) {
      if (run.board) Object.assign(run.board,{status:'blocked',reason:error.message})
      return stop(state,run,'Could not verify remote stage evidence')
    }
    run.evidence = evidence
    run.handoff = evidence.summary
  }
  const stage = steps[step-1]
  let next = step + 1
  if (last === 'CREW_RESULT: REJECTED') {
    record(run, 'rejected', last)
    if (!stage.onRejected) return stop(state, run, last, true)
    const returns = run.timeline.filter(e => e.event === 'returned' && e.step === step).length
    if (returns >= (stage.maxReturns ?? 1)) return stop(state, run, 'Return limit reached', true)
    if (!run.handoff) return stop(state, run, 'Missing rejection evidence', true)
    next = steps.findIndex(s => s.status === stage.onRejected) + 1
    if (!next || next >= step) return stop(state, run, 'Invalid return target')
  } else {
    record(run, 'succeeded')
    if (step === steps.length) {
      record(run, 'completed')
      // Terminal outcome and follow-up intents are a single atomic write.
      // Already completed historical records have no intents and stay untouched.
      run.after = selection(run.after)
      run.completionJobs = run.after.map(agent => ({agent,session:agent}))
      for (const item of run.completionJobs) noteCompletion(run,item,'pending')
      return writeJson(file(state,task), {...run, status:'completed'})
    }
  }
  await validate(dirname(state), state, run.flow, steps)
  await enqueue(state, {...run, step:next}, run.handoff, false, next < step ? run : null)
}

function noteCompletion(run, item, status, reason) {
  if (item.status === status && item.reason === reason) return
  const {session, agent} = item
  const at = new Date().toISOString()
  Object.assign(item, {status, reason, at})
  run.updatedAt = at
  run.timeline.push({at, step:run.step, agent, session, event:'completion-' + status, ...(reason ? {reason} : {})})
}

const waiting = item => ['pending','queued'].includes(item.status)
async function reconcile(state, run, item) {
  const {scheduleNew, publishCompletion} = await import('./scheduler.mjs')
  const {agent, session} = item
  if (!item.jobId) {
    if (!(await developmentRoles(dirname(state))).includes(agent))
      return noteCompletion(run,item,'skipped','Role not configured')
    const now = Date.now()
    const prompt = [
      'Follow .crew/agents/' + agent + '.md once for this completed flow. Use local evidence only.',
      'Do not schedule, delegate, change product code, merge, publish or modify external systems.',
      'Task: ' + run.task + '. Flow: ' + run.flow + '. Version: ' + run.version,
      'Crew sessions: ' + [...new Set(run.timeline.map(e => e.session))].join(', '),
    ].join('\n')
    try {
      await scheduleNew({workspace:dirname(state), state, session, agent, model:'sonnet', now,
        at:new Date(now+1).toISOString(), origin:{session:run.task}, prompt,
        reserveCompletion:async id => {
          item.jobId = id
          await writeJson(file(state,run.task), run)
        }})
    } catch (error) {
      if (error.code === 'queue-full') return noteCompletion(run,item,'pending','Queue full')
      // A reserved job may be between the durable write and the rename.
      // Leave the run intact so the next pass can resume that same ID.
      if (item.jobId) throw error
      return noteCompletion(run,item,'failed','Could not prepare job')
    }
  } else if (item.status === 'pending') await publishCompletion(state,item.jobId)
  const root = join(state,'scheduler')
  const id = item.jobId
  const pending = () => lstat(join(root,'pending',id + '.json')).catch(missing)
  if (await pending() || (await readdir(join(root,'claimed')).catch(missing))?.some(f => f.startsWith(id + '.')))
    return noteCompletion(run,item,'queued')
  const done = await read(join(root,'done',id + '.json'))
  if (!done && await pending()) return noteCompletion(run,item,'queued')
  if (!done?.completion || done.id !== id || done.origin?.session !== run.task ||
      done.target?.session !== session || done.target.agent !== agent || done.status === 'unknown')
    return noteCompletion(run,item,'unknown','Dispatch uncertain')
  if (done.status === 'dispatched') return noteCompletion(run,item,'dispatched')
  return noteCompletion(run,item,'failed','Dispatch did not succeed')
}

export async function advanceFlows(state) {
  const active = run => ['queued','running'].includes(run?.status)
  const following = run => run?.status === 'completed' && run.completionJobs?.some(waiting)
  for (const task of await tasks(state)) {
    const snapshot = await read(file(state,task))
    if (!active(snapshot) && !following(snapshot)) continue
    await withTaskClaim(state, task, async () => {
      let run = await read(file(state, task))
      if (active(run)) {
        try {
          await legacyMetadata(state,run)
          await check(state, run)
        } catch {
          await stop(state, run, 'Could not verify stage or transition')
          return
        }
        run = await read(file(state,task))
      }
      if (!following(run)) return
      for (const item of run.completionJobs.filter(waiting)) {
        const count = run.timeline.length
        try {
          await reconcile(state,run,item)
          if (run.timeline.length !== count) await writeJson(file(state,task), run)
        } catch {
          // Never downgrade a completed flow or reuse uncommitted IDs.
          console.error('Crew: completion job reconciliation deferred')
          return
        }
      }
    }).catch(error => { if (error.code !== 'busy') throw error })
  }
}

// Only enrich browser history. The MCP view, next prompt and stored history
// keep their short evidence. Never emit a raw launcher log or scheduler payload.
async function localText(state, relative, limit) {
  const path = join(state,relative)
  if (await realpath(path) !== path) return null
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > limit) return null
    const bytes = Buffer.alloc(info.size)
    if ((await handle.read(bytes,0,bytes.length,0)).bytesRead !== info.size) return null
    return bytes.toString('utf8')
  } finally { await handle.close() }
}

// Legacy timeline entries lack attemptId. Cache only the exact job identifier,
// and revalidate the job on every read. Skip ambiguous matches.
const legacyJobs = new Map()
async function matchingJob(state, task, event, sessionId) {
  const key = join(state,sessionId)
  const known = event.jobId ?? event.attemptId ?? legacyJobs.get(key)
  const ids = known ? [known] : (await readdir(join(state,'scheduler','done')))
    .filter(f => f.endsWith('.json')).slice(-512).map(f => f.slice(0,-5))
  let match
  for (const id of ids) {
    if (!uuidPattern.test(id)) continue
    const job = await localText(state, join('scheduler','done',id + '.json'), 65536).then(JSON.parse).catch(() => null)
    if (job?.id !== id || !job.flow || job.origin?.session !== task || job.status !== 'dispatched' ||
        job.target?.kind !== 'new-session' || job.target.session !== event.session || job.target.agent !== event.agent ||
        job.result?.session !== event.session || job.result.sessionId !== sessionId) continue
    if (match) return null
    match = job
  }
  if (!known && match) {
    if (legacyJobs.size >= 256) legacyJobs.clear()
    legacyJobs.set(key,match.id)
  }
  return match
}

async function completeEvidence(state, run, entry, messages) {
  const when = Date.parse(entry.at)
  const index = run.timeline.findIndex((e,i,list) => e.event === 'queued' && run.steps[e.step-1]?.status === entry.status &&
    Date.parse(list[i-1]?.at) <= when && (Date.parse(e.at) >= when ||
      Date.parse(list[i+1]?.at) >= when))
  if (index < 1) return
  const event = run.timeline[index-1]
  const stage = run.steps[event.step-1]
  if (!['succeeded','returned'].includes(event.event) || stage?.status !== entry.from ||
      stage.agent !== event.agent || ![run.task,legacySession(run.task,entry.from)].includes(event.session) || !name(event.session)) return
  const expected = event.event === 'succeeded' ? 'CREW_RESULT: OK' : 'CREW_RESULT: REJECTED'
  const candidates = messages.filter(m => m.session === event.session && m.type === 'message' && m.model &&
    m.agent !== 'Usuario' && (!event.sessionId || m.sessionId === event.sessionId) && uuidPattern.test(m.sessionId) && Date.parse(m.time) <= Date.parse(event.at) &&
    m.text.trimEnd().endsWith(expected) && m.text.trimEnd().slice(0,-expected.length).trim().endsWith(redact(entry.evidence)))
  for (const final of candidates.slice(-3).reverse()) {
    const id = final.sessionId
    const job = await matchingJob(state,run.task,event,id)
    if (!job) continue
    const launch = JSON.parse(await localText(state,join('operator-chat','launches',event.session + '-' + id + '.json'),16384))
    if (!launch || launch.resume || launch.ticket !== event.session || launch.sessionId !== id || launch.agent !== event.agent ||
        launch.pid !== job.result.pid || launch.label !== 'claude-' + id.slice(0,8) ||
        !(Date.parse(launch.at) <= Date.parse(final.time) && Date.parse(job.finishedAt) <= Date.parse(event.at))) continue
    const log = await localText(state,join('operator-chat',event.session + '-' + id + '.log'),65536)
    if (!log) continue
    const text = log.replace(/\r\n/g,'\n').trimEnd()
    if (text.length > 16000 || !text.endsWith('\n' + expected) || redact(text) !== final.text.trimEnd()) continue
    const full = text.slice(0,-expected.length).trim()
    if (full.length > entry.evidence.length && full.endsWith(entry.evidence)) return redact(full)
  }
}

export async function enrichFlowHistory(state, history, views, messages) {
  let budget = 16
  for (const run of views ?? []) {
    for (const entry of history[run.task] ?? []) {
      if (!budget) return
      if (entry.session !== run.task || typeof entry.evidence !== 'string' || entry.evidence.length !== 1000) continue
      budget--
      const full = await completeEvidence(state,run,entry,messages).catch(() => null)
      if (full) entry.fullEvidence = full
    }
  }
}
