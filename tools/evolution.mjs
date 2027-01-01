import { createHash, randomUUID } from 'node:crypto'
import { closeSync, writeSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { acceptedEvolution, revokedLessons } from './project.mjs'
import { openStateLog, readStateFile, stateDirectory } from './state-root.mjs'
import { historyFields } from './task-links.mjs'

// Keep a stable inode. The OS releases the lock when the runner and worker
// both close fd 3, including after a crash. Never unlink an active lock file.
export function runLockedEvolution(root, script, args) {
  const directory = stateDirectory(join(root, '.crew', 'history'))
  const fd = openStateLog(join(directory, '.evolution.lock'))
  try {
    const lock = `
      use Fcntl qw(LOCK_EX LOCK_NB);
      use Errno qw(EAGAIN EWOULDBLOCK);
      $^F = 3;
      open(my $lock, ">&=3") or die "Cannot open Crew evolution lock: $!\\n";
      unless (flock($lock, LOCK_EX | LOCK_NB)) {
        if ($! == EAGAIN || $! == EWOULDBLOCK) {
          print STDERR "Crew evolution is already running for this state root.\\n";
          exit 2;
        }
        die "Cannot acquire Crew evolution lock: $!\\n";
      }
      $ENV{CREW_LOCK_OWNER} = $$;
      exec { $ARGV[0] } @ARGV or die "Cannot start Crew evolution runner: $!\\n";
    `
    const perlArgs = ['-e', lock, '--', process.execPath, script, '--locked-evolve', ...args]
    const options = { stdio: ['inherit', 'inherit', 'inherit', fd] }
    let result = spawnSync('perl', perlArgs, options)
    if (result.error?.code === 'ENOENT') result = spawnSync('/usr/bin/perl', perlArgs, options)
    if (result.error?.code === 'ENOENT') throw new Error('Crew evolution requires Perl with flock support')
    if (result.error) throw result.error
    return result.status ?? 1
  } finally {
    closeSync(fd)
  }
}

export function evolutionHistory(root, session, goal) {
  const directory = stateDirectory(join(root, '.crew', 'history'))
  const file = join(directory, 'tasks.jsonl')
  const key = createHash('sha256').update(goal).digest('hex')
  const records = readStateFile(file).split('\n').filter(line => line.trim()).map(line => JSON.parse(line))
  const turns = records.filter(record => record.evolution?.session === session && record.evolution.goal === key)
  const recent = turns.slice(-2)
  const contribution = turns.findLast(record => record.evolution.contribute === true &&
    ['resolved', 'checkpoint'].includes(record.status) && record.lesson?.scope === 'candidate')
  const revoked = revokedLessons(root, records)
  const lessonIds = new Set(records.filter(record => {
    const {id,lesson,evolution,status} = record
    if (revoked.has(id)) return false
    // An unfinished checkpoint can inform only its own continuation.
    const continuing = status === 'checkpoint' && evolution?.status === 'verified' &&
      evolution.session === session && evolution.goal === key
    if (evolution && !continuing && !acceptedEvolution(record)) return false
    if (typeof lesson === 'string') return lesson.trim() !== ''
    return ['local', 'candidate'].includes(lesson?.scope) && typeof lesson.text === 'string' && lesson.text.trim() !== ''
  }).map(record => record.id))
  return { file, key, turns, recent, contribution, lessonIds }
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
  if (result.status === 'blocked' && result.retryable !== undefined && typeof result.retryable !== 'boolean') {
    throw new Error('Evolution retryable must be a boolean')
  }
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

export function recordEvolutionOutcome(history, result, { session, agent, model, durationMs, usage, contribute, acceptance }) {
  const record = {
    id: acceptance?.attempt ?? randomUUID(),
    task: result.outcome,
    // history.file is .crew/history/tasks.jsonl; task above stays the description.
    ...historyFields(dirname(dirname(history.file)), session),
    status: result.status === 'complete' ? 'resolved' : result.status === 'verified' ? 'checkpoint' : 'blocked',
    evidence: result.evidence,
    agents: { [agent]: null },
    lesson: result.lesson ?? null,
    reuses: result.reuses ?? [],
    evolution: { session, goal: history.key, model, status: result.status, next: result.next, blocker: result.blocker, durationMs, usage, acceptance },
  }
  if (contribute && record.status !== 'blocked' && record.lesson?.scope === 'candidate') {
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
