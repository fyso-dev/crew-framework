#!/usr/bin/env node
import { initialize, loadProjectConfig, status, update } from './tools/project.mjs'
import { appendSessionLog, codexThreadId, recordCodexThread, resolveStateRoot, stateDirectory } from './tools/state-root.mjs'
import { startHeartbeat } from './tools/run-liveness.mjs'
import { assertCwdWithin, realRunCwd, recordRunCwd } from './tools/run-cwd.mjs'
import { linkTask } from './tools/task-links.mjs'
import { supervisorContext } from './tools/supervisor-inbox.mjs'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { constants as osConstants } from 'node:os'
import { basename, resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'

const startUsage = 'Usage: crew start [--state-root <path>] ETP-n [--repo <name>] [--flow <name>] [--prompt <text>] ' +
  '[--pull-request <number>] [--json]'
const startHelp = [
  startUsage,
  '',
  'Starts or opens the Factory run for an Etendo ticket. Crew creates its worktree when needed.',
  'The selected repository and flow come from the project policy unless specified.',
  'Use --prompt when Jira intake and a verified ticket brief are unavailable.',
  'Use --pull-request to validate an open pull request with the pull request policy of the repository.',
  'Use --json for the full machine-readable result.',
  '',
  'Example: crew start ETP-6975 --repo schema-forge',
  'Example: crew start ETP-6975 --repo schema-forge --flow validate --pull-request 12',
].join('\n')

function parseStart(args) {
  const fields = {'--prompt':'prompt','--flow':'flow','--repo':'repository','--pull-request':'pullRequest'}
  const input = {}
  let json = false
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]
    if (argument === '--json' && !json) json = true
    else if (Object.hasOwn(fields, argument) && !Object.hasOwn(input, fields[argument]) &&
        args[index+1]?.trim() && !args[index+1].startsWith('--')) input[fields[argument]] = args[++index]
    else if (/^ETP-[0-9]+$/.test(argument) && !input.ticket) input.ticket = argument
    else throw Error(startUsage)
  }
  if (!input.ticket || (input.pullRequest !== undefined && !/^[1-9][0-9]{0,8}$/.test(input.pullRequest))) throw Error(startUsage)
  if (input.pullRequest !== undefined) input.pullRequest = Number(input.pullRequest)
  return {input,json}
}

function printStart(result) {
  const repository = result.factoryRepository ?? result.repository
  const worktree = result.worktree
  const reason = result.factory?.reason || result.reason
  const details = [repository && 'Repositorio: ' + repository, result.pullRequest && 'PR: #' + result.pullRequest,
    worktree && 'Worktree: ' + worktree].filter(Boolean)
  console.log([
    result.task + ' · ' + result.stateLabel,
    details.length && details.join(' · '),
    reason && 'Motivo: ' + reason,
    'Próxima acción: ' + result.nextAction,
    result.url && 'Ver ejecución: ' + result.url,
  ].filter(Boolean).join('\n'))
}

