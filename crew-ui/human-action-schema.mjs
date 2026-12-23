// Closed, strict shapes for human action proposals. Pure validation: nothing here runs a command or reads project state,
// except the role and flow lookups that reuse the launchers' own validation for crew-session and crew-flow payloads.
import { createHash } from 'node:crypto'
import { basename, resolve } from 'node:path'
import { identityPattern, maxText, modelPattern, uuidPattern } from './operator.mjs'
import { redact } from './redact.mjs'

export const kinds = Object.freeze(['command', 'crew-session', 'crew-flow', 'manual'])
export const statuses = Object.freeze(['proposed', 'approved', 'running', 'done', 'failed', 'rejected', 'expired'])
export const proposalFields = Object.freeze(['task', 'title', 'why', 'kind', 'payload', 'preconditions', 'expectedProof', 'expiresAt'])
export const maxPreconditions = 8
export const maxArgv = 64
const maxArgBytes = 8192
const maxArgvBytes = 65536
const shaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const timePattern = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d{1,3})?(Z|[+-]\d\d:\d\d)$/
const programPattern = /^[A-Za-z0-9_][A-Za-z0-9._+-]{0,127}$/
const pathPattern = /^[A-Za-z0-9_@+.\/-]{1,512}$/
const invisible = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u
const flowPromptBytes = 1800
const fail = message => { throw Object.assign(Error(message), {code: 'invalid-human-action'}) }

