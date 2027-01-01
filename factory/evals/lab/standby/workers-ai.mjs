import { request } from 'node:https'

// This is a readiness probe. It never receives a project, Factory job, chat
// history or endpoint. A failed probe cannot start or switch an experiment.
export const models = Object.freeze(['@cf/openai/gpt-oss-120b', '@cf/google/gemma-4-26b-a4b-it'])
const repo = 'fyso-dev/crew-framework'
const smokeLimit = 128
const workflow = repo + '/.github/workflows/workers-ai.yml@refs/heads/main'
const day = date => date.toISOString().slice(0, 10)
const attestation = date => 'FREE_100_NEURONS_EXCLUSIVE_RECONCILED_' + day(date)
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const refuse = code => { throw Error(code) }

export function checkDispatch(env, date) {
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
      env.GITHUB_REPOSITORY !== repo || env.GITHUB_JOB !== 'provider' || env.LAB_DEFAULT !== 'main' ||
      env.GITHUB_REF !== 'refs/heads/main' || env.GITHUB_WORKFLOW_REF !== workflow ||
      !/^[0-9a-f]{40}$/.test(env.GITHUB_SHA) || env.GITHUB_SHA !== env.GITHUB_WORKFLOW_SHA ||
      env.GITHUB_SHA !== env.LAB_TRUSTED_SHA || env.GITHUB_RUN_ATTEMPT !== '1' ||
      !/^[1-9]\d{0,17}$/.test(env.GITHUB_RUN_ID) ||
      !['catalog', 'smoke'].includes(env.LAB_CHECK) ||
      env.LAB_QUOTA !== (env.LAB_CHECK === 'smoke' ? attestation(date) : '')) refuse('untrusted')
}

function client(account, token, send, maxBytes = 512 * 1024) {
  if (typeof account !== 'string' || !/^[a-f0-9]{32}$/.test(account) ||
      typeof token !== 'string' || !/^[A-Za-z0-9._-]{35,256}$/.test(token) ||
      /^[a-f0-9]{32,40}$/i.test(token)) refuse('credential-format')
  return async (entry, path, body) => {
    const signal = AbortSignal.timeout(15000)
    const data = body && JSON.stringify(body)
    if (data && (data.includes(account) || data.includes(token))) refuse('credential-format')
    const chunks = []
    let length = 0
    try {
      await new Promise((resolve, reject) => {
        const call = send({
          hostname: 'api.cloudflare.com', protocol: 'https:', port: 443, agent: false, signal,
          method: data ? 'POST' : 'GET', path: '/client/v4/accounts/' + account + '/ai/' + path,
          headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        }, res => {
          const status = res.statusCode
          if (Number.isInteger(status) && status >= 100 && status < 600) entry.http = status
          if (status !== 200) {
            res.destroy()
            return resolve()
          }
          res.on('aborted', reject)
          res.on('error', reject)
          res.on('data', chunk => {
            length += chunk.length
            if (length > maxBytes) {
              reject()
              res.destroy()
            } else chunks.push(chunk)
          })
          res.on('end', resolve)
        })
        call.on('error', reject)
        call.end(data)
      })
    } catch {
      refuse(signal.aborted ? 'timeout' : length > maxBytes ? 'size-limit' : 'transport')
    }
    if (signal.aborted) refuse('timeout')
    if (entry.http === 401 || entry.http === 403) refuse('access-denied')
    if (entry.http === 429) refuse('rate-limited')
    if (entry.http !== 200) refuse('http-error')
    let value
    try { value = JSON.parse(Buffer.concat(chunks)) } catch { refuse('invalid-response') }
    const parsed = JSON.stringify(value)
    if (!isObject(value) || parsed.includes(token) || parsed.includes(account) || value.error ||
        ('success' in value && value.success !== true) ||
        (value.errors && (!Array.isArray(value.errors) || value.errors.length))) refuse('invalid-response')
    if (data) return value
    if (value.success !== true) refuse('invalid-response')
    return value.result
  }
}

// Only the reviewed provider boundary supplies a transport. No configurable
// origin, path, query string, proxy, redirect, secondary key or SDK retry.
export function chatClient(account, token, send) {
  const ask = client(account, token, send, 65536)
  return (entry, body) => ask(entry, 'v1/chat/completions', body)
}

// Nested nullable response formats occur in the published Gemma schema.
// Inspect only typed alternatives to a fixed depth. Never resolve remote refs.
function accepts(schema, matches, depth = 0) {
  if (!isObject(schema) || depth > 3) return false
  const alternatives = schema.oneOf ?? schema.anyOf
  return Array.isArray(alternatives)
    ? alternatives.some(item => accepts(item, matches, depth + 1)) : matches(schema)
}

// Both options must declare a usable 128-token limit, even though the
// alternate is never invoked. Unknown constraints leave the cap unconfirmed.
function permitsLimit(field, depth = 0) {
  if (!isObject(field) || depth > 3) return false
  const { minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf } = field
  const bounds = [minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf]
  if (bounds.some(x => x !== undefined && !Number.isFinite(x)) ||
      minimum > smokeLimit || maximum < smokeLimit ||
      exclusiveMinimum >= smokeLimit || exclusiveMaximum <= smokeLimit ||
      (multipleOf !== undefined && (multipleOf <= 0 || smokeLimit % multipleOf !== 0)) ||
      (field.const !== undefined && field.const !== smokeLimit) ||
      (field.enum !== undefined && (!Array.isArray(field.enum) || !field.enum.includes(smokeLimit))) ||
      ['$ref', 'not', 'allOf', 'if', 'then', 'else'].some(k => k in field)) return false
  if (field.type !== undefined && field.type !== 'integer') return false
  const variants = field.anyOf ?? field.oneOf
  if (variants === undefined) return field.type === 'integer'
  if (!Array.isArray(variants) || ('anyOf' in field && 'oneOf' in field)) return false
  const count = variants.filter(x => permitsLimit(x, depth + 1)).length
  return 'oneOf' in field ? count === 1 : count > 0
}

