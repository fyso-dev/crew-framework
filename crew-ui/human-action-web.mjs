import {createHash, randomBytes} from 'node:crypto'
import {isDeepStrictEqual as equal} from 'node:util'
import {applyManualAction,retryManualAction} from './human-action-apply.mjs'
import {authenticateHumanBrowser} from './human-action-browser.mjs'
import {executeApprovedAction} from './human-action-execute.mjs'
import {actionRoleVersion,targetsOf} from './human-action-paths.mjs'
import {parseTime} from './human-action-schema.mjs'
import {identityOf} from './request-boundary.mjs'
import {decideAction, readEntry} from './human-action-store.mjs'
import {publicAction} from './human-action-view.mjs'
import {resolveProjectAdapter,reservedAdapters} from './launch.mjs'
import {contained} from './launch-adapters.mjs'
import {developmentRoles} from './operator.mjs'

const reviews = new Map()
const authorities = new WeakMap()
const reviewMs = 90_000
const hash = value => createHash('sha256').update(value).digest('hex')
const fail = (status,message) => Object.assign(Error(message),{status})
const unauthorized = () => fail(403,'Abre o recarga la página del proyecto en el navegador para decidir desde Crew.')
const stale = () => fail(409,'La acción, sus destinos o la revisión cambiaron. Revisa la acción de nuevo.')

function authenticate(context) {
  const browser = authenticateHumanBrowser(context)
  if (!browser) throw unauthorized()
  return browser
}

function proposed(context,id) {
  try {
    const entry = readEntry({...context,id})
    if (entry.record.status === 'proposed') return entry
  } catch { /* The UI cannot distinguish entries outside this project or unreadable private state. */ }
  throw stale()
}

async function destination(context, record, decision) {
  try {
    const targets = targetsOf(context.workspace,record,decision === 'reject')
    if (decision === 'run' && record.kind === 'crew-session') {
      const {workspace,state,etendo,env} = context
      const {session,agent,model} = record.payload
      if (!record.sessionTarget || !(await developmentRoles(workspace)).includes(agent)) throw stale()
      const adapter = await resolveProjectAdapter({adapters:await reservedAdapters({etendo,env}),state,session})
      const target = await adapter.target({workspace,scope:session})
      const root = await contained(workspace,target.root,'Launch root')
      const cwd = await contained(root,target.cwd,'Launch directory')
      if (record.sessionTarget.adapter !== adapter.id || record.sessionTarget.cwd !== cwd) throw stale()
      targets.action = {cwd,adapter:adapter.id,agent,model,roleVersion:await actionRoleVersion(state,agent)}
    }
    if (decision === 'run' && record.kind === 'crew-flow') {
      const {flowSpec,templateVersion} = await import('./flows.mjs')
      const {steps,after,plan} = await flowSpec(context.state,record.payload.flow)
      targets.action = {cwd:context.workspace, flowVersion:templateVersion(steps,after,plan)}
    }
    return targets
  } catch { throw stale() }
}

export async function reviewHumanAction(context,{id,decision}) {
  const browser = authenticate(context)
  const entry = proposed(context,id)
  if (entry.digest !== context.listedDigest) throw stale()
  // Refused before deciding, so the proposal stays open for the terminal instead of failing.
  if (decision === 'run' && entry.record.kind === 'manual' && !context.operator)
    throw fail(409,'Este servidor no tiene operador de Claude, así que ningún agente puede aplicar la acción.')
  const targets = await destination(context,entry.record,decision)
  const now = Date.now()
  for (const [key, review] of reviews) if (review.expiresAt <= now) reviews.delete(key)
  if (reviews.size >= 250 || [...reviews.values()].filter(review => review.browser === browser.digest).length >= 12)
    throw fail(429,'Hay demasiadas revisiones activas. Intenta de nuevo.')
  const expiresAt = Math.min(now + reviewMs,parseTime(entry.record.expiresAt))
  if (expiresAt <= now) throw stale()
  const token = randomBytes(32).toString('base64url')
  reviews.set(hash(token),{workspace:context.workspace,state:context.state,origin:context.origin,
    browser:browser.digest,id,decision,digest:entry.digest,targets,expiresAt})
  return {action:publicAction(entry.record),targets,token,expiresAt:new Date(expiresAt).toISOString()}
}

