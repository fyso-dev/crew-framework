import { request } from 'node:https'
import { digest, limits, repo, stages } from '../chat/policy.mjs'
import { broker } from '../chat/protocol.mjs'
import { chatClient, models } from './workers-ai.mjs'

// Provider library only. No CLI, workflow, automatic retry or failover imports
// this module. In particular, the existing catalog and Groq jobs cannot use it.
const model = models[0]
const provider = 'workers-ai'
const path = repo + '/.github/workflows/workers-ai-lab.yml@refs/heads/main'
const day = now => now.toISOString().slice(0, 10)
const count = value => Number.isSafeInteger(value) && value > 0
const estimate = (stage, bytes) => bytes + 1024 + limits.output[stage]
const neurons = (input, output) => Math.ceil((31818 * input + 68182 * output) / 1000000)

export function workersBudget(exercise) {
  if (!['pair', 'recovery'].includes(exercise)) throw Error('unexpected-request')
  const costs = Object.fromEntries(['smoke', ...stages].map(stage => {
    // Do not borrow Groq's constant-prefix discount or its rate limit headers.
    const input = limits.inputBytes[stage] + 1024
    const output = limits.output[stage]
    return [stage, { input, output, neurons: neurons(input, output) }]
  }))
  const slots = ['smoke', ...stages, ...(exercise === 'pair' ? stages : [])]
  const tokens = slots.reduce((sum, s) => sum + costs[s].input + costs[s].output, 0)
  const estimated = slots.reduce((sum, s) => sum + costs[s].neurons, 0)
  return { provider, model, exercise, costs, calls: slots.length, tokens,
    estimated, reserve: Math.ceil(estimated * 1.25) }
}

function encode(body) {
  const { messages, temperature, seed, max_completion_tokens, response_format } = body
  return { model, messages, stream: false, temperature, seed, max_tokens: max_completion_tokens,
    ...(response_format ? { response_format } : {}) }
}

function usage(reply, stage, row) {
  const { prompt_tokens: input, completion_tokens: output, total_tokens: total } = reply.body?.usage ?? {}
  if (![input, output, total].every(count) || total !== input + output) throw Error('usage-unconfirmed')
  Object.assign(row, { input, output, total, estimatedNeurons: neurons(input, output) })
  if (input > row.inputBytes + 1024 || output > limits.output[stage] ||
      total > row.budgetTokens) throw Error('token-limit')
}

// A future dedicated runner must supply the approved, reconciled allocation
// for *this* account and exercise. No use of the catalog's smoke attestation.
function authorize(env, allocation, budget, now) {
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_REPOSITORY !== repo || env.GITHUB_JOB !== 'provider' ||
      env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.GITHUB_WORKFLOW_REF !== path ||
      env.GITHUB_REF !== 'refs/heads/main' || env.LAB_DEFAULT !== 'main' ||
      !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA) || env.GITHUB_SHA !== env.LAB_TRUSTED_SHA ||
      env.GITHUB_SHA !== env.GITHUB_WORKFLOW_SHA || !/^[1-9]\d{0,17}$/.test(env.GITHUB_RUN_ID) ||
      env.GITHUB_RUN_ATTEMPT !== '1' || env.LAB_MODE !== provider || 'GROQ_API_KEY' in env) {
    throw Error('untrusted-dispatch')
  }
  if (allocation?.plan !== 'Workers Free' || allocation?.model !== model ||
      allocation.run !== env.GITHUB_RUN_ID || allocation.commit !== env.GITHUB_SHA ||
      allocation?.canInfer !== true || allocation?.exclusive !== true || allocation?.reconciled !== true ||
      now.toISOString().slice(11, 16) >= '23:59' || allocation?.day !== day(now) || allocation?.exercise !== budget.exercise ||
      !count(allocation?.remaining) || allocation.remaining > 10000 || allocation.remaining < budget.reserve) {
    throw Error('quota-unconfirmed')
  }
}

const failures = { 'access-denied': 'authentication', 'rate-limited': 'quota',
  timeout: 'timeout', 'size-limit': 'size-limit', transport: 'transport' }

export function workersBroker(env, allocation, reserve, record, { send = request, clock = () => new Date() } = {}) {
  const budget = workersBudget(env.LAB_EXERCISE)
  const start = clock()
  authorize(env, allocation, budget, start)
  const run = env.GITHUB_RUN_ID
  const commit = env.GITHUB_SHA
  const account = env.CLOUDFLARE_ACCOUNT_ID
  const token = env.CLOUDFLARE_API_TOKEN
  delete env.CLOUDFLARE_ACCOUNT_ID
  delete env.CLOUDFLARE_API_TOKEN
  let ask
  try { ask = chatClient(account, token, send) } catch { throw Error('authentication') }
  const identity = { provider, model, run, attempt: 1, commit, exercise: budget.exercise, day: day(start),
    budget: digest(budget), reservedNeurons: budget.reserve, neurons: null, costUsd: null, actionsCostUsd: null }
  // The runner must synchronously and durably create this unique reservation
  // before exposing the broker. Any failure is terminal, including a duplicate.
  try {
    if (reserve({ ...identity }) !== true) throw Error()
  } catch { throw Error('quota-unconfirmed') }
  function persist(row, event) {
    try {
      if (record({ ...identity, ...row }, event) !== true) throw Error()
    } catch { throw Error('channel-unconfirmed') }
  }
  async function exchange(body, row) {
    const now = clock()
    if (day(now) !== identity.day || now < start || now.toISOString().slice(11, 16) >= '23:59') {
      row.dispatch = 'pre-dispatch'
      throw Error('quota-unconfirmed')
    }
    const entry = {}
    row.sentAt = now.toISOString()
    const began = performance.now()
    try {
      const answer = await ask(entry, body)
      return { status: entry.http, body: answer }
    } catch (error) {
      throw Error(failures[error.message] ?? 'provider-unconfirmed')
    } finally {
      row.httpStatus = entry.http ?? null
      row.networkMs = Math.round(performance.now() - began)
    }
  }
  return broker(exchange, persist, usage, budget.exercise === 'recovery', {
    estimate, encode, reservation: budget.tokens,
  })
}