/** Canonical JSON used for digests: validated records are always rebuilt in a fixed key order. */
export const digestOf = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function own(value, label, keys, required = keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} must be an object`)
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) fail(`${label} must be a plain object`)
  const found = Reflect.ownKeys(value)
  for (const key of found) {
    if (typeof key !== 'string' || !keys.includes(key)) fail(`${label} has an unknown field`)
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor.enumerable || !('value' in descriptor)) fail(`${label}.${key} must be plain data`)
  }
  for (const key of required) if (!found.includes(key)) fail(`${label}.${key} is required`)
  return value
}

function list(value, label, {min = 0, max}) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) fail(`${label} must be an array`)
  if (value.length < min || value.length > max) fail(`${label} must have ${min} to ${max} items`)
  const keys = Reflect.ownKeys(value)
  if (keys.length !== value.length + 1) fail(`${label} must be a dense array`)
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
    if (!descriptor || !('value' in descriptor)) fail(`${label} must be a dense array of plain data`)
  }
  return value
}

/** Text with a byte bound. Control, format and line-separator characters are refused; multiline text keeps only LF and TAB. */
export function text(value, label, {max, multiline = false, trim = true, empty = false}) {
  if (typeof value !== 'string') fail(`${label} must be text`)
  if (!empty && !value.trim()) fail(`${label} cannot be empty`)
  if (Buffer.byteLength(value) > max) fail(`${label} is longer than ${max} bytes`)
  if (invisible.test(multiline ? value.replace(/[\n\t]/g, ' ') : value)) fail(`${label} contains control or invisible characters`)
  if (trim && value !== value.trim()) fail(`${label} cannot start or end with whitespace`)
  return value
}

const name = (value, label) => {
  if (typeof value !== 'string' || !identityPattern.test(value) || Object.hasOwn(Object.prototype, value)) fail(`${label} must be a valid name`)
  return value
}

function time(value, label) {
  const match = typeof value === 'string' ? timePattern.exec(value) : null
  if (!match) fail(`${label} must be an ISO 8601 time with an explicit timezone`)
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number)
  const offset = /([+-])(\d\d):(\d\d)$/.exec(value)
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate()
  if (month < 1 || month > 12 || day < 1 || day > days || hour > 23 || minute > 59 || second > 59 ||
      (offset && (Number(offset[2]) > 23 || Number(offset[3]) > 59))) fail(`${label} is not a valid time`)
  const at = Date.parse(value)
  if (!Number.isFinite(at)) fail(`${label} is not a valid time`)
  return at
}

export const isoTime = (value, label) => { time(value, label); return value }
export const parseTime = (value, label = 'time') => time(value, label)

function relativePath(value, label) {
  if (typeof value !== 'string' || !pathPattern.test(value)) fail(`${label} must be a project-relative path`)
  if (value === '.') return value
  const parts = value.split('/')
  if (value.startsWith('/') || parts.some(part => !part || part === '.' || part === '..')) fail(`${label} must be a normalized path inside the project`)
  if (parts[0] === '.crew') fail(`${label} cannot be inside the Crew state directory`)
  return value
}

const shells = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'mksh', 'csh', 'tcsh', 'fish', 'pwsh', 'powershell', 'cmd', 'nu', 'xonsh', 'busybox', 'eval'])
const denied = new Set(['sudo', 'doas', 'su', 'runuser', 'xargs', 'watch', 'script', 'chroot', 'parallel', 'osascript'])
const wrappers = new Set(['env', 'nohup', 'nice', 'time', 'timeout', 'command', 'exec', 'setsid', 'stdbuf', 'ionice', 'arch', 'caffeinate', 'unbuffer'])
const inline = [
  [/^(?:node|nodejs|bun|deno)$/, arg => /^(?:-[a-z]*[ep]|--eval|--print|--input-type|eval)(?:=|$)/.test(arg)],
  [/^(?:python|pypy)\d*(?:\.\d+)*$/, arg => /^-[A-Za-z]*c$/.test(arg)],
  [/^(?:perl|ruby|lua|rscript)\d*$/, arg => /^-[A-Za-z]*[eE]$/.test(arg)],
  [/^php\d*$/, arg => /^-[rR]$/.test(arg)],
  [/^(?:npx|npm|pnpm|yarn)$/, arg => /^(?:-c|--call|--script-shell(?:=|$))/.test(arg)],
]
const gitConfig = /^(?:alias\.|core\.(?:sshcommand|fsmonitor|hookspath|pager|editor|askpass)$|credential\.helper$|diff\.external$|gpg\.program$|sequence\.editor$)/i
const gitOptions = /^--(?:upload-pack|receive-pack|exec|ssh-command|exec-path|config-env)(?:=|$)/

/** Refuses obvious shell trampolines: shells, inline interpreter code, command wrappers and git options that run a shell. */
export function refuseTrampoline(argv, label) {
  const program = basename(argv[0]).toLowerCase().replace(/\.exe$/, '')
  const stop = () => fail(`${label} starts a shell or interpreter trampoline. Propose the program and its direct arguments`)
  if (shells.has(program) || denied.has(program)) stop()
  if (wrappers.has(program) && argv.slice(1).some(arg => shells.has(basename(arg).toLowerCase()) || denied.has(basename(arg).toLowerCase()))) stop()
  if (program === 'env' && argv.slice(1).some(arg => /^(?:-[A-Za-z]*S|--split-string)/.test(arg))) stop()
  if (wrappers.has(program)) {
    const next = argv.slice(1).findIndex(arg => !arg.startsWith('-') && !arg.includes('=') && !/^\d/.test(arg))
    if (next >= 0) refuseTrampoline(argv.slice(1 + next), label)
  }
  for (const [pattern, flag] of inline) if (pattern.test(program) && argv.slice(1).some(flag)) stop()
  if (program === 'git') {
    for (let index = 1; index < argv.length; index++) {
      const arg = argv[index]
      if (gitOptions.test(arg)) stop()
      const config = arg === '-c' ? argv[index + 1] : /^-c.+/.test(arg) ? arg.slice(2) : undefined
      if (config !== undefined && (gitConfig.test(config.split('=')[0]) || /^[^=]*=!/.test(config))) stop()
    }
  }
}

function commandArgv(value, label) {
  const argv = list(value, label, {min: 1, max: maxArgv})
  let total = 0
  const clean = argv.map((arg, index) => {
    text(arg, `${label}[${index}]`, {max: maxArgBytes, multiline: true, trim: false, empty: index > 0})
    total += Buffer.byteLength(arg)
    return arg
  })
  if (total > maxArgvBytes) fail(`${label} is too large`)
  const [program] = clean
  const slashed = program.includes('/')
  if (!(slashed ? pathPattern.test(program) : programPattern.test(program))) fail(`${label}[0] must be a program name or path`)
  // A relative path may start with one './' (for example ./bin/tool or .crew/tools/tool); nothing else may be '.', '..' or empty.
  if (slashed && program.replace(/^\.\//, '').split('/').slice(program.startsWith('/') ? 1 : 0).some(part => !part || part === '.' || part === '..'))
    fail(`${label}[0] must be a normalized path`)
  refuseTrampoline(clean, label)
  return [...clean]
}

function commandPayload(value, label) {
  own(value, label, ['argv', 'cwd'])
  return {argv: commandArgv(value.argv, `${label}.argv`), cwd: relativePath(value.cwd, `${label}.cwd`)}
}

function boardBinding(value, label) {
  own(value, label, ['ref', 'type', 'itemId'])
  if (typeof value.ref !== 'string' || !/^[a-zA-Z0-9-]+\/[a-zA-Z0-9][a-zA-Z0-9_.-]*#[1-9][0-9]*$/.test(value.ref)) fail(`${label}.ref must be owner/repository#number`)
  if (typeof value.itemId !== 'string' || !/^PVTI_[\w-]{1,160}$/.test(value.itemId)) fail(`${label}.itemId must be a GitHub Projects item ID`)
  if (!['Issue', 'PullRequest'].includes(value.type)) fail(`${label}.type must be Issue or PullRequest`)
  return {ref: value.ref, type: value.type, itemId: value.itemId}
}

