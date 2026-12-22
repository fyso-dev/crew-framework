// Project the visible event window without deriving parentage or outcomes from prose.
export const isSupervisor = agent => agent?.toLowerCase() === 'supervisor'
const maintenanceActions = new Set(['init','listen','say','status','update','report','recall'])
export const isAutopilot = agent => agent?.toLowerCase() === 'autopilot'
export const isConversationActivity = action => !maintenanceActions.has(action)

// `result` is how the flow closed the stage (stageResult): a finished process alone does not claim success.
export function executionState(step, result = '') {
  if (!step) return ['Conversación registrada', '']
  if (!step.end) return step.live ? ['En curso', 'live'] : ['Estado sin confirmar', '']
  if (step.exit === '143') return ['Interrumpido', 'warn']
  if (step.failed) return ['La ejecución falló', 'down']
  if (result === 'blocked') return ['Terminó · Etapa bloqueada', 'down']
  if (result === 'rejected') return ['Terminó · Etapa rechazada', 'down']
  return ['Terminó', '']
}

export function excerpt(text, limit = 180) {
  const line = text.replace(/\s+/gu, ' ').trim()
  if (line.length <= limit) return line
  const head = line.slice(0,limit)
  const word = head.lastIndexOf(' ')
  return (word > limit * .75 ? head.slice(0,word) : head) + '…'
}

// What a conversation says once: the author while it keeps talking, and a long opening request.
export function presentMessages(records) {
  let previous
  return records.map((record,index) => {
    const copy = {...record}
    if (record.type === 'tool-batch') return copy
    if (record.type === 'message') {
      if (previous?.type === 'message' && previous.agent === record.agent) copy.continued = true
      const text = !index && record.agent === 'Usuario' ? record.text.trim() : ''
      if (text.length > 400 || text.split('\n').length > 6) copy.assignment = true
    }
    previous = record
    return copy
  })
}

const keyFor = (...parts) => JSON.stringify(parts)
const byTime = (a,b) => String(a.time).localeCompare(String(b.time))

export function conversationView(events, tickets, roles = {}, {chronological = false} = {}) {
  const threads = new Map()
  const stepsByThread = new Map()
  const records = []
  const evidence = []
  for (const {session,steps} of tickets) {
    for (const step of steps) {
      if (!isConversationActivity(step.action)) continue
      const record = {...step, type:'execution', session, time:new Date(step.start).toISOString()}
      const key = keyFor(session,step.conversationId)
      if (step.exact && step.conversationId) {
        const matches = stepsByThread.get(key) ?? []
        matches.push(record)
        stepsByThread.set(key,matches)
      }
      records.push(record)
    }
  }

  for (const event of events) {
    if (!event.sessionId) continue
    const key = keyFor(event.session,event.sessionId)
    const thread = threads.get(key) ?? {
      type:'thread', session:event.session, sessionId:event.sessionId, agent:'Agente', time:event.time, events:[],
    }
    if (event.marker) {
      thread.agent = roles[event.sessionId]?.role ?? event.agent
      thread.time = event.time
      thread.provider = event.provider
    } else {
      thread.events.push(event)
      thread.provider ??= event.provider
      if (thread.agent === 'Agente' && event.agent !== 'Usuario') thread.agent = event.agent
    }
    threads.set(key,thread)
  }

  const mirrors = new Map()
  const merged = new Set()
  const runCounts = new Map()
  const ordered = [...threads.values()].sort(byTime)
  for (const thread of ordered) {
    const matching = stepsByThread.get(keyFor(thread.session,thread.sessionId))?.filter(step => step.agent === thread.agent) ?? []
    if (matching.length === 1) {
      thread.step = matching[0]
      merged.add(thread.step)
    }
    const role = keyFor(thread.session,thread.agent)
    thread.run = (runCounts.get(role) ?? 0) + 1
    runCounts.set(role,thread.run)
    for (const event of thread.events) {
      if (event.type !== 'message' || event.agent === 'Usuario') continue
      thread.reply = event.text
      if (isSupervisor(thread.agent)) records.push({...event, agent:thread.agent})
      if (thread.provider?.toLowerCase() === 'codex') {
        const key = keyFor(thread.session,thread.agent,event.text.replace(/\s+/gu,' ').trim())
        mirrors.set(key,(mirrors.get(key) ?? 0) + 1)
      }
    }
    records.push({type:'thread', session:thread.session, sessionId:thread.sessionId, agent:thread.agent,
      time:thread.time, run:thread.run, reply:thread.reply, step:thread.step})
  }

  for (const event of events) {
    if (event.sessionId) continue
    if (event.type === 'message') {
      // Older Crew logs have no thread ID on copied replies. Collapse identical
      // transcript copies within the same session and role without linking the log row to a run.
      const key = keyFor(event.session,event.agent,event.text.replace(/\s+/gu,' ').trim())
      if (event.action === 'listen' && mirrors.get(key)) {
        mirrors.set(key,mirrors.get(key) - 1)
        continue
      }
      records.push(event)
    } else if (/^(COMMIT|PUBLISHED|BLOCKED)\b/.test(event.text)) {
      records.push({...event,type:'milestone'})
    } else if (isConversationActivity(event.action)) {
      evidence.push(event)
    }
  }

  const narrative = records.filter(record => !merged.has(record)).sort(byTime)
  const supervisors = new Set(narrative.filter(record => isSupervisor(record.agent)).map(record => record.session))
  // A task can include former stage sessions and a single current session.
  // Do not place a later event beneath an earlier supervisor from another part of the task.
  if (chronological) return {
    groups:narrative.map(anchor => ({anchor,replies:[],system:isAutopilot(anchor.agent)})),
    threads:ordered,evidence,supervised:supervisors.size > 0,
  }
  const contexts = new Map()
  const groups = []
  for (const record of narrative) {
    if (isAutopilot(record.agent)) {
      const group = {anchor:record, replies:[], system:true}
      groups.push(group)
      // In a supervised session the delegation notice leads the workers' reports that follow it.
      if (supervisors.has(record.session)) contexts.set(record.session,group)
    } else if (!supervisors.has(record.session) || isSupervisor(record.agent) || record.agent === 'Usuario') {
      const group = {anchor:record, replies:[]}
      groups.push(group)
      if (isSupervisor(record.agent)) contexts.set(record.session,group)
    } else {
      let context = contexts.get(record.session)
      if (!context) {
        context = {session:record.session,time:record.time,replies:[]}
        contexts.set(record.session,context)
        groups.push(context)
      }
      // Chronological context only. Crew does not record who delegated this work.
      context.replies.push(record)
    }
  }
  return {groups,threads:ordered,evidence,supervised:supervisors.size > 0}
}
