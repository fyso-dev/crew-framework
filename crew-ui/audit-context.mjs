// The host selects both directories. A pin can reject that selection, never
// supply a path. No path or private input digest belongs in a public report.
import {createHash} from 'node:crypto'
import {lstat,opendir,realpath} from 'node:fs/promises'
import {basename,dirname,join,resolve,sep} from 'node:path'
import {readEvidenceFile} from './delivery-evidence.mjs'
import {validateConfig} from '../tools/project.mjs'

export const digest = value => createHash('sha256').update(value).digest('hex')
export const revision = s => typeof s === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s)
const id = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)
const stop = reason => { throw Object.assign(Error('Audit scope unavailable'),{reason}) }
const stat = path => lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error })
const owned = info => info?.uid === process.getuid?.() && !(info.mode & 0o022)

export async function privateFolder(path) {
  const info = await stat(path)
  if (!info?.isDirectory() || !owned(info) || await realpath(path) !== path) stop('unsafe-state')
  return info
}

async function canonical(path) {
  if (!(await stat(path))?.isDirectory()) stop('unsupported-state')
  const root = await realpath(path)
  if (root !== resolve(path)) stop('unsafe-state')
  return root
}

// This lookup is also used by status readers. They never consult Git, follow
// a stored pathname, open the source tree or calculate a new observation.
export async function auditState(workspace,state) {
  const base = await canonical(dirname(state))
  if (basename(state) !== '.crew' || !(await stat(state))?.isDirectory()) stop('unsupported-state')
  const root = join(base,'.crew')
  if (await realpath(state) !== root) stop('unsafe-state')
  return {base,state:root,workspace:resolve(workspace)}
}

async function ownerConfig(base,state) {
  await privateFolder(base)
  await privateFolder(state)
  const config = await stat(join(state,'config.json'))
  if (!config?.isFile() || !owned(config) || config.nlink !== 1 || config.mode & 0o077) stop('unsafe-state')
  return readEvidenceFile(base,['.crew','config.json'])
}

async function externalState(base,state) {
  const raw = await ownerConfig(base,state)
  try {
    const {audit} = validateConfig(JSON.parse(raw),'config.json')
    const pin = audit?.binding
    if (!pin || !id(pin.workspace) || pin.state !== digest(base) || !revision(pin.sha)) stop('binding-required')
    return {pin:{workspace:pin.workspace,sha:pin.sha},configHash:digest(raw)}
  } catch (error) { stop(error.reason ?? 'invalid-project') }
}

const scopeKey = (base,source) => digest(JSON.stringify([digest(base),source]))

export async function readScope({base,state,workspace},layout) {
  if (layout === 'project' && workspace === base) return {key:scopeKey(base,digest(base))}
  if (layout === 'unbound' && workspace === base) return {key:scopeKey(base,null)}
  if (layout !== 'separate') stop('binding-required')
  const {pin} = await externalState(base,state)
  if (workspace !== base && digest(workspace) !== pin.workspace) stop('binding-required')
  return {key:scopeKey(base,pin.workspace),expected:pin.sha}
}

async function outsideGit(base) {
  for (let dir=base;;dir=dirname(dir)) {
    const path = join(dir,'.git')
    const marker = await stat(path)
    // Some homes keep shared hooks in a directory named .git. Check
    // metadata names without reading content, following links or invoking
    // Git. A repository, partial checkout or worktree pointer fails closed.
    if (marker) {
      if (dir === base || !marker.isDirectory()) stop('unsafe-state')
      for (const name of ['HEAD','index','objects','refs','packed-refs','config','commondir','gitdir']) {
        if (await stat(join(path,name))) stop('unsafe-state')
      }
    }
    if (dirname(dir) === dir) return
  }
}

