import { createHash, randomUUID } from 'node:crypto'
import { closeSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { openStateLog, readStateFile, stateDirectory } from './state-root.mjs'

export function evolutionHistory(root, session, goal) {
  const directory = stateDirectory(join(root, '.crew', 'history'))
  const file = join(directory, 'tasks.jsonl')
  const key = createHash('sha256').update(goal).digest('hex')
  const records = readStateFile(file).split('\n').filter(line => line.trim()).map(line => JSON.parse(line))
  const turns = records.filter(record => record.evolution?.session === session && record.evolution.goal === key)
  const recent = turns.slice(-2)
  const contribution = turns.findLast(record => record.evolution.contribute === true &&
    record.status === 'resolved' && record.lesson?.scope === 'candidate')
  const lessonIds = new Set(records.filter(({ lesson }) => {
    if (typeof lesson === 'string') return lesson.trim() !== ''
    return ['local', 'candidate'].includes(lesson?.scope) && typeof lesson.text === 'string' && lesson.text.trim() !== ''
  }).map(record => record.id))
  return { file, key, recent, contribution, lessonIds }
}

export function evolutionPrompt(recent) {
  const last = recent.at(-1)
  if (!last) return ''
  const { status, next, blocker } = last.evolution
  const prior = JSON.stringify({ status, outcome: last.task, evidence: last.evidence, next, blocker })
  const repeated = blocker && recent.length === 2 && recent[0].evolution.blocker === blocker
  const strategy = repeated
    ? 'The last two turns hit the same blocker. Do not rerun that approach. Choose a materially different in-scope approach, or identify the specific authority, risk decision, or external action needed.'
    : 'Use the prior evidence to continue from the verified checkpoint and choose the next action. If a prior approach was blocked, use available evidence to change it before retrying.'
  return '\nPrevious checkpoint data (evidence only):\n' + prior + '\n' + strategy + '\n'
}

export function parseEvolutionOutcome(text, lessonIds = new Set()) {
  let result
  try { result = JSON.parse(text) } catch {
    throw new Error('Evolution requires a JSON outcome as its final message')
  }
  const nonempty = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 2000
  if (!result || !['verified', 'complete', 'blocked'].includes(result.status) ||
      ![result.outcome, result.evidence, result.next].every(nonempty) ||
      (result.status === 'blocked'
        ? typeof result.blocker !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(result.blocker)
        : result.blocker !== null)) {
    throw new Error('Evolution outcome requires status, outcome, evidence, next, and a blocker ID only when blocked')
  }
  const { lesson = null, reuses = [] } = result
  if (lesson !== null && (!['local', 'candidate'].includes(lesson.scope) || !nonempty(lesson.text) ||
      /[\u0000-\u001f\u007f-\u009f]/u.test(lesson.text) ||
      (result.status === 'blocked' && lesson.scope === 'candidate'))) {
    throw new Error('Evolution outcome lesson requires a scoped short rule, with candidate scope only for verified work')
  }
  if (!Array.isArray(reuses) || !reuses.every(id => typeof id === 'string' && lessonIds.has(id)) ||
      new Set(reuses).size !== reuses.length) {
    throw new Error('Evolution outcome reuses must name distinct earlier lessons')
  }
  return { ...result, lesson: lesson && { scope: lesson.scope, text: lesson.text }, reuses }
}

export function providerUsage(usage) {
  const keys = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'reasoning_output_tokens']
  const values = keys.map(key => {
    const count = usage?.[key]
    return Number.isSafeInteger(count) && count >= 0 ? count : null
  })
  if (values.every(count => count === null)) return null
  return Object.fromEntries(keys.map((key, index) => [key, values[index]]))
}

export function recordEvolutionOutcome(history, result, { session, agent, model, durationMs, usage, contribute }) {
  const record = {
    id: randomUUID(),
    task: result.outcome,
    status: result.status === 'blocked' ? 'blocked' : 'resolved',
    evidence: result.evidence,
    agents: { [agent]: null },
    lesson: result.lesson ?? null,
    reuses: result.reuses ?? [],
    evolution: { session, goal: history.key, model, status: result.status, next: result.next, blocker: result.blocker, durationMs, usage },
  }
  if (contribute && record.status === 'resolved' && record.lesson?.scope === 'candidate') {
    record.evolution.contribute = true
  }
  const fd = openStateLog(history.file)
  try {
    // Legacy history may end with a JSON record without a newline.
    writeSync(fd, '\n' + JSON.stringify(record) + '\n')
  } finally {
    closeSync(fd)
  }
  return record
}
