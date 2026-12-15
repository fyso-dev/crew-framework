// Pairs tool calls with their results and keeps only bounded, masked evidence.
import { crewPaths } from './crew.mjs'
import { bounded, describeInput, hiddenOutput, readsSecrets } from './redact.mjs'

export function startCall(calls, callId, name, input, common, scope) {
  if (typeof callId !== 'string' || calls.has(callId) || !/^[\w.:-]{1,100}$/.test(name ?? '')) return null
  const event = {...common, type:'tool', callId, action:name, status:'pending', ...describeInput(input), output:null}
  const crew = crewPaths(name, input, scope)
  if (crew.length) event.crew = crew
  calls.set(callId, {event, secret:readsSecrets(input)})
  if (calls.size > 800) calls.delete(calls.keys().next().value)
  return event
}

export function endCall(calls, callId, status, output, timestamp) {
  const call = calls.get(callId)
  if (!call) return
  call.event.status = status
  const elapsed = Date.parse(timestamp) - Date.parse(call.event.time)
  if (Number.isFinite(elapsed) && elapsed >= 0) call.event.durationMs = elapsed
  if (!call.secret && typeof output === 'string') call.event.outputBytes = Buffer.byteLength(output)
  call.event.output = call.secret ? hiddenOutput : bounded(output, 1500)
}

export function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => typeof part?.text === 'string' ? part.text : `[${String(part?.type ?? 'contenido').slice(0, 30)} omitido]`).join('\n')
}

/** Codex does not flag failures on the output row, so read the runtime header. */
export function codexStatus(output) {
  const parts = Array.isArray(output) ? output.map(part => part?.text ?? '') : [String(output ?? '')]
  const header = parts[0].slice(0, 200)
  if (/^aborted/i.test(header)) return 'aborted'
  if (/^Script failed/.test(header)) return 'error'
  if (/^Script running/.test(header)) return 'running'
  const codes = parts.flatMap(part => {
    const printed = /^(?:Chunk ID:[^\n]*\n)?(?:Wall time:[^\n]*\n)?Process exited with code (\d+)/.exec(part)
    if (printed) return [Number(printed[1])]
    if (!part.startsWith('{')) return []
    try {
      const code = JSON.parse(part).exit_code
      return Number.isInteger(code) ? [code] : []
    } catch { return [] }
  })
  if (codes.some(code => code !== 0)) return 'error'
  if (codes.length || /^Script completed/.test(header)) return 'ok'
  return 'unknown'
}