const taskPattern = /^.+-\d+-(dev|review|qa|doc)$/i
const reservedTasks = ['mejora-continua', 'token-saver']
const model = (value, label) => {
  if (typeof value !== 'string' || !modelPattern.test(value)) fail(`${label} is not a valid model`)
  return value
}

/** Structure of each payload kind. Whether a role or flow exists is checked only for new proposals (see validateProposal). */
function payloadFor(kind, value) {
  if (kind === 'command') return commandPayload(value, 'payload')
  if (kind === 'manual') {
    own(value, 'payload', ['instructions'])
    return {instructions: text(value.instructions, 'payload.instructions', {max: maxText, multiline: true})}
  }
  if (kind === 'crew-session') {
    own(value, 'payload', ['session', 'agent', 'model', 'prompt'])
    return {session: name(value.session, 'payload.session'), agent: name(value.agent, 'payload.agent'), model: model(value.model, 'payload.model'),
      prompt: text(value.prompt, 'payload.prompt', {max: maxText, multiline: true})}
  }
  own(value, 'payload', ['flow', 'task', 'prompt', 'model', 'board'], ['flow', 'task', 'prompt'])
  const task = name(value.task, 'payload.task')
  if (taskPattern.test(task) || reservedTasks.includes(task)) fail('payload.task is reserved')
  return {flow: name(value.flow, 'payload.flow'), task, prompt: text(value.prompt, 'payload.prompt', {max: flowPromptBytes, multiline: true}),
    ...(value.model === undefined ? {} : {model: model(value.model, 'payload.model')}),
    ...(value.board === undefined ? {} : {board: boardBinding(value.board, 'payload.board')})}
}

function precondition(value, label) {
  own(value, label, ['kind', 'cwd', 'sha', 'argv', 'expectedStdout'], ['kind'])
  if (value.kind === 'git-head') {
    own(value, label, ['kind', 'cwd', 'sha'])
    if (typeof value.sha !== 'string' || !shaPattern.test(value.sha)) fail(`${label}.sha must be a full lowercase git commit hash`)
    return {kind: 'git-head', cwd: relativePath(value.cwd, `${label}.cwd`), sha: value.sha}
  }
  if (value.kind !== 'command') fail(`${label}.kind must be git-head or command`)
  own(value, label, ['kind', 'argv', 'cwd', 'expectedStdout'], ['kind', 'argv', 'cwd'])
  const clean = {kind: 'command', argv: commandArgv(value.argv, `${label}.argv`), cwd: relativePath(value.cwd, `${label}.cwd`)}
  if (value.expectedStdout !== undefined) clean.expectedStdout = text(value.expectedStdout, `${label}.expectedStdout`, {max: 4096, multiline: true})
  return clean
}

