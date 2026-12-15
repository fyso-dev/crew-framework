// Pair exact runs by ID. Recorded durations help disambiguate legacy parallel starts.
export function phase(label) {
  const repo = label.split('-')[0]
  if (/(?:^|-)ci-watch(?:-|$)/.test(label)) return repo + ':ci'
  if (/(?:^|-)(push|publish|delivery|sync-published-base|refresh-base|pin-and-hook)(?:-|$)/.test(label) &&
      !/(handoff|obsolete|review|stop)/.test(label)) return repo + ':publish'
  return label
}

export function progress(events, {etendo = true} = {}) {
  const tickets = new Map()
  for (const event of events) {
    const {session,agent,action,text,time} = event
    if (event.type !== 'activity' || (etendo && !/^ETP-\d+$/.test(session))) continue
    if (action === 'listen') continue
    const conversation = !etendo && event.marker
    const kind = text.split(' ')[0]
    const {executionId} = event
    if (!conversation && !['START','END','FAIL','COMMIT','PUBLISHED','BLOCKED'].includes(kind)) continue
    const timestamp = Date.parse(time)
    if (!Number.isFinite(timestamp)) continue
    const ticket = tickets.get(session) ?? {session,steps:[],blocked:[],checkpoint:0}
    tickets.set(session,ticket)
    if (conversation) {
      (ticket.conversations ??= []).push({agent,provider:event.provider,id:event.sessionId,start:timestamp})
      continue
    }
    if (kind === 'COMMIT' || kind === 'PUBLISHED') {
      ticket.checkpoint = timestamp
      continue
    }
    if (kind === 'BLOCKED') {
      ticket.blocked.push({action,time, ...(!etendo ? {agent} : {})})
      continue
    }
    const group = etendo ? phase(action) : action
    if (kind === 'START') {
      const overlapping = ticket.steps.filter(step => !step.end && step.group === group && (etendo || step.agent === agent))
      const prior = ticket.steps.findLast(step => step.action === action && step.end && (etendo || step.agent === agent))
      ticket.steps.push({action,group,agent,start:timestamp,local:/model=local\b/.test(text),
        executionId,live:event.live,lastActivity:event.lastActivity ?? timestamp,
        overlap:overlapping.map(step=>step.action),
        retry:!!prior?.failed && prior.end > ticket.checkpoint,
        model:text.match(/model=(\S+)/)?.[1],provider:event.provider,experiment:event.experiment,run:event.run,exact:!!event.boundId,conversationId:event.conversationId})
      continue
    }
    const duration = Number(text.match(/ (\d+)ms\b/)?.[1])
    const candidates = ticket.steps.filter(step => !step.end && step.executionId === executionId &&
      step.run === event.run && step.action === action && step.agent === agent)
    const distance = step => Math.abs(timestamp-step.start-duration)
    if (Number.isFinite(duration)) candidates.sort((a,b) => distance(a) - distance(b))
    const [match, alternate] = candidates
    if (!etendo && alternate && (!Number.isFinite(duration) || distance(match) === distance(alternate))) continue
    if (!match) continue
    match.end = timestamp
    delete match.live
    delete match.lastActivity
    match.failed = kind === 'FAIL'
    match.exit = text.match(/exit=(\d+)/)?.[1]
  }
  for (const ticket of tickets.values()) {
    for (const step of ticket.steps) delete step.executionId
    if (!ticket.conversations) continue
    const seen = new Set(ticket.steps.map(step => step.conversationId))
    ticket.conversations = ticket.conversations.filter(({id}) => {
      if (seen.has(id)) return false
      seen.add(id)
      return true
    })
  }
  const recent = ticket => Math.max(ticket.steps.at(-1)?.start ?? 0, ticket.conversations?.at(-1)?.start ?? 0,
    Date.parse(ticket.blocked.at(-1)?.time) || 0)
  return [...tickets.values()].filter(ticket => ticket.steps.length || ticket.blocked.length || ticket.conversations?.length)
    .sort((a,b) => recent(b) - recent(a))
}
