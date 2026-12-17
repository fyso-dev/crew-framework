import { matchesRunLabel } from './run-label.mjs'
import { visibleRequest } from '../tools/project-goal.mjs'
import { resolveClaude } from './links.mjs'
import { lstat, open, readdir } from 'node:fs/promises'
import { constants } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative, sep } from 'node:path'

import { inWorkspace } from './crew.mjs'
import { follow, keep } from './follow.mjs'
import { bounded } from './redact.mjs'
import { contentText, endCall, startCall } from './tools.mjs'
import { claudeUsage, recordClaude, sumClaude } from './usage.mjs'

const parse = text => text.split('\n').flatMap(line => {
  try { return JSON.parse(line) } catch { return [] }
})
const rows = path => readdir(path, {withFileTypes:true}).catch(() => [])
const limit = 512 * 1024
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

function userText(row) {
  if (row.type !== 'user' || row.isMeta || row.isSidechain || row.isCompactSummary || row.toolUseResult) return ''
  const content = row.message?.content
  if (typeof content === 'string') return content.startsWith('<') ? '' : visibleRequest(content)
  if (!Array.isArray(content) || content.some(part => part.type !== 'text')) return ''
  return visibleRequest(content.map(part => part.text).filter(text => typeof text === 'string' && !text.startsWith('<')).join('\n'))
}

const createState = () => ({events:[], calls:new Map(), seen:new Set(), messages:new Map()})

function consume(id, workspace) {
  return (state, row) => {
    if (row.sessionId !== id || row.isSidechain || typeof row.timestamp !== 'string') return
    const common = {time:row.timestamp, sessionId:id}
    const user = userText(row)
    if (user) keep(state.events, {...common, agent:'Usuario', type:'message', text:bounded(user, 16000)})
    const content = Array.isArray(row.message?.content) ? row.message.content : []
    if (row.type === 'user') {
      for (const part of content) {
        if (part.type === 'tool_result') endCall(state.calls, part.tool_use_id, part.is_error ? 'error' : 'ok', contentText(part.content), row.timestamp)
      }
    }
    if (row.type !== 'assistant') return
    recordClaude(state.messages, row.message)
    for (const part of content) {
      if (part.type === 'tool_use') {
        const event = startCall(state.calls, part.id, part.name, part.input, common, {workspace, cwd:row.cwd})
        if (event) keep(state.events, event)
      }
      if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
        const key = JSON.stringify([row.message.id, part.text])
        if (state.seen.has(key)) continue
        state.seen.add(key)
        keep(state.events, {...common, type:'message', model:row.message.model, text:bounded(part.text, 16000)})
      }
    }
  }
}

/** Token usage of the session's own subagents; their content is never emitted. */
async function subagentMessages(sessionDir) {
  const dir = join(sessionDir, 'subagents')
  for (const path of [sessionDir, dir]) {
    const info = await lstat(path).catch(() => null)
    if (!info?.isDirectory()) return []
  }
  const result = []
  for (const entry of await rows(dir)) {
    if (!entry.isFile() || !/^agent-[\w-]+\.jsonl$/.test(entry.name)) continue
    const path = join(dir, entry.name)
    let file
    try {
      file = await open(path, readFlags)
      const stat = await file.stat()
      if (!stat.isFile()) continue
      result.push(await follow(path, file, stat, () => new Map(), (messages, row) => {
        if (row.type === 'assistant') recordClaude(messages, row.message)
      }))
    } catch { /* A subagent log may be rotating. */ }
    finally { await file?.close() }
  }
  return result
}

