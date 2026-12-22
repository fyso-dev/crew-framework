// Synthetic Crew state and native transcripts for the insights tests: flows, an archived copy of one flow,
// a Claude session resumed by two attempts, a single-attempt Claude session with a cost report, and a Codex rollout.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const id = n => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`
export const sessions = {
  ctx: id(1), dev: id(2), review: id(3), push: id(4), missing: id(99),
}
const at = (day, time) => `2026-12-${day}T${time}.000Z`

const event = (ticket, attempt, stage, name, time, extra = {}) => ({
  at: time, step: 1, session: ticket, agent: `${stage}-agent`, event: name, attemptId: attempt, jobId: attempt, status: stage, ...extra,
})
const attempt = (ticket, attemptId, stage, sessionId, queued, running, endName, end, extra = {}) => [
  event(ticket, attemptId, stage, 'queued', queued, {sessionId}),
  event(ticket, attemptId, stage, 'running', running, {sessionId}),
  event(ticket, attemptId, stage, endName, end, {sessionId, ...extra}),
]

/** ETP-1: delivered after one block and one return. ETP-2: blocked on push, still undelivered. ETP-3: first-pass dev, review rejected. */
export function flows() {
  const etp1 = [
    ...attempt('ETP-1', 'a-ctx-1', 'context', sessions.ctx, at('20', '10:00:00'), at('20', '10:01:00'), 'succeeded', at('20', '10:10:00')),
    ...attempt('ETP-1', 'a-dev-1', 'dev', sessions.dev, at('20', '10:11:00'), at('20', '10:12:00'), 'blocked', at('20', '10:30:00'), {reason: 'Missing or invalid structured evidence'}),
    ...attempt('ETP-1', 'a-dev-2', 'dev', sessions.dev, at('20', '12:30:00'), at('20', '12:31:00'), 'succeeded', at('20', '13:00:00')),
    ...attempt('ETP-1', 'a-rev-1', 'review', sessions.review, at('20', '13:01:00'), at('20', '13:02:00'), 'succeeded', at('20', '13:20:00')),
    ...attempt('ETP-1', 'a-push-1', 'push', sessions.push, at('20', '13:21:00'), at('20', '13:22:00'), 'blocked', at('20', '13:40:00'), {reason: 'CREW_RESULT: BLOCKED'}),
    // CI settles this attempt: waiting-ci then ci-result passed.
    event('ETP-1', 'a-push-2', 'push', 'queued', at('20', '16:00:00'), {sessionId: sessions.push}),
    event('ETP-1', 'a-push-2', 'push', 'running', at('20', '16:01:00'), {sessionId: sessions.push}),
    event('ETP-1', 'a-push-2', 'push', 'waiting-ci', at('20', '16:10:00'), {sessionId: sessions.push}),
    event('ETP-1', 'a-push-2', 'push', 'ci-result', at('20', '16:20:00'), {sessionId: sessions.push, reason: 'passed'}),
  ]
  const etp2 = [
    ...attempt('ETP-2', 'b-ctx-1', 'context', sessions.missing, at('21', '09:00:00'), at('21', '09:01:00'), 'succeeded', at('21', '09:05:00')),
    ...attempt('ETP-2', 'b-push-1', 'push', null, at('21', '09:10:00'), at('21', '09:11:00'), 'blocked', at('21', '09:20:00'), {reason: 'Push refused: authorization does not match the board-state row'}),
  ]
  const etp3 = [
    ...attempt('ETP-3', 'c-dev-1', 'dev', null, at('22', '08:00:00'), at('22', '08:01:00'), 'succeeded', at('22', '08:30:00')),
    ...attempt('ETP-3', 'c-rev-1', 'review', null, at('22', '08:31:00'), at('22', '08:32:00'), 'rejected', at('22', '08:40:00'), {reason: 'CREW_RESULT: REJECTED'}),
    {...event('ETP-3', 'c-rev-1', 'review', 'returned', at('22', '08:40:05'), {reason: 'dev'}), sessionId: null},
    ...attempt('ETP-3', 'c-dev-2', 'dev', null, at('22', '08:40:05'), at('22', '08:40:10'), 'succeeded', at('22', '09:00:00')),
  ]
  const etp5 = [
    // Succeeded, then blocked: the last terminal event decides. The reason is free text and must not reach the output.
    ...attempt('ETP-5', 'e-dev-1', 'dev', null, at('23', '08:00:00'), at('23', '08:01:00'), 'succeeded', at('23', '08:20:00')),
    event('ETP-5', 'e-dev-1', 'dev', 'blocked', at('23', '08:25:00'), {reason: 'Error at /Users/someone/private/file.txt'}),
    ...attempt('ETP-5', 'e-dev-2', 'dev', null, at('23', '10:00:00'), at('23', '10:01:00'), 'succeeded', at('23', '10:30:00')),
    // CI fails the first push attempt, so the ticket is not a first pass; the retry passes.
    event('ETP-5', 'e-push-1', 'push', 'queued', at('23', '11:00:00')),
    event('ETP-5', 'e-push-1', 'push', 'running', at('23', '11:01:00')),
    event('ETP-5', 'e-push-1', 'push', 'waiting-ci', at('23', '11:10:00')),
    event('ETP-5', 'e-push-1', 'push', 'ci-result', at('23', '11:30:00'), {reason: 'failed'}),
    event('ETP-5', 'e-push-2', 'push', 'queued', at('23', '12:00:00')),
    event('ETP-5', 'e-push-2', 'push', 'running', at('23', '12:01:00')),
    event('ETP-5', 'e-push-2', 'push', 'waiting-ci', at('23', '12:10:00')),
    event('ETP-5', 'e-push-2', 'push', 'ci-result', at('23', '12:20:00'), {reason: 'passed'}),
  ]
  // An attempt whose timestamps cannot be read is left out of the metrics and counted.
  const etp6 = [
    event('ETP-6', 'f-ctx-1', 'context', 'queued', 'not-a-date'),
    event('ETP-6', 'f-ctx-1', 'context', 'running', at('23', '09:01:00')),
    event('ETP-6', 'f-ctx-1', 'context', 'succeeded', at('23', '09:05:00')),
  ]
  const doc = (ticket, timeline, extra = {}) => ({task: ticket, session: ticket, status: 'completed', reason: null, handoff: null, timeline, ...extra})
  return {
    live: {
      'ETP-1.json': doc('ETP-1', etp1),
      'ETP-2.json': doc('ETP-2', etp2, {status: 'blocked', reason: 'Push refused', handoff: 'Push refused: authorization does not match the board-state row 7.'}),
      'ETP-3.json': doc('ETP-3', etp3, {status: 'running'}),
      'ETP-5.json': doc('ETP-5', etp5, {status: 'running'}),
      'ETP-6.json': doc('ETP-6', etp6, {status: 'running'}),
      'ETP-3.json.bak-retry': 'not part of the analysis',
    },
    archive: {
      // An earlier snapshot of ETP-1 repeats its first attempts: they must be counted once.
      'ETP-1.json.archived-20261220-snapshot': doc('ETP-1', etp1.slice(0, 9), {status: 'blocked', reason: 'Missing or invalid structured evidence', handoff: 'Needs a structured result block with an unknown codename.'}),
      'ETP-9.json.archived-corrupt': '{ not json',
    },
  }
}

