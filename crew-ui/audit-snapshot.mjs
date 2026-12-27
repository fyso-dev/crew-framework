// Compare raw blobs with both HEAD and the index. Even "git status" can run a
// project's clean filter. Never check out a tree, read through links or pass
// the operator's environment to Git.
import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {constants} from 'node:fs'
import {access,lstat,open,opendir,realpath} from 'node:fs/promises'
import {join, sep} from 'node:path'
import {promisify} from 'node:util'
import {readEvidenceFile} from './delivery-evidence.mjs'
import {standardFile,standardSettings} from './audit-standard.mjs'
import {hasInlineRustTest} from './audit-stack.mjs'
import {auditContext,checkSource,privateInputs} from './audit-context.mjs'

const execute = promisify(execFile)
const maxFiles = 20000, maxBytes = 512 * 1024 * 1024
const decode = buffer => new TextDecoder('utf8',{fatal:true}).decode(buffer)
const stop = reason => { throw Object.assign(Error('Unavailable snapshot'),{reason}) }
const stat = path => lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error })
const gitEnvironment = {
  PATH:'/usr/bin:/bin', LC_ALL:'C', GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null',
  GIT_TERMINAL_PROMPT:'0', GIT_ALLOW_PROTOCOL:'', GIT_NO_LAZY_FETCH:'1', GIT_NO_REPLACE_OBJECTS:'1',
  GIT_OPTIONAL_LOCKS:'0', GIT_ATTR_NOSYSTEM:'1',
}

async function gitReader(root, deadline) {
  const metadata = await stat(join(root,'.git'))
  if (metadata?.isFile()) stop('linked-worktree')
  if (!metadata?.isDirectory()) stop('git-directory-required')
  for (const name of ['config','config.worktree','HEAD','index','objects','objects/info','objects/info/alternates',
    'commondir','refs','refs/heads','packed-refs','info','info/exclude']) {
    const info = await stat(join(root,'.git',name))
    if (info?.isSymbolicLink() || (info && ['objects/info/alternates','commondir','config.worktree'].includes(name)))
      stop('unsupported-git-layout')
  }
  const config = await readEvidenceFile(root,['.git','config'])
  if (!config || /^\s*\[\s*include/im.test(config)) stop('unsupported-git-layout')
  let git
  for (const path of ['/usr/bin/git','/usr/local/bin/git','/opt/homebrew/bin/git']) {
    try {
      const binary = await realpath(path)
      if (binary.startsWith(root+sep)) continue
      await access(binary,constants.X_OK)
      git = binary
      break
    } catch { /* Try the next system installation. */ }
  }
  if (!git) stop('git-unavailable')
  return async (...args) => {
    const timeout = Math.min(deadline - Date.now(),3000)
    if (timeout <= 0) stop('limit')
    const {stdout} = await execute(git, [
      '--git-dir=.git','--work-tree=.','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',
      '-c','core.untrackedCache=false','-c','core.excludesFile=/dev/null','-c','protocol.allow=never',...args,
    ], {cwd:root,env:gitEnvironment,timeout,maxBuffer:4*1024*1024,encoding:'buffer'})
    return decode(stdout)
  }
}

export async function auditHead(workspace) {
  try {
    const git = await gitReader(await realpath(workspace),Date.now()+1500)
    const sha = (await git('rev-parse','--verify','HEAD^{commit}')).trim()
    if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) return sha
  } catch { /* No verified Git revision. */ }
  return null
}

const inputs = new Set([standardFile,'.crew/config.json'])
const buildFiles = new Set(['GNUmakefile','makefile','Makefile','justfile','Justfile','.justfile',
  '.gitlab-ci.yml','.circleci/config.yml'])
const retain = /^(?:AGENTS\.md|CLAUDE\.md|\.mcp\.json|package\.json|\.crew\/(?:config\.json|workflow\.json|flows\.json|goal\.md|purpose\.md|agents\/[\w.-]+\.md)|core\/(?:AGENTS|constitution|delegation|roles\/(?:system|SOUL))\.md|(?:docs\/)?(?:PRODUCT|DESIGN|SECURITY|CONTRIBUTING)\.md|\.github\/workflows\/[^/]+\.ya?ml)$/

// Ignored roles or policies can change what Crew launches. Never silently
// evaluate a different graph, or read private overrides to make one fit.
async function checkConfiguration(root,files) {
  if (!(await stat(join(root,'.crew')))?.isDirectory()) stop('unsupported-state')
  for (const path of ['AGENTS.md','.crew/config.json','.crew/goal.md','.crew/purpose.md','.crew/workflow.json','.crew/flows.json']) {
    if (!files.has(path) && await stat(join(root,path))) stop('unversioned-configuration')
  }
  const dir = join(root,'.crew','agents')
  const info = await stat(dir)
  if (!info) return
  if (!info.isDirectory()) stop('unsafe-path')
  let count = 0
  for await (const file of await opendir(dir)) {
    if (++count > 2000) stop('limit')
    if (file.name !== 'tool-maker.md' && /^[\w.-]+\.md$/.test(file.name) && !files.has('.crew/agents/'+file.name))
      stop('unversioned-configuration')
  }
}

