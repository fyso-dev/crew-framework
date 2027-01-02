import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { delegated } from './dagu-external.mjs'
import { askServer } from './dagu-requests.mjs'
import { validDaguIdentity, verifyDagu } from './dagu.mjs'
import { uuidPattern } from './operator.mjs'
import { acquireLock, classifyLock } from './task-locks.mjs'
import { followsPlan } from './stage-plan.mjs'
import { canonicalTask, readTaskLinks } from '../tools/task-links.mjs'

export { canonicalTask }

// A run pinned before routes existed has none: its stages keep the step's model or the launch model, without effort.
export const stageModel = run => run.routes?.[run.step - 1]?.model ?? run.steps[run.step - 1]?.model ?? run.model
export const stageEffort = run => run.routes?.[run.step - 1]?.effort

const claimName = task => 'flow-claim-' + createHash('sha256').update(canonicalTask(task)).digest('hex')

/** Whether a live process holds the claim. It only reads, so it never makes a holder's turn fail. */
export async function claimHeld(state, task) {
  return (await classifyLock(state, claimName(task)))?.state === 'alive'
}

export async function withTaskClaim(state, task, fn) {
  const lock = await acquireLock(state, claimName(task))
  if (!lock) throw Object.assign(Error('Task ownership busy'), {code:'busy',status:409})
  try { return await fn() } finally { await lock.release() }
}


const record = value => value && typeof value === 'object' && !Array.isArray(value)
const deny = message => { throw Object.assign(Error(message), {status:409}) }

export const validCiResume = value => record(value) && Object.keys(value).length === 2 &&
  value.sessionId !== value.previousJobId &&
  ['sessionId','previousJobId'].every(key => Object.hasOwn(value,key) &&
    typeof value[key] === 'string' && uuidPattern.test(value[key]))

const sameCiResume = (left,right) => validCiResume(left) && validCiResume(right) &&
  left.sessionId === right.sessionId && left.previousJobId === right.previousJobId

// An answer resumes round after round, so each link also names the round it answers.
export const validHumanResume = value => record(value) && Object.keys(value).length === 3 &&
  Number.isSafeInteger(value.round) && value.round >= 1 &&
  validCiResume({sessionId:value.sessionId,previousJobId:value.previousJobId}) && Object.hasOwn(value,'round')

const sameHumanResume = (left,right) => validHumanResume(left) && validHumanResume(right) &&
  left.sessionId === right.sessionId && left.previousJobId === right.previousJobId && left.round === right.round

// A review that returns to the work it rejected goes on in its conversation: the same two names as a CI resume.
export const validRoundResume = validCiResume

// The ways a reserved attempt may go on in an earlier conversation. A job and its run have at most one of them.
export const continuations = {
  ciResume:{valid:validCiResume, same:sameCiResume, label:'CI'},
  humanResume:{valid:validHumanResume, same:sameHumanResume, label:'answer'},
  roundResume:{valid:validRoundResume, same:sameCiResume, label:'review'},
}
export const continuationKinds = value => Object.keys(continuations).filter(kind => Object.hasOwn(value,kind))
// By value, as an earlier attempt is read with the current run's continuation blanked out.
export const continuationOf = value => Object.keys(continuations).map(kind => value[kind]).find(Boolean)

// Each prefix is later written into a Claude Code Bash(<prefix>:*) rule, so it holds plain words only: nothing a rule or
// a shell would read as a quote, wildcard, list or operator.
const commandWords = /^[A-Za-z0-9._\/:=@+-]+(?: [A-Za-z0-9._\/:=@+-]+)*$/
const wrappers = /^(?:sudo|env|xargs|eval|exec)$/
const interpreters = /^(?:sh|bash|zsh|fish|node|python[0-9.]*|ruby|perl)$/
const runners = /^(?:npx|bunx)$/
const named = word => word !== undefined && !word.startsWith('-')

