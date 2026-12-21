// Resolve only adapter-owned checkouts. Never accept a path or execute a ref supplied by a worker.
import {execFile} from 'node:child_process'
import {lstat, readdir, realpath} from 'node:fs/promises'
import {basename, join} from 'node:path'
import {promisify} from 'node:util'
import {contained} from './launch-adapters.mjs'
import {reservedAdapters, resolveProjectAdapter} from './launch.mjs'

const execute = promisify(execFile)
const invalid = () => Object.assign(Error('Approval HEAD changed or target ambiguous'),{code:'approval_head',status:409})
const part = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/

async function git(cwd,...args) {
  const {stdout} = await execute('git',args,{cwd,timeout:3000,maxBuffer:16384,
    env:{PATH:process.env.PATH,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
      GIT_NO_REPLACE_OBJECTS:'1',GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0'}})
  return stdout.trimEnd()
}

function parseTarget(task,target) {
  if (typeof task !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(task) ||
      typeof target !== 'string' || !target || target.length > 300 || /[\s\x00-\x1f]/.test(target)) throw invalid()
  if (target === task) return null
  if (target.startsWith(task+'@')) target = target.slice(task.length+1)
  const scoped = target.includes(':')
  const cut = target.indexOf(scoped ? ':' : '/')
  const names = target.slice(0,cut).split('/')
  const branch = target.slice(cut+1)
  if (cut <= 0 || names.length !== (scoped ? 2 : 1) || !names.every(name => part.test(name)) ||
      !branch || branch.startsWith('-') || branch.includes(':')) throw invalid()
  return {repo:names.join('/'),scoped,branch}
}

async function origin(dir) {
  let url
  try { url = await git(dir,'config','--get-all','remote.origin.url') }
  catch (error) { if (error.code === 1) return null; throw error }
  const match = /^(?:(?:https?|ssh|git):\/\/(?:[^/@\s]+@)?[^/\s]+\/|(?:[\w.-]+@)?[\w.-]+:)([\w.-]+)\/([\w.-]+)$/.exec(url)
  if (!match) throw invalid()
  return match[1]+'/'+match[2].replace(/\.git$/,'')
}

async function checkouts(root) {
  const result = []
  // Direct subrepos and one grouping directory (e.g. packages/web). Never descend into dependency trees.
  const visit = async (dir,depth) => {
    const marker = await lstat(join(dir,'.git')).catch(error => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (marker) {
      if (!(marker.isFile() || marker.isDirectory()) || result.length >= 64) throw invalid()
      result.push(dir)
    }
    if (depth === 2) return
    for (const item of await readdir(dir,{withFileTypes:true})) {
      if (!item.isDirectory() || item.name.startsWith('.') || item.name === 'node_modules') continue
      await visit(join(dir,item.name),depth+1)
    }
  }
  await visit(root,0)
  return result
}

export async function verifyApprovalHead({workspace,task,target,commit,adapter = 'generic'}) {
  try {
    if (typeof commit !== 'string' || !/^[a-f0-9]{40}$/i.test(commit)) throw invalid()
    commit = commit.toLowerCase()
    const spec = parseTarget(task,target)
    const state = join(workspace,'.crew')
    const adapters = await reservedAdapters({adapter})
    const owner = await resolveProjectAdapter({adapters,state,session:task})
    if (owner.id !== adapter) throw invalid()
    const {root} = await owner.target({workspace,state,scope:task})
    if (await contained(await realpath(workspace),root,'Approval repository') !== root) throw invalid()
    const matches = []
    for (const dir of await checkouts(root)) {
      if (spec) {
        const remote = await origin(dir)
        if ((spec.scoped ? remote : basename(remote ?? dir)) !== spec.repo) continue
        if (await git(dir,'symbolic-ref','--quiet','HEAD') !== 'refs/heads/'+spec.branch) continue
      }
      matches.push(dir)
    }
    if (matches.length !== 1) throw invalid()
    const [dir] = matches
    if (await realpath(dir) !== dir || await realpath(await git(dir,'rev-parse','--show-toplevel')) !== dir ||
        await git(dir,'rev-parse','--verify','HEAD^{commit}') !== commit) throw invalid()
    return commit
  } catch { throw invalid() }
}
