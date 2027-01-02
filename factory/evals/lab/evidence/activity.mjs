import { UsageError } from '../../lib/harness.mjs'
import { readSnapshotText } from './snapshot.mjs'
import { createHash } from 'node:crypto'
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

export const operatorRoles = new Set(['operator', 'developer', 'planner', 'reviewer', 'scope', 'plan', 'worker', 'review'])
const launchRoles = new Set(['developer', 'planner', 'reviewer'])
export const operatorTools = new Set([
  'Read', 'Write', 'Edit', 'MultiEdit', 'Glob', 'Grep', 'Bash', 'Agent', 'Task', 'ToolSearch',
  'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'TodoWrite', 'TodoRead', 'Skill',
  'crew_list_threads', 'crew_read_thread', 'crew_ask_thread', 'crew_status', 'mcp__crew__ui_snapshot',
  'crew_start_project_session', 'crew_continue_project_session', 'crew_wait_session', 'crew_publish_project_status',
  'mcp__crew__crew_start_project_session', 'mcp__crew__crew_continue_project_session',
  'mcp__crew__crew_wait_session', 'mcp__crew__crew_publish_project_status',
  'mcp__crew__crew_status', 'mcp__crew__crew_read_session', 'mcp__crew__crew_list_threads',
  'mcp__crew__crew_read_thread', 'mcp__crew__crew_ask_thread',
  'crew_start_flow', 'crew_wait_flow', 'crew_save_flow', 'crew_commit_flow',
  'mcp__crew__crew_start_flow', 'mcp__crew__crew_wait_flow', 'mcp__crew__crew_save_flow', 'mcp__crew__crew_commit_flow',
  'crew_run_flow_chain', 'crew_continue_flow_chain',
  'mcp__crew__crew_run_flow_chain', 'mcp__crew__crew_continue_flow_chain',
])

const shape = (value, keys) => value && typeof value === 'object' &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
const integer = value => Number.isSafeInteger(value) && value >= 0

export function checkedOperatorActivity(activity, projectTree) {
  const invalid = () => { throw new UsageError('Evidencia de herramientas ajena o fuera del formato permitido') }
  if (!shape(activity, ['version', 'projectTree', 'roles']) || activity.version !== 1 ||
      activity.projectTree !== projectTree || !Array.isArray(activity.roles) ||
      activity.roles.length < 1 || activity.roles.length > operatorRoles.size) invalid()
  const roles = new Set()
  const counts = []
  for (const row of activity.roles) {
    if (!shape(row, ['role', 'tools']) || !operatorRoles.has(row.role) || roles.has(row.role) ||
        !Array.isArray(row.tools) || row.tools.length < 1 || row.tools.length > operatorTools.size) invalid()
    roles.add(row.role)
    const names = new Set()
    for (const tool of row.tools) {
      if (!shape(tool, ['name', 'calls', 'ok', 'errors']) || !operatorTools.has(tool.name) || names.has(tool.name) ||
          ![tool.calls, tool.ok, tool.errors].every(integer) || tool.calls < 1 || tool.calls > 1000 ||
          tool.ok + tool.errors > tool.calls) invalid()
      names.add(tool.name)
      counts.push({ role: row.role, name: tool.name, calls: tool.calls, ok: tool.ok, errors: tool.errors })
    }
  }
  return counts
}

export function readOperatorActivity(file, projectTree) {
  let activity
  try { activity = JSON.parse(readSnapshotText(file)) } catch { throw new UsageError('Evidencia de herramientas ajena o fuera del formato permitido') }
  return checkedOperatorActivity(activity, projectTree)
}

function privateDirectory(path) {
  try {
    const info = lstatSync(path)
    return info.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o022) === 0
  } catch { return false }
}

function privateJson(path, maxBytes) {
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o077) || info.size > maxBytes) return null
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd)))
  } catch { return null }
  finally { if (fd !== undefined) closeSync(fd) }
}

function privateText(path, maxBytes) {
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o077) || info.size > maxBytes) return null
    return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd))
  } catch { return null }
  finally { if (fd !== undefined) closeSync(fd) }
}

function toolSummary(job) {
  if (!Array.isArray(job.tools) || job.tools.length > 1000) return []
  const counts = new Map()
  for (const tool of job.tools) {
    if (!tool || typeof tool !== 'object' || !operatorTools.has(tool.name) || !['pending', 'ok', 'error', 'unknown'].includes(tool.status)) continue
    const row = counts.get(tool.name) ?? { name: tool.name, calls: 0, ok: 0, errors: 0 }
    row.calls++
    if (tool.status === 'ok') row.ok++
    if (tool.status === 'error') row.errors++
    counts.set(tool.name, row)
  }
  return [...counts.values()].sort((a, b) => a.name.localeCompare(b.name))
}

