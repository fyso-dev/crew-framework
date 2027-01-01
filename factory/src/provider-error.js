// A read-only turn that the provider left without an answer: it can be repeated, or continued later.
import { setTimeout as delay } from 'node:timers/promises'
import { redact } from './redact.js'

const attempts = 3
const retryDelay = 5_000
const maxDetail = 500

// `codex exec --json` reports a failed turn only as {type: 'turn.failed', error: {message}}. The error code that
// Codex keeps in its session is not in the stream, so the message is all there is to tell errors apart. These are
// the connection and availability messages of Codex 0.180. Any other one, such as authentication, quota or an
// invalid request, is not repeated.
const transient = /timed out|stream disconnected|connection failed|error sending request|reading the server response|(?:unexpected status|last status:) 5\d\d|at capacity|high demand|capacity unavailable/i
// A content filter stop reads like a lost connection, but repeating it would send the same content again.
const refused = /(?:unexpected status|last status:) 4\d\d|reason: content_filter/i

export class ProviderError extends Error {
  constructor(failure, detail) {
    const text = typeof detail === 'string'
      ? redact(detail).replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, maxDetail).replace(/\.+$/, '') : ''
    super(failure + (text && ': ' + text))
    this.transient = transient.test(text) && !refused.test(text)
    this.attempts = 1
  }
}

export async function retryProvider(turn, { control, log, unchanged = () => true }) {
  const configured = Number(process.env.CREW_PROVIDER_RETRY_MS || retryDelay)
  const base = Number.isFinite(configured) && configured >= 0 ? configured : retryDelay
  for (let attempt = 1; ; attempt++) {
    try {
      return await turn()
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error
      error.attempts = attempt
      if (!error.transient || attempt === attempts) throw error
      log({ type: 'activity', message: error.message + '. Se repite el turno (' + (attempt + 1) + ' de ' + attempts + ')' })
      // A pause or a time limit cuts the wait short with its own reason.
      await delay(base * attempt, undefined, { signal: control.signal }).catch(() => control.signal.throwIfAborted())
      if (!unchanged()) throw error
    }
  }
}