// Whether the words after the prefix are free to choose what runs. An interpreter or runner entry therefore names it right
// after its own name, which leaves no place for inline code or for an option that still waits for a program.
function runsAnyProgram(command) {
  const [first,...args] = command.split(' '), name = basename(first)
  // A leading assignment does what env does.
  if (first.includes('=') || wrappers.test(name)) return true
  if (runners.test(name)) return !named(args.find(word => !['--no','--no-install','--yes','-y'].includes(word)))
  if (!interpreters.test(name)) return false
  // Node's test runner runs the project's test files, so it is one program; inline code beside it is not.
  if (name === 'node' && args[0] === '--test') return args.some(word => /^(?:-[ep]+|--(?:eval|print)(?:=.*)?)$/.test(word))
  if (name.startsWith('python') && args[0] === '-m') return !named(args[1])
  return !named(args[0])
}

// `probe` is what an entry looks like when it runs, for a setting whose entries are templates.
function parseAgentCommands(value = [], setting = 'agentCommands', name = 'flowPolicy.agentCommands', probe = command => command) {
  // `detail` is the same reason for the page, which words workflow errors in Spanish.
  const invalid = (reason,detail) => { throw Object.assign(Error('Invalid flow policy: ' + setting + ' ' + reason), {detail}) }
  if (!Array.isArray(value) || value.length > 20 || new Set(value).size !== value.length)
    invalid('takes at most 20 unique command prefixes', name + ' admite hasta 20 comandos sin repetir.')
  for (const command of value) {
    if (typeof command !== 'string' || command.length > 100 || !commandWords.test(probe(command)))
      invalid('takes plain words separated by single spaces, up to 100 characters: ' + JSON.stringify(command),
        name + ' admite palabras simples separadas por un espacio, hasta 100 caracteres: ' + JSON.stringify(command) + '.')
    if (runsAnyProgram(probe(command)))
      invalid('cannot allow "' + command + '", it runs any program',
        name + ' no admite «' + command + '»: permite ejecutar cualquier programa. Nombra qué se ejecuta, ' +
        'por ejemplo «node --test», «python3 -m pytest» o «bash scripts/test.sh».')
  }
  return value
}

const taskMarker = '{task}'
// A task key ends in a number, like the tasks canonicalTask recognizes. It never starts like an option.
const taskKeyPattern = /^(?=.{1,80}$)[A-Za-z0-9][A-Za-z0-9_.-]*-[0-9]+$/

/** The `taskCommands` templates of workflow.json: agentCommands entries that name the session's own task with {task}. */
export function parseTaskCommands(value = []) {
  if (!Array.isArray(value) || value.some(command => typeof command !== 'string' ||
      !command.includes(taskMarker) || command.split(' ')[0].includes(taskMarker)))
    throw Object.assign(Error('Invalid flow policy: taskCommands needs ' + taskMarker + ' after the program'),
      {detail:'taskCommands admite comandos con ' + taskMarker + ' después del programa.'})
  // Checked with the key written as an option, so an entry whose key would choose what runs is refused.
  return parseAgentCommands(value,'taskCommands','taskCommands',command => command.replaceAll(taskMarker,'-task'))
}

/** The configured commands for the task of this session. `configured` says whether the project declares any, also
 *  for a session whose name is no task key and therefore gets none. */
export async function taskCommands(state, session) {
  const {readWorkflow} = await import('./task-status.mjs')
  const {taskCommands:templates = []} = await readWorkflow(state)
  if (!templates.length) return {configured:false, commands:[]}
  const task = (await taskOwners(state)).key(session)
  return {configured:true, commands:taskKeyPattern.test(task) ?
    templates.map(command => command.replaceAll(taskMarker,task)) : []}
}

// The owner authorization a project requires before a stage: see authorizations.mjs.
function validAuthorization(value, codes, strict, requiredEvidence) {
  if (!record(value) || Object.keys(value).some(key => !['before','actions','repositoriesFrom'].includes(key))) return false
  const {before, actions, repositoriesFrom} = value
  return codes.includes(before) && Array.isArray(actions) && actions.length > 0 && new Set(actions).size === actions.length &&
    actions.every(id => typeof id === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(id)) &&
    (repositoriesFrom === undefined || (strict && typeof repositoriesFrom === 'string' &&
      Object.values(requiredEvidence).some(fields => fields.includes(repositoriesFrom))))
}

