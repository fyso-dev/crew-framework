import { constants as fsConstants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, closeSync, writeSync } from 'node:fs'
import { spawn } from 'node:child_process'

const identifier = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/

function requiredIdentifier(name) {
  const value = process.env[name]
  if (!value || !identifier.test(value)) throw new Error('configuration')
  return value
}

function readTask() {
  const task = readFileSync(0, 'utf8')
  if (!task.trim()) throw new Error('task')
  return task
}

function instructionBlock() {
  const files = [
    'core/AGENTS.md',
    'core/agreement.md',
    'AGENTS.md',
    '.crew/project.json',
  ]
  return files.map(path => `--- ${path} ---\n${readFileSync(path, 'utf8')}`).join('\n')
}

function cleanTerminalText(value) {
  return value
    .replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\)|[@-Z\\-_])/gu, '')
    .replace(/\r\n?/gu, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, '')
}

function ensurePrivateLog(session) {
  const crewStat = lstatSync('.crew')
  if (!crewStat.isDirectory() || crewStat.isSymbolicLink()) throw new Error('log path')
  const directory = '.crew/debug'
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const directoryStat = lstatSync(directory)
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new Error('log path')
  const dirFd = openSync(directory, fsConstants.O_RDONLY)
  try { fchmodSync(dirFd, 0o700) } finally { closeSync(dirFd) }

  const path = `${directory}/${session}.log`
  let existing
  try { existing = lstatSync(path) } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw new Error('log path')
  const flags = fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW
  const fd = openSync(path, flags, 0o600)
  try {
    if (!fstatSync(fd).isFile()) throw new Error('log path')
    fchmodSync(fd, 0o600)
  } catch (error) {
    closeSync(fd)
    throw error
  }
  return fd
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
      child = spawn('codex', ['exec', '--ephemeral', '--sandbox', 'read-only', '--json', '-m', process.env.CREW_MODEL, '-'], {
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
  const task = readTask()
  const instructions = instructionBlock()
  const prompt = `=== CREW INSTRUCTIONS ===\n${instructions}\n=== TASK ===\n${task}`
  const fd = ensurePrivateLog(session)
  try {
    logBlock(fd, 'INSTRUCTIONS', cleanTerminalText(instructions), session, agent, model)
    logBlock(fd, 'PROMPT', cleanTerminalText(task), session, agent, model)
    try {
      await invokeCodex(prompt, text => {
        logBlock(fd, 'RESPONSE', text, session, agent, model)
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