const [command, ...args] = process.argv.slice(2)
// The external Dagu credentials leave the environment before this process starts anything. Only the commands that
// call Dagu keep them, in that module's memory; a source checkout without crew-ui still runs every other command.
if (['ui', 'dagu', 'actions', 'start', 'pr-feed'].includes(command)) await import('./crew-ui/dagu-external.mjs')
else for (const name of ['CREW_DAGU_URL', 'CREW_DAGU_USERNAME', 'CREW_DAGU_PASSWORD']) delete process.env[name]
const options = new Map()
const transcriptRoots = []
let uiMode
let globalUi = false
while ((command === 'ui' && ['--claude', '--codex', '--global'].includes(args[0])) ||
    (command !== 'audit' && ['--state-root','--cwd'].includes(args[0])) ||
    (command === 'ui' && args[0] === '--transcript-root') ||
    (command === 'dagu' && args[0] === '--port') ||
    (['run','context'].includes(command) && ['--task','--stage'].includes(args[0])) ||
    (command === 'evolve' && ['--contribute', '--supervise', '--queue'].includes(args[0]))) {
  if (command === 'ui' && args[0] === '--global') {
    if (globalUi) throw Error('Duplicate option: --global')
    globalUi = true
    args.shift()
    continue
  }
  if (command === 'ui' && ['--claude', '--codex'].includes(args[0])) {
    if (uiMode) throw Error('Choose one of --claude or --codex')
    uiMode = args.shift()
    continue
  }
  const [name, value] = args.splice(0, 2)
  if (name === '--supervise') {
    if (!/^(?:[1-9][0-9]?|100)$/.test(value ?? '')) throw Error('--supervise requires a turn budget from 1 to 100')
  } else if (name === '--port') {
    if (!value || value.startsWith('--')) throw Error('Expected a port after --port')
  } else if (!value?.trim() || value.startsWith('--')) throw Error(`Expected a path after ${name}`)
  if (name === '--transcript-root') {
    transcriptRoots.push(resolve(value))
    continue
  }
  if (options.has(name)) throw Error(`Duplicate option: ${name}`)
  if (name === '--cwd' && !['run', 'context'].includes(command)) throw Error('--cwd requires run or context')
  options.set(name, value)
}
if (args[0] === '--') args.shift()
if (command === 'start' && args.length === 1 && ['--help','-h'].includes(args[0])) {
  console.log(startHelp)
  process.exit(0)
}
// `roles import` also takes its state root after the document, and `autopilot enqueue` after its name.
if (['roles','autopilot'].includes(command) && args.includes('--state-root')) {
  const [name, value] = args.splice(args.indexOf('--state-root'), 2)
  if (!value?.trim() || value.startsWith('--')) throw Error(`Expected a path after ${name}`)
  if (options.has(name)) throw Error(`Duplicate option: ${name}`)
  options.set(name, value)
}
if (command === 'actions' && ['run', 'reject'].includes(args[0])) {
  // A human decision from a marked agent environment is refused first: before identity and role checks, with nothing read or written.
  const { markersPresent } = await import('./crew-ui/human-action-guard.mjs')
  const markers = markersPresent()
  if (markers.length) {
    process.stderr.write(`Refused: This is the project owner's decision and this process looks like an agent session (${markers.map(name => 'environment marker ' + name).join(', ')})\n`)
    process.exit(2)
  }
}
const invocationCwd = process.cwd()
const isContext = command === 'context'
const usesContext = isContext || command === 'show'
const stateOption = options.get('--state-root') ?? (usesContext || ['tool', 'schedule', 'memory', 'backup'].includes(command) ? process.env.CREW_STATE_ROOT : undefined)
if (command === 'profile') {
  // Profiles are transferable proposals. Preview and staging also work at an
  // uninitialized destination and never write session or execution evidence.
  try {
    const { profileCli } = await import('./tools/project-profile.mjs')
    profileCli(resolve(invocationCwd,stateOption ?? '.'),readFileSync(new URL('./VERSION',import.meta.url),'utf8').trim(),args)
  } catch (error) {
    process.stderr.write(error.message + '\n')
    process.exitCode = 1
  }
  await Promise.all([new Promise(done => process.stdout.write('', done)),new Promise(done => process.stderr.write('', done))])
  process.exit()
}
const codeCwd = resolve(invocationCwd, options.get('--cwd') ?? '.')
let effectiveCwd = null // real run directory, set (and guarded) before START
const allowLegacy = command === 'status' || command === 'update'
const stateRoot = stateOption === undefined ? invocationCwd :
  resolveStateRoot(stateOption, invocationCwd, { initialize: command === 'init', allowLegacy })

