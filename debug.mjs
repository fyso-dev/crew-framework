import { constants as fsConstants, fchmodSync, openSync, readFileSync, closeSync, writeSync, existsSync } from 'node:fs'
import { agentContext } from './tools/agent-context.mjs'
import { cleanTerminalText, codexTurn } from './tools/codex-turn.mjs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { goalAcceptance } from './tools/queue-check.mjs'
import { appendSessionLog, openStateLog, readStateFile, resolveStateRoot, stateDirectory } from './tools/state-root.mjs'
import { evolutionHistory, evolutionPrompt, parseEvolutionOutcome, recordEvolutionOutcome, runLockedEvolution } from './tools/evolution.mjs'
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
    'Operator Goal (.crew/goal.md, trimmed SHA-256=' + history.key + '): ' + goal,
    evolutionPrompt(history.recent),
    ...(summaryPath === undefined ? [] : [
      `The operator authorized this literal summary destination: ${JSON.stringify(summaryFile)}. If you earn a resolved candidate, you may author a sanitized summary there or use an existing prepared summary. Keep private history, raw evidence, and raw lesson text out of it. The host can use the file to create a local draft for independent review. Sharing still requires separate approval.`,
    ]),
    'Deliver one complete, verifiable outcome that advances the agreed goal. Choose the highest-value unmet outcome within the current authority, implement all dependent steps, and run its checks before declaring it verified. A plan, discovery, or partial edit is a checkpoint on the way to the outcome.',
    'Inspect the working tree and prior evidence. Continue scoped work from this session when ownership is clear. Preserve unrelated work and other workers’ files. Resolve routine decisions and recoverable failures yourself. If blocked, identify the specific intervention and what you tried.',
    'Deliver the agreed outcome and make the next comparable task easier, cheaper, or more reliable when the evidence supports a reusable improvement. Keep review, testing, permissions, and approval gates. Use observed delays, retries, human interventions, and verified results to choose the smallest useful improvement. Check it on the next comparable task and keep, revise, or retire it. Do not manufacture another task.',
    'Keep project state and evidence private. For public progress use crew say with a sanitized message. Leave changes for independent review. Do not commit, push, delegate, start another model, change permissions, or use external services.',
    'Return exactly one JSON object as your final message. Use status "verified" for a finished checkpoint, "complete" only when all operator-approved reference outputs match, or "blocked" when progress needs a specific intervention. Include string fields outcome, evidence (the check and its observed result), and next (the next action or reviewer). Include blocker (a stable identifier for the obstacle when blocked, otherwise null). The host writes the record to Crew history.',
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

const invokeQueueCodex = (prompt, onMessage, options) =>
  codexTurn(prompt, onMessage, { ...options, evolving:true, mode:options.review ? 'reviewer' : 'queue-worker' })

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
  // Plain debug honors the user's Codex config. Add its contract in band
  // rather than replacing any configured developer instructions.
  const instructions = (evolving ? '' : agentContext('debug') + '\n') + instructionBlock(agent)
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
      usage = await codexTurn(prompt, text => {
        logBlock(fd, 'RESPONSE', text, session, agent, model)
        finalMessage = text
        if (!evolving) process.stdout.write(text.endsWith('\n') ? text : text + '\n')
      }, { evolving, mode:evolving ? 'evolution' : 'debug' })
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
    const { outcome, contribute, acceptance } = checkOutcome(result)
    const record = recordEvolutionOutcome(history, outcome, { ...evidence(), contribute, acceptance })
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
    if (!supervised && code === 2) process.stdout.write('Evolution goal pending: ' + reason + '.\n')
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
    if (goalChanged()) return stop('goal-changed', 2)
    const check = goalAcceptance(stateRoot, history.key)
    const previous = history.recent.at(-1)
    const complete = previous?.evolution.status === 'complete'
    if (complete) {
      const saved = previous.evolution.acceptance
      const current = check(previous.id)
      if (previous.status !== 'resolved' || current.reason || saved?.attempt !== previous.id ||
          saved.kind !== current.kind || saved.revision !== current.revision || saved.proof !== current.proof) {
        return stop('stale-acceptance', 2)
      }
    }
    if (summaryFile !== undefined && history.contribution) {
      if (!materializeProposal(history.contribution)) return stop('error', 1)
      if (!supervised && !complete) return stop('checkpoint', 2)
    }
    if (complete) {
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
      if (goalChanged()) return stop('goal-changed', 2)
      turns++
      let result
      let interrupted
      const record = await runTurn(evolutionTask(goal, history, identity, summaryPath), identity, history, outcome => {
        result = outcome
        if (goalChanged()) {
          interrupted = 'goal-changed'
          result = { status: 'blocked', outcome: 'Goal changed during evolution',
            evidence: 'The goal file no longer matched the starting snapshot after the worker finished.',
            next: 'Review the workspace and confirm the active goal before resuming.', blocker: interrupted }
        } else if (outcome.status !== 'blocked' && seenEvidence.has(normalizeEvidence(outcome.evidence))) {
          interrupted = 'no-progress'
          result = { status: 'blocked', outcome: 'Evolution repeated earlier verification evidence',
            evidence: outcome.evidence, next: 'Review the checkpoint and identify a new in-scope check.', blocker: interrupted }
        }
        if (result.status === 'complete') {
          const acceptance = check(randomUUID())
          if (!acceptance.reason) return { outcome: result, acceptance, contribute: summaryPath !== undefined }
          interrupted = acceptance.reason
          result = { status: 'blocked', outcome: 'Goal acceptance was not established',
            evidence: interrupted, next: 'Check the reviewed output hashes or run an approved queue.', blocker: interrupted }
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
    return stop(supervised ? 'budget' : 'checkpoint', 2)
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
    if (process.argv[7]) {
      const { planCommand } = await import('./tools/queue-plan.mjs')
      process.exitCode = planCommand(stateRoot,process.argv[7],identity,process.argv[8] || undefined,process.argv[9],process.argv[10])
      return
    }
    if (queue) {
      const { runQueue } = await import('./tools/evolution-queue.mjs')
      process.exitCode = await runQueue({ root: stateRoot, name: queue, budget, identity, invokeCodex:invokeQueueCodex })
    } else process.exitCode = await evolve(identity)
  } else {
    await runTurn(readTask(), identity)
  }
}

main().catch(error => {
  process.stderr.write(lockRequested ? error.message + '\n' : 'Crew debug failed.\n')
  process.exitCode = 1
})