export async function decideHumanActionInBrowser(context,{id,decision,token,note}) {
  const browser = authenticate(context)
  const key = hash(token)
  const review = reviews.get(key)
  if (!review || review.workspace !== context.workspace || review.state !== context.state || review.origin !== context.origin ||
      review.browser !== browser.digest || review.id !== id || review.decision !== decision || review.expiresAt <= Date.now()) throw stale()
  // Consume before any asynchronous target resolution. Another request cannot reuse this review.
  reviews.delete(key)
  const entry = proposed(context,id)
  const targets = await destination(context,entry.record,decision)
  if (entry.digest !== review.digest || !equal(review.targets,targets) || review.expiresAt <= Date.now() ||
      authenticate(context).digest !== browser.digest) throw stale()

  const authority = Object.freeze({})
  const {record} = entry
  const base = {workspace:context.workspace,state:context.state,id,digest:entry.digest}
  const approvedDecision = decision === 'run' ? 'approved' : 'rejected'
  const person = identityOf(context.req)?.user
  authorities.set(authority,{...base,decision:approvedDecision,targets,record,etendo:context.etendo,person,
    env:context.env,phase:'decision',expiresAt:review.expiresAt})
  if (!await decideAction({...base,decision:approvedDecision,reason:decision === 'reject' ? note : undefined},authority)) throw stale()
  if (decision === 'reject') return {status:200,action:publicAction(readEntry(base).record)}
  const env = Object.fromEntries(Object.entries(context.env).filter(([name]) => /^(?:PATH|HOME|USER|LOGNAME|TMPDIR|LANG|LC_[A-Z_]+)$/.test(name)))
  const run = () => executeApprovedAction(context,entry,targets,{authority,env,
    manual:record => applyManualAction(context,record,{note})})
  return {status:202,action:publicAction(readEntry(base).record),run}
}

/** Same session as a decision. It only files a copy of the proposal, which is then reviewed and decided as usual. */
export async function retryHumanAction(context,{id}) {
  authenticate(context)
  try { return {action:publicAction(await retryManualAction(context,id))} } catch (error) {
    throw error.status ? error : fail(409,'No se puede volver a intentar esta acción.')
  }
}

// Only this module can mint a capability. The store, executor and launch boundary each consume its own step.
export function useBrowserActionAuthority(authority, scope, step) {
  const grant = authorities.get(authority)
  if (!grant || grant.workspace !== scope.workspace || grant.state !== scope.state) throw unauthorized()
  if (step === 'launch') {
    if (grant.phase !== 'launch' || grant.record.kind !== scope.kind || !equal(grant.record.payload,scope.payload) ||
        !equal(grant.record.sessionTarget,scope.sessionTarget)) throw unauthorized()
    grant.phase = 'finish'
    return {env:grant.env,etendo:grant.etendo,flowVersion:grant.targets.action?.flowVersion,roleVersion:grant.targets.action?.roleVersion}
  }
  if (grant.id !== scope.id || grant.digest !== scope.digest) throw unauthorized()
  if (step === 'decision') {
    if (grant.phase !== 'decision' || grant.decision !== scope.decision || grant.expiresAt <= Date.now()) throw unauthorized()
    if (grant.decision === 'approved') grant.phase = 'prepare'
    else authorities.delete(authority)
  } else if (step === 'prepare') {
    if (grant.phase !== 'prepare' || !equal(grant.targets,scope.targets)) throw unauthorized()
    grant.phase = 'start'
  } else if (step === 'start') {
    if (grant.phase !== 'start') throw unauthorized()
    grant.phase = 'launch'
  } else if (step === 'finish') {
    if (!['start','launch','finish'].includes(grant.phase)) throw unauthorized()
    authorities.delete(authority)
  } else throw unauthorized()
  // Every record of a hosted decision names the authenticated person, who has no local user id.
  if (grant.person) return {actor:{user:grant.person,uid:null}}
}

export async function checkBrowserActionDestination(context,record,targets) {
  return equal(await destination(context,record,'run'),targets)
}