function toolResultText(content) {
  if (typeof content === 'string') return content
  return Array.isArray(content) ? content.filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text).join('\n') : ''
}

function transcriptSummary(root, sessionId) {
  if (typeof sessionId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(sessionId)) return null
  const folder = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects', root.replace(/[^a-zA-Z0-9]/g, '-'))
  const text = privateText(join(folder, sessionId + '.jsonl'), 8 * 1024 * 1024)
  if (text === null) return null
  const pending = new Map(), counts = new Map(), startedSessions = [], flowReferences = [], startedFlowReferences = [], commits = [], chainCalls = []
  let verifiedCwd = false, rows = 0
  for (const line of text.split('\n')) {
    if (!line || line.length > 128 * 1024) continue
    let event
    try { event = JSON.parse(line) } catch { return null }
    rows++
    if (event.sessionId !== undefined && event.sessionId !== sessionId) return null
    if (event.cwd !== undefined) {
      if (event.cwd !== root) return null
      verifiedCwd = true
    }
    if (event.isSidechain || event.isMeta || !event.message || !Array.isArray(event.message.content)) continue
    if (event.type === 'assistant') for (const block of event.message.content) {
      if (block?.type === 'tool_use' && typeof block.id === 'string' && operatorTools.has(block.name)) {
        pending.set(block.id, { name: block.name, input: block.input })
      }
    }
    if (event.type === 'user') for (const block of event.message.content) {
      if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
      const call = pending.get(block.tool_use_id)
      if (!call) continue
      pending.delete(block.tool_use_id)
      const name = call.name
      const row = counts.get(name) ?? { name, calls: 0, ok: 0, errors: 0 }
      row.calls++
      if (['crew_run_flow_chain', 'mcp__crew__crew_run_flow_chain', 'crew_continue_flow_chain',
        'mcp__crew__crew_continue_flow_chain'].includes(name)) {
        let output
        try { output = JSON.parse(toolResultText(block.content)) } catch { output = null }
        chainCalls.push({ name, input: call.input, output, ok: block.is_error !== true })
      }
      if (block.is_error === true) row.errors++
      else {
        row.ok++
        if (name === 'mcp__crew__crew_start_project_session' || name === 'crew_start_project_session') {
          const text = toolResultText(block.content)
          let output
          try { output = JSON.parse(text) } catch { output = null }
          if (output?.sessionId && call.input && typeof call.input.session === 'string') {
            startedSessions.push({ session: call.input.session, sessionId: output.sessionId, agent: call.input.agent })
          }
        }
        if (['crew_start_flow', 'mcp__crew__crew_start_flow', 'crew_wait_flow', 'mcp__crew__crew_wait_flow'].includes(name)) {
          const text = toolResultText(block.content)
          let output
          try { output = JSON.parse(text) } catch { output = null }
          const input = call.input && typeof call.input === 'object' ? call.input : {}
          const ref = flowReference({ ...input, ...(output && typeof output === 'object' ? output : {}) })
          if (ref) flowReferences.push(ref)
          if (name === 'crew_start_flow' || name === 'mcp__crew__crew_start_flow') {
            const started = startedFlowReference(call.input, output)
            if (started) startedFlowReferences.push(started)
          }
        }
        if (name === 'crew_commit_flow' || name === 'mcp__crew__crew_commit_flow') {
          const text = toolResultText(block.content)
          let output
          try { output = JSON.parse(text) } catch { output = null }
          const committed = committedFlow(call.input, output, startedFlowReferences)
          if (committed) commits.push(committed)
        }
      }
      counts.set(name, row)
    }
  }
  if (!verifiedCwd || !rows) return null
  for (const { name, input } of pending.values()) {
    const row = counts.get(name) ?? { name, calls: 0, ok: 0, errors: 0 }
    row.calls++
    counts.set(name, row)
    if (chainStartNames.has(name) || chainContinueNames.has(name)) {
      chainCalls.push({ name, input, output: null, ok: false, pending: true })
    }
  }
  return { tools: [...counts.values()].sort((a, b) => a.name.localeCompare(b.name)), startedSessions,
    flowReferences, startedFlowReferences, commits: dedupeCommits(commits), chainCalls }
}

const flowIdPattern = /^flow-[a-f0-9]{8}-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const taskPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/

function flowReference(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const task = value.task
  const flow = value.flow
  const attemptId = value.attemptId == null ? undefined : value.attemptId
  const runId = value.runId == null ? undefined : value.runId
  if (!taskPattern.test(task ?? '') || (flow !== undefined && !taskPattern.test(flow)) ||
      (attemptId !== undefined && !uuidPattern.test(attemptId)) ||
      (runId !== undefined && !uuidPattern.test(runId))) return null
  if (!attemptId && !runId) return null
  return { task, ...(flow ? { flow } : {}), ...(attemptId ? { attemptId } : {}), ...(runId ? { runId } : {}) }
}

