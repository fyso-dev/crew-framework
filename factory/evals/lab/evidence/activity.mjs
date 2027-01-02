import { UsageError } from '../../lib/harness.mjs'
import { readSnapshotText } from './snapshot.mjs'
import { createHash } from 'node:crypto'
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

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
  const pending = new Map(), counts = new Map(), startedSessions = [], flowReferences = [], startedFlowReferences = [], commits = []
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
  for (const { name } of pending.values()) {
    const row = counts.get(name) ?? { name, calls: 0, ok: 0, errors: 0 }
    row.calls++
    counts.set(name, row)
  }
  return { tools: [...counts.values()].sort((a, b) => a.name.localeCompare(b.name)), startedSessions,
    flowReferences, startedFlowReferences, commits: dedupeCommits(commits) }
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
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null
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
    if (event.type === 'tool' && event.provider === 'claude' && ['plan', 'worker', 'review'].includes(event.role) &&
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
      (request?.scopeAgent?.provider === 'claude' && typeof request.scopeAgent.model === 'string')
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
  const directCommits = job.more > 0 ? [] : commitRowsFromJob(job, jobId)
  const commitCalls = successfulCommitCalls(job)
  const needsTranscript = job.more > 0 || (commitCalls !== null && directCommits.length < commitCalls)
  const transcript = needsTranscript ? transcriptSummary(root, job.sessionId) : null
  const tools = transcript?.tools ?? toolSummary(job)
  const started = transcript?.startedSessions ?? startedSessionsFromJob(job)
  const flowRefs = [...startedFlowReferencesFromJob(job), ...(transcript?.flowReferences ?? [])]
  const roles = tools.length ? [{ role: 'operator', tools }] : []
  roles.push(...verifiedDeveloperActivity(root, started))
  const factory = verifiedFactoryFlowRoles(root, flowRefs)
  roles.push(...factory.roles)
  const transcriptCommits = (transcript?.commits ?? []).map(row => ({ jobId, ...row }))
  const commits = job.more > 0 ? transcriptCommits : dedupeCommits([...directCommits, ...transcriptCommits])
  const publish = tools.find(tool => tool.name === 'mcp__crew__crew_publish_project_status' || tool.name === 'crew_publish_project_status')
  const delivered = job.status === 'done' && Boolean(publish?.ok) && publishedFile(root, job.startedAt)
  const status = ['queued', 'running'].includes(job.status) ? 'running'
    : ['failed', 'cancelled'].includes(job.status) ? 'failed'
    : job.status === 'done' && delivered ? 'completed' : 'blocked'
  return { status, delivered, roles: mergeRoleRows(roles), factoryLinks: factory.links,
    ...(commits.length ? { commits } : {}) }
}