const claudeRow = (time, messageId, usage, extra = {}) => JSON.stringify({
  type: 'assistant', timestamp: time, effort: extra.effort ?? 'high',
  message: {id: messageId, model: extra.model ?? 'claude-sonnet-5-6', usage: {input_tokens: usage[0], cache_read_input_tokens: usage[1], cache_creation_input_tokens: usage[2], output_tokens: usage[3]},
    content: extra.tool ? [{type: 'tool_use', id: extra.tool, name: 'Bash'}] : [{type: 'text', text: 'ok'}]},
})
const toolResult = (time, bytes) => JSON.stringify({type: 'user', timestamp: time, message: {content: [{type: 'tool_result', tool_use_id: 'x', content: 'x'.repeat(bytes)}]}})
const cost = (total, extra = {}) => JSON.stringify({type: 'cost-state', totalCostUSD: total, hasUnknownModelCost: false, ...extra})

const claudeTranscripts = () => ({
  [sessions.ctx]: [
    claudeRow(at('20', '10:02:00'), 'msg_c1', [10, 1000, 500, 100], {tool: 'tu_1'}),
    claudeRow(at('20', '10:02:00'), 'msg_c1', [10, 1000, 500, 100], {tool: 'tu_1'}), // the same API response repeats on each content-block row
    toolResult(at('20', '10:03:00'), 20000),
    claudeRow(at('20', '10:05:00'), 'msg_c2', [5, 2000, 0, 50]),
    cost(0.5),
  ],
  // One session, two attempts: a-dev-1 (10:12 to 12:30) and a-dev-2 (from 12:31). A compaction happens in the second.
  [sessions.dev]: [
    claudeRow(at('20', '10:15:00'), 'msg_d1', [20, 3000, 1000, 200], {tool: 'tu_2', effort: 'medium'}),
    claudeRow(at('20', '10:20:00'), 'msg_d2', [30, 4000, 0, 300], {effort: 'medium'}),
    claudeRow(at('20', '12:40:00'), 'msg_d3', [40, 5000, 500, 400], {tool: 'tu_3', effort: 'high'}),
    toolResult(at('20', '12:45:00'), 5000),
    JSON.stringify({type: 'user', timestamp: at('20', '12:50:00'), isCompactSummary: true, message: {content: 'summary'}}),
    claudeRow(at('20', '12:55:00'), 'msg_d4', [50, 6000, 0, 500], {effort: 'high'}),
    cost(2),
  ],
})

