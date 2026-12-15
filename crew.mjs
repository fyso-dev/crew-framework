#!/usr/bin/env node
import { initialize, loadProjectConfig, status, update } from './tools/project.mjs'
import { appendSessionLog, codexThreadId, recordCodexThread, resolveStateRoot, stateDirectory } from './tools/state-root.mjs'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { basename, resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'

const [command, ...args] = process.argv.slice(2)
const options = new Map()
const transcriptRoots = []
let uiMode
while ((command === 'ui' && ['--claude', '--codex'].includes(args[0])) ||
    args[0] === '--state-root' || args[0] === '--cwd' ||
    (command === 'ui' && args[0] === '--transcript-root') ||
    (command === 'evolve' && ['--contribute', '--supervise'].includes(args[0]))) {
  if (command === 'ui' && ['--claude', '--codex'].includes(args[0])) {
    if (uiMode) throw Error('Choose one of --claude or --codex')
    uiMode = args.shift()
    continue
  }
  const [name, value] = args.splice(0, 2)
  if (name === '--supervise') {
    if (!/^(?:[1-9][0-9]?|100)$/.test(value ?? '')) throw Error('--supervise requires a turn budget from 1 to 100')
  } else if (!value?.trim() || value.startsWith('--')) throw Error(`Expected a path after ${name}`)
  if (name === '--transcript-root') {
    transcriptRoots.push(resolve(value))
    continue
  }
  if (options.has(name)) throw Error(`Duplicate option: ${name}`)
  if (name === '--cwd' && command !== 'run') throw Error('--cwd requires the run command')
  options.set(name, value)
}
if (args[0] === '--') args.shift()
const invocationCwd = process.cwd()
const stateOption = options.get('--state-root')
const codeCwd = resolve(invocationCwd, options.get('--cwd') ?? '.')
const allowLegacy = command === 'status' || command === 'update'
const stateRoot = stateOption === undefined ? invocationCwd :
  resolveStateRoot(stateOption, invocationCwd, { initialize: command === 'init', allowLegacy })

const session = process.env.CREW_SESSION ?? randomUUID()
const agent = process.env.CREW_AGENT ?? 'local'
const model = process.env.CREW_MODEL ?? 'unknown'
const label = command === 'run' ? args.shift() : command
const isRun = command === 'run'
const executor = isRun && (args[0] === 'node' || args[0] === process.execPath) ? 'node' : 'process'
const valid = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(value)
if (![session, agent, label].every(valid)) throw Error('Invalid session, agent or action label')
if (isRun && !valid(model)) throw Error('Invalid model')
const version = readFileSync(new URL('./VERSION', import.meta.url), 'utf8').trim()
const report = fileURLToPath(new URL('./core/report.mjs', import.meta.url))
const shaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i

function gitRead(parameters, cwd = invocationCwd) {
  return spawnSync('git', parameters, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
}

function headSha(cwd) {
  const result = gitRead(['rev-parse', '--verify', 'HEAD'], cwd)
  const sha = result.status === 0 ? result.stdout.trim() : ''
  return shaPattern.test(sha) ? sha : null
}

function log(event) {
  const time = new Date().toISOString()
  const line = [time, session, isRun ? 'requested_by=' + agent : agent, label, event + (isRun ? ' executor=' + executor + ' model=' + model : '')].join('  ') + '\n'
  appendSessionLog(stateRoot, session, line)
  return time
}

function publicMessage(text) {
  const model = process.env.CREW_MODEL ?? 'unknown'
  if (!valid(model)) throw Error('Invalid model')
  const message = text.replace(/[\s\u0000-\u001f\u007f-\u009f]+/gu, ' ').trim()
  if (!message) throw Error('Message cannot be empty')
  log('MODEL ' + model + ' MESSAGE ' + message)
}

async function execute(config, started) {
  if (command === 'update') update(version, stateRoot)
  if (command === 'status' || command === 'update') {
    console.log(JSON.stringify({ ...status(version, stateRoot), stateRoot }, null, 2))
    return 0
  }
  if (command === 'evolve' && !args.length) {
    if (process.env.CREW_EVOLVING) throw Error('Nested evolution is disabled')
    const runner = fileURLToPath(new URL('./debug.mjs', import.meta.url))
    const summaryFile = options.get('--contribute')
    const runnerArgs = [runner, '--evolve', stateRoot, summaryFile ?? '', options.get('--supervise') ?? '']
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
  if (command === 'run' && args.length) invocation = args
  else if (command === 'report' && !args.length) invocation = [process.execPath, report, '--state-root', stateRoot]
  else if (command === 'recall') invocation = [process.execPath, report, '--state-root', stateRoot, '--recall', ...args]
  else if (command === 'verify-push' && !args.length) {
    const branchResult = gitRead(['symbolic-ref', '--quiet', '--short', 'HEAD'])
    const branch = branchResult.status === 0 ? branchResult.stdout.trim() : ''
    const head = headSha()
    if (!branch || !head) throw Error('Unable to verify current branch and HEAD')
    const remote = gitRead(['ls-remote', '--exit-code', 'origin', 'refs/heads/' + branch])
    const refs = remote.status === 0 ? remote.stdout.trim().split('\n') : []
    const [remoteSha, remoteRef] = refs.length === 1 ? refs[0].split('\t') : []
    if (remoteRef !== 'refs/heads/' + branch || !shaPattern.test(remoteSha ?? '') || remoteSha !== head) throw Error('Remote branch does not match local HEAD')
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
  else throw Error('Expected init, ui [--state-root <path>] [--claude|--codex], evolve [--supervise <turns>] [--contribute <summary-file>], status, update, contribute <id> <summary-file>, report, recall <keywords>, verify-push, say <text>, listen, or run <label> <executable> [args]')
  const [program, ...parameters] = invocation
  const isGitCommit = command === 'run' && basename(program) === 'git' && parameters[0] === 'commit'
  const previousHead = isGitCommit ? headSha(codeCwd) : null
  const result = spawnSync(program, parameters, { cwd: codeCwd, stdio: 'inherit', env: { ...process.env, CREW_SESSION: session, CREW_STATE_ROOT: stateRoot } })
  if (result.error) throw result.error
  if (isGitCommit && result.status === 0) {
    const currentHead = headSha(codeCwd)
    if (currentHead && currentHead !== previousHead) log('COMMIT ' + currentHead)
  }
  return result.status ?? 1
}

let config
if (command === 'init') {
  initialize(version, args[0] ?? '', stateRoot)
} else {
  stateDirectory(join(stateRoot, '.crew'))
  config = loadProjectConfig(stateRoot, { allowLegacy })
  if (!allowLegacy && config.framework !== version) throw Error('Project and framework versions differ')
}
if (command === 'ui') {
  if (args.length) throw Error('Usage: crew ui [--state-root <path>] [--claude|--codex [--transcript-root <path>]...]')
  if (transcriptRoots.length && uiMode !== '--codex') throw Error('--transcript-root requires --codex')
  const { startUi } = await import('./crew-ui/server.mjs')
  await startUi(join(stateRoot, '.crew', 'live.log'), {mode:uiMode,transcriptRoots})
} else {
  const start = performance.now()
  const started = log('START')
  let code = 1
  try {
    code = command === 'init' ? 0 : await execute(config, started)
    process.exitCode = code
  } finally {
    log((code === 0 ? 'END' : 'FAIL') + ' exit=' + code + ' ' + Math.round(performance.now() - start) + 'ms')
  }
}
