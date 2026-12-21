// The owner's review text. Every string is shown with control, invisible and line-separator characters spelled out,
// so nothing can move the cursor, restyle the screen or hide an argument. Nothing is omitted or summarized.
import { parseTime } from './human-action-schema.mjs'

const unsafe = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/gu

export const escapeText = value => String(value).replace(/\\/g, '\\\\').replace(unsafe, char => `\\u{${char.codePointAt(0).toString(16)}}`)
const nonAscii = value => /[^\x00-\x7f]/.test(value) ? ' [contains non-ASCII characters]' : ''
export const quote = value => `"${escapeText(value).replace(/"/g, '\\"')}"${nonAscii(value)}`

function block(label, value, pad = '') {
  const lines = String(value).split('\n').map(line => `${pad}    | ${escapeText(line.replace(/\t/g, '    '))}`)
  return [`${pad}${label}${nonAscii(value)}`, ...lines]
}

function remaining(ms) {
  if (ms <= 0) return 'expired'
  const minutes = Math.floor(ms / 60000)
  const parts = [[Math.floor(minutes / 1440), 'd'], [Math.floor(minutes / 60) % 24, 'h'], [minutes % 60, 'm']].filter(([n]) => n)
  return 'in ' + (parts.slice(0, 2).map(([n, unit]) => n + unit).join(' ') || '<1m')
}

/** Directory and program as resolved for this run (see human-action-paths), or the reason they cannot be. */
function argvLines(argv, cwd, target, pad) {
  const where = target.error ? ` (${escapeText(target.error)})` : ` -> ${escapeText(target.cwd)}`
  const program = target.error ? '' : ` -> ${escapeText(target.real)}  [${target.identity.slice(0, 23)}]`
  return [
    `${pad}Directory: ${quote(cwd)}${where}`,
    `${pad}Program: ${quote(argv[0])}${program}`,
    ...argv.slice(1).map((arg, index) => `${pad}Argument ${index + 1}: ${quote(arg)}`),
    ...(argv.length === 1 ? [`${pad}Arguments: none`] : []),
  ]
}

function precondition(check, target, index) {
  const head = `  ${index + 1}. `
  if (check.kind === 'git-head') {
    return [`${head}git-head: the checked-out commit in ${quote(check.cwd)}${target.error ? ` (${escapeText(target.error)})` : ` -> ${escapeText(target.cwd)}`} must be exactly ${check.sha}`,
      ...(target.error ? [] : [`     (reads it with git -> ${escapeText(target.real)})`])]
  }
  return [`${head}command: must exit 0` + (check.expectedStdout === undefined ? '' : ' and print exactly (after trimming)'),
    ...argvLines(check.argv, check.cwd, target, '     '),
    ...(check.expectedStdout === undefined ? [] : block('Expected stdout:', check.expectedStdout, '     '))]
}

const scopes = {
  command: 'Starts the program above directly, with exactly these arguments. No shell, no expansion, no wildcards.',
  'crew-session': 'Starts one new Crew session through the project launcher, with exactly this role, model and prompt.',
  'crew-flow': 'Queues one Crew flow through the project launcher, with exactly this flow, task, prompt and model.',
  manual: 'Runs nothing. You perform the instructions yourself, then record whether you completed them.',
}

/** A session or flow name may legitimately differ from the queue item's task; the owner is told, never blocked. */
const destinationNote = (kind, name, task) => name === task ? [] : [`  WARNING: this ${kind} is ${quote(name)}, but the queue item's task is ${quote(task)}. Check that this destination is intended.`]

// Only a custom adapter depends on this terminal's configuration. Nothing is loaded or resolved here: the check happens after confirmation.
const adapterNote = target => !target || ['generic', 'etendo'].includes(target.adapter) ? []
  : [`  WARNING: this destination uses the custom launch adapter ${quote(target.adapter)}. Before confirming, check that this terminal has CREW_LAUNCH_ADAPTERS configured as for the project server; otherwise the run fails and nothing starts.`]

function payload(record, targets) {
  const {kind, payload: data} = record
  if (kind === 'command') return argvLines(data.argv, data.cwd, targets.action, '  ')
  if (kind === 'manual') return block('Instructions:', data.instructions, '  ')
  if (kind === 'crew-session') {
    const target = record.sessionTarget
    return [`  Destination: new session ${quote(data.session)}`,
      ...(target ? [`  Adapter: ${quote(target.adapter)}`, `  Working directory: ${escapeText(target.cwd)}`] : ['  Adapter and directory: not recorded for this older proposal, so it cannot be run; propose it again']),
      ...destinationNote('session', data.session, record.task), ...adapterNote(target), `  Role: ${quote(data.agent)}`, `  Model: ${quote(data.model)}`, ...block('Prompt:', data.prompt, '  ')]
  }
  return [`  Flow: ${quote(data.flow)}`, `  Destination: task ${quote(data.task)}`, ...destinationNote('flow task', data.task, record.task), `  Model: ${data.model === undefined ? 'default' : quote(data.model)}`,
    ...(data.board ? [`  Board item: ${quote(data.board.ref)} ${quote(data.board.type)} ${quote(data.board.itemId)}`] : []), ...block('Prompt:', data.prompt, '  ')]
}

/** Full review text of one action. `targets` is targetsOf(...): the directories and programs exactly as this run will use them. */
export function renderAction(entry, targets, now = Date.now()) {
  const {record, digest} = entry
  const expires = parseTime(record.expiresAt)
  const lines = [
    `Human action ${record.id}`,
    `Fingerprint: ${digest.slice(0, 16)}`,
    `Status: ${record.status}    Kind: ${record.kind}`,
    `Task: ${quote(record.task)}`,
    `Title: ${quote(record.title)}`,
    `Proposed by: session ${quote(record.createdBy.session)}, role ${quote(record.createdBy.role)}, at ${record.createdAt}`,
    `Expires: ${record.expiresAt} (${remaining(expires - now)})`,
    ...block('Why:', record.why),
    ...block('Expected proof (checked separately by you; this action does not prove it):', record.expectedProof),
    `Scope: ${scopes[record.kind]}`,
    ...payload(record, targets),
    record.preconditions.length
      ? `Preconditions (${record.preconditions.length}), checked in this order when you confirm; the first failure stops everything. None has been run yet:`
      : 'Preconditions: none',
    ...record.preconditions.flatMap((check, index) => precondition(check, targets.checks[index], index)),
  ]
  return lines.join('\n')
}

export function renderOutcome(record) {
  const {result} = record
  if (!result) return []
  return [`Result: exit code ${result.exitCode ?? 'none'} at ${result.at} by ${quote(result.actor.user)}`,
    ...(result.reason ? [`Reason: ${quote(result.reason)}`] : []),
    ...(result.sessionId ? [`Session id: ${quote(result.sessionId)}`] : []),
    ...(result.note ? block('Owner note:', result.note) : []),
    ...(result.stdoutTail ? block('Output tail:', result.stdoutTail) : [])]
}
