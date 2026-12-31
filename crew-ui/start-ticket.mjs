import {createHash} from 'node:crypto'
import {constants} from 'node:fs'
import {open, readFile, realpath} from 'node:fs/promises'
import {join} from 'node:path'
import {checkStart, flowTemplates, flowViews, startFlow} from './flows.mjs'
import {etendoFactoryTarget, factoryPolicy, factoryRepositories} from './factory-target.mjs'
import {ticketPattern} from './operator.mjs'
import {launchTarget} from './placement.mjs'
import {taskPolicy} from '../factory/src/inbox.js'
import {createTicketWorktree, requireWorktreeCommand} from './worktree-action.mjs'

function select(requested, configured, available, label) {
  const selected = requested ?? configured ?? (available.length === 1 ? available[0] : undefined)
  if (!available.includes(selected)) throw Error('Choose a Factory ' + label + ': ' + (available.join(', ') || 'none configured'))
  return selected
}

async function ticketPrompt(workspace, ticket, supplied) {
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
  throw Error('Provide the verified ticket requirements in prompt, or prepare the ticket brief first.')
}

/** Start the existing project workflow, with Etendo owning checkout creation and Factory owning execution. */
export async function startEtendoTicket({workspace, state, ticket, flow, repository, prompt, model, board, expectedVersion,
  env = process.env}) {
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
  const prior = await existing()
  if (prior) return {...prior,existing:true,url:link}

  const config = await readFile(join(state,'factory.json'),'utf8').then(JSON.parse)
    .catch(() => { throw Error('Configure Etendo Factory repositories in .crew/factory.json before starting a ticket') })
  const templates = await flowTemplates(state)
  const compatible = Object.keys(templates).filter(name => templates[name].some(step => step.engine === 'factory'))
  flow = select(flow,config.defaultFlow,compatible,'template')
  repository = select(repository,config.defaultRepository,Object.keys(config.repositories ?? {}).filter(key => Object.hasOwn(factoryRepositories,key)),'repository')
  const policy = await factoryPolicy(state,repository)
  if (!taskPolicy(policy.task).scope) throw Error('The Factory repository policy requires task.scope')
  prompt = await ticketPrompt(workspace,ticket,prompt)
  await checkStart({workspace,state,flow,task:ticket,prompt,model,board,etendo:true,expectedVersion,factoryRepository:repository})
  const worktree = await createTicketWorktree({workspace,state,ticket,env})
  if (!['created','exists'].includes(worktree.status)) {
    const concurrent = await existing()
    if (concurrent) return {...concurrent,existing:true,url:link}
    return {task:ticket,status:worktree.status,worktree:worktree.worktree ?? worktree.path,reason:worktree.note,url:link}
  }
  const target = await etendoFactoryTarget(workspace,ticket,repository)
  try {
    const run = await startFlow({workspace,state,flow,task:ticket,prompt,model,board,etendo:true,
      expectedVersion,factoryRepository:repository})
    return {...run,existing:false,worktree:worktree.worktree,repository:target.cwd,url:link}
  } catch (error) {
    const concurrent = await existing()
    if (!concurrent) throw error
    return {...concurrent,existing:true,url:link}
  }
}
