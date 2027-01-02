// A portable description, not a source of execution authority. Native Crew
// files are proposals; importing never writes to an initialized project's state.
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { validateConfig } from './project.mjs'
import { parseRepositoryDefinitions } from '../crew-ui/repository-plan.mjs'
import { flowDefinition, validateFlowSteps } from '../crew-ui/flows.mjs'
import { workflow } from '../crew-ui/task-status.mjs'
import { taskPolicy } from '../factory/src/inbox.js'
import { readsSecrets, redact } from '../crew-ui/redact.mjs'

const VERSION = 1
const MAX = 1024 * 1024
const files = ['config.json', 'repositories.json', 'workflow.json', 'flows.json', 'factory.json']
const resourceDirectories = ['agents', 'skills', 'factory-prompts']
const profileConfigFields = ['name', 'framework', 'purpose', 'retention', 'evolution']
const evolutionFields = ['model', 'visualQaModel']
// These settings may grant execution rights, or influence identity/billing.
// Local policy is never imported as authority. Omissions are always explicit.
const privateWorkflowFields = ['taskCommands', 'localStages']
const privateFlowPolicyFields = ['agentCommands', 'approvalActions', 'authorization']
const privateFactoryFields = ['ticketOverrides']
const forbiddenKeys = /^(?:password|passwd|pwd|secret|secrets|token|api[_-]?key|access[_-]?key|private[_-]?key|credential(?:s)?|cookie|authorization|auth|permissions?|agentCommands|taskCommands|approvalActions|localStages|ticketOverrides|stewardSessions|revokedLessons)$/i
const reserved = new Set(['__proto__', 'prototype', 'constructor'])
const plain = value => !!value && typeof value === 'object' && !Array.isArray(value)
const safeName = name => typeof name === 'string' && /^[a-zA-Z0-9][\w.-]{0,79}$/.test(name) && !reserved.has(name)
const identifier = /^([a-zA-Z0-9][\w.-]{0,79})(?:\.md)$/
const resourceName = value => {
  if (value === 'purpose.md') return true
  const [dir, name, extra] = typeof value === 'string' ? value.split('/') : []
  return extra === undefined && resourceDirectories.includes(dir) && identifier.test(name ?? '') &&
    (dir !== 'factory-prompts' || ['scope.md','plan.md','worker.md','review.md'].includes(name))
}

function refuse(message) { throw Error('Project profile: ' + message) }
function ownKeys(value, allowed, label) {
  if (!plain(value) || Object.keys(value).some(key => !allowed.includes(key))) refuse('Unsupported ' + label)
}
function optionalStat(path) {
  try { return lstatSync(path) }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
}
function directory(path, optional = false) {
  const info = optionalStat(path)
  if (!info && optional) return null
  if (!info?.isDirectory() || info.isSymbolicLink() || realpathSync(path) !== resolve(path))
    refuse('Expected a real directory')
  return path
}
function readPlain(path, optional = false, limit = MAX) {
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    if (!info.isFile() || info.nlink !== 1 || info.size > limit) refuse('Unsafe or oversized file')
    const buffer = Buffer.alloc(limit + 1)
    let offset = 0
    while (offset < buffer.length) {
      const size = readSync(fd,buffer,offset,buffer.length - offset,null)
      if (!size) break
      offset += size
    }
    if (offset > limit) refuse('Oversized file')
    return buffer.toString('utf8',0,offset)
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null
    // Never copy an external filename or parser detail into profile output.
    refuse('Could not read a regular configuration file')
  } finally { if (fd !== undefined) closeSync(fd) }
}
function json(raw, label) {
  try { return JSON.parse(raw) } catch { refuse('Invalid JSON in ' + label) }
}

