import { constants as fsConstants, fchmodSync, openSync, readFileSync, closeSync, writeSync, existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { appendSessionLog, openStateLog, readStateFile, resolveStateRoot, stateDirectory } from './tools/state-root.mjs'

const evolving = process.argv[2] === '--evolve' && process.env.CREW_EVOLVING === '1'
const stateRoot = evolving && process.argv[3] !== undefined
  ? resolveStateRoot(process.argv[3])
  : process.cwd()
const projectState = join(stateRoot, '.crew')
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/

function requiredIdentifier(name) {
  const value = process.env[name]
  if (!value || !identifier.test(value)) throw new Error('configuration')
  return value
}

function readTask() {
  if (evolving) {
    const goal = readStateFile(join(projectState, 'goal.md')).trim()
    if (!goal) throw Error('Missing project goal')
    const { CREW_SESSION, CREW_AGENT, CREW_MODEL } = process.env
    const identity = 'Assigned identity for all commands and task records: CREW_SESSION=' + CREW_SESSION +
      ' CREW_AGENT=' + CREW_AGENT + ' CREW_MODEL=' + CREW_MODEL + '. Use this exact session ID for the task. Never invent another identity.'
    const stateInstructions = stateRoot === process.cwd() ? '' :
      '\nUse Crew commands with --state-root ' + JSON.stringify(stateRoot) +
      ' and read roles and knowledge from that root. The code workspace remains the invocation directory. Keep project state private.\n'
    return identity + stateInstructions + '\n' + goal + '\nComplete one autonomous iteration now. Read the current state, identify the highest-value unmet criterion you can safely improve, explain your decision briefly, implement a small change and test it. Avoid files with existing changes and other workers’ scopes. If blocked or complete, report why. Leave the diff for independent review. Do not commit, push, delegate, start another model, change permissions or use external services. The host records the transcript. Append your verified outcome to ' + join(stateRoot === process.cwd() ? '.' : stateRoot, '.crew', 'history', 'tasks.jsonl') + ' and check the report. Return the outcome, evidence and next step.'
  }
  const task = readFileSync(0, 'utf8')
  if (!task.trim()) throw new Error('task')
  return task
}

function instructionBlock(agent) {
  const core = ['AGENTS.md', 'constitution.md', 'delegation.md', 'learning.md', 'evolution.md']
  const sections = core.map(name => 'core/' + name).filter(path => existsSync(new URL(path, import.meta.url)))
    .map(path => [path, readFileSync(new URL(path, import.meta.url), 'utf8')])
  if (existsSync('AGENTS.md')) sections.push(['AGENTS.md', readFileSync('AGENTS.md', 'utf8')])
  const projectFiles = ['config.json', 'purpose.md']
  if (stateDirectory(join(projectState, 'agents'), { optional: true })) projectFiles.push(join('agents', agent + '.md'))
  for (const path of projectFiles) {
    const text = readStateFile(join(projectState, path), { optional: true })
    if (text !== null) sections.push([join('.crew', path), text])
  }
  return sections.map(([path, text]) => `--- ${path} ---\n${text}`).join('\n')
}

function cleanTerminalText(value) {
  return value
    .replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\)|[@-Z\\-_])/gu, '')
    .replace(/\r\n?/gu, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, '')
}

function ensurePrivateLog(session) {
  stateDirectory(projectState)
  const directory = stateDirectory(join(projectState, 'debug'), { create: true })
  const dirFd = openSync(directory, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
  try { fchmodSync(dirFd, 0o700) } finally { closeSync(dirFd) }
  return openStateLog(join(directory, session + '.log'))
}

function logBlock(fd, title, body, session, agent, model) {
  const timestamp = new Date().toISOString()
  const byteLength = Buffer.byteLength(body, 'utf8')
  const header = `=== ${title} session=${session} agent=${agent} model=${model} time=${timestamp} bytes=${byteLength} ===\n`
  writeSync(fd, header + body + (body.endsWith('\n') ? '' : '\n'))
}

function invokeCodex(prompt, onMessage) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn('codex', ['exec', '--ephemeral', '--sandbox', evolving ? 'workspace-write' : 'read-only', ...(evolving ? ['--ignore-user-config'] : []), '--json', '-m', process.env.CREW_MODEL, '-'], {
        stdio: ['pipe', 'pipe', 'ignore'],
      })
    } catch {
      reject(new Error('codex'))
      return
    }

    let remainder = ''
    let turnCompleted = false
    let turnFailed = false
    let sawResponse = false
    let invalidOutput = false
    let spawnError = false

    const consumeLine = line => {
      if (!line) return
      let event
      try { event = JSON.parse(line) } catch {
        invalidOutput = true
        return
      }
      if (event?.type === 'turn.failed') turnFailed = true
      if (event?.type === 'turn.completed') turnCompleted = true
      if (event?.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') {
        const text = cleanTerminalText(event.item.text)
        if (text.trim()) {
          sawResponse = true
          onMessage(text)
        }
      }
    }

    child.on('error', () => { spawnError = true })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      remainder += chunk
      let newline
      while ((newline = remainder.indexOf('\n')) !== -1) {
        consumeLine(remainder.slice(0, newline))
        remainder = remainder.slice(newline + 1)
      }
    })
    child.on('close', code => {
      if (remainder) consumeLine(remainder)
      if (code !== 0 || spawnError || invalidOutput || turnFailed || !turnCompleted || !sawResponse) {
        reject(new Error('codex result'))
      } else {
        resolve()
      }
    })
    child.stdin.on('error', () => { spawnError = true })
    child.stdin.end(prompt)
  })
}

async function main() {
  const session = requiredIdentifier('CREW_SESSION')
  const agent = requiredIdentifier('CREW_AGENT')
  const model = requiredIdentifier('CREW_MODEL')
  stateDirectory(projectState)
  const task = readTask()
  const instructions = instructionBlock(agent)
  const prompt = `=== CREW INSTRUCTIONS ===\n${instructions}\n=== TASK ===\n${task}`
  const fd = ensurePrivateLog(session)
  try {
    logBlock(fd, 'INSTRUCTIONS', cleanTerminalText(instructions), session, agent, model)
    logBlock(fd, 'PROMPT', cleanTerminalText(task), session, agent, model)
    try {
      await invokeCodex(prompt, text => {
        logBlock(fd, 'RESPONSE', text, session, agent, model)
        if (evolving) {
          const line = [new Date().toISOString(), session, agent, 'listen', 'MODEL ' + model + ' MESSAGE ' + text.replace(/\s+/g, ' ')].join('  ') + '\n'
          appendSessionLog(stateRoot, session, line)
        }
        process.stdout.write(text)
        if (!text.endsWith('\n')) process.stdout.write('\n')
      })
    } catch {
      logBlock(fd, 'ERROR', 'Crew debug failed.', session, agent, model)
      throw new Error('codex result')
    }
  } finally {
    closeSync(fd)
  }
}

main().catch(() => {
  process.stderr.write('Crew debug failed.\n')
  process.exitCode = 1
})
