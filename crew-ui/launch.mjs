// Development launch of a Claude session for a named scope. Always through `crew run`, so it is logged and tracked.
// The scope is an Etendo ticket (ETP-n, bin/crew in its worktree) or a generic project session name (core crew run from the
// project root); trusted launch adapters (launch-adapters.mjs) decide the directory and the invocation. The directory is validated
// first and crew.mjs additionally refuses to run when the real directory resolves outside the adapter's root.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, readFile, realpath, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { assertStandalone, continuationKinds, continuationOf, guardsSession, policyFor, resultToolStage, stageCommands, stageEngine, stageLink, stagePlanFile, taskCommands, verifyClaimedResume, verifyReservedJob, withTaskClaim } from './flow-policy.mjs'
import { capacity, wipConfig } from '../tools/wip.mjs'
import { agentContext } from '../tools/agent-context.mjs'
import { liveLogPosition } from '../tools/live-log.mjs'
import { goalHeader, goalInput, projectGoal } from '../tools/project-goal.mjs'
import {
  boardReviewMcpConfig, boardSnapshotTool, boardSubmitReviewTool, boardToolEnabled, crewToolList, acquireLock, humanActionTool, submitResultTool,identityPattern, developmentRoles, claudeBinary, harnessEnv, knownSession, maxText, modelPattern, readLaunchRecord, readUiState, readonlyMcpConfig, recordSession,
  archiveFlowLaunchRecord, crewSupplies, rolePath, stewardMcpConfig, stewardToolList, uiThreads, uuidPattern, writeLaunchRecord,
} from './operator.mjs'
import { contained, createAdapterRegistry, etendoAdapter, genericAdapter, loadAdapters } from './launch-adapters.mjs'
import { extensionUse } from './flow-templates.mjs'
import { builtin, effortArgs, efforts } from './model-routing.mjs'
import { etendoFactoryTarget } from './factory-target.mjs'
import { claudeProjectsRoot, launchTarget } from './placement.mjs'
import { withoutIssueToken } from './issue-origin.mjs'
import { processIdentity } from './processes.mjs'
import { checkTaskLink, linkTask } from '../tools/task-links.mjs'
import { restoreSession } from './session-archive.mjs'
import { isStewardSession, stewardSessionNames, stewardSettings } from './steward-sessions.mjs'
import { refreshStewardAudit } from './steward-audit.mjs'
import {fallback} from './log-once.mjs'
import { readWorkflow } from './task-status.mjs'
import { launchLimits } from './token-limits.mjs'

/** Lock name of a scope. Etendo keeps its ticket lock; every other scope has its own namespace, never shared with ticket locks. */
export const scopeLock = (adapter, scope) => adapter.id === 'etendo' ? scope : 'session-' + scope

const factoryStage = fileURLToPath(new URL('./factory-stage.mjs', import.meta.url))
const localStage = fileURLToPath(new URL('./local-stage.mjs', import.meta.url))

/** The adapter that owns a session name. Crew process sessions (steward-sessions.mjs) are always generic, even when an adapter would claim the name. */
export async function resolveProjectAdapter({adapters, state, session}) {
  const resolved = adapters.resolve(session)
  return resolved.id !== 'generic' && isStewardSession(await stewardSessionNames(state), session) ? genericAdapter : resolved
}

export async function reservedAdapters({adapter, etendo = false, adapters, env = process.env}) {
  return createAdapterRegistry({etendo:etendo || adapter === etendoAdapter.id,
    adapters:adapters ?? await loadAdapters(env.CREW_LAUNCH_ADAPTERS ?? '')})
}

const launchTargetChanged = 'The launch target changed since this action was reviewed; nothing was started. Check that this terminal has the same CREW_LAUNCH_ADAPTERS setting as the project server and that the destination directory is the reviewed one, then ask for a new proposal'

/** A named project session, as the MCP tools and the page request it: the adapter that owns the name decides directory and invocation.
 *  An Etendo ticket name goes through the Etendo adapter, which also requires its validated worktree. */
