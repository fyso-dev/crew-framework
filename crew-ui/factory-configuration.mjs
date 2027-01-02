// Operator-facing projection. Never send raw policy, prompts, commands, environment or remote URLs.
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { repositoryDefinitions } from './repository-plan.mjs'
import { readWorkflow } from './task-status.mjs'
import { agentRoute, resolveRoute } from './model-routing.mjs'
import { flowCatalog, developmentRoles } from './operator.mjs'
import { validateFlowSteps } from './flows.mjs'
import { taskPolicy } from '../factory/src/inbox.js'
import { requireOnlineChecks } from './factory-target.mjs'
import { resolveWorkflow } from '../factory/src/workflow.js'
import { redact, readsSecrets } from './redact.mjs'

const exec = promisify(execFile)
const record = value => value && typeof value === 'object' && !Array.isArray(value)
const safeText = (value, max = 200) => typeof value === 'string' && !readsSecrets(value)
  ? redact(value).slice(0,max) : null
const safeRepo = value => typeof value === 'string' && /^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(value) ? safeText(value) : null

// Read only named configuration files, bounded, without following links; missing is not corruption.
async function policy(state, name, max = 65536) {
  let file
  try {
    file = await open(join(state,name),constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await file.stat()
    if (!info.isFile() || info.size > max) throw Error('Invalid configuration')
    const buffer = Buffer.alloc(max+1)
    const {bytesRead} = await file.read(buffer)
    if (bytesRead > max) throw Error('Configuration too large')
    const value = JSON.parse(buffer.toString('utf8',0,bytesRead))
    if (!record(value)) throw Error('Invalid configuration')
    return {status:'configured',value}
  } catch (error) {
    return {status:error.code === 'ENOENT' ? 'missing' : 'invalid'}
  } finally { await file?.close() }
}

const git = async (cwd, args) => {
  const {stdout} = await exec('git',['--no-pager','--no-optional-locks','-c','core.fsmonitor=false',...args],
    {cwd,timeout:1500,maxBuffer:8192,env:{PATH:process.env.PATH,LC_ALL:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
      GIT_ALLOW_PROTOCOL:'',GIT_TERMINAL_PROMPT:'0',GIT_NO_REPLACE_OBJECTS:'1',GIT_NO_LAZY_FETCH:'1'}})
  return stdout.trim()
}
const gitHubIdentity = url => {
  // Match only owner/name, not URL userinfo. Other remote URLs are intentionally not shown.
  const match = /^(?:https:\/\/(?:[^/@\s]+@)?github\.com(?::443)?\/|ssh:\/\/git@(?:github\.com(?::22)?|ssh\.github\.com:443)\/|git@github\.com:)([\w.-]+)\/([\w.-]+)$/i.exec(url ?? '')
  return match ? safeRepo(match[1]+'/'+match[2].replace(/\.git$/,'')) : null
}
async function checkout(workspace) {
  try {
    if (await realpath(await git(workspace,['rev-parse','--show-toplevel'])) !== workspace) return null
    const [head,branch,origin] = await Promise.all([
      git(workspace,['rev-parse','--verify','HEAD']),
      git(workspace,['symbolic-ref','--quiet','--short','HEAD']).catch(() => null), // Detached HEAD is supported.
      git(workspace,['config','--local','--get','remote.origin.url']).catch(() => null), // Local repo without remote.
    ])
    return /^[a-f0-9]{40,64}$/.test(head) ? {head,branch:safeText(branch),repository:gitHubIdentity(origin)} : null
  } catch { return null /* Not a readable Git checkout. */ }
}

function factoryTask(owner, pullRequest = false) {
  try {
    const task = owner?.task
    const planApproval = owner?.planApproval === undefined ? 'manual' : owner.planApproval
    if (!record(task) || !Object.hasOwn(task,'scope') || Object.hasOwn(task,'delivery') || (pullRequest && !task.pullRequest) ||
        !['automatic','manual'].includes(planApproval))
      throw Error('Invalid integrated Factory policy')
    requireOnlineChecks(task)
    const parsed = taskPolicy(task)
    const flow = resolveWorkflow({...parsed.workflow,mode:'supervised',criteria:parsed.pullRequest?.criteria ?? ['Pedido']},{pullRequest})
    // Commands, criteria, role prompts, context text and scope globs are never returned. Of the pull
    // request values, only whether fixes are published.
    return {status:'valid',planApproval,...(pullRequest ? {publishes:parsed.pullRequest.push === true} : {}),worker:flow.worker,planner:flow.planner,reviewer:flow.reviewer,mode:flow.mode,
      maxAttempts:flow.maxAttempts,checks:Array.isArray(parsed.checks) ? parsed.checks.length : 0,
      blocks:!!flow.blocks,flow:flow.flow?.stages.map(stage => ({id:safeText(stage.id),type:stage.type,
        ...(stage.worker ? {worker:stage.worker} : {}),...(stage.maxReturns ? {maxReturns:stage.maxReturns} : {})})) ?? [],
      scope:'dynamic',compressContext:parsed.compressContext === true,persistCodexSessions:parsed.persistCodexSessions === true}
  } catch { return {status:'invalid'} /* Do not reflect raw validation errors to the viewer. */ }
}

function routeOrigin(step,role,frontmatter,routing,field) {
  if (step[field] !== undefined) return 'template'
  if (role[field] !== undefined) return 'role'
  if (frontmatter[field] !== undefined) return 'agent'
  if (routing[field] !== undefined) return 'workflow'
  return 'default'
}

export async function readFactoryConfiguration({workspace,state,etendo = false,crewBuild = null,operator = false}) {
  if (await realpath(workspace) !== workspace || state !== join(workspace,'.crew') || !(await lstat(state)).isDirectory() ||
      await realpath(state) !== state) throw Error('Invalid project state')
  const [source,factory,workflowFile,flowFile,repoFile,local] = await Promise.all([
    policy(state,'config.json'),policy(state,'factory.json',262144),policy(state,'workflow.json'),
    policy(state,'flows.json',262144),policy(state,'repositories.json'),checkout(workspace),
  ])
  const repoResult = await repositoryDefinitions({workspace,state}).then(rows => ({
    status:repoFile.status,rows:rows.map(({repo,path,base,requireCurrentBase}) => ({
      repo:safeRepo(repo),path:safeText(path,300),base:safeText(base,250),requireCurrentBase,
    })),
  })).catch(() => ({status:'invalid',rows:[]})) // Existing repository parser owns the error contract.
  // An explicit but empty policy is different from a repository that could not be read.
  const workflow = await readWorkflow(state).catch(() => null) // No policy is trusted on parse failure.
  const valid = !!workflow && !workflow.taskWorkflowError && workflowFile.status !== 'invalid'
  const policyRows = []
  if (factory.status === 'configured') {
    const data = factory.value
    if (data.task) policyRows.push({name:'project',...factoryTask(data)})
    if (data.pullRequest?.task) policyRows.push({name:'project · PR',...factoryTask(data.pullRequest,true)})
    if (record(data.repositories)) for (const [name,entry] of Object.entries(data.repositories).slice(0,32)) {
      const id = safeText(name)
      if (!id) continue
      policyRows.push({name:id,...factoryTask(entry)})
      if (entry?.pullRequest?.task) policyRows.push({name:id+' · PR',...factoryTask(entry.pullRequest,true)})
    }
  }
  const templates = []
  let templatesStatus = !valid && flowFile.status === 'configured' ? 'invalid' : flowFile.status
  if (flowFile.status === 'configured' && valid) {
    try {
      const [catalog,roles] = await Promise.all([flowCatalog(state,workspace),developmentRoles(workspace)])
      for (const [name,steps] of Object.entries(catalog.flowTemplates ?? {}).slice(0,64)) {
        let validated = true
        try { validateFlowSteps(steps,roles,workflow) } catch { validated = false /* Show the invalid template without allowing a draft. */ }
        const extended = record(flowFile.value[name]) && Object.hasOwn(flowFile.value[name],'extends')
        const rows = []
        for (const step of steps) {
          const role = workflow.taskRoutes?.[step.status] ?? {}
          const routing = workflow.taskRouting ?? {}
          const frontmatter = step.engine ? {} : await agentRoute(workspace,step.agent)
          const route = step.engine ? null : resolveRoute({step,role,routing,frontmatter})
          rows.push({status:step.status,agent:step.agent,engine:step.engine ?? 'agent',interactive:!!step.interactive,
            model:route?.model ?? null,provider:route?.provider ?? null,effort:route?.effort ?? null,
            explicitModel:step.model ?? null,explicitEffort:step.effort ?? null,
            modelOrigin:route ? routeOrigin(step,role,frontmatter,routing,'model') : null,
            effortOrigin:route ? routeOrigin(step,role,frontmatter,routing,'effort') : null,
            escalate:route?.escalate ?? [],onRejected:step.onRejected ?? null,
            maxReturns:step.onRejected ? step.maxReturns ?? 1 : null,retryable:step.retryable !== false})
        }
        templates.push({name,version:catalog.flowVersions[name],extended,after:catalog.flowAfter[name],
          validation:validated ? 'valid' : 'invalid',canDraft:operator && !extended && validated,steps:rows})
      }
      if (templates.length !== Object.keys(flowFile.value).length) templatesStatus = 'partial'
    } catch { templatesStatus = 'invalid' }
  }
  const gate = valid ? workflow.flowPolicy : null
  return {
    checkedAt:new Date().toISOString(),project:safeText(source.value?.name) ?? safeText(workspace.split('/').at(-1)),
    build:crewBuild ? {version:crewBuild.version,revision:crewBuild.revision,label:crewBuild.label} : null,
    checkout:local,repositories:repoResult,repositoryLayout:etendo ? 'ticket' : 'project',
    legacyRepositoryPolicy:etendo && repoFile.status === 'missing',
    factory:{status:factory.status,policies:policyRows,
      overrideCount:record(factory.value?.ticketOverrides) ? Object.keys(factory.value.ticketOverrides).length : 0},
    workflow:{status:valid ? workflowFile.status : 'invalid',limits:valid ? workflow.taskLimits ?? {} : null,
      routing:valid ? workflow.taskRouting ?? {} : null,
      roles:valid ? Object.entries(workflow.taskRoles).map(([status,agent]) => ({status,agent,
        route:workflow.taskRoutes?.[status] ?? null})) : [],
      retry:valid && workflow.taskRetry ? {from:workflow.taskRetry.from,to:workflow.taskRetry.to,
        limit:workflow.taskRetry.limit,escalate:workflow.taskRetry.escalate,globalFlowLimit:!!workflow.taskRetry.globalFlowLimit} : null,
      gates:gate ? {strict:gate.strict,requireBoard:gate.requireBoard,allowStandalone:gate.allowStandalone,
        approvalCount:gate.approvalActions.length,evidence:gate.requiredEvidence,authorizationStage:gate.authorization?.before ?? null,
        baseSyncStage:gate.baseSync?.stage ?? null,commandCount:gate.agentCommands?.length ?? 0,
        localStageCount:Object.keys(workflow.localStages ?? {}).length} : null},
    templates:{status:templatesStatus,rows:templates},
  }
}
