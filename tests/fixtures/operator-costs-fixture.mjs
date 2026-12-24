// Synthetic operator sessions over the insights fixture, on local days so that the periods of the view are stable:
// a session resumed on a second day, one of two models, one whose totals went down, a short one, one still without
// a total, one without a transcript, one that a flow also used, and the provisional id of a queued job.
import {mkdirSync, writeFileSync} from 'node:fs'
import {appendFile} from 'node:fs/promises'
import {join} from 'node:path'
import {sessions, writeFixture} from './insights-fixture.mjs'

export const operatorSession = n => `bbbbbbbb-0000-4000-8000-${String(n).padStart(12, '0')}`
const at = (day, hour, minute = 0) => new Date(2026, 11, day, hour, minute).toISOString()
const opus = 'claude-opus-5-6', sonnet = 'claude-sonnet-5-6'

/** A prompt and its reply, of 1000 tokens per block of `size`. */
const turn = (day, hour, message, model = opus, size = 1) => [
  {type:'user', timestamp:at(day, hour), message:{content:'secret prompt ' + message}},
  {type:'assistant', timestamp:at(day, hour, 1), message:{id:message, model,
    usage:{input_tokens:100 * size, cache_read_input_tokens:600 * size, cache_creation_input_tokens:200 * size, output_tokens:100 * size},
    content:[{type:'text', text:'secret reply'}]}},
]
const total = (totalCostUSD, startTime, models) => ({type:'cost-state', totalCostUSD, hasUnknownModelCost:false, startTime,
  modelUsage:Object.fromEntries(Object.entries(models).map(([name, costUSD]) => [name, {costUSD}]))})

const logs = () => ({
  [operatorSession(1)]:[...turn(22, 10, 'a1', opus, 3), total(.6, 1, {[opus]:.6}), ...turn(23, 9, 'a2', opus, 3), total(1.5, 1, {[opus]:1.5})],
  [operatorSession(2)]:[...turn(23, 11, 'b1', opus, 2), total(2, 2, {[opus]:2}), ...turn(23, 12, 'b2', sonnet, 2), total(3, 2, {[opus]:2, [sonnet]:1})],
  [operatorSession(3)]:[...turn(22, 14, 'c1'), total(.7, 3, {[opus]:.7}), ...turn(23, 14, 'c2'), total(.4, 4, {[opus]:.4})],
  [operatorSession(4)]:[...turn(23, 16, 'd1'), total(.25, 5, {[opus]:.25})],
  [operatorSession(5)]:turn(23, 17, 'e1'),
})

export function operatorProject(root) {
  const made = writeFixture(root)
  const folder = join(made.home, '.claude', 'projects', '-operator')
  mkdirSync(folder, {recursive:true})
  for (const [session, rows] of Object.entries(logs()))
    writeFileSync(join(folder, session + '.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  const record = join(made.crew, 'operator-chat', 'jobs.json')
  const job = (n, session, extra = {}) => ({id:operatorSession(100 + n), thread:operatorSession(200 + n), sessionId:session,
    status:'done', text:'secret message', title:'secret title', startedAt:Date.parse(at(23, 9)), ...extra})
  const data = {
    sessions:[1, 2, 3, 4, 5, 6].map(operatorSession).concat(sessions.ctx),
    jobs:[
      job(1, operatorSession(1), {task:'ETP-1'}), job(2, operatorSession(1), {task:'ETP-1'}), job(3, operatorSession(5), {task:'ETP-2'}),
      job(4, operatorSession(6), {startedAt:Date.parse(at(22, 8))}), job(5, operatorSession(7), {startedAt:undefined, status:'queued'}),
    ],
    taskThreads:{},
  }
  const write = async value => writeFileSync(record, JSON.stringify(value))
  mkdirSync(join(made.crew, 'operator-chat'), {recursive:true})
  write(data)
  return {...made, record, data, write}
}

export const operatorLog = (home, session, rows) =>
  appendFile(join(home, '.claude', 'projects', '-operator', session + '.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n')