// Scan a display-equivalent copy only. Markdown/HTML quoting, URI escapes
// and full-width punctuation must not hide an ordinary filesystem reference.
function scanText(value) {
  let text = value.normalize('NFKC')
  const entities = {amp:'&',sol:'/',frasl:'/',bsol:'\\',colon:':',period:'.',quot:'"',apos:"'",lt:'<',gt:'>',grave:'`',tilde:'~',nbsp:' ',tab:'\t',newline:'\n'}
  for (let i=0; i<2; i++) text = text
    .replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (match,key) => {
      if (key[0] !== '#') return Object.hasOwn(entities,key.toLowerCase()) ? entities[key.toLowerCase()] : match
      const point = /^#x/i.test(key) ? parseInt(key.slice(2),16) : Number(key.slice(1))
      return point <= 0x10ffff ? String.fromCodePoint(point) : match
    })
    .replace(/%([0-9a-f]{2})/gi,(match,hex) => {
      const code = parseInt(hex,16)
      return (code >= 0x20 && code <= 0x7e) || (code >= 9 && code <= 13) ? String.fromCharCode(code) : match
    })
  return text
}

// Token boundaries deliberately are not limited to shell quotes: Markdown
// backticks, brackets, pipes, XML attributes, typographic quotes and newlines
// all delimit path references. Relative path segments and globs remain valid.
function localPath(text) {
  if (/(?:^|[\s"'\x60(])(?:~|[/\\])(?=$|[\s"'\x60)])/u.test(text) || /\bfile:\s*(?:[\\/]|%)/i.test(text) ||
      /(?:^|[^\p{L}\p{N}_.@/\\*+-])(?:~[\w.-]*[\\/]|[a-z]:[\\/]|(?:\$\{?(?:HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA)\}?|%\b(?:USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA)\b%|\$\{?env:(?:USERPROFILE|HOME|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA)\}?)(?=$|[^\p{L}\p{N}_]))/iu.test(text) ||
      /(?:^|[^\p{L}\p{N}_.@*+-])\.\.(?:[/\\]|$)/u.test(text) ||
      /(?:^|\s)-(?:I|L|F)[/\\]/.test(text)) return true
  // A Markdown emphasis pair can also delimit an absolute path. Do not
  // mistake a glob such as **/src/** for an emphasized absolute path.
  if (/(?:^|[^\p{L}\p{N}_.@/\\*+-])(\*{1,3}|_{1,3})(?:[/\\]|~[\w.-]*[/\\]|[a-z]:[/\\])[^\s*]*[^\s*/\\]\1(?=$|[^\p{L}\p{N}_])/iu.test(text)) return true
  const roots = /(^|[^\p{L}\p{N}_.@/\\*+-])([/\\]{1,2})(?=\S|$)/gu
  for (const match of text.matchAll(roots)) {
    const index = match.index + match[1].length
    const prefix = text.slice(Math.max(0,index-16),index)
    const suffix = text.slice(index,index+32)
    // Ordinary network URL links are not local paths. Do not exempt file:
    // or a URL query parameter containing a separate absolute path token.
    if (match[2] === '//' && /\b(?:https?|ssh|git|ftp):$/i.test(prefix)) continue
    // HTML closing tags and Markdown punctuation escapes are not paths.
    if (match[1] === '<' && /^\/(?:a|b|blockquote|code|div|em|h[1-6]|i|li|ol|p|pre|span|strong|table|tbody|td|th|thead|tr|ul)>/i.test(suffix)) continue
    if (match[2] === '\\' && /^[\\][!"#$&'()*+,\-.:;<=>?@[\]^_`{|}~]/.test(suffix)) continue
    return true
  }
  return false
}

// Fail closed for recognizable credentials, absolute filesystem references and
// secret files. No heuristic proves arbitrary prose contains no secret: the
// artifact remains private and requires review before sharing or activation.
function scan(value, depth = 0) {
  if (depth > 24) refuse('Configuration nesting too deep')
  if (typeof value === 'string') {
    const text = scanText(value)
    // Expand the shared secret-source scanner's token delimiters to Markdown,
    // typographic quoting and Windows separators, without rewriting output.
    const delimited = text.replace(/[`“”‘’«»()[\]{}<>|;,*]/gu,' ').replace(/\\/g,'/')
    if (redact(value) !== value || redact(text) !== text || readsSecrets(delimited) ||
      /(?:^|[^\p{L}\p{N}_.@-])--(?:password|passwd|token|secret|api[-_]?key|access[-_]?key|client[-_]?secret|credential(?:s)?|user)(?=$|[=\s"'\x60)>\]};,])/iu.test(text) ||
      localPath(text) ||
      /[\u0000-\u0008\u000b-\u001f\u007f]/.test(text))
      refuse('Recognizable secret or machine-specific path; remove it before exporting')
  } else if (Array.isArray(value)) {
    if (value.length > 2048) refuse('Configuration list too large')
    value.forEach(item => scan(item, depth + 1))
  } else if (plain(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (reserved.has(key) || forbiddenKeys.test(key)) refuse('Local authority or credential field is not portable')
      scan(key, depth + 1)
      scan(item, depth + 1)
    }
  } else if (value !== null && typeof value !== 'boolean' && !Number.isFinite(value)) refuse('Unsupported value')
}
function omit(object, field, label, notes) {
  if (plain(object) && Object.hasOwn(object, field)) {
    delete object[field]
    notes.add(label)
  }
}

function portableConfig(config, notes) {
  if (!plain(config)) refuse('Invalid project config')
  if (Object.keys(config).some(key => !profileConfigFields.includes(key))) notes.add('config.json: local or unsupported settings')
  const result = Object.fromEntries(Object.entries(config).filter(([key]) => profileConfigFields.includes(key)))
  if (plain(result.evolution)) {
    if (Object.keys(result.evolution).some(key => !evolutionFields.includes(key))) notes.add('config.json: local evolution settings')
    result.evolution = Object.fromEntries(Object.entries(result.evolution).filter(([key]) => evolutionFields.includes(key)))
  }
  return result
}

function portableWorkflow(config, notes) {
  if (!plain(config)) refuse('Invalid workflow config')
  const result = structuredClone(config)
  for (const field of privateWorkflowFields) omit(result, field, 'workflow.json: ' + field, notes)
  for (const field of privateFlowPolicyFields) omit(result.flowPolicy, field, 'workflow.json: flowPolicy.' + field, notes)
  return result
}

function portableFactory(config, notes) {
  if (!plain(config)) refuse('Invalid Factory config')
  const result = structuredClone(config)
  for (const field of privateFactoryFields) omit(result, field, 'factory.json: ' + field, notes)
  // Plan approval is local authority at every level that accepts it.
  const repositories = plain(result.repositories) ? Object.values(result.repositories) : []
  for (const policy of [result, ...repositories])
    for (const owner of [policy, policy?.pullRequest]) omit(owner, 'planApproval', 'factory.json: planApproval', notes)
  return result
}

function validateFactory(config, flow) {
  ownKeys(config, ['task', 'pullRequest', 'repositories', 'defaultRepository', 'defaultFlow', 'factoryOnly'], 'Factory settings')
  if (config.factoryOnly !== undefined && typeof config.factoryOnly !== 'boolean') refuse('Invalid factoryOnly')
  const policy = value => {
    ownKeys(value, ['task','pullRequest'], 'Factory repository policy')
    const hasTask = Object.hasOwn(value,'task')
    const hasPullRequest = Object.hasOwn(value,'pullRequest')
    if (!hasTask && !hasPullRequest) refuse('Missing Factory task or pull request policy')
    const validTask = task => {
      ownKeys(task, ['scope','files','setup','checks','workflow','persistCodexSessions','rolePrompts','context','compressContext','pullRequest'], 'Factory task')
      if (task.workflow) ownKeys(task.workflow, ['mode','worker','maxAttempts','blocks','flow'], 'Factory workflow')
      // Native taskPolicy is pure: it validates declarations without running checks or using credentials.
      taskPolicy(task)
    }
    if (hasTask) validTask(value.task)
    if (hasPullRequest) {
      ownKeys(value.pullRequest, ['task'], 'Factory validation policy')
      validTask(value.pullRequest.task)
      if (!value.pullRequest.task.pullRequest) refuse('Missing pull request policy')
    }
  }
  if (config.repositories !== undefined) {
    if (!plain(config.repositories) || !Object.keys(config.repositories).length || Object.hasOwn(config,'task') || Object.hasOwn(config,'pullRequest'))
      refuse('Invalid Factory repository policies')
    for (const [name, value] of Object.entries(config.repositories)) {
      if (!name.split('/').every(safeName)) refuse('Invalid Factory repository key')
      policy(value)
    }
    if (config.defaultRepository !== undefined && !Object.hasOwn(config.repositories, config.defaultRepository))
      refuse('Unknown Factory default repository')
  } else {
    policy(Object.fromEntries(Object.entries(config).filter(([name]) => ['task','pullRequest'].includes(name))))
    if (config.defaultRepository !== undefined) refuse('Default repository needs repository policies')
  }
  if (config.defaultFlow !== undefined && (!safeName(config.defaultFlow) || !Object.hasOwn(flow,config.defaultFlow)))
    refuse('Unknown Factory default flow')
}

const supportedOmissions = [
  'config.json: local or unsupported settings', 'config.json: local evolution settings',
  ...privateWorkflowFields.map(field => 'workflow.json: ' + field),
  ...privateFlowPolicyFields.map(field => 'workflow.json: flowPolicy.' + field),
  ...privateFactoryFields.map(field => 'factory.json: ' + field),
  'factory.json: planApproval',
  ...resourceDirectories.map(name => name + ': unsupported resources'),
  'local automation, tracker, permissions, evidence and runtime are not included',
]

export function validateProfile(profile, framework) {
  ownKeys(profile, ['version','framework','configuration','resources','omissions'], 'profile')
  if (profile.version !== VERSION || profile.framework !== framework) refuse('Incompatible profile or framework version')
  ownKeys(profile.configuration, files, 'configuration files')
  if (!Object.values(profile.configuration).every(plain)) refuse('Invalid configuration document')
  const config = profile.configuration['config.json']
  ownKeys(config, profileConfigFields, 'project settings')
  if (config.evolution !== undefined) ownKeys(config.evolution, evolutionFields, 'evolution settings')
  try { validateConfig(config, 'config.json') } catch { refuse('Invalid native config.json') }
  if (config.framework !== framework) refuse('Incompatible native project version')
  if (!plain(profile.resources) || Object.keys(profile.resources).length > 100 ||
      !Object.entries(profile.resources).every(([name,value]) => resourceName(name) && typeof value === 'string' && Buffer.byteLength(value) <= 65536))
    refuse('Invalid resource name or size')
  const names = new Set()
  for (const key of Object.keys(profile.resources)) {
    if (names.has(key.toLowerCase())) refuse('Colliding resource paths')
    names.add(key.toLowerCase())
  }
  if (!Array.isArray(profile.omissions) || new Set(profile.omissions).size !== profile.omissions.length ||
      !profile.omissions.every(value => supportedOmissions.includes(value)))
    refuse('Invalid omissions')
  // Omitted fields are described by fixed labels, not copied values.
  scan(profile.configuration)
  scan(profile.resources)
  let repos = [], definitions = {}, policy
  try {
    if (profile.configuration['repositories.json']) repos = parseRepositoryDefinitions(profile.configuration['repositories.json'])
    const flows = profile.configuration['flows.json'] ?? {}
    if (!plain(flows)) refuse('Invalid flow definitions')
    definitions = Object.fromEntries(Object.entries(flows).map(([name,spec]) => {
      if (!safeName(name)) refuse('Invalid flow name')
      return [name,flowDefinition(name,spec)]
    }))
    policy = workflow(profile.configuration['workflow.json'] ?? {}, null,
      Object.values(definitions).some(def => def.steps.some(step => step.status === 'design')))
    const roles = [...new Set(Object.values(definitions).flatMap(def => def.steps.map(step => step.agent)))]
    for (const def of Object.values(definitions)) validateFlowSteps(def.steps,roles,policy)
    if (profile.configuration['factory.json']) validateFactory(profile.configuration['factory.json'],definitions)
  } catch { refuse('Invalid native repo, flow, workflow or Factory declaration') }
  if (Buffer.byteLength(JSON.stringify(profile,null,2) + "\n") > MAX) refuse('Profile too large')
  return {repos,definitions,policy}
}

function projectState(root, optional = false) {
  directory(root)
  return directory(join(root,'.crew'),optional)
}

export function exportProfile(root, framework) {
  const state = projectState(root)
  const omissions = new Set([supportedOmissions.at(-1)])
  const configuration = {}
  for (const file of files) {
    const raw = readPlain(join(state,file), file !== 'config.json')
    if (raw === null) continue
    const value = json(raw,file)
    configuration[file] = file === 'config.json' ? portableConfig(value,omissions) :
      file === 'workflow.json' ? portableWorkflow(value,omissions) :
      file === 'factory.json' ? portableFactory(value,omissions) : value
  }
  const resources = {}
  const purpose = readPlain(join(state,'purpose.md'),true,65536)
  if (purpose !== null) resources['purpose.md'] = purpose
  for (const name of resourceDirectories) {
    const path = directory(join(state,name),true)
    if (!path) continue
    for (const entry of readdirSync(path).sort()) {
      const key = name + '/' + entry
      // The built-in tool-maker will be regenerated by init, not imported as a custom role.
      if (key === 'agents/tool-maker.md') continue
      if (!resourceName(key)) {
        omissions.add(name + ': unsupported resources')
        continue
      }
      resources[key] = readPlain(join(path,entry),false,65536)
    }
  }
  const profile = {version:VERSION, framework, configuration, resources, omissions:[...omissions].sort()}
  validateProfile(profile,framework)
  return profile
}

/** Local repository binding file is a dictionary of repository name to
 * relative checkout directory (or null). It never travels as part of the
 * exported profile, and arbitrary absolute source paths are refused. */
function bind(profile, repos, bindings) {
  if (!plain(bindings) || Object.keys(bindings).some(name => !repos.some(row => row.repo === name)))
    refuse('Unknown repository binding')
  const config = structuredClone(profile.configuration)
  if (config['repositories.json']) {
    // Keep native optional fields exactly as declared. The parser supplies
    // effective defaults for validation and preview, not for materialization.
    const bound = config['repositories.json'].repositories.map(row =>
      Object.hasOwn(bindings,row.repo) ? {...row,path:bindings[row.repo]} : row)
    scan(bound)
    parseRepositoryDefinitions({repositories:bound})
    config['repositories.json'] = {repositories:bound}
  }
  return config
}

function collision(state, name, proposed, isResource) {
  if (!state) return 'new'
  if (isResource && !directory(join(state,dirname(name)),true)) return 'new'
  const raw = readPlain(join(state,name),true)
  if (raw === null) return 'new'
  if (isResource) return raw === proposed ? 'same' : 'conflict'
  try {
    const current = json(raw,name)
    if (name === 'repositories.json') {
      // An omitted requireCurrentBase and an explicit true have the same
      // effective native policy; false or a changed checkout is a conflict.
      return isDeepStrictEqual(parseRepositoryDefinitions(current),parseRepositoryDefinitions(proposed)) ? 'same' : 'conflict'
    }
    return isDeepStrictEqual(current,proposed) ? 'same' : 'conflict'
  }
  catch { return 'conflict' }
}

export function previewProfile(root, framework, profile, bindings = {}) {
  const {repos,definitions} = validateProfile(profile,framework)
  const configuration = bind(profile,repos,bindings)
  const state = projectState(root,true)
  const changes = [
    ...Object.entries(configuration).map(([file,value]) => ({file,status:collision(state,file,value,false)})),
    ...Object.entries(profile.resources).map(([file,value]) => ({file,status:collision(state,file,value,true)})),
  ]
  const repositories = (configuration['repositories.json'] ? parseRepositoryDefinitions(configuration['repositories.json']) : []).map(row => {
    if (row.path === null) return {...row,local:'no-checkout'}
    // A local binding's path must stay under the destination root, with no
    // symlink or path traversal. This only checks location, not Git identity.
    const candidate = resolve(root,row.path)
    if (candidate !== root && !candidate.startsWith(root + sep)) refuse('Repository binding escapes project')
    let present = true
    let path = root
    for (const part of row.path.split('/').filter(part => part !== '.')) {
      path = join(path,part)
      if (!directory(path,true)) { present = false; break }
    }
    return {...row,local:present ? 'directory-present' : 'missing'}
  })
  const roles = new Set(Object.values(definitions).flatMap(def => [...def.steps.map(step => step.agent),...def.after]))
  const roleResources = new Set(Object.keys(profile.resources).filter(path => path.startsWith('agents/')).map(path => basename(path,'.md')))
  const missingRoleResources = [...roles].filter(name => !roleResources.has(name) && !(name === 'designer' &&
    Object.values(definitions).some(def => def.extends && def.steps.some(step => step.agent === name))))
  return {
    version:VERSION, framework, changes, repositories, missingRoleResources,
    omissions:profile.omissions, conflicts:changes.some(row => row.status === 'conflict'),
    reviewRequired:true, activated:false,
  }
}

/** Materialize only inert candidate files into an entirely new directory,
 * never a .crew directory or a working checkout. No existing file is changed. */
// No native resource directory or final .md/.json extension may survive a
// move of the entire staging tree into .crew. Suffix each component.
const proposalName = file => file.split('/').map(part => part + '.proposed').join('/')
export function stageProfile(root, framework, profile, out, bindings = {}) {
  const preview = previewProfile(root,framework,profile,bindings)
  const target = resolve(out)
  if (target.split(sep).some(part => part.toLowerCase() === '.crew') ||
      optionalStat(target) || !directory(dirname(target))) refuse('Staging needs a new directory outside .crew')
  const {repos} = validateProfile(profile,framework)
  const configuration = bind(profile,repos,bindings)
  mkdirSync(target,{mode:0o700})
  // Even accidentally moving the staging directory into a project cannot
  // activate these files: their names differ from the live native contracts.
  for (const [file,value] of Object.entries(configuration)) writeFileSync(join(target,proposalName(file)),JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600})
  for (const [file,value] of Object.entries(profile.resources)) {
    const dir = join(target,dirname(proposalName(file)))
    if (!optionalStat(dir)) mkdirSync(dir,{mode:0o700})
    writeFileSync(join(target,proposalName(file)),value,{flag:'wx',mode:0o600})
  }
  writeFileSync(join(target,proposalName('REVIEW.json')),JSON.stringify(preview,null,2)+'\n',{flag:'wx',mode:0o600})
  return preview
}

const usage = 'Usage: crew profile [--state-root <path>] export | preview <profile.json> [--bindings <map.json>] | stage <profile.json> --out <new-directory> [--bindings <map.json>]'
export function profileCli(root, framework, args) {
  const [verb,input,...options] = args
  if (verb === 'export' && input === undefined) {
    console.log(JSON.stringify(exportProfile(root,framework),null,2))
    return
  }
  if (!['preview','stage'].includes(verb) || !input || input.startsWith('--')) throw Error(usage)
  const flags = {}
  for (let i=0;i<options.length;i+=2) {
    const [key,value] = options.slice(i,i+2)
    if (!['--bindings','--out'].includes(key) || !value || value.startsWith('--') || Object.hasOwn(flags,key)) throw Error(usage)
    flags[key] = value
  }
  if ((verb === 'stage') !== Object.hasOwn(flags,'--out')) throw Error(usage)
  const profile = json(readPlain(resolve(input)),'profile')
  const bindings = flags['--bindings'] ? json(readPlain(resolve(flags['--bindings'])),'bindings') : {}
  const result = verb === 'preview' ? previewProfile(root,framework,profile,bindings) :
    stageProfile(root,framework,profile,flags['--out'],bindings)
  console.log(JSON.stringify(result,null,2))
}