export function parseFlowPolicy(value = {}, codes) {
  const {strict = false, requireBoard = false, allowStandalone = true, requiredEvidence = {}, approvalActions = [], allowedPaths, agentCommands, authorization, baseSync} = value
  if (!record(value) || Object.keys(value).some(key => !['strict','requireBoard','allowStandalone','requiredEvidence','approvalActions','allowedPaths','agentCommands','authorization','baseSync'].includes(key)) ||
      (baseSync !== undefined && (!record(baseSync) || Object.keys(baseSync).join() !== 'stage' || !codes.includes(baseSync.stage))) ||
      [strict,requireBoard,allowStandalone].some(flag => typeof flag !== 'boolean') ||
      !Array.isArray(approvalActions) || new Set(approvalActions).size !== approvalActions.length ||
      approvalActions.some(id => typeof id !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(id)) ||
      !record(requiredEvidence) || Object.entries(requiredEvidence).some(([key,fields]) =>
        !codes.includes(key) || !Array.isArray(fields) || fields.some(field => typeof field !== 'string' || !/^[\w-]{1,80}$/.test(field))) ||
      (allowedPaths !== undefined && (!Array.isArray(allowedPaths) || !allowedPaths.length || allowedPaths.some(path =>
        !Array.isArray(path) || !path.length || path.some(code => !codes.includes(code))))) ||
      (authorization !== undefined && !validAuthorization(authorization,codes,strict,requiredEvidence)))
    throw Error('Invalid flow policy')
  const commands = parseAgentCommands(agentCommands)
  // Left out when empty, so a run pinned before this setting existed still equals the same policy read now.
  return {strict,requireBoard,allowStandalone,requiredEvidence,approvalActions,allowedPaths,
    ...(commands.length ? {agentCommands:commands} : {}), ...(authorization ? {authorization} : {}), ...(baseSync ? {baseSync:{stage:baseSync.stage}} : {})}
}

/** The command prefixes the agent of this reserved stage may run, from the policy its run pinned when it started. Never
 *  the current file. None for a completion job, a supervisor or steward stage, or a conversation with a person. */
export async function stageCommands(state, job) {
  if (job.flow !== true || job.completion || ['supervisor','operator','crew-steward'].includes(job.target.agent)) return []
  const run = await reservation(state,job.origin?.session)
  return run.steps[run.step-1].interactive ? [] : parseAgentCommands(run.policy?.agentCommands)
}

/** Crew's copy of the plan, for a reserved stage that comes after the plan stage: it may have to read it. */
export async function stagePlanFile(state, job) {
  if (job.flow !== true || job.completion) return undefined
  const run = await reservation(state,job.origin?.session)
  return followsPlan(run) && run.stagePlan ? run.stagePlan.path : undefined
}

/** The task link a reserved stage launches with: the one of its session, moved to the stage of the step. None without
 *  a stored link, for a completion job or for an Etendo stage. A stage or completion job on a session linked to another
 *  task is refused: `crew run` reads the stored link again, so leaving it out of the launch would not be enough. */
export async function stageLink(state, job) {
  if (job.flow !== true && job.completion !== true) return null
  const run = await reservation(state,job.origin?.session)
  if (!job.completion && run.adapter === 'etendo') return null
  const session = job.target.session
  const link = readTaskLinks(state).sessions.get(session)
  if (!link) return null
  if (link.key !== run.task)
    deny('Session ' + session + ' already belongs to task ' + link.task + '; the flow of ' + run.task + ' cannot use it')
  return job.completion ? null : {...link, stage:run.steps[run.step-1].status}
}

/** The program of a reserved stage: undefined for a Claude session, 'factory' for the Crew Factory core, 'local' for a command of the project. */
export async function stageEngine(state, job) {
  if (job.flow !== true || job.completion) return undefined
  const run = await reservation(state,job.origin?.session)
  return currentEngine(run)
}