function assertNoSecrets(clean) {
  const strings = []
  const collect = (value, joined) => {
    if (typeof value === 'string') strings.push(value)
    else if (Array.isArray(value)) {
      if (joined) strings.push(value.join(' '))
      for (const item of value) collect(item)
    } else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) collect(item, key === 'argv')
  }
  collect(clean)
  if (strings.some(item => redact(item) !== item)) fail('The proposal appears to contain a credential. Describe where the owner finds it instead')
}

/** The one closed shape of a proposal, used for new and for stored proposals. Returns a clean copy in canonical key order. */
function normalize(args) {
  own(args, 'args', proposalFields, proposalFields.filter(field => field !== 'preconditions'))
  const kind = args.kind
  if (!kinds.includes(kind)) fail(`kind must be one of ${kinds.join(', ')}`)
  time(args.expiresAt, 'expiresAt')
  const preconditions = list(args.preconditions ?? [], 'preconditions', {max: maxPreconditions}).map((item, index) => precondition(item, `preconditions[${index}]`))
  if (new Set(preconditions.map(item => JSON.stringify(item))).size !== preconditions.length) fail('preconditions cannot repeat')
  return {
    task: name(args.task, 'task'),
    title: text(args.title, 'title', {max: 120}),
    why: text(args.why, 'why', {max: 1000, multiline: true}),
    kind,
    payload: payloadFor(kind, args.payload),
    preconditions,
    expectedProof: text(args.expectedProof, 'expectedProof', {max: 500, multiline: true}),
    expiresAt: args.expiresAt,
  }
}

export const validateStoredProposal = normalize

/** Validates a new proposal: the shared shape plus a future expiry, no credentials and, for launches, a real role or flow. */
export async function validateProposal(args, {workspace, state, now = Date.now()}) {
  const clean = normalize(args)
  if (time(clean.expiresAt, 'expiresAt') <= now) fail('expiresAt must be in the future')
  assertNoSecrets(clean)
  if (clean.kind === 'crew-session') {
    const {developmentRoles} = await import('./operator.mjs')
    if (!(await developmentRoles(workspace)).includes(clean.payload.agent)) fail('payload.agent must be a configured development role')
  }
  if (clean.kind === 'crew-flow') {
    const {flowSpec,listFlows,requireDecidableDesigns} = await import('./flows.mjs')
    const {issueConfig} = await import('./issue-origin.mjs')
    const {flow} = clean.payload
    if (!(await listFlows(state).catch(() => [])).includes(flow)) fail('payload.flow is not a configured flow')
    // What the start would refuse for a design is said now, not after the owner approved it.
    if ((await flowSpec(state, flow)).steps.some(step => step.interactive)) {
      await requireDecidableDesigns(state).catch(error => fail('payload.flow cannot start: ' + error.message))
      // A proposal carries no issue.
      if (await issueConfig(state))
        fail('payload.flow starts from a requirement in this project: use Nueva tarea on the Crew page or crew_new_task')
    }
  }
  return clean
}

/** The trusted launch destination of a crew-session, set by the server and never by the proposer: {adapter, cwd}, an absolute normalized path. */
export function validSessionTarget(value, label = 'sessionTarget') {
  own(value, label, ['adapter', 'cwd'])
  const cwd = text(value.cwd, `${label}.cwd`, {max: 4096})
  if (resolve(cwd) !== cwd) fail(`${label}.cwd must be an absolute normalized path`)
  return {adapter: name(value.adapter, `${label}.adapter`), cwd}
}

export const validName = name
export const validCreatedBy = value => {
  own(value, 'createdBy', ['session', 'role', 'sessionId', 'threadId'], ['session', 'role'])
  const author = {session: name(value.session, 'createdBy.session'), role: name(value.role, 'createdBy.role')}
  for (const field of ['sessionId', 'threadId']) if (Object.hasOwn(value, field)) {
    if (typeof value[field] !== 'string' || !uuidPattern.test(value[field])) fail(`createdBy.${field} must be a UUID`)
    author[field] = value[field]
  }
  if (author.threadId && (author.role !== 'operator' || !author.sessionId)) fail('A thread requires a verified operator session')
  return author
}
export {own as closedObject, fail as invalid}
