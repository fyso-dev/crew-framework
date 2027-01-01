import { budgetFor, digest, errors, hash, limits, model, parseAnswer, recoveryLimits, repairProof, requestFor, reservationTokens, stages } from './policy.mjs'
import { assignment, studyMemory } from './study.mjs'

export const reason = e => errors.includes(e?.message) ? e.message : 'provider-unconfirmed'

// Pure Chat Completions boundary. No tools, streaming or pass-through prompts.
export function parseCompletion(stage, reply, recovery = false, expectedModel = model) {
  if (reply?.status === 429) throw Error('quota')
  if ([401, 403].includes(reply?.status)) throw Error('authentication')
  if (reply?.status === 404) throw Error('model-unavailable')
  if (reply?.status !== 200 || !reply.body || reply.body.error) throw Error('provider-unconfirmed')
  const { choices, id, model: received } = reply.body
  if (received !== expectedModel) throw Error('model-unavailable')
  if (typeof id !== 'string' || !id || id.length > 256 || !Array.isArray(choices) || choices.length !== 1 ||
      choices[0]?.finish_reason !== 'stop' || choices[0]?.index !== 0) throw Error('provider-unconfirmed')
  const message = choices[0].message
  if (message?.role !== 'assistant' || message.refusal || message.function_call || message.tool_calls ||
      typeof message.content !== 'string') throw Error('provider-unconfirmed')
  if (Buffer.byteLength(message.content) > limits.responseBytes) throw Error('size-limit')
  return { answer: parseAnswer(stage, message.content, recovery), response: hash(id) }
}

// A trusted transport can fix its own wire representation and token policy
// once per broker. Neither is selected by a packet or a model response.
export function broker(complete, record, observe, recovery = false, transport = null, pair = 0) {
  if (pair !== 0) {
    if (recovery || transport) throw Error('unexpected-request')
    studyMemory(pair)
  }
  const policy = recovery ? recoveryLimits : limits
  const reservation = transport?.reservation ?? (recovery ? recoveryLimits.totalTokens : reservationTokens)
  const estimate = transport?.estimate ?? budgetFor
  let closed = false
  let count = 0
  let reserved = 0
  let next = 'smoke/smoke'
  let context = {}
  const responses = new Set()
  // Only the stage and a proof of the preceding answer can cross this boundary.
  async function invoke(arm, message) {
    if (closed) throw Error('unexpected-request')
    closed = true
    const [side, stage] = next.split('/')
    const proof = stage === 'worker' ? (recovery ? repairProof(context.plan) : hash(context.plan))
      : stage === 'review' ? digest(context.edits) : null
    if (count >= policy.calls || arm !== side || message !== stage + (proof ? ' ' + proof : '')) {
      throw Error('unexpected-request')
    }
    let body
    try {
      const treated = pair !== 0 && stage === 'plan' && assignment(pair, arm) === 'on'
      body = requestFor(stage, context, recovery, treated)
      if (transport) body = transport.encode(body)
    } catch (error) {
      // Only a failure while constructing this request proves non-dispatch.
      // An oversized response from the transport may already have cost tokens.
      if (error.message === 'size-limit') {
        const claim = { index: ++count, arm, stage, startedAt: new Date().toISOString() }
        record(claim, 'claim')
        record({ ...claim, dispatch: 'pre-dispatch', outcome: 'size-limit',
          inputBytes: error.inputBytes, limitBytes: limits.inputBytes[stage] }, 'result')
      }
      throw error
    }
    const started = performance.now()
    const inputBytes = Buffer.byteLength(body.messages[0].content)
    const expectedModel = body.model
    const budgetTokens = estimate(stage, inputBytes)
    if (!Number.isSafeInteger(budgetTokens) || budgetTokens <= 0 || !Number.isSafeInteger(reservation)) {
      throw Error('token-limit')
    }
    reserved += budgetTokens
    if (reserved > reservation || reserved > limits.pairTokens) throw Error('token-limit')
    const row = { index: ++count, arm, stage, startedAt: new Date().toISOString(), request: digest(body),
      inputBytes, budgetTokens }
    record(row, 'claim')
    try {
      const reply = await complete(body, row)
      if (reply?.status === 200 && observe) observe(reply, stage, row)
      const result = parseCompletion(stage, reply, recovery, expectedModel)
      if (responses.has(result.response)) throw Error('provider-unconfirmed')
      responses.add(result.response)
      row.response = result.response
      if (stage === 'plan') context.plan = result.answer
      if (stage === 'worker') context.edits = result.answer
      next = stage === 'smoke' ? (recovery ? 'candidate/plan' : 'baseline/plan') :
        arm + '/' + (stages[stages.indexOf(stage) + 1] ?? 'done')
      row.outcome = 'ok'
      closed = false
      return { ...result, receipt: row }
    } catch (error) {
      row.outcome = reason(error)
      throw Error(row.outcome)
    } finally {
      row.elapsedMs = Math.round(performance.now() - started)
      try { record(row, 'result') } catch (error) {
        closed = true
        throw error
      }
    }
  }
  function finish(arm, phase) {
    if (closed || (next !== arm + '/done' && !(next === arm + '/review' && phase === 'check-exhausted'))) {
      closed = true
      throw Error('provider-unconfirmed')
    }
    context = {}
    if (arm === 'baseline') next = 'candidate/plan'
    else closed = true
  }
  return { invoke, finish }
}