/** The engine of the attempt the run is on: a local stage whose command could not decide is run by its agent. */
export const currentEngine = run => {
  const {engine} = run.steps[run.step-1]
  return engine === 'local' && run.undecided?.step === run.step ? undefined : engine
}

/** Whether the current stage may submit its result: a design is decided by a person and Factory writes its own lines. */
export const submitsResult = run => {
  const stage = run?.steps?.[run.step-1]
  return Boolean(stage) && !stage.interactive && currentEngine(run) === undefined
}

/** The same for the stage a scheduler job reserved. */
export async function resultToolStage(state, job) {
  if (job.flow !== true || job.completion) return false
  return submitsResult(await reservation(state,job.origin?.session))
}

/** The stage whose session of this task is listed crew_submit_result, or null. The call checks its caller itself. */
export async function offersResultTool(state, task) {
  try {
    const run = await reservation(state,task)
    return submitsResult(run) ? run.steps[run.step-1] : null
  } catch { return null }
}

/** The run of the stage attempt the verified caller is working on. Unlike a grant, a resumed launch counts: a CI wait
 *  resumes the conversation. */
export async function callerAttempt(state, ticket, currentCaller) {
  const run = await reservation(state,ticket)
  if (!['queued','running'].includes(run.status) || run.session !== ticket || !uuidPattern.test(run.jobId ?? ''))
    deny(`This task has no running stage attempt`)
  if (!submitsResult(run)) deny(`This stage reports its result in its final line only`)
  const caller = await currentCaller()
  if (caller?.kind !== 'claude-session' || caller.session !== ticket || caller.sessionId !== run.sessionId ||
      caller.agent !== run.steps[run.step-1].agent || caller.adapter !== (run.adapter ?? 'generic'))
    deny(`Only the session of the current stage attempt may submit its result`)
  const job = await privateJson(join(state,'scheduler','done',run.jobId+'.json'))
    .catch(error => { if (error.code === 'ENOENT') return null; throw error })
  if (!job) deny(`Crew has not recorded the dispatch of this attempt yet. Submit again in a moment`)
  const {readLaunchRecord} = await import('./operator.mjs')
  const launch = await readLaunchRecord(state,ticket,run.sessionId)
  if (job.id !== run.jobId || !job.flow || job.status !== 'dispatched' || job.origin?.session !== ticket ||
      job.target?.session !== ticket || job.target.agent !== caller.agent || job.target.adapter !== run.adapter ||
      job.result?.session !== ticket || job.result.sessionId !== caller.sessionId || !launch ||
      launch.flowJobId !== run.jobId || launch.pid !== job.result.pid)
    deny(`This session was not launched for the current stage attempt`)
  return run
}

export async function policyFor(state) {
  const {readWorkflow} = await import('./task-status.mjs')
  const {taskWorkflowError,flowPolicy} = await readWorkflow(state)
  if (taskWorkflowError) deny(taskWorkflowError)
  return flowPolicy
}

async function reservation(state, task) {
  if (typeof task !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(task)) deny('Invalid flow task')
  const run = await privateJson(join(state,'flows',task + '.json'))
  if (run.task !== task) deny('Flow task changed')
  return run
}

async function privateJson(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > 2097152) deny('Invalid flow reservation')
    return JSON.parse(await file.readFile('utf8'))
  } finally { await file.close() }
}

// Removing an action from configuration revokes it, but must not release an existing reservation.
const gated = run => Boolean(run?.policy?.approvalActions?.length || run?.approval || run?.grant)
// Only pre-engine records use the legacy path. A damaged discriminator or
// missing engine data must still fail closed.
export const usesDagu = run => Object.hasOwn(run,'engine') || Object.hasOwn(run,'dagu')
export const waitingDagu = run => run.engine === 'dagu' && run.dagu?.status === 'waiting' && !Object.hasOwn(run.dagu,'pending')
export const daguComplete = run => !usesDagu(run) ||
  (run.engine === 'dagu' && run.dagu?.status === 'succeeded' && !Object.hasOwn(run.dagu,'pending') &&
    validDaguIdentity(run.dagu) && run.dagu.stepId === null &&
    Number.isSafeInteger(run.dagu.iteration) && run.dagu.iteration >= 0 && run.step === run.steps.length)