export async function auditContext(workspace,state) {
  const ctx = await auditState(workspace,state)
  const {base} = ctx
  if (ctx.workspace === base && await stat(join(base,'.git'))) {
    return {...ctx,layout:'project',key:scopeKey(base,digest(base))}
  }
  // A UI started from the code checkout has the private project as its
  // normal launch root. Only the already selected working directory can
  // supply the other endpoint in that case. Tool arguments cannot select it.
  await outsideGit(base)
  const {pin,configHash} = await externalState(base,ctx.state)
  const source = ctx.workspace === base ? process.cwd() : ctx.workspace
  if (digest(source) !== pin.workspace || source === base || source === ctx.state ||
      source.startsWith(ctx.state+sep) || base.startsWith(source+sep)) stop('binding-required')
  return {...ctx,workspace:source,layout:'separate',key:scopeKey(base,pin.workspace),pin,configHash}
}

// A launched Steward already has a private Crew home. Without a code pin
// it can diagnose that home only. A caller naming any *other* workspace
// cannot create a receipt there. This path never reads roles or receipts.
export async function diagnosticHome(workspace,state) {
  const ctx = await auditState(workspace,state)
  if (ctx.workspace !== ctx.base) stop('binding-required')
  await outsideGit(ctx.base)
  const raw = await ownerConfig(ctx.base,ctx.state)
  const config = validateConfig(JSON.parse(raw),'config.json')
  const pin = config.audit?.binding
  if (pin !== undefined) {
    const current = await externalState(ctx.base,ctx.state)
    if (digest(raw) !== current.configHash) stop('private-changed')
    return {...ctx,layout:'separate',key:scopeKey(ctx.base,pin.workspace),configHash:digest(raw),diagnosticOnly:true}
  }
  return {...ctx,layout:'unbound',key:scopeKey(ctx.base,null),configHash:digest(raw),diagnosticOnly:true}
}

// Verify the selected path separately from the owner's pin. If the checkout
// went away, the private host can still report why there is no observation.
export async function checkSource(workspace) {
  const info = await stat(workspace)
  if (!info) stop('source-unavailable')
  if (!info.isDirectory() || await realpath(workspace) !== workspace) stop('unsafe-path')
}

// Only the allowlisted Crew inputs can participate in the private graph.
// No templates, worker programs, shell commands or account files are run.
export async function privateInputs(ctx) {
  const {base,state,workspace,configHash} = ctx
  await checkSource(workspace)
  if (await stat(join(workspace,'.crew'))) stop('ambiguous-state')
  const files = new Map()
  let budget = 4*1024*1024
  const add = async name => {
    const path = join(state,name)
    const info = await stat(path)
    if (!info) return
    if (!info.isFile() || !owned(info) || info.nlink !== 1) stop('unsafe-state')
    const value = await readEvidenceFile(base,['.crew',...name.split('/')])
    if (value === null) stop('private-changed')
    if ((budget -= Buffer.byteLength(value)) < 0) stop('limit')
    files.set('.crew/'+name,value)
  }
  for (const file of ['config.json','goal.md','purpose.md','workflow.json','flows.json']) await add(file)
  if (digest(files.get('.crew/config.json') ?? '') !== configHash) stop('private-changed')
  const agents = join(state,'agents')
  if (await stat(agents)) {
    await privateFolder(agents)
    const names = []
    for await (const entry of await opendir(agents)) {
      if (names.length >= 512) stop('limit')
      names.push(entry.name)
    }
    for (const name of names.sort()) {
      if (name !== 'tool-maker.md' && /^[\w.-]+\.md$/.test(name)) await add('agents/'+name)
    }
  }
  return {files,fingerprint:digest(JSON.stringify([...files]))}
}

export async function stillBound(ctx,fingerprint) {
  try {
    const fresh = await (ctx.diagnosticOnly ? diagnosticHome : auditContext)(ctx.workspace,ctx.state)
    return fresh.layout === ctx.layout && fresh.key === ctx.key && fresh.configHash === ctx.configHash &&
      (!fingerprint || (await privateInputs(fresh)).fingerprint === fingerprint)
  } catch { return false }
}