function record(value, maxLength = 16 * 1024) {
  if (typeof value === 'string') {
    if (value.length > maxLength) return null
    try { value = JSON.parse(value) } catch { return null }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  try { if (Buffer.byteLength(JSON.stringify(value)) > maxLength) return null } catch { return null }
  return value
}

function flowRunIdentity(value) {
  const row = record(value)
  if (!taskPattern.test(row?.task ?? '') || !uuidPattern.test(row?.runId ?? '')) return null
  return { task: row.task, runId: row.runId }
}

function startedFlowReference(input, output) {
  const started = flowRunIdentity(output)
  if (!started) return null
  const args = record(input, 32 * 1024)
  if (args && ((args.task !== undefined && args.task !== started.task) ||
      (args.runId !== undefined && args.runId !== started.runId))) return null
  return started
}

function committedFlow(input, output, started) {
  const args = record(input)
  const result = record(output)
  if (!taskPattern.test(args?.task ?? '') || !uuidPattern.test(args?.runId ?? '') ||
      !/^[a-f0-9]{40}$/.test(result?.commit ?? '') || !/^[a-f0-9]{40}$/.test(result?.tree ?? '') ||
      !Array.isArray(started) || !started.some(row => row.task === args.task && row.runId === args.runId) ||
      (result.task !== undefined && result.task !== args.task) ||
      (result.runId !== undefined && result.runId !== args.runId)) return null
  return { task: args.task, runId: args.runId, commit: result.commit, tree: result.tree }
}

function dedupeCommits(rows) {
  const unique = new Map()
  for (const row of rows) unique.set(JSON.stringify(row), row)
  return [...unique.values()]
}

function commitRowsFromJob(job, jobId) {
  if (!Array.isArray(job.tools) || job.tools.length > 1000) return []
  const started = [], commits = []
  for (const tool of job.tools) {
    if (!tool || typeof tool !== 'object') continue
    if ((tool.name === 'crew_start_flow' || tool.name === 'mcp__crew__crew_start_flow') && tool.status === 'ok') {
      const ref = startedFlowReference(tool.input ?? tool.arguments, tool.output)
      if (ref) started.push(ref)
    }
    if ((tool.name === 'crew_commit_flow' || tool.name === 'mcp__crew__crew_commit_flow') && tool.status === 'ok') {
      const row = committedFlow(tool.input ?? tool.arguments, tool.output, started)
      if (row) commits.push({ jobId, ...row })
    }
  }
  return dedupeCommits(commits)
}

function successfulCommitCalls(job) {
  if (!Array.isArray(job.tools) || job.tools.length > 1000) return null
  return job.tools.filter(tool => tool && ['crew_commit_flow', 'mcp__crew__crew_commit_flow'].includes(tool.name) &&
    tool.status === 'ok').length
}

const chainStartNames = new Set(['crew_run_flow_chain', 'mcp__crew__crew_run_flow_chain'])
const chainContinueNames = new Set(['crew_continue_flow_chain', 'mcp__crew__crew_continue_flow_chain'])

function chainCallsFromJob(job) {
  if (!Array.isArray(job.tools) || job.tools.length > 1000) return []
  return job.tools.filter(tool => tool && (chainStartNames.has(tool.name) || chainContinueNames.has(tool.name)))
    .map(tool => ({ name: tool.name, input: tool.input ?? tool.arguments, output: tool.output,
      ok: tool.status === 'ok', pending: tool.status === 'pending' }))
}

function chainOrder(input, sessionId) {
  const args = record(input, 64 * 1024)
  if (!args || !taskPattern.test(args.flow ?? '') || !Array.isArray(args.tasks) || args.tasks.length < 2 ||
      args.tasks.length > 14 || (args.timeout_s !== undefined && (!integer(args.timeout_s) || args.timeout_s < 1 || args.timeout_s > 600))) return null
  const tasks = []
  const ids = new Set()
  for (const value of args.tasks) {
    const normalizedTask = typeof value?.task === 'string' ? value.task.toLowerCase() : ''
    if (!shape(value, ['task', 'prompt']) || !taskPattern.test(value.task ?? '') || ids.has(normalizedTask) ||
        typeof value.prompt !== 'string' || value.prompt.trim().length === 0 || Buffer.byteLength(value.prompt) > 1800) return null
    ids.add(normalizedTask)
    tasks.push({ task: value.task, prompt: value.prompt })
  }
  const chainId = createHash('sha256')
    .update(JSON.stringify([sessionId, args.flow, tasks.map(({ task, prompt }) => [task, prompt])]))
    .digest('hex')
  return { flow: args.flow, tasks, chainId }
}

function sameCompletedTasks(rows, expected) {
  if (!Array.isArray(rows) || rows.length !== expected.length) return false
  return rows.every((raw, index) => {
    const row = record(raw)
    const task = expected[index]
    return row?.task === task.task && row.status === 'committed' && row.runId === task.runId &&
      row.commit === task.commit && row.tree === task.tree && row.checksPassed === task.checksPassed &&
      row.review === 'approved'
  })
}

function readCompletedChain(project, job, calls) {
  const sessionId = job.sessionId
  if (typeof sessionId !== 'string' || !uuidPattern.test(sessionId) || !Array.isArray(calls)) return null
  const starts = calls.filter(call => chainStartNames.has(call.name))
  if (starts.length !== 1 || !starts[0].ok) return null
  const order = chainOrder(starts[0].input, sessionId)
  const startResult = record(starts[0].output)
  if (!order || startResult?.chainId !== order.chainId || !['waiting', 'blocked', 'completed'].includes(startResult.status)) return null
  const directory = join(project, '.crew', 'delivery-chains')
  if (!privateDirectory(directory)) return null
  const receipt = privateJson(join(directory, order.chainId + '.json'), 2 * 1024 * 1024)
  if (!receipt || receipt.version !== 1 || receipt.chainId !== order.chainId || receipt.sessionId !== sessionId ||
      receipt.flow !== order.flow || receipt.status !== 'completed' || !/^[a-f0-9]{64}$/.test(receipt.templateVersion ?? '') ||
      typeof receipt.branch !== 'string' || !/^refs\/heads\/[a-zA-Z0-9][a-zA-Z0-9/_.-]{0,127}$/.test(receipt.branch) ||
      !/^[a-f0-9]{40}$/.test(receipt.seed ?? '') || !Number.isFinite(Date.parse(receipt.createdAt ?? '')) ||
      !Number.isFinite(Date.parse(receipt.updatedAt ?? '')) || !Array.isArray(receipt.tasks) ||
      receipt.tasks.length !== order.tasks.length) return null
  const tasks = receipt.tasks
  for (let index = 0; index < tasks.length; index++) {
    const row = tasks[index], requested = order.tasks[index]
    if (!row || row.task !== requested.task || row.prompt !== requested.prompt || row.status !== 'committed' ||
        !uuidPattern.test(row.runId ?? '') || !/^[a-f0-9]{40}$/.test(row.commit ?? '') ||
        !/^[a-f0-9]{40}$/.test(row.tree ?? '') || !integer(row.checksPassed) || row.checksPassed < 1 ||
        row.review !== 'approved' || !Number.isFinite(Date.parse(row.startedAt ?? '')) ||
        !Number.isFinite(Date.parse(row.committedAt ?? ''))) return null
  }
  const completed = calls.filter(call => {
    if (!call.ok || !(chainStartNames.has(call.name) || chainContinueNames.has(call.name))) return false
    const output = record(call.output)
    if (output?.chainId !== order.chainId || output.status !== 'completed') return false
    if (chainStartNames.has(call.name)) return call === starts[0]
    return record(call.input)?.chainId === order.chainId
  })
  if (!completed.length || completed.some(call => !sameCompletedTasks(record(call.output)?.tasks, tasks))) return null
  return {
    chainId: order.chainId,
    flowReferences: tasks.map(row => ({ task: row.task, runId: row.runId })),
    commits: tasks.map(row => ({ task: row.task, runId: row.runId, commit: row.commit, tree: row.tree })),
  }
}

// A local integration command may run while the chain's start tool is still
// pending. Bind that exact turn to its private receipt and never expose the
// caller's prompts in the returned evidence.
export function readPendingChain(project, jobId) {
  try {
    const state = join(project, '.crew')
    const operator = join(state, 'operator-chat')
    if (!privateDirectory(project) || !privateDirectory(state) || !privateDirectory(operator) || !uuidPattern.test(jobId ?? '')) return null
    const jobs = privateJson(join(operator, 'jobs.json'), 32 * 1024 * 1024)
    if (jobs?.workspace !== project || !Array.isArray(jobs.jobs) || jobs.jobs.length > 100) return null
    const roots = jobs.jobs.filter(job => job?.scope === 'global' && job.task == null && job.parentId == null &&
      job.replyTo == null && job.actionId == null && !job.delegated && !job.scheduled && !job.autopilot)
    const job = roots[0]
    if (roots.length !== 1 || job?.id !== jobId || job.status !== 'running' ||
        !uuidPattern.test(job.sessionId ?? '')) return null

    const direct = chainCallsFromJob(job)
    const transcript = transcriptSummary(project, job.sessionId)
    const directStarts = direct.filter(call => chainStartNames.has(call.name))
    const transcriptStarts = (transcript?.chainCalls ?? []).filter(call => chainStartNames.has(call.name))
    if (directStarts.length > 1 || transcriptStarts.length > 1) return null
    if (directStarts.some(call => call.pending !== true && call.ok !== true) ||
        transcriptStarts.some(call => call.pending !== true && call.ok !== true)) return null
    const validStarts = [...directStarts, ...transcriptStarts]
      .map(call => ({ call, order: chainOrder(call.input, job.sessionId) })).filter(row => row.order)
    const unique = new Map(validStarts.map(row => [row.order.chainId, row]))
    if (unique.size !== 1) return null
    const { call: start, order } = [...unique.values()][0]
    const directory = join(project, '.crew', 'delivery-chains')
    if (!privateDirectory(directory)) return null
    const receipt = privateJson(join(directory, order.chainId + '.json'), 2 * 1024 * 1024)
    if (!receipt || receipt.version !== 1 || receipt.chainId !== order.chainId || receipt.sessionId !== job.sessionId ||
        receipt.flow !== order.flow || receipt.status !== 'waiting' || !/^[a-f0-9]{64}$/.test(receipt.templateVersion ?? '') ||
        receipt.branch !== 'refs/heads/main' || !Array.isArray(receipt.integration) ||
        !isDeepStrictEqual(receipt.integration, ['pr', 'acceptance', 'integrate']) ||
        !/^[a-f0-9]{64}$/.test(receipt.integrationVersion ?? '') ||
        !/^[a-f0-9]{40}$/.test(receipt.seed ?? '') || !Number.isFinite(Date.parse(receipt.createdAt ?? '')) ||
        !Number.isFinite(Date.parse(receipt.updatedAt ?? '')) || !Array.isArray(receipt.tasks) ||
        receipt.tasks.length !== order.tasks.length) return null

    let current = -1
    for (let index = 0; index < receipt.tasks.length; index++) {
      const row = receipt.tasks[index], requested = order.tasks[index]
      if (!row || row.task !== requested.task || row.prompt !== requested.prompt ||
          (row.status !== 'queued' && !Number.isFinite(Date.parse(row.startedAt ?? '')))) return null
      if (row.status === 'running') {
        if (current !== -1 || !uuidPattern.test(row.runId ?? '') || row.commit !== undefined || row.tree !== undefined ||
            row.checksPassed !== undefined || row.review !== undefined) return null
        current = index
      } else if (row.status === 'committed') {
        if (current !== -1 || !uuidPattern.test(row.runId ?? '') || !/^[a-f0-9]{40}$/.test(row.commit ?? '') ||
            !/^[a-f0-9]{40}$/.test(row.tree ?? '') || !Number.isSafeInteger(row.checksPassed) || row.checksPassed < 1 ||
            row.review !== 'approved' || !Number.isFinite(Date.parse(row.committedAt ?? ''))) return null
      } else if (row.status !== 'queued' || current === -1 || index <= current ||
          row.runId !== undefined || row.commit !== undefined || row.tree !== undefined || row.checksPassed !== undefined ||
          row.review !== undefined) return null
    }
    if (current < 0 || receipt.tasks.slice(0, current).some(row => row.status !== 'committed') ||
        receipt.tasks.slice(current + 1).some(row => row.status !== 'queued')) return null
    const output = record(start.output)
    if (output) {
      if (output.chainId !== order.chainId || output.status !== 'waiting' || !Array.isArray(output.tasks) ||
          output.tasks.length !== receipt.tasks.length || output.tasks.some((raw, index) => {
            const row = record(raw), saved = receipt.tasks[index]
            const rank = { queued: 0, running: 1, committed: 2 }
            return row?.task !== saved.task || !Object.hasOwn(rank, row.status) || rank[row.status] > rank[saved.status] ||
              (row.runId !== undefined && row.runId !== saved.runId) ||
              (row.commit !== undefined && row.commit !== saved.commit) || (row.tree !== undefined && row.tree !== saved.tree)
          })) return null
    }
    return { chainId: order.chainId, flow: order.flow, sessionId: job.sessionId, seed: receipt.seed,
      templateVersion: receipt.templateVersion,
      branch: receipt.branch, integration: receipt.integration, integrationVersion: receipt.integrationVersion,
      index: current + 1, total: order.tasks.length,
      tasks: receipt.tasks.map(row => ({ task: row.task, status: row.status, runId: row.runId,
        ...(row.commit ? { commit: row.commit, tree: row.tree, checksPassed: row.checksPassed } : {}),
        ...(row.review ? { review: row.review } : {}) })) }
  } catch { return null }
}

function startedFlowReferencesFromJob(job) {
  const refs = []
  if (!Array.isArray(job.tools) || job.tools.length > 1000) return refs
  for (const tool of job.tools) {
    if (!tool || !['ok', 'pending'].includes(tool.status) || !['mcp__crew__crew_start_flow', 'crew_start_flow',
      'mcp__crew__crew_wait_flow', 'crew_wait_flow'].includes(tool.name)) continue
    let output
    try { output = typeof tool.output === 'string' ? JSON.parse(tool.output) : null } catch { output = null }
    let serializedInput = tool.input ?? tool.arguments
    if (typeof serializedInput === 'string' && serializedInput.length <= 16 * 1024) {
      try { serializedInput = JSON.parse(serializedInput) } catch { serializedInput = null }
    }
    const input = serializedInput && typeof serializedInput === 'object' && !Array.isArray(serializedInput) ? serializedInput : {}
    const ref = flowReference({ ...input, ...(output && typeof output === 'object' ? output : {}) })
    if (ref) refs.push(ref)
  }
  return refs
}

function mergeTools(entries) {
  const counts = new Map()
  for (const entry of entries) {
    if (!entry || !operatorTools.has(entry.name) || !['ok', 'error', 'unknown'].includes(entry.status)) continue
    const row = counts.get(entry.name) ?? { name: entry.name, calls: 0, ok: 0, errors: 0 }
    row.calls++
    if (entry.status === 'ok') row.ok++
    if (entry.status === 'error') row.errors++
    counts.set(entry.name, row)
  }
  return [...counts.values()].sort((a, b) => a.name.localeCompare(b.name))
}

function mergeRoleRows(rows) {
  const roles = new Map()
  for (const row of rows) {
    if (!row || !operatorRoles.has(row.role) || !Array.isArray(row.tools)) continue
    const tools = roles.get(row.role) ?? new Map()
    for (const tool of row.tools) {
      if (!tool || !operatorTools.has(tool.name) || ![tool.calls, tool.ok, tool.errors].every(Number.isSafeInteger) ||
          tool.calls < 1 || tool.ok < 0 || tool.errors < 0 || tool.ok + tool.errors > tool.calls) continue
      const current = tools.get(tool.name) ?? { name: tool.name, calls: 0, ok: 0, errors: 0 }
      current.calls += tool.calls
      current.ok += tool.ok
      current.errors += tool.errors
      tools.set(tool.name, current)
    }
    if (tools.size) roles.set(row.role, tools)
  }
  return [...roles].map(([role, tools]) => ({
    role,
    tools: [...tools.values()].sort((a, b) => a.name.localeCompare(b.name)),
  }))
}

const nativeFactoryProviders = new Set(['claude', 'opencode-go'])

function privateJournal(path, id) {
  const text = privateText(path, 8 * 1024 * 1024)
  if (text === null) return null
  const counts = []
  let rows = 0
  for (const line of text.split('\n')) {
    if (!line) continue
    if (line.length > 128 * 1024 || ++rows > 10000) return null
    let event
    try { event = JSON.parse(line) } catch { return null }
    if (event.id !== id) return null
    if (event.type === 'tool' && nativeFactoryProviders.has(event.provider) && ['plan', 'worker', 'review'].includes(event.role) &&
        operatorTools.has(event.name) && ['ok', 'error', 'unknown'].includes(event.status)) {
      counts.push({ role: event.role, name: event.name, status: event.status })
    }
  }
  return rows ? counts : null
}

function verifiedFactoryFlowRoles(project, references) {
  const roles = []
  const links = new Map()
  const seenRequests = new Set()
  for (const ref of references) {
    if (!ref || !taskPattern.test(ref.task) || (ref.flow && !taskPattern.test(ref.flow)) ||
        (ref.attemptId && !uuidPattern.test(ref.attemptId))) continue
    const flowDirectory = join(project, '.crew', 'flows')
    const factoryDirectory = join(flowDirectory, 'factory')
    if (!privateDirectory(join(project, '.crew')) || !privateDirectory(flowDirectory) || !privateDirectory(factoryDirectory)) continue
    const flow = privateJson(join(project, '.crew', 'flows', ref.task + '.json'), 2 * 1024 * 1024)
    if (!flow || flow.task !== ref.task || (ref.flow && flow.flow !== ref.flow) || !uuidPattern.test(flow.dagu?.runId ?? '') ||
        (ref.runId && flow.dagu?.runId !== ref.runId) || !Array.isArray(flow.timeline) ||
        (ref.attemptId && !flow.timeline.some(row => row?.jobId === ref.attemptId))) continue
    const snapshot = privateJson(join(project, '.crew', 'flows', 'factory', ref.task + '.json'), 64 * 1024)
    const digest = createHash('sha256').update(ref.task).digest('hex').slice(0, 8)
    const requestId = 'flow-' + digest + '-' + snapshot?.attemptId
    if (!snapshot || snapshot.task !== ref.task || !uuidPattern.test(snapshot.attemptId ?? '') ||
        !flow.timeline.some(row => row?.jobId === snapshot.attemptId) ||
        snapshot.id !== requestId || !flowIdPattern.test(snapshot.id)) continue
    const gitRoot = join(project, '.git')
    if (!privateDirectory(gitRoot)) continue
    const requests = join(gitRoot, 'crew-requests')
    const requestFolder = join(requests, requestId)
    if (!privateDirectory(requests) || !privateDirectory(requestFolder)) continue
    const request = privateJson(join(requests, requestId, 'state.json'), 2 * 1024 * 1024)
    const scoped = Object.hasOwn(request ?? {}, 'scope') ||
      (nativeFactoryProviders.has(request?.scopeAgent?.provider) && typeof request.scopeAgent.model === 'string')
    if (!request || request.id !== requestId || !scoped || (request.roles !== undefined && !Array.isArray(request.roles))) continue
    if (seenRequests.has(requestId)) continue
    seenRequests.add(requestId)
    const runDirectory = join(gitRoot, 'crew-runs', requestId)
    if (!privateDirectory(runDirectory)) continue
    const runState = privateJson(join(runDirectory, 'state.json'), 8 * 1024 * 1024)
    if (!runState || runState.task?.id !== requestId || !/^[a-f0-9]{40}$/.test(request.base ?? '') ||
        runState.workspace?.base !== request.base ||
        !['starting', 'active', 'awaiting-approval', 'review', 'completed', 'failed', 'paused', 'interrupted'].includes(runState.phase)) continue
    const journalRoot = join(gitRoot, 'crew-runs')
    if (!privateDirectory(journalRoot)) continue
    const events = privateJournal(join(journalRoot, requestId + '.jsonl'), requestId)
    if (!events) continue
    const scopeTools = Array.isArray(request.scopeTools) ? request.scopeTools
      .filter(row => row && operatorTools.has(row.name) && ['ok', 'error', 'unknown'].includes(row.status))
      .map(row => ({ role: 'scope', name: row.name, status: row.status })) : []
    const grouped = new Map()
    for (const row of [...scopeTools, ...events]) {
      const tool = grouped.get(row.role) ?? []
      tool.push(row)
      grouped.set(row.role, tool)
    }
    for (const [role, rows] of grouped) {
      if (!['scope', 'plan', 'worker', 'review'].includes(role)) continue
      const tools = mergeTools(rows)
      if (tools.length) roles.push({ role, tools })
    }
    links.set(requestId, {
      task: ref.task,
      runId: flow.dagu.runId,
      attemptId: snapshot.attemptId,
      requestId,
    })
  }
  return { roles, links: [...links.values()] }
}

function namedMeta(tool, key) {
  const prefix = key + ': '
  if (!Array.isArray(tool.meta)) return ''
  const item = tool.meta.find(value => typeof value === 'string' && value.startsWith(prefix))
  return item?.slice(prefix.length) ?? ''
}

function startedSessionsFromJob(job) {
  const starts = []
  if (!Array.isArray(job.tools)) return starts
  for (const tool of job.tools) {
    if (!tool || !['mcp__crew__crew_start_project_session', 'crew_start_project_session'].includes(tool.name) || tool.status !== 'ok') continue
    let output
    try { output = typeof tool.output === 'string' ? JSON.parse(tool.output) : null } catch { output = null }
    const session = output?.session ?? namedMeta(tool, 'session')
    const agent = output?.agent ?? namedMeta(tool, 'agent')
    if (typeof session === 'string' && typeof output?.sessionId === 'string') {
      starts.push({ session, sessionId: output.sessionId, agent })
    }
  }
  return starts
}

function verifiedDeveloperActivity(project, starts) {
  const registry = privateJson(join(project, '.crew', 'operator-chat', 'sessions.json'), 256 * 1024)
  if (!registry || typeof registry !== 'object' || Array.isArray(registry)) return []
  const results = [], seen = new Set()
  for (const start of starts) {
    if (!start || typeof start.session !== 'string' || !/^[a-zA-Z0-9_.-]{1,80}$/.test(start.session) ||
        typeof start.sessionId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(start.sessionId) ||
        seen.has(start.sessionId) || !launchRoles.has(start.agent) ||
        !Array.isArray(registry[start.session]?.dev) || !registry[start.session].dev.includes(start.sessionId)) continue
    const launch = privateJson(join(project, '.crew', 'operator-chat', 'launches', `${start.session}-${start.sessionId}.json`), 16 * 1024)
    if (!launch || launch.ticket !== start.session || launch.sessionId !== start.sessionId || launch.provider !== 'claude' ||
        launch.agent !== start.agent || launch.root !== project || launch.cwd !== project || typeof launch.adapter !== 'string' ||
        typeof launch.spawnedAt !== 'string' || !Number.isFinite(Date.parse(launch.spawnedAt))) continue
    const activity = transcriptSummary(project, start.sessionId)
    if (!activity?.tools.length) continue
    seen.add(start.sessionId)
    results.push({ role: launch.agent, tools: activity.tools })
  }
  return results
}

function publishedFile(project, startedAt) {
  const path = join(project, '.crew', 'operator-chat', 'project-status.md')
  try {
    if (!privateDirectory(join(project, '.crew')) || !privateDirectory(join(project, '.crew', 'operator-chat'))) return false
    const info = lstatSync(path)
    return info.isFile() && info.nlink === 1 && info.uid === process.getuid?.() && (info.mode & 0o022) === 0 &&
      info.size > 0 && info.size <= 64 * 1024 && Number.isSafeInteger(startedAt) && info.mtimeMs >= startedAt
  } catch { return false }
}

export async function readActivity({ project, jobId } = {}) {
  const blocked = { status: 'blocked', delivered: false, roles: [], factoryLinks: [] }
  if (typeof project !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(jobId ?? '')) return blocked
  let root
  try { root = realpathSync(project) } catch { return blocked }
  const state = join(root, '.crew')
  const operator = join(state, 'operator-chat')
  if (!privateDirectory(state) || !privateDirectory(operator)) return blocked
  const data = privateJson(join(operator, 'jobs.json'), 32 * 1024 * 1024)
  if (!data || data.workspace !== root || !Array.isArray(data.jobs) || data.jobs.length > 100) return blocked
  const matching = data.jobs.filter(job => job?.id === jobId)
  if (matching.length !== 1) return blocked
  const job = matching[0]
  if (job.scope !== 'global' || job.task !== undefined || job.delegated === true || job.actionId !== undefined || job.autopilot !== undefined) return blocked
  const directChainCalls = chainCallsFromJob(job)
  const directCommits = job.more > 0 ? [] : commitRowsFromJob(job, jobId)
  const commitCalls = successfulCommitCalls(job)
  const needsTranscript = job.more > 0 || directChainCalls.length > 0 ||
    (commitCalls !== null && directCommits.length < commitCalls)
  const transcript = needsTranscript ? transcriptSummary(root, job.sessionId) : null
  const chainCalls = job.more > 0 ? (transcript?.chainCalls ?? [])
    : transcript?.chainCalls?.length ? transcript.chainCalls : directChainCalls
  const chain = readCompletedChain(root, job, chainCalls)
  const tools = transcript?.tools ?? toolSummary(job)
  const started = transcript?.startedSessions ?? startedSessionsFromJob(job)
  const flowRefs = [...startedFlowReferencesFromJob(job), ...(transcript?.flowReferences ?? []), ...(chain?.flowReferences ?? [])]
  const roles = tools.length ? [{ role: 'operator', tools }] : []
  roles.push(...verifiedDeveloperActivity(root, started))
  const factory = verifiedFactoryFlowRoles(root, flowRefs)
  roles.push(...factory.roles)
  const transcriptCommits = (transcript?.commits ?? []).map(row => ({ jobId, ...row }))
  const chainCommits = (chain?.commits ?? []).map(row => ({ jobId, ...row }))
  const commits = job.more > 0 ? dedupeCommits([...transcriptCommits, ...chainCommits])
    : dedupeCommits([...directCommits, ...transcriptCommits, ...chainCommits])
  const publish = tools.find(tool => tool.name === 'mcp__crew__crew_publish_project_status' || tool.name === 'crew_publish_project_status')
  const delivered = job.status === 'done' && Boolean(publish?.ok) && publishedFile(root, job.startedAt)
  const status = ['queued', 'running'].includes(job.status) ? 'running'
    : ['failed', 'cancelled'].includes(job.status) ? 'failed'
    : job.status === 'done' && delivered ? 'completed' : 'blocked'
  return { status, delivered, roles: mergeRoleRows(roles), factoryLinks: factory.links,
    ...(chain ? { chainId: chain.chainId } : {}),
    ...(commits.length ? { commits } : {}) }
}