async function readBlob(root, file, mode, oid, budget) {
  const path = join(root,file)
  const parts = file.split('/')
  if (parts.some(p => !p || p === '.' || p === '..' || p === '.git')) stop('unsafe-path')
  let parent = root
  for (const part of parts.slice(0,-1)) {
    parent = join(parent,part)
    if (!budget.directories.has(parent)) {
      if (!(await stat(parent))?.isDirectory()) stop('dirty')
      budget.directories.add(parent)
    }
  }
  const info = await stat(path)
  if (!info) stop('dirty')
  if (!info.isFile() || info.nlink !== 1 || await realpath(path) !== path) stop('unsafe-path')
  if (Boolean(info.mode & 0o100) !== (mode === '100755')) stop('dirty')
  if (info.size > 32*1024*1024 || (budget.bytes += info.size) > maxBytes) stop('limit')
  const fd = await open(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = await fd.stat()
    if (!opened.isFile() || opened.ino !== info.ino || opened.dev !== info.dev) stop('changed')
    const bytes = Buffer.alloc(info.size+1)
    let offset = 0
    while (offset < bytes.length) {
      const {bytesRead} = await fd.read(bytes,offset,bytes.length-offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    const content = bytes.subarray(0,offset)
    const hash = createHash(oid.length === 40 ? 'sha1' : 'sha256').update('blob '+offset+'\0').update(content).digest('hex')
    if (hash !== oid) stop('dirty')
    budget.verified.set(path,info)
    if (!retain.test(file) && !inputs.has(file) && !buildFiles.has(file)) {
      if (!offset) return ''
      if (budget.requested.has(file)) {
        if (offset > 262144) return null
        try { return decode(content) } catch { return null }
      }
      return file.endsWith('.rs') && hasInlineRustTest(content) ? '#[test]' : null
    }
    if (file === '.crew/goal.md' && info.mode & 0o002) return null
    if (offset > 262144 || (budget.text += offset) > 4*1024*1024) stop('limit')
    return decode(content)
  } finally { await fd.close() }
}

// Only return content after the complete comparison. Unknown is different
// from a dirty checkout, and neither provides a basis for findings.
export async function readSnapshot(workspace,state = join(workspace,'.crew')) {
  let sha = null, context
  try {
    if (state === join(workspace,'.crew') && (await stat(join(workspace,'.git')))?.isFile())
      stop('linked-worktree')
    context = await auditContext(workspace,state)
    const root = context.workspace
    if (context.pin) await checkSource(root)
    const deadline = Date.now()+20000
    const git = await gitReader(root,deadline)
    const head = async () => (await git('rev-parse','--verify','HEAD^{commit}')).trim()
    const revision = await head()
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)) stop('no-head')
    sha = revision
    if (context.pin && context.pin.sha !== sha) stop('different-head')
    if (context.layout === 'separate' && await stat(join(root,'.crew'))) stop('ambiguous-state')
    const tree = (await git('ls-tree','-rz',sha)).split('\0').filter(Boolean)
    if (tree.length > maxFiles) stop('limit')
    const entries = tree.map(row => {
      const match = /^(100644|100755) blob ([0-9a-f]+)\t(.+)$/s.exec(row)
      if (!match) stop('unsupported-entry')
      return match.slice(1)
    })
    const index = entries.map(([mode,oid,file]) => mode+' '+oid+' 0\t'+file+'\0').join('')
    const checkIndex = async () => {
      if (await git('ls-files','--stage','-z') !== index ||
          await git('ls-files','--others','--exclude-standard','--directory','--no-empty-directory','-z')) stop('dirty')
    }
    await checkIndex()
    const files = new Map(), budget = {directories:new Set(),verified:new Map(),bytes:0,text:0,requested:new Set()}
    const load = async ([mode,oid,file]) => {
      if (Date.now() >= deadline) stop('limit')
      return [file,await readBlob(root,file,mode,oid,budget)]
    }
    for (const entry of entries) {
      if (inputs.has(entry[2])) files.set(...await load(entry))
    }
    if (context.layout === 'separate') {
      const privateState = await privateInputs(context)
      context.fingerprint = privateState.fingerprint
      for (const [file,content] of privateState.files) files.set(file,content)
    }
    // At most 50 extra text blobs of 256 KiB. Only verified tree entries
    // can supply evidence. Never resolve a declared path on the filesystem.
    for (const e of standardSettings(files).own.values()) {
      if (e.says.length) budget.requested.add(e.file)
    }
    const rest = entries.filter(([, ,file]) => !inputs.has(file))
    for (let i=0; i<rest.length; i+=4) {
      const chunk = await Promise.all(rest.slice(i,i+4).map(load))
      for (const [file,value] of chunk) files.set(file,value)
    }
    const remote = Boolean((await git('remote')).trim())
    if (context.layout !== 'separate') await checkConfiguration(root,files)
    for (const [path,info] of budget.verified) {
      if (Date.now() >= deadline) stop('limit')
      const current = await stat(path)
      if (current?.ino !== info.ino || current.dev !== info.dev || current.ctimeMs !== info.ctimeMs) stop('changed')
    }
    await checkIndex()
    if (await head() !== sha) stop('changed')
    return {snapshot:{sha,clean:true},files,remote,root,context}
  } catch (error) {
    return {snapshot:{sha,clean:error.reason === 'dirty' ? false : null,reason:error.reason ?? 'unavailable'},context}
  }
}

// A local observation must never turn into a tracked file or dirty a project.
export async function mayRecord(workspace,sha,names) {
  try {
    const git = await gitReader(await realpath(workspace),Date.now()+1500)
    const files = names.map(name => '.crew/optimization/'+name)
    const ignored = new Set((await git('check-ignore','--',...files)).split('\n'))
    if (!files.every(file => ignored.has(file))) return false
    if (await git('ls-tree','-r','--name-only','HEAD','--',...files)) return false
    return (await git('rev-parse','--verify','HEAD^{commit}')).trim() === sha
  } catch { return false }
}
