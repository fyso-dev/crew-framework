import { baseRunLabel, matchesRunLabel } from './run-label.mjs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { constants } from 'node:fs'

const bindings = new Map()
export async function bindRuns(events, state) {
  const history = await readFile(join(state,'optimization','correlation.json'),'utf8')
    .then(text => JSON.parse(text).links).catch(() => ({}))
  const active = new Map()
  for (const event of events) {
    const key = [event.session,event.agent,event.action].join('|')
    if (event.text?.startsWith('START ')) {
      const id = history[event.time + '|' + key]
      if (id) active.set(key,id)
    }
    if (active.has(key)) {
      event.boundId = active.get(key)
      event.provider = 'claude'
      if (/^(END|FAIL) /.test(event.text)) active.delete(key)
    }
    const run = event.action.match(/\.run-([a-f0-9]{32})$/)?.[1]
    if (!run) continue
    event.run = run
    // Keep the invocation token even when its optional receipt has not landed.
    event.action = baseRunLabel(event.action)
    const path = join(state,'optimization','launches',run + '.json')
    if (!bindings.has(path)) {
      try {
        const data = await readFile(path,{encoding:'utf8',flag:constants.O_RDONLY | constants.O_NOFOLLOW})
        if (bindings.size >= 2048) bindings.delete(bindings.keys().next().value)
        bindings.set(path,JSON.parse(data))
      } catch { continue }
    }
    const record = bindings.get(path)
    if (!record || record.session !== event.session || typeof record.action !== 'string' ||
        record.action.slice(0,43) !== event.action || !/^[a-f0-9-]{36}$/i.test(record.conversationId)) continue
    event.action = record.action
    event.boundId = record.conversationId
    event.provider = record.provider
    event.experiment = record.experiment
  }
  return events
}

// Outside Etendo a launch is logged as claude-<first 8 of its session id>; `owned` (Crew's registry) holds the full id.
export function bindOwned(events, owned) {
  for (const event of events) {
    if (event.type !== 'activity' || event.boundId || event.run) continue
    if (!/^claude-[a-f0-9]{8}$/.test(baseRunLabel(event.action))) continue
    const ids = [...owned].filter(([id, entry]) => entry.session === event.session &&
      matchesRunLabel('claude-' + id.slice(0,8),event.action) && (!entry.agent || entry.agent === event.agent))
    // An ambiguous prefix stays unlinked.
    if (ids.length !== 1) continue
    event.boundId = ids[0][0]
    event.provider = 'claude'
  }
  return events
}

export function linkListeners(events, bindings, available) {
  const actor = event => event.session + '/' + event.agent
  const exactStarts = new Map()
  for (const binding of bindings.values()) {
    for (const time of binding.starts) {
      const key = actor(binding) + '/' + time
      exactStarts.set(key, exactStarts.has(key) ? null : binding.id)
    }
  }
  const actors = new Map(), active = new Map()
  const links = new Map()
  for (const event of [...events].sort((a,b) => Date.parse(a.time) - Date.parse(b.time))) {
    if (event.type !== 'activity') continue
    const listener = event.action === 'listen' && !event.requested
    if (!listener && !event.requested) continue
    const phase = /^(START|END|FAIL)\b/.exec(event.text)?.[1]
    const time = Date.parse(event.time)
    if (!phase || !Number.isFinite(time)) continue
    const owner = actor(event)
    const key = JSON.stringify([owner, listener, event.action, event.executionId])
    const running = active.get(key) ?? {count:0, intervals:[]}
    if (phase === 'START') {
      const interval = {event, start:time, end:Infinity}
      running.count++
      running.intervals.push(interval)
      active.set(key,running)
      const group = actors.get(owner) ?? {runs:[], listeners:[]}
      group[listener ? 'listeners' : 'runs'].push(interval)
      actors.set(owner,group)
      if (listener) {
        const id = exactStarts.get(owner + '/' + event.time)
        if (id && available.has(event.session + '/' + id)) links.set(event,id)
      }
    } else if (running.count && --running.count === 0) {
      // For legacy overlaps, keep every possible interval open until all instances close.
      for (const interval of running.intervals) interval.end = time
      active.delete(key)
    }
  }
  const overlaps = (a,b) => a.start <= b.end && b.start <= a.end
  for (const {runs,listeners} of actors.values()) {
    for (const listener of listeners) {
      const id = links.get(listener.event)
      if (!id) continue
      const matches = runs.filter(run => overlaps(run,listener))
      if (matches.length !== 1) continue
      const [run] = matches
      if (listeners.filter(other => overlaps(run,other)).length === 1) links.set(run.event,id)
    }
  }
  return events.map(event => {
    const id = links.get(event)
    return id ? {...event,boundId:id,conversationId:id,provider:'Codex'} : event
  })
}

export function resolveClaude(starts, direct, prompt, timestamp, id) {
  const explicit = starts.find(event => event.boundId === id && (!direct || event.session === direct))
  if (explicit) return explicit
  const keys = new Set(prompt.match(/\bETP-\d+\b/g) ?? [])
  const matches = starts.filter(event => {
    if (event.run || event.boundId || (direct ? event.session !== direct : !keys.has(event.session))) return false
    const elapsed = Date.parse(timestamp) - Date.parse(event.time)
    return elapsed >= 0 && elapsed <= 30000
  })
  const close = matches.filter(event => Date.parse(timestamp) - Date.parse(event.time) <= 10000)
  const candidates = close.length ? close : matches
  if (candidates.length !== 1) return null
  const match = candidates[0]
  if (direct || (keys.size === 1 && close.length) || prompt.toLowerCase().includes(match.agent.toLowerCase())) return match
  return null
}