const session = process.env.CREW_SESSION ?? randomUUID()
const agent = process.env.CREW_AGENT ?? 'local'
const model = process.env.CREW_MODEL ?? 'unknown'
if (usesContext && !process.env.CREW_SESSION) throw Error('context and show require an assigned CREW_SESSION')
const isRun = command === 'run' || isContext
const label = isRun ? args.shift() : command
const executionId = isRun ? randomUUID() : undefined
const executor = isRun && (args[0] === 'node' || args[0] === process.execPath) ? 'node' : 'process'
const valid = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(value)
if ((agent === 'tool-maker' || process.env.CREW_MAKING_TOOL) && !['status','tool'].includes(command)) {
  throw Error('The tool-maker role can only inspect status and use approved local tools')
}
if (![session, agent, label].every(valid)) throw Error('Invalid session, agent or action label')
if (isRun && !valid(model)) throw Error('Invalid model')
const version = readFileSync(new URL('./VERSION', import.meta.url), 'utf8').trim()
const report = fileURLToPath(new URL('./core/report.mjs', import.meta.url))
const cli = fileURLToPath(import.meta.url)
const shaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i

function gitRead(parameters, cwd = invocationCwd, options = {}) {
  return spawnSync('git', parameters, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], ...options })
}

function headSha(cwd) {
  const result = gitRead(['rev-parse', '--verify', 'HEAD'], cwd)
  const sha = result.status === 0 ? result.stdout.trim() : ''
  return shaPattern.test(sha) ? sha : null
}

// Loaded only by the commands that report it; a failure here never stops one.
async function frameworkBuild() {
  try {
    const { formatBuild, identity } = await import('./tools/build-identity.mjs')
    return formatBuild(await identity())
  } catch { return version }
}

function log(event) {
  const time = new Date().toISOString()
  const metadata = isRun ? ' executor=' + executor + ' model=' + model : ''
  const execution = isRun && /^(START|END|FAIL)\b/.test(event) ? ' execution=' + executionId : ''
  const line = [time, session, isRun ? 'requested_by=' + agent : agent, label, event + metadata + execution].join('  ') + '\n'
  appendSessionLog(stateRoot, session, line)
  return time
}

function runProgram(program, parameters, options, started, context) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, parameters, options)
    let stopInput
    if (context) {
      const input = child.stdin
      const finishInput = () => input.end('\n' + context.input)
      input.on('error', () => { /* A failing Codex process may close stdin early. */ })
      input.once('finish', () => { context.inputWritten = true })
      child.once('spawn', () => {
        try { context.started(child.pid) } catch {
          input.destroy()
          child.kill()
          return
        }
        if (process.stdin.isTTY || process.stdin.readableEnded) finishInput()
        else {
          process.stdin.pipe(input, {end:false})
          process.stdin.once('end', finishInput)
          stopInput = () => {
            process.stdin.unpipe(input)
            process.stdin.off('end', finishInput)
            process.stdin.pause()
          }
        }
      })
    }
    let stopHeartbeat, interrupted
    const handlers = new Map(['SIGINT','SIGTERM','SIGHUP'].map(signal => [signal, () => {
      if (context) context.interrupted = true
      interrupted ??= signal
      child.kill(signal)
    }]))
    for (const [signal, handler] of handlers) process.on(signal, handler)
    const cleanup = () => {
      stopInput?.()
      for (const [signal, handler] of handlers) process.off(signal, handler)
      try { stopHeartbeat?.() } catch { /* Unrenewed evidence expires. */ }
    }
    child.once('spawn', () => {
      try {
        stopHeartbeat = startHeartbeat(join(stateRoot, '.crew'), {executionId, time:started, session, agent, action:label})
      } catch { /* The command can run without liveness evidence. */ }
    })
    child.once('error', error => {
      cleanup()
      reject(error)
    })
    child.once('exit', (status, signal) => {
      cleanup()
      const termination = interrupted ?? (isContext ? signal : null)
      resolve(status ?? (termination ? 128 + osConstants.signals[termination] : 1))
    })
  })
}

function publicMessage(text) {
  const model = process.env.CREW_MODEL ?? 'unknown'
  if (!valid(model)) throw Error('Invalid model')
  const message = text.replace(/[\s\u0000-\u001f\u007f-\u009f]+/gu, ' ').trim()
  if (!message) throw Error('Message cannot be empty')
  log('MODEL ' + model + ' MESSAGE ' + message)
}

