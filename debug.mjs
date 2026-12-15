import { constants as fsConstants, fchmodSync, openSync, readFileSync, closeSync, writeSync, existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { appendSessionLog, openStateLog, readStateFile, resolveStateRoot, stateDirectory } from './tools/state-root.mjs'
import { evolutionHistory, evolutionPrompt, parseEvolutionOutcome, providerUsage, recordEvolutionOutcome, runLockedEvolution } from './tools/evolution.mjs'
import { contribute, evolutionSummaryPath } from './tools/contribute.mjs'

const lockRequested = process.argv[2] === '--evolve' && process.env.CREW_EVOLVING === '1'
const evolving = process.argv[2] === '--locked-evolve' && process.env.CREW_EVOLVING === '1'
const stateRoot = (lockRequested || evolving) && process.argv[3] !== undefined
  ? resolveStateRoot(process.argv[3])
  : process.cwd()
const summaryFile = evolving ? process.argv[4] || undefined : undefined
const budget = evolving && process.argv[5] ? Number(process.argv[5]) : null
const projectState = join(stateRoot, '.crew')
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

function evolutionTask(goal, history, { session, agent, model }, summaryPath) {
  const identity = `Assigned identity: CREW_SESSION=${session} CREW_AGENT=${agent} CREW_MODEL=${model}. Preserve it in every Crew command.`
  const stateOption = stateRoot === process.cwd() ? '' : ' --state-root ' + JSON.stringify(stateRoot)
  const state = `Use Crew commands with the selected state (for example, crew status${stateOption}). The code workspace remains the invocation directory.`
  const visualQa = process.env.CREW_VISUAL_QA_MODEL
    ? `\nIf independent visual QA is needed, identify the evidence a reviewer needs. The project selected ${process.env.CREW_VISUAL_QA_MODEL} for that review.`
    : ''
  return [
    identity,
    state,
    goal,
    evolutionPrompt(history.recent),
    ...(summaryPath === undefined ? [] : [
      `The operator authorized this literal summary destination: ${JSON.stringify(summaryFile)}. If you earn a resolved candidate, you may author a sanitized summary there or use an existing prepared summary. Keep private history, raw evidence, and raw lesson text out of it. The host can use the file to create a local draft for independent review. Sharing still requires separate approval.`,
    ]),
    'Deliver one complete, verifiable outcome that advances the agreed goal. Choose the highest-value unmet outcome within the current authority, implement all dependent steps, and run its checks before declaring it verified. A plan, discovery, or partial edit is a checkpoint on the way to the outcome.',
    'Inspect the working tree and prior evidence. Continue scoped work from this session when ownership is clear. Preserve unrelated work and other workers’ files. Resolve routine decisions and recoverable failures yourself. If blocked, identify the specific intervention and what you tried.',
    'Deliver the agreed outcome and make the next comparable task easier, cheaper, or more reliable when the evidence supports a reusable improvement. Keep review, testing, permissions, and approval gates. Use observed delays, retries, human interventions, and verified results to choose the smallest useful improvement. Check it on the next comparable task and keep, revise, or retire it. Do not manufacture another task.',
    'Keep project state and evidence private. For public progress use crew say with a sanitized message. Leave changes for independent review. Do not commit, push, delegate, start another model, change permissions, or use external services.',
    'Return exactly one JSON object as your final message. Use status "verified" for a finished outcome, "complete" when the goal is verified complete, or "blocked" when progress needs a specific intervention. Include string fields outcome, evidence (the check and its observed result), and next (the next action or reviewer). Include blocker (a stable identifier for the obstacle when blocked, otherwise null). The host writes the record to Crew history.',
    ...(budget === null ? [] : [
      'Report newly observed evidence from the work you actually checked. If repeating prior evidence is the only result or the next action requires human intervention or independent review, report blocked. For a blocked outcome, include retryable: true only if the evidence supports a materially different next action within the existing goal and permissions.',
    ]),
    'Before returning the outcome, consider whether the observed evidence supports a short rule worth recalling. If so, include lesson with scope "local" and string text. Use "candidate" only for verified practices supported by evidence in a second context. Include reuses as an array of earlier Crew lesson IDs only if you actually applied them. These fields are optional. Leave them out when no lesson or reuse is supported. The host records them privately. A contribution remains a separate local proposal for human review.',
    visualQa,
  ].join('\n')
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

function invokeCodex(prompt, onMessage, { review = false, timeoutMs } = {}) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn('codex', ['exec', '--ephemeral', '--sandbox', evolving && !review ? 'workspace-write' : 'read-only', ...(evolving ? ['--ignore-user-config'] : []), '--json', '-m', process.env.CREW_MODEL, '-'], {
        stdio: ['pipe', 'pipe', 'ignore', ...(evolving ? [3] : [])],
        detached: Boolean(timeoutMs),
        env: review ? { ...process.env, CREW_AGENT: 'reviewer' } : process.env,
      })
    } catch {
      reject(new Error('codex'))
      return
    }

    let timedOut = false
    const timer = timeoutMs && setTimeout(() => {
      timedOut = true
      // Queue workers own a process group so a timed-out helper cannot keep
      // writing after the next attempt starts. Wait for close before returning.
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
      }
    }, timeoutMs)
    let remainder = ''
    let turnCompleted = false
    let usage = null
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
      if (event?.type === 'turn.failed' || event?.type === 'error') turnFailed = true
      if (event?.type === 'turn.completed') {
        turnCompleted = true
        usage = providerUsage(event.usage)
      }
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
      clearTimeout(timer)
      if (remainder) consumeLine(remainder)
      if (timedOut || code !== 0 || spawnError || invalidOutput || turnFailed || !turnCompleted || !sawResponse) {
        reject(Object.assign(new Error('codex result'), { usage, timedOut }))
      } else {
        resolve(usage)
      }
    })
    child.stdin.on('error', () => { spawnError = true })
    child.stdin.end(prompt)
  })
}

