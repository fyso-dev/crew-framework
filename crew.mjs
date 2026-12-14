#!/usr/bin/env node
import { initialize, status, update } from './tools/project.mjs'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'

const [command, ...args] = process.argv.slice(2)
const session = process.env.CREW_SESSION ?? randomUUID()
const agent = process.env.CREW_AGENT ?? 'local'
const model = process.env.CREW_MODEL ?? 'unknown'
const label = command === 'run' ? args.shift() : command
const isRun = command === 'run'
const executor = isRun && (args[0] === 'node' || args[0] === process.execPath) ? 'node' : 'process'
const valid = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(value)
if (![session, agent, label].every(valid)) throw Error('Invalid session, agent or action label')
if (isRun && !valid(model)) throw Error('Invalid model')
const project = '.crew/config.json'
const version = readFileSync(new URL('./VERSION', import.meta.url), 'utf8').trim()
const report = fileURLToPath(new URL('./core/report.mjs', import.meta.url))
const shaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i

function gitRead(parameters) {
  return spawnSync('git', parameters, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
}

function headSha() {
  const result = gitRead(['rev-parse', '--verify', 'HEAD'])
  const sha = result.status === 0 ? result.stdout.trim() : ''
  return shaPattern.test(sha) ? sha : null
}

function log(event) {
  const line = [new Date().toISOString(), session, isRun ? 'requested_by=' + agent : agent, label, event + (isRun ? ' executor=' + executor + ' model=' + model : '')].join('  ') + '\n'
  for (const file of ['.crew/sessions/' + session + '.log', '.crew/live.log']) {
    appendFileSync(file, line, { mode: 0o600 })
  }
}

function publicMessage(text) {
  const model = process.env.CREW_MODEL ?? 'unknown'
  if (!valid(model)) throw Error('Invalid model')
  const message = text.replace(/[\s\u0000-\u001f\u007f-\u009f]+/gu, ' ').trim()
  if (!message) throw Error('Message cannot be empty')
  log('MODEL ' + model + ' MESSAGE ' + message)
}

async function execute() {
  if (command === 'init') {
    initialize(version, args[0])
    return 0
  }
  if (command === 'update') update(version)
  if (command === 'status' || command === 'update') {
    console.log(JSON.stringify(status(version), null, 2))
    return 0
  }
  const config = JSON.parse(readFileSync(project, 'utf8'))
  if (config.framework !== version) throw Error('Project and framework versions differ')
  if (command === 'evolve' && !args.length) {
    if (process.env.CREW_EVOLVING) throw Error('Nested evolution is disabled')
    const runner = fileURLToPath(new URL('./debug.mjs', import.meta.url))
    const result = spawnSync(process.execPath, [runner, '--evolve'], {
      stdio: 'inherit',
      env: { ...process.env, CREW_EVOLVING: '1', CREW_SESSION: session,
        CREW_AGENT: process.env.CREW_AGENT ?? 'Crew', CREW_MODEL: process.env.CREW_MODEL ?? 'gpt-6-luna' }
    })
    if (result.error) throw result.error
    return result.status ?? 1
  }
  if (command === 'contribute' && args.length === 2) {
    const { contribute } = await import('./tools/contribute.mjs')
    console.log(contribute(...args))
    return 0
  }
  let invocation
  if (command === 'run' && args.length) invocation = args
  else if (command === 'report' && !args.length) invocation = [process.execPath, report]
  else if (command === 'recall') invocation = [process.execPath, report, '--recall', ...args]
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
    for await (const line of createInterface({ input: process.stdin })) {
      let event
      try { event = JSON.parse(line) } catch { continue }
      if (event?.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') publicMessage(event.item.text)
    }
    return 0
  }
  else throw Error('Expected init, evolve, status, update, contribute <id> <summary-file>, report, recall <keywords>, verify-push, say <text>, listen, or run <label> <executable> [args]')
  const [program, ...parameters] = invocation
  const isGitCommit = command === 'run' && basename(program) === 'git' && parameters[0] === 'commit'
  const previousHead = isGitCommit ? headSha() : null
  const result = spawnSync(program, parameters, { stdio: 'inherit', env: { ...process.env, CREW_SESSION: session } })
  if (result.error) throw result.error
  if (isGitCommit && result.status === 0) {
    const currentHead = headSha()
    if (currentHead && currentHead !== previousHead) log('COMMIT ' + currentHead)
  }
  return result.status ?? 1
}

if (command !== 'init' && !existsSync(project) && !(['status', 'update'].includes(command) && existsSync('.crew/project.json'))) throw Error('Run node crew.mjs init first')
mkdirSync('.crew/sessions', { recursive: true, mode: 0o700 })
const start = performance.now()
log('START')
let code = 1
try {
  code = await execute()
  process.exitCode = code
} finally {
  log((code === 0 ? 'END' : 'FAIL') + ' exit=' + code + ' ' + Math.round(performance.now() - start) + 'ms')
}
