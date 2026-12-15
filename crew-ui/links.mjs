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
    const path = join(state,'optimization','launches',run + '.json')
    if (!bindings.has(path)) {
      try {
        const data = await readFile(path,{encoding:'utf8',flag:constants.O_RDONLY | constants.O_NOFOLLOW})
        if (bindings.size >= 2048) bindings.delete(bindings.keys().next().value)
        bindings.set(path,JSON.parse(data))
      } catch { continue }
    }
    const record = bindings.get(path)
    if (!record || record.session !== event.session || !/^[a-f0-9-]{36}$/i.test(record.conversationId)) continue
    event.action = record.action
    event.boundId = record.conversationId
    event.provider = record.provider
    event.experiment = record.experiment
  }
  return events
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