const codexLine = (time, type, payload) => JSON.stringify({timestamp: time, type, payload})
const snap = (time, total, last) => codexLine(time, 'event_msg', {type: 'token_count', info: {total_token_usage: total, last_token_usage: {input_tokens: last}}})
const codexTranscripts = () => ({
  [sessions.review]: [
    codexLine(at('20', '13:02:30'), 'session_meta', {id: sessions.review}),
    codexLine(at('20', '13:02:31'), 'turn_context', {model: 'gpt-6.3-astra', effort: 'xhigh'}),
    codexLine(at('20', '13:03:00'), 'response_item', {type: 'function_call', name: 'shell', call_id: 'c1'}),
    codexLine(at('20', '13:03:30'), 'response_item', {type: 'function_call_output', call_id: 'c1', output: 'y'.repeat(1234)}),
    snap(at('20', '13:05:00'), {input_tokens: 10000, cached_input_tokens: 6000, cache_write_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 50, total_tokens: 10200}, 10000),
    snap(at('20', '13:10:00'), {input_tokens: 30000, cached_input_tokens: 20000, cache_write_input_tokens: 0, output_tokens: 700, reasoning_output_tokens: 150, total_tokens: 30700}, 20000),
  ],
})

export function writeFixture(root) {
  const crew = join(root, 'project', '.crew')
  const home = join(root, 'home')
  const all = flows()
  for (const [dir, files] of [['flows', all.live], ['flows-archive', all.archive]]) {
    mkdirSync(join(crew, dir), {recursive: true})
    for (const [name, doc] of Object.entries(files)) writeFileSync(join(crew, dir, name), typeof doc === 'string' ? doc : JSON.stringify(doc, null, 2))
  }
  const claudeDir = join(home, '.claude', 'projects', '-synthetic-project')
  mkdirSync(claudeDir, {recursive: true})
  for (const [session, lines] of Object.entries(claudeTranscripts())) writeFileSync(join(claudeDir, `${session}.jsonl`), lines.join('\n') + '\n')
  const codexDir = join(home, '.codex', 'sessions', '2026', '12', '20')
  mkdirSync(codexDir, {recursive: true})
  for (const [session, lines] of Object.entries(codexTranscripts())) writeFileSync(join(codexDir, `rollout-2026-12-20T13-02-00-${session}.jsonl`), lines.join('\n') + '\n')
  return {project: join(root, 'project'), crew, home}
}