function materializeProposal(record, expectedPath) {
  try {
    const path = evolutionSummaryPath(summaryFile, stateRoot)
    if (expectedPath !== undefined && path !== expectedPath) throw new Error('Summary destination changed')
    contribute(record.id, path, stateRoot, { replay: true })
  } catch {
    process.stderr.write('Local contribution proposal pending. Check the summary and draft, then retry with --contribute in this session.\n')
    return false
  }
  process.stdout.write('Local contribution proposal ready for independent review.\n')
  return true
}

async function runTurn(task, { session, agent, model }, history, checkOutcome) {
  const instructions = instructionBlock(agent)
  const prompt = `=== CREW INSTRUCTIONS ===\n${instructions}\n=== TASK ===\n${task}`
  const fd = ensurePrivateLog(session)
  try {
    logBlock(fd, 'INSTRUCTIONS', cleanTerminalText(instructions), session, agent, model)
    logBlock(fd, 'PROMPT', cleanTerminalText(task), session, agent, model)
    let finalMessage
    let usage = null
    const started = performance.now()
    const evidence = () => ({ session, agent, model, usage, durationMs: Math.round(performance.now() - started) })
    const failure = (outcome, evidenceText, next, blocker) =>
      recordEvolutionOutcome(history, { status: 'blocked', outcome, evidence: evidenceText, next, blocker }, evidence())

    try {
      usage = await invokeCodex(prompt, text => {
        logBlock(fd, 'RESPONSE', text, session, agent, model)
        finalMessage = text
        if (!evolving) process.stdout.write(text.endsWith('\n') ? text : text + '\n')
      })
    } catch (error) {
      usage = error.usage ?? null
      if (evolving) failure('Evolution model turn failed',
        'The model process failed to return a successful completed turn.',
        'Check model availability and the private debug trace before retrying.', 'model-turn-failed')
      throw error
    }
    if (!evolving) return

    let result
    try { result = parseEvolutionOutcome(finalMessage, history.lessonIds) } catch (error) {
      failure('Evolution outcome could not be verified', error.message,
        'Check the private trace and return the structured outcome after verifying the work.', 'invalid-outcome')
      process.stderr.write(error.message + '\n')
      throw error
    }
    const { outcome, contribute } = checkOutcome(result)
    const record = recordEvolutionOutcome(history, outcome, { ...evidence(), contribute })
    const message = `Evolution turn ${outcome.status}. See private Crew history for the evidence.`
    appendSessionLog(stateRoot, session, [new Date().toISOString(), session, agent, 'listen',
      'MODEL ' + model + ' MESSAGE ' + message].join('  ') + '\n')
    process.stdout.write(message + '\n')
    return record
  } catch (error) {
    logBlock(fd, 'ERROR', 'Crew debug failed.', session, agent, model)
    throw error
  } finally {
    closeSync(fd)
  }
}

const normalizeEvidence = text => text.trim().replace(/\s+/gu, ' ')

