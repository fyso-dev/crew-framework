import { open, readdir } from 'node:fs/promises'
import { constants } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'

import { inWorkspace } from './crew.mjs'
import { follow, keep } from './follow.mjs'
import { bounded } from './redact.mjs'
import { codexStatus, contentText, endCall, startCall } from './tools.mjs'
import { codexUsage } from './usage.mjs'

const record = line => { try { return JSON.parse(line) } catch { return null } }
const maxBytes = 256 * 1024
const directories = async path => (await readdir(path, {withFileTypes:true}).catch(() => []))
  .filter(e => e.isDirectory() && /^\d{2,4}$/.test(e.name)).map(e => e.name).sort().reverse()

// Codex has written messages in three shapes; only one of them is shown.
const createState = () => ({legacy:[], items:[], responses:[], tools:[], calls:new Map(), snapshot:null, firstInput:null, peakInput:null, limits:new Map(), model:null, first:null})

function consume(state, row, scope) {
  const p = row.payload
  if (!p) return
  if (row.type === 'turn_context') { if (typeof p.model === 'string') state.model = p.model; return }
  const message = (list, value, agent) => {
    if (typeof value !== 'string' || !value.trim()) return
    if (agent === 'Usuario' && value.startsWith('<')) return
    if (agent === 'Usuario') state.first ??= {time:row.timestamp, text:bounded(value, 16000)}
    keep(list, {time:row.timestamp, type:'message', agent, text:bounded(value, 16000),
      ...(agent === 'Codex' && state.model ? {model:state.model} : {})})
  }
  if (row.type === 'event_msg') {
    if (p.type === 'token_count') {
      if (p.info?.total_token_usage) state.snapshot = p.info.total_token_usage
      const input = p.info?.last_token_usage?.input_tokens
      if (Number.isFinite(input) && input > 0) {
        state.firstInput ??= input
        state.peakInput = Math.max(state.peakInput ?? 0,input)
      }
      const rate = p.rate_limits
      if (rate && typeof row.timestamp === 'string') {
        const windows = [rate.primary, rate.secondary].flatMap(window =>
          Number.isFinite(window?.used_percent) && Number.isFinite(window.window_minutes)
            ? [{used:window.used_percent, minutes:window.window_minutes, resetsAt:Number.isFinite(window.resets_at) ? window.resets_at : null}]
            : [])
        if (windows.length) {
          const bucket = typeof rate.limit_id === 'string' && /^[\w.-]{1,60}$/.test(rate.limit_id) ? rate.limit_id : 'codex'
          state.limits.set(bucket,{bucket, time:row.timestamp, windows})
        }
      }
    }
    if (p.type === 'user_message') message(state.legacy, p.message, 'Usuario')
    if (p.type === 'agent_message') message(state.legacy, p.message, 'Codex')
    if (p.type === 'item_completed' && (p.item?.type === 'UserMessage' || p.item?.type === 'AgentMessage')) {
      const text = Array.isArray(p.item.content)
        ? p.item.content.filter(c => /^text$/i.test(c?.type)).map(c => c.text).join('\n') : ''
      message(state.items, text, p.item.type === 'UserMessage' ? 'Usuario' : 'Codex')
    }
  }
  if (row.type !== 'response_item') return
  if (p.type === 'message' && p.role === 'assistant') {
    message(state.responses, p.content?.filter(c => c.type === 'output_text').map(c => c.text).join('\n'), 'Codex')
  }
  if (p.type === 'function_call' || p.type === 'custom_tool_call') {
    const event = startCall(state.calls, p.call_id, p.name, p.type === 'function_call' ? p.arguments : p.input,
      {time:row.timestamp, agent:'Codex'}, scope)
    if (event) keep(state.tools, event)
  }
  if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
    endCall(state.calls, p.call_id, codexStatus(p.output), contentText(p.output), row.timestamp)
  }
}

export async function codexConversations(worktrees, sessionsRoot = join(homedir(), '.codex', 'sessions'), launches = [], {generic = false} = {}) {
  const days = []
  for (const year of (await directories(sessionsRoot)).slice(0,2)) {
    const yearPath = join(sessionsRoot, year)
    for (const month of await directories(yearPath)) {
      const monthPath = join(yearPath, month)
      for (const day of await directories(monthPath)) days.push(join(monthPath, day))
      if (days.length >= 3) break
    }
    if (days.length >= 3) break
  }
  const events = [], usage = {}, instructions = {}, limits = new Map()
  const workspace = dirname(worktrees)
  for (const day of days.slice(0,3)) {
    for (const entry of await readdir(day, {withFileTypes:true}).catch(() => [])) {
      if (!entry.isFile() || !/^rollout-.*\.jsonl$/.test(entry.name)) continue
      let file
      try {
        const path = join(day,entry.name)
        file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        const stat = await file.stat()
        if (!stat.isFile()) continue
        const head = Buffer.alloc(Math.min(stat.size, maxBytes))
        const {bytesRead} = await file.read(head,0,head.length,0)
        const meta = record(head.subarray(0,bytesRead).toString('utf8').split('\n',1)[0])
        if (meta?.type !== 'session_meta') continue
        const {cwd,id} = meta.payload ?? {}
        if (typeof cwd !== 'string' || !/^[\da-f-]{36}$/i.test(id ?? '')) continue
        const bound = launches.find(event => event.provider === 'codex' && event.boundId === id)
        const ticket = cwd === workspace ? bound?.session : relative(worktrees,cwd).split(sep)[0]
        if (generic ? !inWorkspace(workspace,cwd) : !/^ETP-\d+$/.test(ticket)) continue
        const session = generic ? bound?.session ?? id : ticket
        const {state, partial} = await follow(path, file, stat, createState,
          (state, row) => consume(state, row, {workspace, cwd}))
        const messages = state.legacy.some(m => m.agent === 'Codex') ? state.legacy
          : state.items.length ? state.items : state.responses
        const common = {session, sessionId:id}
        usage[id] = codexUsage(state.snapshot, {partial})
        usage[id].firstObservedInput = state.firstInput
        usage[id].peakObservedInput = state.peakInput
        for (const [key, item] of state.limits) {
          if (!limits.has(key) || item.time > limits.get(key).time) limits.set(key, item)
        }
        // Only the typed user message counts; developer and system context is never read.
        instructions[id] = {recorded:partial ? null : state.first, role:bound?.session === session ? bound.agent : null}
        events.push({time:meta.timestamp, ...common, type:'activity', agent:'Codex', action:'Sesión', marker:true,
          text:messages.length || state.tools.length ? 'Conversación local' : 'Aún no hay mensajes disponibles'})
        for (const event of [...messages, ...state.tools]) events.push({...event, ...common})
      } catch { /* The session may disappear while Codex rotates local files. */ }
      finally { await file?.close() }
    }
  }
  return {events, usage, instructions, limits:[...limits.values()]}
}