export async function claudeEvents(workspace, crew, projects = join(homedir(), '.claude', 'projects'), {generic = false, owned = new Map()} = {}) {
  const key = workspace.replace(/[^a-zA-Z0-9]/g,'-')
  // A project outside Etendo may contain other projects and unrelated native sessions, so location alone proves nothing there:
  // only sessions bound by Crew's records (`owned`, or a launch bound in the log) are even opened.
  // Etendo: every folder inside the workspace, so a session that ran outside its ticket worktree is still observed.
  const prefix = key + '-'
  const folders = (await rows(projects)).filter(e => e.isDirectory() && (e.name === key || e.name.startsWith(prefix)))
  const starts = crew.filter(e => e.type === 'activity' && /^START\b/.test(e.text) && (e.provider === 'claude' || /\bmodel=claude(?:[-.]|$)/i.test(e.text)))
  const found = []
  for (const folder of folders) {
    const base = join(projects, folder.name)
    for (const entry of await rows(base)) {
      if (!entry.isFile() || !/^[a-f0-9-]{36}\.jsonl$/i.test(entry.name)) continue
      const id = entry.name.slice(0,-6)
      const binding = owned.get(id)
      if (generic && !binding && !starts.some(event => event.boundId === id)) continue
      let file
      try {
        const path = join(base, entry.name)
        file = await open(path, readFlags)
        const stat = await file.stat()
        if (!stat.isFile() || Date.now() - stat.mtimeMs > 3 * 86400000) continue
        const head = Buffer.alloc(Math.min(stat.size,limit))
        const first = await file.read(head,0,head.length,0)
        const initial = parse(head.subarray(0,first.bytesRead).toString())
        const root = initial.find(row => userText(row) && typeof row.cwd === 'string')
        if (!root || root.sessionId !== id) continue
        const rel = relative(workspace,root.cwd).split(sep)
        const direct = rel[0] === 'worktrees' && /^ETP-\d+$/.test(rel[1]) ? rel[1] : null
        if (generic ? !inWorkspace(workspace,root.cwd) : !direct && root.cwd !== workspace && !inWorkspace(workspace,root.cwd)) continue
        const prompt = userText(root)
        // Etendo: a project session (poc-*, review-ETP-n, pm) runs from the workspace root with a prompt that names no ticket, so
        // resolveClaude cannot place it. Crew's own registry already records which session started it, and its START line is
        // labelled claude-<first 8 of the id>: that binding is exact, not inferred from the prompt.
        const labelled = binding && !generic && !direct
          ? crew.find(event => event.type === 'activity' && /^START\b/.test(event.text) && event.session === binding.session &&
            (!event.boundId || event.boundId === id) && matchesRunLabel('claude-' + id.slice(0,8),event.action)) : null
        const match = generic ? starts.find(event => event.boundId === id)
          : resolveClaude(starts,direct,prompt,root.timestamp,id) ?? labelled
        if (!generic && !direct && !match && !binding) continue
        const session = generic ? match?.session ?? binding.session : direct ?? match?.session ?? binding.session
        const main = await follow(path, file, stat, createState, consume(id, workspace))
        found.push({id, match, main, started:String(root.timestamp), session, cwd:root.cwd,
          agent:match?.agent ?? (generic ? binding.agent ?? 'Agente' : binding?.agent ?? 'Claude'), subagents:await subagentMessages(join(base, id)),
          instructions:{recorded:{time:String(root.timestamp), text:bounded(prompt, 16000)}, role:match?.agent ?? binding?.agent ?? null}})
      } catch { /* A concurrent write or rotation must not stop the feed. */ }
      finally { await file?.close() }
    }
  }
  const events = [], usage = {}, instructions = {}, launches = new Map()
  // Oldest first: a forked transcript repeats its parent's messages, counted once.
  const counted = new Set()
  for (const {id, match, main, started, session, agent, subagents, instructions:recorded, cwd} of found.sort((a,b) => a.started.localeCompare(b.started))) {
    if (match) launches.set(match, launches.has(match) ? null : id)
    instructions[id] = recorded
    const own = sumClaude(main.state.messages, counted)
    const merged = new Map(subagents.flatMap(sub => [...sub.state]))
    usage[id] = claudeUsage(own, sumClaude(merged, counted), {partial: main.partial || subagents.some(sub => sub.partial)})
    const observed = [...main.state.messages.values()]
      .filter(item => [item.input,item.cacheRead,item.cacheWrite].every(Number.isFinite))
      .map(item => item.input + item.cacheRead + item.cacheWrite)
    usage[id].firstObservedInput = observed[0] ?? null
    usage[id].peakObservedInput = observed.reduce((peak,value) => Math.max(peak ?? 0,value), null)
    const source = generic ? {session, provider:'Claude'} : {session}
    events.push({time:started, ...source, sessionId:id, type:'activity', agent, action:'Sesión', marker:true, text:'Conversación local', ...(cwd ? {cwd} : {})})
    for (const event of main.state.events) events.push({...event, ...source, agent:event.agent ?? agent})
  }
  return {events, usage, instructions, launches}
}