async function evolve(identity) {
  const { session, agent } = identity
  const supervised = budget !== null
  let turns = 0
  const stop = (reason, code) => {
    if (supervised) {
      const message = `Evolution supervisor stopped: ${reason} (${turns} turn${turns === 1 ? '' : 's'}).`
      appendSessionLog(stateRoot, session, [new Date().toISOString(), session, 'autopilot', 'evolve', message].join('  ') + '\n')
      process.stdout.write(message + '\n')
    }
    return code
  }

  try {
    const goalPath = join(projectState, 'goal.md')
    const snapshot = readStateFile(goalPath)
    const goal = snapshot.trim()
    if (!goal) throw new Error('Missing project goal')
    const goalChanged = () => readStateFile(goalPath, { optional: true }) !== snapshot
    let history = evolutionHistory(stateRoot, session, goal)
    let summaryPath
    if (supervised && goalChanged()) return stop('goal-changed', 2)
    if (summaryFile !== undefined && history.contribution) {
      if (!materializeProposal(history.contribution)) return stop('error', 1)
      if (!supervised) return 0
    }
    if (history.recent.at(-1)?.evolution.status === 'complete') {
      process.stdout.write('This session already recorded the goal as complete. Check Crew history for evidence and review.\n')
      return stop('complete', 0)
    }
    if (summaryFile !== undefined && !history.contribution) {
      try { summaryPath = evolutionSummaryPath(summaryFile, stateRoot) } catch {
        process.stderr.write('Choose a writable summary file inside the workspace and outside private Crew state.\n')
        return stop('error', 1)
      }
    }
    const seenEvidence = new Set(history.turns.filter(record => record.evolution.status === 'verified')
      .map(record => normalizeEvidence(record.evidence)))
    const lastBlocker = history.recent.at(-1)?.evolution.blocker
    const seenBlockers = new Set(lastBlocker ? [lastBlocker] : [])
    while (turns < (budget ?? 1)) {
      if (supervised && goalChanged()) return stop('goal-changed', 2)
      turns++
      let result
      let interrupted
      const record = await runTurn(evolutionTask(goal, history, identity, summaryPath), identity, history, outcome => {
        result = outcome
        if (supervised && goalChanged()) {
          interrupted = 'goal-changed'
          result = { status: 'blocked', outcome: 'Goal changed during evolution',
            evidence: 'The goal file no longer matched the starting snapshot after the worker finished.',
            next: 'Review the workspace and confirm the active goal before resuming.', blocker: interrupted }
        } else if (supervised && outcome.status !== 'blocked' && seenEvidence.has(normalizeEvidence(outcome.evidence))) {
          interrupted = 'no-progress'
          result = { status: 'blocked', outcome: 'Evolution repeated earlier verification evidence',
            evidence: outcome.evidence, next: 'Review the checkpoint and identify a new in-scope check.', blocker: interrupted }
        }
        return { outcome: result, contribute: summaryPath !== undefined }
      })
      if (interrupted) return stop(interrupted, 2)
      if (record.evolution.contribute) {
        if (!materializeProposal(record, summaryPath)) return stop('error', 1)
        summaryPath = undefined
      }
      if (result.status === 'complete') return stop('complete', 0)
      if (result.status === 'blocked') {
        if (supervised && seenBlockers.has(result.blocker)) return stop('repeat-blocker', 2)
        if (!supervised || result.retryable !== true || turns >= budget) return stop('blocked', 2)
        seenBlockers.add(result.blocker)
      } else {
        seenEvidence.add(normalizeEvidence(result.evidence))
      }
      if (turns < (budget ?? 1)) history = evolutionHistory(stateRoot, session, goal)
    }
    return stop('budget', 0)
  } catch (error) {
    stop('error', 1)
    throw error
  }
}

async function main() {
  if (lockRequested) {
    process.exitCode = runLockedEvolution(stateRoot, process.argv[1], process.argv.slice(3))
    return
  }
  const identity = { session: requiredIdentifier('CREW_SESSION'), agent: requiredIdentifier('CREW_AGENT'),
    model: requiredIdentifier('CREW_MODEL') }
  stateDirectory(projectState)
  if (evolving) {
    if (process.env.CREW_LOCK_OWNER !== String(process.pid)) throw new Error('Missing evolution lock')
    if (budget !== null && (!Number.isInteger(budget) || budget < 1 || budget > 100)) throw new Error('Invalid turn budget')
    const queue = process.argv[6]
    if (queue) {
      const { runQueue } = await import('./tools/evolution-queue.mjs')
      process.exitCode = await runQueue({ root: stateRoot, name: queue, budget, identity, invokeCodex })
    } else process.exitCode = await evolve(identity)
  } else {
    await runTurn(readTask(), identity)
  }
}

main().catch(error => {
  process.stderr.write(lockRequested ? error.message + '\n' : 'Crew debug failed.\n')
  process.exitCode = 1
})
