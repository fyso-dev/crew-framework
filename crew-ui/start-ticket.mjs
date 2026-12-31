import {createHash} from 'node:crypto'
import {constants} from 'node:fs'
import {open, readFile, realpath} from 'node:fs/promises'
import {join} from 'node:path'
import {checkStart, flowTemplates, flowViews, startFlow} from './flows.mjs'
import {etendoFactoryTarget, factoryPolicy, factoryRepositories} from './factory-target.mjs'
import {ticketPattern} from './operator.mjs'
import {launchTarget} from './placement.mjs'
import {issueConfig, issueOrigin} from './issue-origin.mjs'
import {taskPolicy} from '../factory/src/inbox.js'
import {describeTicketStart} from './start-presentation.mjs'
import {createTicketWorktree, requireWorktreeCommand} from './worktree-action.mjs'

function select(requested, configured, available, label) {
  const selected = requested ?? configured ?? (available.length === 1 ? available[0] : undefined)
  if (!available.includes(selected)) throw Error('Choose a Factory ' + label + ': ' + (available.join(', ') || 'none configured'))
  return selected
}

async function ticketPrompt(workspace, state, ticket, supplied, env) {
  if (typeof supplied === 'string' && supplied.trim()) return supplied
  const target = await launchTarget(workspace,ticket).catch(() => null)
  if (target) {
    const root = join(target.worktree,'.crew-ticket')
    if (await realpath(root).catch(() => null) === root) {
      for (const name of ['issue.md','brief.md']) {
        const file = await open(join(root,name),constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null)
        if (!file) continue
        try {
          const info = await file.stat()
          if (!info.isFile() || info.size > 1740) continue
          const contents = (await file.readFile('utf8')).trim()
          if (contents) return ticket + '\n\n' + contents
        } finally { await file.close() }
      }
    }
  }
  const config = await issueConfig(state)
  if (config?.provider === 'jira' && env.JIRA_API_TOKEN) {
    const issue = await issueOrigin(config,{env}).read(ticket)
    const text = [issue.key + ' · ' + issue.title,issue.url,issue.body].filter(Boolean).join('\n\n')
    if (typeof issue.body === 'string' && issue.body.trim() && Buffer.byteLength(text) <= 1800) return text
    throw Error('The Jira requirements are too long or missing. Provide a verified --prompt or prepare the ticket brief.')
  }
  throw Error('Provide the verified ticket requirements with --prompt, or connect Jira for automatic intake.')
}

/** Start the existing project workflow, with Etendo owning checkout creation and Factory owning execution. */
export async function startEtendoTicket({workspace, state, ticket, flow, repository, prompt, model, board, expectedVersion,
  pullRequest, replaceCompleted = false, onWorktree, guard, env = process.env}) {
  if (replaceCompleted && pullRequest === undefined) throw Error('Only a pull request validation replaces a completed run')
  if (!ticketPattern.test(ticket ?? '')) throw Error('An explicit ticket (ETP-n) is required')
  workspace = await realpath(workspace)
  if (await realpath(state) !== join(workspace,'.crew')) throw Error('Factory state must belong to the Etendo workspace')
  state = join(workspace,'.crew')
  await requireWorktreeCommand(workspace)
  const project = createHash('sha256').update(workspace).digest('hex').slice(0,16)
  const url = new URL(env.CREW_MCP_PROJECT_STATUS_URL ??
    'http://127.0.0.1:' + (env.CREW_UI_PORT ?? '55124') + '/projects/' + project + '/')
  url.hash = new URLSearchParams({ticket}).toString()
  const link = url.href
  const existing = async () => (await flowViews(state)).find(run => run.task === ticket)
  const reuse = async run => {
    const target = run.factoryRepository
      ? await etendoFactoryTarget(workspace,ticket,run.factoryRepository).catch(() => null)
      : null
    return describeTicketStart({...run,existing:true,url:link,...(target ? {worktree:target.worktree,repository:target.cwd} : {})})
  }
  // A completed run gives way to the new validation: startFlow archives it under the task claim.
  const replaceable = run => replaceCompleted && run.status === 'completed'
  const prior = await existing()
  // Answering with a run that does something else would read as if the pull request were being validated.
  const sameRun = run => {
    if (pullRequest !== undefined && run.pullRequest !== pullRequest)
      throw Error(ticket + ' already has a flow run that does not validate pull request #' + pullRequest +
        '. Finish or discard it before validating.')
    return reuse(run)
  }
  if (prior && !replaceable(prior)) return sameRun(prior)

  const config = await readFile(join(state,'factory.json'),'utf8').then(JSON.parse)
    .catch(() => { throw Error('Configure Etendo Factory repositories in .crew/factory.json before starting a ticket') })
  const templates = await flowTemplates(state)
  const compatible = Object.keys(templates).filter(name => templates[name].some(step => step.engine === 'factory'))
  flow = select(flow,config.defaultFlow,compatible,'template')
  repository = select(repository,config.defaultRepository,Object.keys(config.repositories ?? {}).filter(key => Object.hasOwn(factoryRepositories,key)),'repository')
  const policy = pullRequest === undefined ? await factoryPolicy(state,repository)
    : await factoryPolicy(state,repository,ticket,{pullRequest:true})
  if (!taskPolicy(policy.task).scope) throw Error('The Factory repository policy requires task.scope')
  // The requirements of a validation are the pull request itself, so the ticket text is optional.
  prompt = pullRequest === undefined ? await ticketPrompt(workspace,state,ticket,prompt,env)
    : prompt?.trim() || ticket + ': validate pull request #' + pullRequest + ' of ' + policy.task.pullRequest.repository
  await checkStart({workspace,state,flow,task:ticket,prompt,model,board,etendo:true,expectedVersion,factoryRepository:repository,
    pullRequest,replaceCompleted})
  // A caller that starts many tickets tells a refusal, which created nothing, from a failure from here on.
  onWorktree?.()
  // factoryPolicy above refused any other value.
  const light = config.repositories[repository].worktree === 'light'
  const worktree = await createTicketWorktree({workspace,state,ticket,light,env})
  if (!['created','exists'].includes(worktree.status)) {
    const concurrent = await existing()
    if (concurrent && !replaceable(concurrent)) return sameRun(concurrent)
    return describeTicketStart({task:ticket,status:worktree.status,worktree:worktree.worktree ?? worktree.path,reason:worktree.note,url:link})
  }
  const target = await etendoFactoryTarget(workspace,ticket,repository)
  try {
    const run = await startFlow({workspace,state,flow,task:ticket,prompt,model,board,etendo:true,
      expectedVersion,factoryRepository:repository,pullRequest,replaceCompleted,guard})
    return describeTicketStart({...run,existing:false,worktree:worktree.worktree,repository:target.cwd,url:link})
  } catch (error) {
    const concurrent = await existing()
    if (!concurrent || replaceable(concurrent)) throw error
    return sameRun(concurrent)
  }
}