export async function launchProjectSession({adapters, session, ...options}) {
  const adapter = await resolveProjectAdapter({adapters, state:options.state, session})
  if (options.flowJob?.target.adapter && options.flowJob.target.adapter !== adapter.id)
    throw Error('Reserved flow adapter changed')
  // A reviewed destination (human actions): refuse before any lookup or lock when another adapter owns this name now.
  if (options.expectedTarget && options.expectedTarget.adapter !== adapter.id) throw Error(launchTargetChanged)
  if (adapter.id === 'etendo' && (options.task !== undefined || options.stage !== undefined))
    throw Error('Etendo sessions take their task from the ticket; task and stage are not accepted')
  if (adapter.id === 'etendo') await launchTarget(options.workspace, session)
  const start = () => launch({...options, ticket:session, adapter, etendoProject:adapters.ids().includes('etendo')})
  // A bad task, stage or conflicting link fails here, before any lock.
  const linking = options.flowJob ? undefined :
    checkTaskLink(options.state, session, {task:options.task, stage:options.stage})?.key
  if (adapter.id !== 'generic') return start()
  let guard
  try {
    const config = wipConfig(options.state)
    if (config && [...config.fixed, ...Object.values(config.stages)].includes(options.agent)) {
      guard = await acquireLock(options.state, 'wip-admission')
      if (!guard) throw Error('WIP admission busy')
      const {verdict} = await capacity(options.state, config, session, options.agent, linking)
      if (!verdict.ok) throw Error(verdict.reasons.join('; '))
    }
  } catch (error) {
    await guard?.release().catch(fallback('launch guard release'))
    throw Object.assign(error, {code:'busy'})
  }
  try { return await start() }
  finally { await guard?.release().catch(fallback('launch guard release')) }
}

export async function launch(options) {
  const {state, ticket, flow, flowJob, agent, model, effort, resume, newSessionId} = options
  const policy = await policyFor(state)
  const trustedSupervisor = options.trustedSupervisor === true && agent === 'supervisor' && !flow && !resume && options.adapter?.id === 'generic'
  // Only a reserved flow stage sets agentCommands, engine and planFile: what a caller passes is replaced.
  // Its task link comes from the reservation too, never from what the caller declares.
  const link = flow ? null : checkTaskLink(state, ticket, {task:options.task, stage:options.stage})
  const start = (priorLaunch, agentCommands = [], engine, planFile, linked = link, resultTool = false) =>
    launchSession({...options,trustedSupervisor,priorLaunch,agentCommands,engine,planFile,link:linked,resultTool})
  if (!flow && !await guardsSession(state,ticket,policy,link?.key)) return start()
  if (typeof ticket !== 'string' || !identityPattern.test(ticket)) throw Error('Invalid session')
  return withTaskClaim(state, link?.key ?? ticket, async () => {
    if (flow) {
      if (!flowJob || flowJob.target.session !== ticket || flowJob.target.agent !== agent ||
          flowJob.target.model !== model || flowJob.target.effort !== effort || flowJob.prompt !== options.prompt ||
          (resume ? (continuationKinds(flowJob).length !== 1 || options.sessionId !== flowJob.nativeId || newSessionId !== undefined) :
            (continuationKinds(flowJob).length > 0 || flowJob.nativeId !== newSessionId)))
        throw Error('Expected the exact reserved flow attempt')
      if (resume) await verifyClaimedResume(state,flowJob)
      const priorLaunch = await verifyReservedJob(state,flowJob)
      return start(priorLaunch, await stageCommands(state,flowJob), await stageEngine(state,flowJob),
        await stagePlanFile(state,flowJob), await stageLink(state,flowJob), await resultToolStage(state,flowJob))
    } else {
      await assertStandalone(state,ticket,agent,trustedSupervisor,link?.key)
      if (resume && uuidPattern.test(options.sessionId ?? '') && (await readLaunchRecord(state,ticket,options.sessionId))?.trustedSupervisor)
        throw Error('Supervisor sessions cannot be resumed independently')
    }
    return start()
  })
}