async function execute(config, started, output) {
  if (command === 'update') update(version, stateRoot)
  if (command === 'status' || command === 'update') {
    console.log(JSON.stringify({ ...status(version, stateRoot), stateRoot, build: await frameworkBuild() }, null, 2))
    return 0
  }
  if (command === 'backup') {
    if (args.length !== 1) throw Error('Usage: crew backup [--state-root <path>] FILE')
    const { backupFile } = await import('./tools/backups.mjs')
    console.log(await backupFile(join(stateRoot,'.crew'), resolve(invocationCwd,args[0])))
    return 0
  }
  if (command === 'roles') {
    const { rolesCommand } = await import('./tools/roles-import.mjs')
    return rolesCommand(stateRoot, args, invocationCwd)
  }
  if (command === 'tool') {
    const { localTool } = await import('./tools/local-tool.mjs')
    await localTool(stateRoot, args, {session,agent,model:process.env.CREW_MODEL ?? config.evolution?.model ?? 'gpt-6-luna'})
    return 0
  }
  if (command === 'schedule') {
    const { scheduleCli } = await import('./crew-ui/scheduler.mjs')
    console.log(JSON.stringify(await scheduleCli(stateRoot, args), null, 2))
    return 0
  }
  if (command === 'plan' || (command === 'evolve' && !args.length)) {
    if (process.env.CREW_EVOLVING) throw Error('Nested evolution is disabled')
    const runner = fileURLToPath(new URL('./debug.mjs', import.meta.url))
    const summaryFile = options.get('--contribute')
    const planning = command === 'plan'
    if (planning && (!valid(args[0]) || !process.env.CREW_SESSION || !process.env.CREW_AGENT ||
        process.env.CREW_DELEGATING || !(args.length === 1 || (args.length === 2 && ['report','pilot'].includes(args[1])) ||
          (args.length === 3 && args[1] === 'revise' && valid(args[2])) ||
          (args.length === 4 && args[1] === 'release' && valid(args[2]) && valid(args[3]))))) {
      process.stderr.write('Use crew plan NAME [revise REASON | report | pilot | release HOLD_ID REASON] with an assigned session and agent.\n')
      return 2
    }
    const queue = options.get('--queue')
    if (queue && (!valid(queue) || !options.has('--supervise') || summaryFile ||
        !process.env.CREW_SESSION || !process.env.CREW_AGENT)) {
      throw Error('--queue requires a queue ID, --supervise, CREW_SESSION and CREW_AGENT, without --contribute')
    }
    const runnerArgs = [runner, '--evolve', stateRoot, summaryFile ?? '', options.get('--supervise') ?? '', queue ?? '']
    if (planning) runnerArgs.push(args[0],args[2] ?? '',args[1] ?? '',args[3] ?? '')
    const result = spawnSync(process.execPath, runnerArgs, {
      stdio: 'inherit',
      env: { ...process.env, CREW_EVOLVING: '1', CREW_SESSION: session,
        CREW_AGENT: process.env.CREW_AGENT ?? 'Crew',
        CREW_MODEL: process.env.CREW_MODEL ?? config.evolution?.model ?? 'gpt-6-luna',
        CREW_VISUAL_QA_MODEL: config.evolution?.visualQaModel ?? '' }
    })
    if (result.error) throw result.error
    return result.status ?? 1
  }
  if (command === 'contribute' && args.length === 2) {
    const { contribute } = await import('./tools/contribute.mjs')
    console.log(contribute(args[0], args[1], stateOption === undefined ? '.' : stateRoot))
    return 0
  }
  let invocation
  if (isRun && args.length) invocation = args
  else if (command === 'report' && (!args.length || (args.length === 2 && args[0] === '--task')))
    invocation = [process.execPath, report, '--state-root', stateRoot, ...args]
  else if (command === 'recall') invocation = [process.execPath, report, '--state-root', stateRoot, '--recall', ...args]
  else if (command === 'verify-push' && !args.length) {
    const branchResult = gitRead(['symbolic-ref', '--quiet', '--short', 'HEAD'])
    const branch = branchResult.status === 0 ? branchResult.stdout.trim() : ''
    const head = headSha()
    if (!branch || !head) throw Error('Unable to verify current branch and HEAD')
    const ref = 'refs/heads/' + branch
    const remote = gitRead(['ls-remote', '--exit-code', 'origin', ref], invocationCwd, {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeout: 30000,
    })
    if (remote.error?.code === 'ETIMEDOUT') throw Error('Timed out reading origin. Publication is unverified.')
    if (remote.status === 2) throw Error('Remote branch was not found on origin')
    if (remote.error || remote.status !== 0) throw Error('Could not read origin. Publication is unverified.')
    const refs = remote.stdout.trim().split('\n')
    const [remoteSha, remoteRef] = refs.length === 1 ? refs[0].split('\t') : []
    if (remoteRef !== ref || !shaPattern.test(remoteSha ?? '')) throw Error('Invalid branch response from origin')
    if (remoteSha !== head) throw Error('Remote branch does not match local HEAD')
    log('PUBLISHED ' + head + ' branch=' + branch)
    return 0
  }
  else if (command === 'say') {
    publicMessage(args.length ? args.join(' ') : readFileSync(0, 'utf8'))
    return 0
  } else if (command === 'listen') {
    let bound = false
    for await (const line of createInterface({ input: process.stdin })) {
      let event
      try { event = JSON.parse(line) } catch { continue }
      if (!bound && event?.type === 'thread.started' && typeof event.thread_id === 'string' &&
          codexThreadId.test(event.thread_id) && process.env.CREW_SESSION && process.env.CREW_AGENT) {
        recordCodexThread(stateRoot, {id:event.thread_id.toLowerCase(), session, agent, started})
        bound = true
      }
      if (event?.type === 'turn.completed') {
        const {input_tokens:input, output_tokens:output} = event.usage ?? {}
        if ([input,output].every(value => Number.isSafeInteger(value) && value >= 0)) {
          log(`USAGE input=${input} output=${output}`)
        }
      }
      if (event?.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') publicMessage(event.item.text)
    }
    return 0
  }
  else throw Error('Expected init, start [--state-root <path>] ETP-n [--repo <name>] [--flow <name>] [--prompt <text>], pr-feed [--state-root <path>] [--dry-run] [--json] [--notify] [--recheck] [--print-dag], ui [--state-root <path>] [--claude|--codex], dagu [--state-root <path>] [--port <number> | --use-private], mcp --state-root <path>, evolve [--supervise <turns>] [--queue <id> | --contribute <summary-file>], plan NAME [revise REASON | report | pilot], status, audit [--state-root <path>] [--workspace <source>] [--json] [--record], update, roles import <file.json|-> [--dry-run], profile <export|preview|stage>, contribute <id> <summary-file>, report [--task <id>], recall <keywords>, memory <command>, schedule <current|new|list|cancel>, actions <list|show|run|reject>, authorizations <list|check|add|close>, tool <make|revise|test|approve|evaluate|rollback|run|list|show|disable>, verify-push, backup <file>, say <text>, listen, run <label> <executable> [args], context [--state-root <path>] [--cwd <path>] <label> <executable> [args], or show [--state-root <path>] <id> [first last]')
  const [program, ...parameters] = invocation
  const isGitCommit = isRun && basename(program) === 'git' && parameters[0] === 'commit'
  const previousHead = isGitCommit ? headSha(codeCwd) : null
  const processOptions = {
    cwd: effectiveCwd ?? codeCwd, stdio: ['inherit', output ?? 'inherit', output ?? 'inherit'],
    env: { ...process.env, CREW_SESSION: session, CREW_STATE_ROOT: stateRoot, CREW_CLI: cli },
  }
  if (taskLink) {
    processOptions.env.CREW_TASK = taskLink.task
    if (taskLink.stage) processOptions.env.CREW_STAGE = taskLink.stage
    else delete processOptions.env.CREW_STAGE
  }
  // The launch guard applies to this run only; nested runs (for example CI watchers from the workspace root) keep their own directory.
  delete processOptions.env.CREW_REQUIRE_CWD_WITHIN
  let exitCode
  if (isRun) {
    const context = process.env.CREW_SESSION && supervisorContext(join(stateRoot, '.crew'), session, agent, program, parameters)
    if (context) processOptions.stdio[0] = 'pipe'
    try {
      exitCode = await runProgram(program, context?.parameters ?? parameters, processOptions, started, context)
    } finally {
      context?.finish(exitCode === 0 && context.inputWritten && !context.interrupted)
    }
  }
  else {
    const result = spawnSync(program, parameters, processOptions)
    if (result.error) throw result.error
    exitCode = result.status ?? 1
  }
  if (isGitCommit && exitCode === 0) {
    const currentHead = headSha(codeCwd)
    if (currentHead && currentHead !== previousHead) log('COMMIT ' + currentHead)
  }
  return exitCode
}

/** The task and stage this session declares, or the recorded ones. Etendo ticket sessions are never linked. */
function sessionTaskLink() {
  const task = options.get('--task'), stage = options.get('--stage')
  // Only an Etendo workspace, which keeps its own toolchain, reserves these names: there the ticket is the task.
  if (/^ETP-[0-9]+$/.test(session) && existsSync(join(stateRoot, '.crew', 'toolchain'))) {
    if (task === undefined && stage === undefined) return null
    throw Error('An Etendo ticket session cannot declare a task or a stage')
  }
  return linkTask(join(stateRoot, '.crew'), session,
    {task:task ?? (process.env.CREW_TASK || undefined), stage:stage ?? (process.env.CREW_STAGE || undefined)})
}

let taskLink = null
let config
if (command === 'init') {
  initialize(version, args[0] ?? '', stateRoot)
} else if (command !== 'audit') {
  // Audit validates the config and exact framework pin from its bounded
  // snapshot. Reading it here first could parse a dirty or oversized file.
  stateDirectory(join(stateRoot, '.crew'))
  config = loadProjectConfig(stateRoot, { allowLegacy })
  if (!allowLegacy && config.framework !== version) throw Error('Project and framework versions differ')
}
if (command === 'ui') {
  if (args.length) throw Error('Usage: crew ui [--global] [--state-root <path>] [--claude|--codex [--transcript-root <path>]...]')
  if (transcriptRoots.length && uiMode !== '--codex') throw Error('--transcript-root requires --codex')
  const { startGlobalUi, startUi } = await import('./crew-ui/server.mjs')
  if (globalUi) {
    if (transcriptRoots.length) throw Error('--transcript-root requires single-project mode')
    await startGlobalUi(stateRoot, {mode:uiMode})
  } else {
    await startUi(join(stateRoot, '.crew', 'live.log'), {mode:uiMode,transcriptRoots})
  }
} else if (command === 'start') {
  let json = false
  try {
    const parsed = parseStart(args)
    json = parsed.json
    const {startEtendoTicket} = await import('./crew-ui/start-ticket.mjs')
    const result = await startEtendoTicket({workspace:stateRoot,state:join(stateRoot,'.crew'),...parsed.input})
    if (json) console.log(JSON.stringify(result,null,2))
    else printStart(result)
  } catch (error) {
    const message = error.message
    const choice = /^Choose a Factory repository: ([^,]+)(?:, |$)/.exec(message)?.[1]
    const ticket = args.find(arg => /^ETP-[0-9]+$/.test(arg))
    const hint = choice && /^[a-zA-Z0-9_./-]+$/.test(choice) && ticket
      ? 'Elegí un repositorio con --repo. Ejemplo: crew start ' + ticket + ' --repo ' + choice
      : undefined
    if (json) console.log(JSON.stringify({status:'error',reason:message,...(hint && {hint})},null,2))
    else console.error([message,hint].filter(Boolean).join('\n'))
    process.exitCode = 1
  }
} else if (command === 'pr-feed') {
  // Meant for a schedule: it keeps its own state, so no session or live-log entry is made here.
  const { prFeedCli } = await import('./crew-ui/pr-feed.mjs')
  process.exitCode = await prFeedCli(stateRoot, args)
} else if (command === 'dagu') {
  const { startDagu } = await import('./crew-ui/dagu-service.mjs')
  const port = options.get('--port')
  process.exitCode = await startDagu(stateRoot,port === undefined ? args : ['--port',port,...args])
} else if (command === 'autopilot') {
  // Run by a scheduler: it prints what it did and writes no session or live-log entry.
  const { enqueueCli } = await import('./crew-ui/autopilot-enqueue.mjs')
  process.exitCode = await enqueueCli(stateRoot, args)
} else if (command === 'mcp') {
  // For agents Crew did not launch. Stdout belongs to the protocol, and no session or live-log entry is made.
  if (args.length || options.size !== 1 || !options.has('--state-root')) throw Error('Usage: crew mcp --state-root <path>')
  const { serveClient } = await import('./crew-ui/mcp-client.mjs')
  await serveClient(stateRoot)
} else if (command === 'audit') {
  // Default audit is read-only and never enters the session log.
  const {auditCli} = await import('./crew-ui/audit.mjs')
  process.exitCode = await auditCli(invocationCwd,args)
} else if (command === 'insights') {
  // Read-only report computed from flows and native transcripts; it writes only under .crew/optimization (or --out) and logs nothing.
  const { insightsCli } = await import('./crew-ui/insights.mjs')
  process.exitCode = insightsCli(stateRoot, args)
} else if (command === 'memory') {
  const { memoryCommand } = await import('./tools/markdown-memory.mjs')
  memoryCommand(stateRoot, args)
} else if (command === 'show') {
  const { showContext } = await import('./crew-ui/context.mjs')
  await showContext(stateRoot, session, args)
} else if (command === 'actions') {
  // The owner's queue of proposed human actions keeps its own audit, so no session or live-log entry is made here.
  // Decisions need an interactive terminal; refusals exit with 2.
  const { humanActionCli } = await import('./crew-ui/human-actions.mjs')
  process.exitCode = await humanActionCli(realpathSync(stateRoot), args)
} else if (command === 'authorizations') {
  // The owner's authorization rows. Writes need the owner; like actions, no session or live-log entry is made here.
  const { authorizationsCli } = await import('./crew-ui/authorizations.mjs')
  process.exitCode = await authorizationsCli(stateRoot, args)
} else {
  // Effective-directory guard: a launcher that requires a root (CREW_REQUIRE_CWD_WITHIN) never gets a run outside it,
  // and nothing is logged for a refused run. Every run records the real directory it executes in.
  if (isRun) {
    const required = process.env.CREW_REQUIRE_CWD_WITHIN
    effectiveCwd = required ? assertCwdWithin(codeCwd, required) : (() => { try { return realRunCwd(codeCwd) } catch { return null } })()
  }
  // Linked before START: a conflicting task runs nothing and records nothing.
  if (isRun || command === 'say') taskLink = sessionTaskLink()
  const start = performance.now()
  const started = log('START')
  let code = 1
  try {
    if (isRun && effectiveCwd) {
      const framework = await frameworkBuild()
      try { recordRunCwd(stateRoot, {time:started, session, agent, label, executionId, framework, cwd:effectiveCwd, pid:process.pid, ...(process.env.CREW_REQUIRE_CWD_WITHIN ? {requiredRoot:process.env.CREW_REQUIRE_CWD_WITHIN} : {})}) }
      catch { /* Evidence is best effort; the guard above already ran. */ }
    }
    if (isContext) {
      const { captureContext } = await import('./crew-ui/context.mjs')
      code = await captureContext({stateRoot, ticket:session, agent, command:args, cli}, fd => execute(config, started, fd))
    } else {
      code = command === 'init' ? 0 : await execute(config, started)
    }
    process.exitCode = code
  } finally {
    log((code === 0 ? 'END' : 'FAIL') + ' exit=' + code + ' ' + Math.round(performance.now() - start) + 'ms')
  }
}