// Check the declared interface on a single messages variant. A schema cannot
// prove the account has inference access or that generated JSON is valid.
function contract(schema, model) {
  if (!isObject(schema?.input) || !isObject(schema.output)) return false
  return accepts(schema.input, option => {
    const p = option?.properties
    if (p?.messages?.type !== 'array') return false
    // The probe only sends max_tokens. A declaration for an alternative
    // field cannot bound this particular request.
    const cap = permitsLimit(p.max_tokens) || (model !== models[0] && permitsLimit(p.max_completion_tokens))
    if (!cap) return false
    return accepts(p.response_format, form => {
      const type = form?.properties?.type
      return type?.const === 'json_object' || (Array.isArray(type?.enum) && type.enum.includes('json_object'))
    })
  })
}

const counter = n => Number.isSafeInteger(n) && n > 0
function checkReply(row, reply) {
  const { prompt_tokens: input, completion_tokens: output, total_tokens: total } = reply.usage ?? {}
  if (![input, output, total].every(counter) || total !== input + output || input > 1024 || output > smokeLimit) {
    refuse('usage-unconfirmed')
  }
  row.usage = { input, output, total }
  const choice = reply.choices?.[0]
  const message = choice?.message
  if (reply.model !== models[0] || !Array.isArray(reply.choices) || reply.choices.length !== 1 ||
      choice?.finish_reason !== 'stop' || message?.role !== 'assistant' || message.tool_calls ||
      message.function_call || message.refusal || typeof message.content !== 'string' ||
      message.content.trim() !== 'OK') refuse('reply-unconfirmed')
}

const failures = new Set(['access-denied', 'credential-format', 'http-error', 'invalid-response',
  'rate-limited', 'reply-unconfirmed', 'size-limit', 'timeout', 'transport', 'usage-unconfirmed'])

export async function inspectStandby(env, reserve, { send = request, clock = () => new Date() } = {}) {
  const start = clock()
  checkDispatch(env, start)
  const token = env.CLOUDFLARE_API_TOKEN
  const account = env.CLOUDFLARE_ACCOUNT_ID
  delete env.CLOUDFLARE_API_TOKEN
  delete env.CLOUDFLARE_ACCOUNT_ID
  const smoke = env.LAB_CHECK === 'smoke'
  const row = {
    schema: 'crew-workers-ai-v1', commit: env.GITHUB_SHA, run: env.GITHUB_RUN_ID, attempt: 1,
    startedAt: start.toISOString(), mode: env.LAB_CHECK, outcome: 'unconfirmed', authenticated: null,
    plan: smoke ? 'free-attested' : null, accountQuota: null, neurons: null, costUsd: null, actionsCostUsd: null,
    models: models.map(model => ({ model, listed: null, contract: null })), requests: [],
    inference: smoke ? 'not-sent' : 'not-requested', usage: null,
  }
  try {
    const ask = client(account, token, send)
    const step = (operation, model) => {
      const entry = { operation, model, http: null }
      row.requests.push(entry)
      return entry
    }
    for (const item of row.models) {
      const { model } = item
      const filter = new URLSearchParams({ search: model.split('/').at(-1), task: 'Text Generation',
        per_page: '20', include_deprecated: 'false' })
      const catalog = await ask(step('catalog', model), 'models/search?' + filter)
      if (!Array.isArray(catalog)) refuse('invalid-response')
      row.authenticated = true
      item.listed = catalog.some(x => x?.name === model && !x.deprecated &&
        (!x.task || (x.task.name ?? x.task) === 'Text Generation'))
      if (!item.listed) continue
      const schema = await ask(step('schema', model), 'models/schema?model=' + encodeURIComponent(model))
      item.contract = contract(schema, model) ? 'declared' : 'unconfirmed'
    }
    row.outcome = row.models.every(item => item.contract === 'declared') ? 'catalog-verified' : 'catalog-partial'
    if (smoke && row.models[0].contract === 'declared') {
      const date = clock()
      if (day(date) !== day(start) || date.toISOString().slice(11, 16) >= '23:59') {
        row.outcome = 'quota-expired'
      } else {
        // One immutable reservation before the only possible inference. No
        // retries, tools, AI Gateway, paid credits, alternate keys or fallback.
        reserve({ run: row.run, attempt: row.attempt, commit: row.commit, model: models[0],
          at: date.toISOString(), inference: 'reserved' })
        row.inference = 'unconfirmed'
        const reply = await ask(step('smoke', models[0]), 'v1/chat/completions', {
          model: models[0], messages: [{ role: 'user', content: 'Reply with only OK.' }],
          stream: false, temperature: 0, max_tokens: smokeLimit,
        })
        checkReply(row, reply)
        row.inference = 'verified'
        row.outcome = 'smoke-verified'
      }
    }
  } catch (err) {
    row.outcome = failures.has(err?.message) ? err.message : 'unconfirmed'
  }
  return { ...row, finishedAt: clock().toISOString() }
}