export async function verifyFlowCheckpoint(state, run) {
  if (!usesDagu(run)) return
  if (!waitingDagu(run))
    throw Object.assign(Error('Dagu workflow state conflicts with Crew.'), {code:'dagu_conflict',status:409})
  try { await verifyDagu(state, run) }
  catch (error) {
    // This refusal precedes the provider launch. Capacity limits only apply
    // once the workflow engine can confirm the reserved checkpoint.
    if (error.code === 'unavailable') error.daguCheckpoint = true
    throw error
  }
}

// The task a session name carries and the one it is linked to, or about to be. A link only adds restrictions:
// it never releases the reservation that the name falls under.
const claimedKeys = (state, session, linking) =>
  [...new Set([canonicalTask(session), linking ?? readTaskLinks(state).sessions.get(session)?.key].filter(Boolean))]

export async function guardsSession(state, session, policy, linking) {
  if (policy.strict || policy.approvalActions.length) return true
  if (!session) return false
  for (const task of claimedKeys(state,session,linking)) {
    try {
      const run = await reservation(state,task)
      if (usesDagu(run) || gated(run)) return true
    }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  return false
}

export async function taskOwners(state) {
  const {flowTaskKeys} = await import('./flows.mjs')
  const keys = await flowTaskKeys(state)
  const links = readTaskLinks(state).sessions
  // A registered flow decides first, then the explicit link, then the suffix of the name.
  const key = session => keys.get(session) ?? links.get(session)?.key ?? canonicalTask(session)
  return {key, owned:task => keys.has(task), tasks:new Set(keys.values())}
}

// Only this task is claimed while GitHub is queried. The caller then checks
// both the local status and the reservation again under the short write lock.
export async function mergedProof(state, task, current) {
  const run = await reservation(state,task)
  if (!daguComplete(run)) deny('Dagu workflow state conflicts with Crew.')
  const {verifyMergedFlow} = await import('./flow-board.mjs')
  let proof
  try { proof = await verifyMergedFlow(state,run) }
  catch { deny('GitHub no confirmó el merge del PR y la revisión del flujo completado.') }
  return {task,current,jobId:run.jobId,itemId:run.board.itemId,version:run.version,proof}
}

export async function assertStatusOwner(state, policy, owners, task, status, attempt, merge, current) {
  if (!policy.strict) {
    if (!owners.owned(task)) return
    const run = await reservation(state,task)
    if (!policy.approvalActions.length && !gated(run) && (!attempt || !usesDagu(run))) return
    if (!attempt) deny('El estado de esta tarea lo administra el flujo.')
  }
  if (status === 'done') {
    if (attempt || !merge || merge.task !== task || merge.current !== current || !owners.owned(task))
      deny('La finalización requiere verificación remota.')
    const run = await reservation(state,task)
    if (run.status !== 'completed' || !daguComplete(run) || run.jobId !== merge.jobId || run.version !== merge.version ||
        run.board?.itemId !== merge.itemId || run.board?.head !== merge.proof.head || run.board?.url !== merge.proof.url)
      deny('El flujo cambió durante la verificación del merge.')
    return
  }
  if (!attempt) {
    if (owners.owned(task) || !policy.allowStandalone) deny('El estado de esta tarea lo administra el flujo.')
    return
  }
  const run = await reservation(state,task)
  if (attempt.flowTask !== task || !run.jobId || attempt.attemptId !== run.jobId || run.status !== 'queued' ||
      (usesDagu(run) && !waitingDagu(run)) ||
      run.steps[run.step-1]?.status !== status || (policy.requireBoard && !run.board))
    deny('El intento no corresponde al paso reservado.')
}

export async function assertStandalone(state, session, agent, trustedSupervisor = false, linking) {
  const policy = await policyFor(state)
  if (!await guardsSession(state,session,policy,linking)) return
  if (policy.strict && agent === 'supervisor' && !trustedSupervisor) deny('Solo se admite un supervisor iniciado explícitamente desde la interfaz.')
  const owners = await taskOwners(state)
  if ([owners.key(session),...claimedKeys(state,session,linking)].some(owners.owned) || (!policy.allowStandalone && !trustedSupervisor))
    deny('La tarea requiere una ejecución de flujo.')
}

export async function verifyReservedJob(state, job, {checkpoint = true} = {}) {
  const policy = await policyFor(state)
  const run = await reservation(state,job.origin?.session)
  const requiresNativeId = usesDagu(run) || policy.strict || policy.approvalActions.length || gated(run) || job.prompt?.includes('CREW_APPROVAL_GRANT:')
  const {kind,agent,session,model,sessionId} = job.target
  const [continued,...extra] = continuationKinds(job)
  const resuming = Boolean(continued)
  if (!job.id || kind !== (resuming ? 'claude-session' : 'new-session') || (policy.requireBoard && !run.board)) deny('Invalid flow job')
  const invalid = 'Invalid reserved ' + continuations[continued]?.label + ' continuation'
  if (resuming && (extra.length || job.flow !== true || Object.hasOwn(job,'completion') || Object.hasOwn(job,'recurrence') ||
      Object.hasOwn(job,'onlyIfBoardChanged'))) deny(invalid)
  if (job.completion === true && !job.flow && run.status === 'completed' && daguComplete(run) && model === 'sonnet' &&
      job.target.effort === undefined &&
      run.completionJobs?.some(item => item.jobId === job.id && item.agent === agent && item.session === session &&
        ['pending','queued'].includes(item.status))) return
  if (job.flow !== true || job.completion || run.adapter !== job.target.adapter || run.status !== 'queued' || run.jobId !== job.id || run.session !== session ||
      (requiresNativeId && !job.nativeId) || (job.nativeId !== undefined && run.sessionId !== job.nativeId) ||
      stageModel(run) !== model || stageEffort(run) !== job.target.effort || run.steps[run.step-1]?.agent !== agent)
    deny('Flow reservation changed')
  if (resuming) {
    const resume = job[continued]
    if (!continuations[continued].same(resume,run[continued]) || continuationKinds(run).length !== 1 || !uuidPattern.test(job.id) ||
        job.id === resume.previousJobId || job.id === job.nativeId || job.nativeId !== sessionId || job.nativeId !== resume.sessionId ||
        !waitingDagu(run) || run.grant || run.approval || job.prompt?.includes('CREW_APPROVAL_GRANT:') || agent === 'supervisor')
      deny(invalid)
    if (!checkpoint) return
    const {verifyCiResume,verifyHumanResume,verifyRoundResume} = await import('./flows.mjs')
    const verify = {ciResume:verifyCiResume, humanResume:verifyHumanResume, roundResume:verifyRoundResume}[continued]
    const priorLaunch = await verify(state,run,job)
    await verifyFlowCheckpoint(state, run)
    return priorLaunch
  }
  if (continuationKinds(run).length) deny('Flow reservation changed')
  if (run.grant || job.prompt?.includes('CREW_APPROVAL_GRANT:')) {
    const {verifyApprovalGrant} = await import('./approvals.mjs')
    await verifyApprovalGrant(state,run,job)
  }
  if (checkpoint) await verifyFlowCheckpoint(state, run)
}

// A continuation may start only from the scheduler's active claim. Matching
// the flow snapshot alone cannot authorize an independently supplied prompt.
export async function verifyClaimedResume(state,job) {
  const [kind = 'ciResume'] = continuationKinds(job)
  const {same:sameResume,label} = continuations[kind]
  const missing = 'Missing matching scheduler claim for ' + label + ' continuation'
  if (!uuidPattern.test(job.id ?? '')) deny(missing)
  const {claimPath} = await import('./scheduler.mjs')
  const path = await claimPath(state,job.id)
  const claim = await privateJson(path).catch(error => { if (error.code === 'ENOENT') return null; throw error })
  if (!claim?.dispatchStartedAt || claim.id !== job.id || claim.flow !== true ||
      claim.origin?.session !== job.origin?.session || claim.nativeId !== job.nativeId || claim.prompt !== job.prompt ||
      continuationKinds(claim).length !== 1 || continuationKinds(job).length !== 1 || !sameResume(claim[kind],job[kind]) ||
      ['kind','agent','model','effort','adapter','session','sessionId'].some(key => claim.target?.[key] !== job.target[key]))
    deny(missing)
}

// Only the authenticated worker for the dispatched native session may see its grant.
// A scheduler receipt proves dispatch, not continuing authority after the flow moved on.
export async function currentGrant(state, ticket, currentCaller) {
  if (delegated(state)) return delegatedGrant(state,ticket,currentCaller)
  try {
    const run = await reservation(state,ticket)
    if (!run.grant || !['queued','running'].includes(run.status) || run.session !== ticket ||
        !/^[0-9a-f-]{36}$/.test(run.jobId)) return null
    const caller = await currentCaller()
    if (caller?.kind !== 'claude-session' || caller.session !== ticket || caller.sessionId !== run.sessionId ||
        caller.agent !== run.steps[run.step-1].agent || caller.adapter !== (run.adapter ?? 'generic')) return null
    const job = await privateJson(join(state,'scheduler','done',run.jobId+'.json'))
    const {readLaunchRecord} = await import('./operator.mjs')
    const launch = await readLaunchRecord(state,ticket,run.sessionId)
    if (!job.flow || job.status !== 'dispatched' || job.origin?.session !== ticket || job.target?.session !== ticket ||
        job.target.agent !== caller.agent || job.target.adapter !== run.adapter || job.result?.session !== ticket ||
        job.result.sessionId !== caller.sessionId || !launch || launch.resume || launch.pid !== job.result.pid) return null
    const {verifyApprovalGrant} = await import('./approvals.mjs')
    await verifyApprovalGrant(state,run,job)
    await verifyFlowCheckpoint(state,run)
    const latest = await reservation(state,ticket)
    if (latest.grant?.requestId !== run.grant.requestId || latest.jobId !== job.id ||
        !['queued','running'].includes(latest.status)) return null
    const {requestId,task,action,target,commit,jobId} = run.grant
    return {requestId,task,action,target,commit,jobId}
  } catch { return null }
}

// Without the external Dagu settings only the server can confirm the checkpoint behind a grant.
async function delegatedGrant(state, ticket, currentCaller) {
  let run, caller
  try {
    run = await reservation(state,ticket)
    if (!run.grant || !['queued','running'].includes(run.status)) return null
    caller = await currentCaller()
  } catch { return null }
  if (caller?.kind !== 'claude-session' || caller.session !== ticket || caller.sessionId !== run.sessionId) return null
  const grant = await askServer(state,'grant',{ticket})
  if (!grant) throw Error('The Crew server did not confirm this approval grant. Nothing was granted.')
  return grant
}

/** Why the caller of a flow recovery cannot make it, or ''. */
export async function recoveryCallerProblem({state, workspace, caller, sessionId = caller?.sessionId, task, confirmed, commit}) {
  if (caller?.kind !== 'claude-operator' || caller.sessionId !== sessionId ||
      (caller.ticket && caller.ticket !== task)) return 'Verified project caller required'
  if (caller.jobThread) {
    const {operatorJobSession,verifiedOperatorJob} = await import('./operator-jobs.mjs')
    if (!await operatorJobSession(state,workspace,sessionId)) return 'Verified operator job required'
    const job = await verifiedOperatorJob({workspace,state,sessionId,pid:caller.pid,task,scope:caller.scope})
    if (!job || (confirmed === true && (job.scheduled || job.delegated))) return 'Active eligible operator job required'
  }
  if (confirmed !== true) return ''
  if (caller.scheduled) return 'Scheduled turns cannot confirm flow recovery'
  if (!commit) return 'Confirmed recovery requires the exact preview commit'
  if (caller.jobThread && caller.scope !== 'thread' && caller.scope !== 'global')
    return 'Verified operator instruction for this task required'
  return ''
}