async function fileSize(handle) {
  const info = await handle.stat()
  if (!info.isFile()) throw Error('Expected a regular launch log')
  return info.size
}

// Rules are gitignore patterns, so a pattern character of the project's path is escaped. Parentheses cannot be: the CLI
// splits the list after a ")" inside a path, even an escaped one, and drops the rule. Each becomes "?", any one character.
const literal = path => path.replace(/[\\*?[\]]/g,'\\$&').replace(/[()]/g,'?')

async function gatesAuthorization(state) {
  const {readWorkflow} = await import('./task-status.mjs')
  return Boolean((await readWorkflow(state)).flowPolicy?.authorization)
}

// File tool rules for the files that decide what a stage may run, so an agent cannot widen its own list with them.
// They do not bind a command, which can write anywhere the user account can.
export async function protectedRules(state) {
  const real = await realpath(state)
  // With the authorization gate, only the owner's command writes the rows that open it.
  const ledger = await gatesAuthorization(state) ? ['board-state.md','board-state-archive.md'] : []
  return [...new Set([resolve(state),real])].flatMap(root => ['workflow.json','flows.json','factory.json','flows/**','autopilot.json','autopilot/**',...ledger].map(name =>
    'Edit(/' + join(literal(root),name) + ')'))
}

async function crewRole(workspace, agent) {
  const role = rolePath(workspace, agent)
  // The project's own file is pointed at only while an extension, or an open run of one, uses the role.
  if (role === join(workspace, '.crew', 'agents', agent + '.md'))
    return (await extensionUse(join(workspace, '.crew'))).roles.has(agent)
      ? 'Before anything else, read and follow your role file: ' + role : null
  const text = await readFile(role, 'utf8').catch(() => {
    throw Error('The Crew role definition of ' + agent + ' is not available in this installation')
  })
  return 'Crew definition of the ' + agent + ' role (this project has no file of its own):\n' +
    text.replace(/^---\n[\s\S]*?\n---\n/, '').trim()
}

