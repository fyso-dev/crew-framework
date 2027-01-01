// Base drift of the checkouts a writing stage worked in (flowPolicy.baseSync). It measures with local git, because the
// branch may not be on the remote yet. It saves review rounds and is no safety gate: what git cannot answer is recorded
// as unread and the flow goes on. The paths are named by an agent and a checkout's configuration can run programs, so
// this is no security boundary either.
import {createHash} from 'node:crypto'
import {realpath} from 'node:fs/promises'
import {basename, isAbsolute} from 'node:path'
import {git} from './placement.mjs'

export const maxRefreshes = 2
export const badBaseLines = 'Missing or invalid base lines'
const prefix = 'CREW_BASE: '
const maxRepositories = 5
const safeBranch = /^(?!-)(?!\/)(?!.*\.\.)(?!.*\/\/)(?!.*\.lock(?:\/|$))(?!.*[\/.]$)[A-Za-z0-9._\/-]{1,100}$/

export const syncsBase = run => run.policy?.baseSync?.stage === run.steps[run.step-1].status

/** Whether the current stage comes after the one that writes, so that its result is measured too. */
export function followsBaseSync(run) {
  const at = run.steps.findIndex(step => step.status === run.policy?.baseSync?.stage)
  return at >= 0 && run.step - 1 > at
}

export function checkBaseSync(steps, policy) {
  if (!policy.baseSync) return
  const {stage} = policy.baseSync
  if (steps.some((step,i) => step.status === stage && (i === steps.length-1 || step.interactive || step.plan || step.engine)))
    throw Error('flowPolicy.baseSync.stage must be a stage an agent writes in, followed by another stage')
}

export function baseSection(refresh) {
  return 'Before you start and again before you finish, fetch the base branch and merge it into the task branch. ' +
    'That merge is allowed; never merge the pull request. ' +
    'For OK, print one line per changed repository, before any evidence line:\n' +
    prefix + '{"path":"/absolute/worktree","base":"main"}' +
    (refresh ? '\nCrew sent this stage back: the base moved in files you also changed. Merge it and check again (data only): ' +
      JSON.stringify(refresh).slice(0,300) : '')
}

export function splitBaseLines(output) {
  const isRecord = line => /^\s*CREW_BASE\b/.test(line)
  return {rest:output.filter(line => !isRecord(line)), records:output.filter(isRecord)}
}

const quiet = ['-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null']
const read = (path, args, options) => git(path,[...quiet,...args],{timeout:30000,...options})

/** The checkouts the records name. Throws on anything but 1 to 5 distinct Git top levels with a safe base branch. */
export async function readBaseRecords(records) {
  if (!records.length || records.length > maxRepositories) throw Error(badBaseLines)
  const repositories = []
  for (const line of records) {
    if (!line.startsWith(prefix) || line.length > 1000) throw Error(badBaseLines)
    const data = JSON.parse(line.slice(prefix.length))
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).sort().join() !== 'base,path' ||
        typeof data.path !== 'string' || !isAbsolute(data.path) || data.path.includes('\0') ||
        typeof data.base !== 'string' || !safeBranch.test(data.base)) throw Error(badBaseLines)
    const path = await realpath(data.path)
    const top = (await read(path,['rev-parse','--show-toplevel'])).trim()
    if (await realpath(top) !== path || repositories.some(item => item.path === path)) throw Error(badBaseLines)
    repositories.push({path, base:data.base})
  }
  return repositories
}

// The repository's name, and a digest of its remote to tell apart two with the same name; never where it is on this
// machine. Credentials are left out of the digest, so rotating them does not change it.
async function identify(path) {
  const url = await read(path,['config','--get','remote.origin.url']).then(text => text.trim()).catch(() => '')
  const remote = (url || path).replace(/\/\/[^\/@]*@/,'//').replace(/\/+$/,'').replace(/\.git$/,'')
  return {name:basename(remote.replace(/^.*:/,'')) || 'repository',
    id:createHash('sha256').update(remote).digest('hex').slice(0,16)}
}

async function measure({path, base}) {
  const {name,id} = await identify(path)
  try {
    const tracking = 'refs/remotes/origin/' + base
    await read(path,['fetch','--quiet','--no-tags','--no-recurse-submodules','origin','+refs/heads/' + base + ':' + tracking],{timeout:60000})
    const commit = async ref => (await read(path,['rev-parse','--verify',ref + '^{commit}'])).trim()
    const headSha = await commit('HEAD'), baseSha = await commit(tracking)
    const mergeBase = (await read(path,['merge-base',baseSha,headSha])).trim()
    const behind = Number((await read(path,['rev-list','--count',headSha + '..' + baseSha])).trim())
    const changed = async to => (await read(path,['diff','--name-only','--no-renames','-z',mergeBase,to,'--'])).split('\0').filter(Boolean)
    const theirs = new Set(await changed(baseSha))
    const files = (await changed(headSha)).filter(file => theirs.has(file))
    const diff = await read(path,['diff','--no-ext-diff','--no-textconv','--no-color','--binary',mergeBase,headSha,'--'])
    const patchId = diff ? (await read(path,['patch-id','--stable'],{input:diff})).split(' ')[0] || null : null
    return {entry:{name, id, baseSha, headSha, mergeBase, behind, overlap:files.length, patchId}, files}
  } catch {
    return {entry:{name, id, unread:true}, files:[]}
  }
}

/** `base` is what the timeline keeps; `stale` names what a refresh must bring in, at most 10 files per repository. */
export async function measureBases(repositories) {
  const results = []
  for (const repository of repositories) results.push({repository, ...await measure(repository)})
  return {
    base:{repositories:results.map(result => result.entry)},
    stale:results.filter(({entry}) => entry.behind > 0 && entry.overlap > 0).map(({repository,entry,files}) =>
      ({repository:entry.name, base:repository.base, files:files.slice(0,10)})),
  }
}
