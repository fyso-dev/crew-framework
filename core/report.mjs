import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { acceptedEvolution, revokedLessons } from '../tools/project.mjs'
import { readStateFile, stateDirectory } from '../tools/state-root.mjs'
import { taskKeyOf } from '../tools/task-links.mjs'

const args = process.argv.slice(2)
const stateRoot = args[0] === '--state-root' ? args.splice(0, 2)[1] : process.cwd()
const wanted = args[0] === '--task' ? args.splice(0, 2)[1] : undefined
const wantedKey = wanted === undefined ? null : taskKeyOf(wanted)
if (wanted !== undefined && !wantedKey) throw Error('Provide a task as owner/repo#number or a task name')
const recall = args[0] === '--recall'
const reviewing = recall && args[1] === '--review'
const reviewId = args[2]
if (reviewing && (args.length !== 3 || !reviewId?.trim())) throw Error('Provide one lesson ID for review')
const terms = [...new Set(args.slice(1).map(term => term.trim().toLowerCase()).filter(Boolean))]
if (recall && !reviewing && !terms.length) throw Error('Provide one or more keywords')
const crew = stateDirectory(join(stateRoot, '.crew'))
const history = stateDirectory(join(crew, 'history'))
const memories = []
const records = readStateFile(join(history, 'tasks.jsonl')).split('\n').map((line, index) => {
  if (!line.trim()) return undefined
  try { return JSON.parse(line) } catch { throw Error('Invalid record on line ' + (index + 1)) }
})
const revoked = revokedLessons(stateRoot, records)
const ids = new Set()
const costs = new Map()
const nonempty = value => typeof value === 'string' && value.trim().length > 0
let resolved = 0
let checkpoints = 0
let total = 0
let listed = 0
let missing = 0
let measured = 0
let review
const details = []

for (const [index, record] of records.entries()) {
  if (record === undefined) continue
  try {
    const { id, task, status, evidence, agents, lesson: storedLesson, reuses, evolution, queue } = record
    const lesson = typeof storedLesson === 'string' ? { scope: 'local', text: storedLesson } : storedLesson
    if (![id, task, evidence].every(nonempty) || ids.has(id) ||
        (!['resolved', 'blocked'].includes(status) && !(status === 'checkpoint' && evolution?.status === 'verified')) ||
        !Array.isArray(reuses) || !reuses.every(ref => ids.has(ref)) ||
        !agents || Array.isArray(agents) || typeof agents !== 'object' || !Object.keys(agents).length ||
        (lesson !== null && (!nonempty(lesson?.text) || !['local', 'candidate'].includes(lesson.scope)))) {
      throw Error()
    }
    const draft = evolution && !acceptedEvolution(record)
    if (recall) {
      ids.add(id)
      if (!lesson || draft || revoked.has(id)) continue
      if (reviewing) {
        if (id === reviewId && status === 'resolved' && lesson.scope === 'local') {
          review = { id, task, evidence, scope: lesson.scope, rule: lesson.text }
        }
        continue
      }
      const content = (task + ' ' + lesson.text).toLowerCase()
      const score = terms.filter(term => content.includes(term)).length
      if (score) memories.push({ score, position: index, item: { id, status, rule: lesson.text } })
      continue
    }
    for (const [name, usd] of Object.entries(agents))
      if (!nonempty(name) || !(usd === null || (Number.isFinite(usd) && usd >= 0))) throw Error()
    // Every record is still validated; only those of the requested task are counted and listed.
    // A full reference names its owner, so it matches exactly; a short name matches by key.
    if (wantedKey && !(wanted.includes('#') ? record.taskRef === wanted : taskKeyOf(record.taskRef) === wantedKey)) {
      ids.add(id)
      continue
    }
    listed++
    for (const [name, usd] of Object.entries(agents)) {
      const cost = costs.get(name) ?? { usd: 0, pending: 0, measured: 0 }
      if (usd === null) {
        cost.pending++
        missing++
      } else {
        cost.usd += usd
        cost.measured++
        total += usd
        measured++
      }
      costs.set(name, cost)
    }
    ids.add(id)
    // Keep historical turn records readable without counting their claims as accepted goals.
    const pending = status === 'checkpoint' || (status === 'resolved' && draft)
    if (pending) checkpoints++
    else if (status === 'resolved') resolved++
    const taskAgents = Object.entries(agents).map(([name, usd]) =>
      name + ' (USD ' + (usd === null ? 'unknown' : Number(usd.toFixed(8))) + ')').join(', ')
    details.push(id + ' · ' + (pending ? 'checkpoint' : status) + ' · ' + task + ' · ' + taskAgents,
      '  Evidence · ' + evidence)
    if (evolution && !draft) details.push('  Accepted reference · ' + evolution.acceptance.proof)
    if (Number.isSafeInteger(evolution?.durationMs) && evolution.durationMs >= 0) {
      details.push('  Turn duration · ' + evolution.durationMs + ' ms')
    }
    if (evolution?.usage) {
      const tokens = count => Number.isSafeInteger(count) && count >= 0 ? count : 'unknown'
      const { input_tokens, cached_input_tokens, output_tokens } = evolution.usage
      details.push('  Tokens · input ' + tokens(input_tokens) + ' · cached input ' + tokens(cached_input_tokens) +
        ' · output ' + tokens(output_tokens))
    }
    if (lesson) details.push('  Lesson ' + lesson.scope + (revoked.has(id) ? ' (revoked)' : draft ? ' (draft)' : '') + ' · ' + lesson.text)
    if (reuses.length) details.push('  Reused · ' + reuses.join(', '))
    if (queue?.retired) details.push('  Retired · ' + queue.retired)
    if (queue?.attempts) details.push('  Attempts · ' + queue.attempts)
  } catch {
    throw Error('Invalid record, duplicate ID, or unknown reference on line ' + (index + 1))
  }
}

function cost(usd, count, pending) {
  const amount = count ? 'USD ' + Number(usd.toFixed(8)) : 'no data'
  return amount + (pending ? ' · unmeasured ' + pending : '')
}
if (reviewing) {
  if (!review) throw Error('No resolved local lesson with that ID in the selected project')
  console.log(JSON.stringify(review))
} else if (recall) {
  memories.sort((a, b) => b.score - a.score || b.position - a.position)
  console.log(JSON.stringify(memories.slice(0, 3).map(memory => memory.item)))
} else {
  console.log('Tasks ' + listed + ' · resolved ' + resolved + ' · blocked ' + (listed - resolved - checkpoints) + (checkpoints ? ' · checkpoints ' + checkpoints : ''))
  console.log('Known spend · ' + cost(total, measured, missing))
  for (const [name, data] of costs) console.log(name + ' · ' + cost(data.usd, data.measured, data.pending))
  for (const detail of details) console.log(detail)
  if (existsSync(join(history, 'tasks.jsonl.1'))) {
    console.log('Older records are in .crew/history/tasks.jsonl.1 and are not in these totals.')
  }
}