async function launchSession({workspace, state, project, ticket, trustedSupervisor, flow = false, flowJob, onLocalClose, priorLaunch, adapter = etendoAdapter, etendoProject = adapter.id === 'etendo', prompt, agent, model, effort, sessionId, resume, env, chatIds, newSessionId, expectedTarget, agentCommands, engine, planFile, link, resultTool, claudeRoot = claudeProjectsRoot(env)}) {
  const scope = ticket
  ;(adapter.validateScope ?? genericAdapter.validateScope)(scope)
  if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > maxText) throw Error('Invalid prompt')
  if (!(await developmentRoles(workspace)).includes(agent)) throw Error('Expected a configured development role')
  // The one resume of a Factory stage is the result of the CI it waited for, checked with its reservation.
  if (engine === 'factory' && ((resume && !flowJob?.ciResume) || !['generic','etendo'].includes(adapter.id)))
    throw Error('The Factory engine requires a new reserved stage with a supported project adapter')
  if (engine === 'local' && resume) throw Error('A local stage requires a new reserved stage')
  if (typeof model !== 'string' || !modelPattern.test(model)) throw Error('Invalid model')
  if (effort !== undefined && !efforts.includes(effort)) throw Error('Invalid effort')
  if (newSessionId !== undefined && (resume || !uuidPattern.test(newSessionId))) throw Error('Invalid new session id')
  if (resume && (!uuidPattern.test(sessionId ?? '') || chatIds.includes(sessionId))) throw Error(`Unknown Claude session for this ${adapter.id === 'etendo' ? 'ticket' : 'session name'}`)
  // Etendo keeps its ticket rule (Crew's registry or the page's feed for that ticket). Every other scope is authorized only by
  // Crew's own records, checked below once the root is known: never by what a browser reports.
  if (resume && adapter.id === 'etendo') {
    const feed = (await uiThreads(state, scope, await readUiState(state, project), chatIds)).some(item => item.sessionId === sessionId)
    if (!(feed || await knownSession(state, scope, 'dev', sessionId))) throw Error('Unknown Claude session for this ticket')
  }
  // Validated before the lock and before any process: a scope without a usable directory fails here, explicitly.
  let target
  try {
    if (engine === 'factory' && adapter.id === 'etendo') {
      const run = JSON.parse(await readFile(join(state,'flows',scope + '.json'),'utf8'))
      if (run.task !== scope || run.jobId !== flowJob?.id) throw Error('Factory stage reservation changed')
      target = await etendoFactoryTarget(workspace,scope,run.factoryRepository)
    } else target = await adapter.target({workspace, scope})
  } catch (error) {
    if (adapter.id === 'etendo' || error.code) throw error
    throw Error(`Launch adapter "${adapter.id}" refused ${scope}: ${error.message}`)
  }
  // Nothing an adapter returns is trusted: the root and the directory must be real directories inside this project.
  const workspaceReal = await realpath(workspace)
  const root = await contained(workspaceReal, target.root, 'Launch root')
  const base = await contained(root, target.cwd, 'Launch directory')
  target = {...target, root, cwd:base}
  // The same adapter and the very directory this launch will use, compared with the reviewed one before any lock, file or process.
  if (expectedTarget && (resume || expectedTarget.adapter !== adapter.id || expectedTarget.cwd !== base)) throw Error(launchTargetChanged)
  let cwd = base, exception = null
  const previousLaunch = resume ? await readLaunchRecord(state,scope,sessionId) : null
  if (previousLaunch?.boardReview) throw Error('Schedule a new conversation for the next board review')
  if (previousLaunch?.flowJobId && !priorLaunch) throw Error('Flow sessions require a reserved continuation')
  if (resume && adapter.id !== 'etendo') {
    if (!await knownSession(state, scope, 'dev', sessionId) || !previousLaunch || previousLaunch.ticket !== scope ||
        previousLaunch.sessionId !== sessionId || previousLaunch.adapter !== adapter.id || previousLaunch.root !== root)
      throw Error('Unknown Claude session for this session name')
  }
  if (resume) {
    const placed = await adapter.resume({workspace, state, scope, sessionId, target, claudeRoot})
    cwd = await contained(root, placed.cwd, 'Launch directory')
    exception = placed.exception ?? null
  }
  const previousJobId = flowJob ? continuationOf(flowJob)?.previousJobId : undefined
  // A conversation with a person or a review goes on round after round, and a review may wait for CI in any of them,
  // so the prior launch may itself be a resume, but only the one recorded for the named attempt.
  const resumedPrior = previousLaunch?.resume && previousLaunch.flowJobId !== previousJobId
  if (flow && resume && (!priorLaunch || !previousLaunch || resumedPrior || previousLaunch.trustedSupervisor ||
      (previousLaunch.flowJobId ?? previousJobId) !== (priorLaunch.flowJobId ?? previousJobId) || previousLaunch.pid !== priorLaunch.pid ||
      previousLaunch.started !== priorLaunch.started || previousLaunch.ticket !== scope || previousLaunch.sessionId !== sessionId ||
      previousLaunch.agent !== agent || previousLaunch.model !== model || previousLaunch.effort !== effort ||
      previousLaunch.adapter !== adapter.id ||
      previousLaunch.cwd !== cwd || previousLaunch.root !== root || previousLaunch.worktree !== (target.worktree ?? root) ||
      priorLaunch.cwd !== cwd || priorLaunch.root !== root || priorLaunch.worktree !== previousLaunch.worktree))
    throw Error('Prior stage launch target or identity changed')
  await (adapter.preflight ?? (() => {}))({workspace, scope, target})
  const id = resume ? sessionId : newSessionId ?? randomUUID()
  const lock = await acquireLock(state, scope, process.pid, scopeLock(adapter, scope), {sessionId:id, agent, model, cwd})
  if (!lock) throw Object.assign(Error(`A task is already running for this ${adapter.id === 'etendo' ? 'ticket' : 'session'}`), {code:'busy'})
  let reviewConfig, reviewInput
  const removeReviewConfig = async () => { if (reviewConfig) await rm(reviewConfig,{force:true}).catch(() => { /* Temporary file cleanup is best effort. */ }) }
  try {
    // With the lock held: nothing else can launch this name between the check and the record.
    if (link) linkTask(state, scope, {task:link.task, stage:link.stage ?? undefined})
    await mkdir(join(state, 'operator-chat'), {recursive:true, mode:0o700})
    const adapterOptions = await adapter.prepare({workspace, scope, target, exception})
    // A configured supervisor keeps the session's MCP scope and native editing mode.
    const supervisor = agent === 'supervisor'
    const goal = supervisor && adapter.id === 'generic' && cwd === workspaceReal ? projectGoal(state) : null
    // A Crew process session (crew-steward, crew-improve) manages Crew: wider tools and read-only commands, only through the generic adapter.
    const steward = !flow && adapter.id === 'generic' && isStewardSession(await stewardSessionNames(state), scope)
    const gated = flowJob?.onlyIfBoardChanged === true
    // Host work only. No new agent, command rule, prompt or scheduler job.
    if (steward && !gated) await refreshStewardAudit(workspaceReal,state)
    const previousRevision = flowJob?.boardRevision
    const checkedRevision = flowJob?.boardCheckedRevision
    const prior = typeof previousRevision === 'string' && /^[a-f0-9]{64}$/.test(previousRevision) ? previousRevision : null
    const checked = typeof checkedRevision === 'string' && /^[a-f0-9]{64}$/.test(checkedRevision) ? checkedRevision : null
    let reviewAgent = null
    if (gated) {
      if (resume || typeof flowJob.id !== 'string' || !uuidPattern.test(flowJob.id) ||
          flowJob.target?.kind !== 'new-session' || flowJob.target.session !== scope || flowJob.target.agent !== agent ||
          flowJob.target.model !== model || flowJob.prompt !== prompt || !checked)
        throw Error('Board check does not match this scheduled launch')
      const {readBoardMetadata,readBoardReviewAgent} = await import('./board-operations.mjs')
      const [monitor,role] = await Promise.all([readBoardMetadata({workspace,state}),readBoardReviewAgent({workspace,state})])
      if (!monitor.enabled || monitor.revision !== checked)
        throw Error('Board evidence changed before the scheduled launch')
      if (Object.hasOwn(flowJob,'boardCheckedReviewAgent') && flowJob.boardCheckedReviewAgent !== role)
        throw Error('Board review role changed before the scheduled launch')
      reviewAgent = role
    }
    let sessionTools = flow ? ['mcp__crew__crew_status', humanActionTool] : steward ? stewardToolList(etendoProject) : crewToolList(false).filter(name =>
      ['mcp__crew__crew_status', humanActionTool, 'mcp__crew__crew_schedule_current', 'mcp__crew__crew_schedule_new'].includes(name))
    if (resultTool) sessionTools.push(submitResultTool)
    if (!supervisor && !flow && !steward && (gated || await boardToolEnabled(workspace,state))) sessionTools.push(boardSnapshotTool)
    if (supervisor && !flow && !steward) sessionTools.push('mcp__crew__crew_set_flow_after')
    const canAuthorizeRetry = trustedSupervisor && !steward
    if (canAuthorizeRetry) sessionTools.push('mcp__crew__crew_authorize_flow_retry')
    const scheduledBoardReview = gated && sessionTools.includes(boardSnapshotTool)
    if (reviewAgent === agent && !scheduledBoardReview) throw Error('Board PM requires the isolated review launcher')
    const boardReview = reviewAgent === agent ? {workspace:workspaceReal, jobId:flowJob.id, revision:checked, sinceRevision:prior} : null
    // The isolated board reviewer keeps its two board tools; the proposal is its only addition.
    if (boardReview) sessionTools = [boardSnapshotTool,boardSubmitReviewTool,humanActionTool]
    const boardInstruction = prior
      ? 'Read the cached board with crew_board_snapshot using ' +
        JSON.stringify({changesOnly:true,sinceRevision:prior,reviewOnly:true}) +
        '. If comparison is baseline-unavailable, review the full current scope. Follow nextCursor until exhausted.'
      : 'Read the current scope from cache with crew_board_snapshot using {"reviewOnly":true}. Follow nextCursor until exhausted.'
    // A role Crew supplies has no project convention behind it. Without a project file its packaged text travels with
    // the launch. With one, only the path does: a project's own role text never enters this privileged channel.
    const roleLines = crewSupplies(agent) ? await crewRole(workspaceReal, agent) : null
    // Read at every launch, so a resumed session gets them too. The isolated board reviewer has no shell.
    const ownTask = boardReview ? {configured:false,commands:[]} : await taskCommands(state,scope)
    const commands = [...new Set([...agentCommands,...ownTask.commands])]
    const instructions = [
      agentContext(supervisor ? 'session-supervisor' : 'session'),
      'Assigned project role (identifier only): ' + agent + '. Crew MCP: ' + sessionTools.join(', ') + '.',
      roleLines,
      'human_action_propose only queues a request for the project owner. It grants nothing, runs nothing and never counts as done; only the owner decides, outside this session. A manual proposal is work an agent applies after the owner accepts: title is the decision in one plain sentence in the owner\'s language without jargon, why two short sentences, instructions complete, self-contained and addressed to that agent.',
      resultTool && 'Before your final answer, submit the stage result with crew_submit_result: blockCode for BLOCKED, evidence when the prompt asks for CREW_EVIDENCE. If it returns an error, correct it and call it again. Then end with the matching lines. A CI wait is not submitted.',
      goal && goalHeader(goal),
      supervisor && !goal && 'This scoped session has no attached project Goal. Obtain an approved criterion before steering.',
      scheduledBoardReview && boardInstruction,
      scheduledBoardReview && checked && 'Verify the board revision returned by the tool equals ' + checked +
        ' before summarizing. On a mismatch, report both revisions and stop the review.',
      boardReview && 'Submit the advisory with crew_board_submit_review once for the verified revision before returning your final JSON.',
      // Last: a command may name the task, and what comes before it is the same for every task of a role.
      commands.length && 'You may run these shell commands, each with any further arguments: ' +
        commands.map(command => '`' + command + '`').join(', ') + '. Run one per call.' +
        (agentCommands.length ? ' Nobody can approve any other command in this session: if the stage cannot be ' +
          'verified without one, report it as blocked.' : ''),
    ].filter(Boolean).join('\n')
    const prepared = {flags:['--append-system-prompt', instructions, ...(adapterOptions?.flags ?? [])]}
    if (boardReview) reviewConfig = await boardReviewMcpConfig({workspace:workspaceReal,state,ticket:scope,sessionId:id,env})
    const config = reviewConfig ?? (steward ? await stewardMcpConfig({workspace, state, etendo:etendoProject, env}) :
      await readonlyMcpConfig({workspace, state, flow, supervisor, canAuthorizeRetry, ticket:scope, etendo:adapter.id === 'etendo', env}))
    const label = 'claude-' + id.slice(0, 8)
    // A later stage reads Crew's copy of the plan when it does not fit its prompt, also from a worktree outside it.
    const allowed = [...sessionTools,...commands.map(command => 'Bash(' + command + ':*)'),
      ...(planFile ? ['Read(/' + literal(planFile) + ')'] : [])]
    const workflow = await readWorkflow(state)
    const denied = agentCommands.length || ownTask.configured || workflow.localStages || await gatesAuthorization(state) ? await protectedRules(state) : []
    // Read at every launch, resumes included. An unreadable workflow sets no limits here.
    const limits = engine ? {compactWindow:null, settings:null} :
      launchLimits(workflow.taskLimits)
    // One --settings only: repeating it is undocumented. An adapter that brings its own keeps it unchanged.
    const settings = !prepared.flags.includes('--settings') && (steward || limits.settings)
      ? {...(steward ? stewardSettings() : {}), ...limits.settings} : null
    // Stewards also carry a fixed read-only command allow list; acceptEdits stays, nothing is bypassed.
    const claude = [claudeBinary(env), '-p', '--model', model, ...effortArgs(effort), '--permission-mode', 'acceptEdits', '--mcp-config', config,
      ...(boardReview ? ['--tools', '', '--strict-mcp-config'] : []), '--allowedTools', ...allowed, ...(denied.length ? ['--disallowedTools', ...denied] : []), ...(settings ? ['--settings', JSON.stringify(settings)] : []), ...prepared.flags, ...(resume ? ['--resume', id] : ['--session-id', id])]
    const stage = {factory:factoryStage, local:localStage}[engine]
    const command = stage ? [process.execPath, stage, '--session-id', id] : claude
    const run = adapter.invocation({workspace, scope, label, claude:command, target:{...target, cwd}, env})
    const flowJobId = flow && flowJob?.flow === true ? flowJob.id : undefined
    if (priorLaunch) await archiveFlowLaunchRecord(state,previousJobId,previousLaunch)
    const outputFlags = flowJobId ? constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK : 'a'
    const childEnv = await withoutIssueToken(state, harnessEnv(env, {...(run.env ?? {}), CREW_AGENT:agent, CREW_MODEL:model, CREW_REQUIRE_CWD_WITHIN:root}), flow ? agent : undefined)
    // Never the parent's task: only the one recorded for this session.
    delete childEnv.CREW_TASK
    delete childEnv.CREW_STAGE
    if (link) Object.assign(childEnv, {CREW_TASK:link.task, ...(link.stage ? {CREW_STAGE:link.stage} : {})})
    // A window already set in the environment is the person's choice.
    if (limits.compactWindow) childEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW ||= String(limits.compactWindow)
    const log = await open(join(state, 'operator-chat', `${scope}-${id}.log`), outputFlags, 0o600)
    let offsets, child, spawnedAt
    try {
      if (flowJobId) offsets = {outputOffset:await fileSize(log), ...await liveLogPosition(state)}
      // Taken before the spawn: every run this launch logs starts at or after it, and earlier runs started before.
      spawnedAt = new Date().toISOString()
      child = spawn(run.program, run.args, {cwd, env:childEnv, detached:true, stdio:['pipe', log.fd, log.fd]})
    } finally { await log.close() }
    child.on('error', () => lock.release())
    child.on('close', () => {
      void removeReviewConfig()
      void lock.release().then(() => {
        if (flowJobId && engine === 'local') onLocalClose?.()
      }).catch(fallback('launch lock release'))
    })
    child.stdin.on('error', () => {})
    if (boardReview) reviewInput = child.stdin
    else child.stdin.end(goal ? goalInput(goal, prompt) : prompt)
    child.unref()
    await lock.set(child.pid)
    await recordSession(state, scope, 'dev', id)
    // Starting work under an archived name brings it back to the page. The task is already running, so this never fails the launch.
    await restoreSession(state, scope).catch(fallback('session restore after launch'))
    const identity = await processIdentity(child.pid)
    await writeLaunchRecord(state, {...(canAuthorizeRetry ? {trustedSupervisor:true} : {}), ticket:scope, sessionId:id, pid:child.pid, started:identity?.started ?? null, cwd, worktree:target.worktree ?? root, root, adapter:adapter.id, agent, provider:builtin.provider, model, ...(effort ? {effort} : {}), label, resume:Boolean(resume), ...(exception ? {exception} : {}),
      ...(flowJobId ? {flowJobId,...offsets} : {}), ...(boardReview ? {boardReview} : {}),
      ...(steward && !gated ? {steward:true} : {}), ...(link ? {task:link.task, ...(link.stage ? {stage:link.stage} : {})} : {}), spawnedAt, at:new Date().toISOString()})
    if (boardReview) child.stdin.end(prompt)
    return {sessionId:id, pid:child.pid, started:true, agent, model, label, cwd, ...(adapter.id === 'etendo' ? {} : {session:scope, adapter:adapter.id}), ...(exception ? {exception} : {})}
  } catch (error) {
    reviewInput?.destroy()
    await removeReviewConfig()
    await lock.release()
    throw error
  }
}
