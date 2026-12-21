// Some adapters append a unique invocation token to the launch receipt label.
export const baseRunLabel = label => typeof label === 'string' ? label.replace(/\.run-[a-f0-9]{32}$/, '') : label
export const matchesRunLabel = (base,label) => Boolean(base && typeof label === 'string' &&
  (label === base || baseRunLabel(label) === base))

// Input is in log order and already scoped to ticket, agent and base label.
// A late terminal event for an older invocation cannot close the latest start.
export function latestRun(events) {
  let current = null
  for (const {label,message,at} of events) {
    if (!/^(START|END|FAIL)(?: |$)/.test(message)) continue
    const ids = message.match(/(?:^| )execution=[^ ]+/g) ?? []
    const execution = ids.length === 1 && ids[0].match(/execution=([a-f0-9-]+)$/)?.[1]
    if (/^START(?: |$)/.test(message)) {
      current = {label, execution, status:execution ? 'running' : 'invalid'}
    } else if (current && label === current.label && execution === current.execution) {
      if (at) current.endedAt = at
      current.status = current.status !== 'running' ? 'invalid' :
        /^END exit=0(?: |$)/.test(message) && message.split(' exit=').length === 2 ? 'success' : 'failed'
    }
  }
  return current
}
