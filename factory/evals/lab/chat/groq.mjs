import { request } from 'node:https'
import { setTimeout as delay } from 'node:timers/promises'
import { budgetFor, limits, model } from './policy.mjs'

// This file is used by the provider job only. No redirects, SDK retry policy,
// proxy configuration, model discovery, optional integrations or raw errors.
export function groq(key, send = request) {
  if (typeof key !== 'string' || !/^gsk_[a-zA-Z0-9_-]{20,200}$/.test(key)) throw Error('authentication')
  return (body, signal) => new Promise((resolve, reject) => {
    const fail = code => reject(Error(code))
    const data = JSON.stringify(body)
    if (data.includes(key) || body.model !== model || body.stream !== false ||
        body.tools || body.service_tier || body.n) return fail('unexpected-request')
    const call = send({
      protocol: 'https:', hostname: 'api.groq.com', port: 443, method: 'POST', agent: false, signal,
      path: '/openai/v1/chat/completions',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
    }, response => {
      const status = response.statusCode
      if (status !== 200) {
        response.destroy()
        resolve({ status })
        return
      }
      const chunks = []
      let length = 0
      response.on('error', () => fail('transport'))
      response.on('aborted', () => fail('transport'))
      response.on('data', chunk => {
        length += chunk.length
        if (length > limits.responseBytes) {
          fail('size-limit')
          response.destroy()
        } else chunks.push(chunk)
      })
      response.on('end', () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks))
          if (JSON.stringify(body).includes(key)) return fail('provider-unconfirmed')
          resolve({ status, body, headers: response.headers })
        } catch { fail('provider-unconfirmed') }
      })
    })
    call.on('error', () => fail(signal.aborted ? 'timeout' : 'transport'))
    call.end(data)
  })
}

const count = n => Number.isSafeInteger(n) && n >= 0
const header = (headers, field) => {
  const raw = headers?.['x-ratelimit-' + field]
  return typeof raw === 'string' && /^\d{1,9}$/.test(raw) ? Number(raw) : null
}

// A header mismatch can stop a pilot. Matching limits are not billing proof.
export function observe(reply, stage, row, policy = limits) {
  if (reply.body?.model === model) row.model = model
  const usage = reply.body?.usage ?? {}
  const { prompt_tokens: input, completion_tokens: output, total_tokens: total } = usage
  const cached = usage.prompt_tokens_details?.cached_tokens ?? null
  const reasoning = usage.completion_tokens_details?.reasoning_tokens ?? null
  if (![input, output, total].every(count) || !input || !output || total !== input + output ||
      (cached !== null && (!count(cached) || cached > input)) ||
      (reasoning !== null && (!count(reasoning) || reasoning > output))) throw Error('usage-unconfirmed')
  Object.assign(row, { input, output, total, cached, reasoning })
  if (!count(row.inputBytes) || row.inputBytes > limits.inputBytes[stage] ||
      row.budgetTokens !== budgetFor(stage, row.inputBytes) ||
      input > row.budgetTokens - limits.output[stage] || output > limits.output[stage] ||
      total > (stage === 'smoke' ? limits.smokeTokens : limits.stageTokens)) {
    throw Error('token-limit')
  }
  const rpd = header(reply.headers, 'limit-requests')
  const tpm = header(reply.headers, 'limit-tokens')
  const remaining = header(reply.headers, 'remaining-requests')
  const tokens = header(reply.headers, 'remaining-tokens')
  Object.assign(row, { rpd, tpm, remaining, tokens })
  if (rpd !== 100 || tpm !== 8000 || !count(remaining) || !count(tokens) || remaining > rpd || tokens > tpm) {
    throw Error('quota-unconfirmed')
  }
  if (remaining < policy.calls - row.index) throw Error('quota')
}

export function paced(send, { now = () => performance.now(), wait = delay } = {}) {
  let earliest = -Infinity
  return async (body, row) => {
    const queued = now()
    let start = queued
    while (start < earliest) {
      await wait(Math.ceil(earliest - start))
      start = now()
    }
    row.quotaWaitMs = Math.round(start - queued)
    row.sentAt = new Date().toISOString()
    earliest = start + limits.spacingMs
    const timeout = AbortSignal.timeout(limits.requestMs)
    try {
      const result = await send(body, timeout)
      if (timeout.aborted) throw Error('timeout')
      if (count(result.status)) row.httpStatus = result.status
      return result
    } finally {
      row.networkMs = Math.round(now() - start)
    }
  }
}
