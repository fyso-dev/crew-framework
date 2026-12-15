// Token accounting. `null` always means "unknown", never zero.
const count = value => Number.isFinite(value) && value >= 0 ? value : null
const fields = ['input', 'cacheRead', 'cacheWrite', 'output']
const add = (a, b) => a === null || b === null ? null : a + b

/**
 * Claude repeats one API response's usage on every content-block row, so keep
 * one entry per message id (the largest value seen for each field).
 * Thinking tokens are already part of output_tokens.
 */
export function recordClaude(messages, message) {
  if (!message?.id || !message.usage || message.model === '<synthetic>') return
  const usage = message.usage
  const next = {
    input: count(usage.input_tokens),
    cacheRead: count(usage.cache_read_input_tokens),
    cacheWrite: count(usage.cache_creation_input_tokens),
    output: count(usage.output_tokens),
    thinking: count(usage.output_tokens_details?.thinking_tokens),
  }
  const prior = messages.get(message.id)
  if (prior) {
    for (const key of Object.keys(next)) {
      if (prior[key] !== null) next[key] = next[key] === null ? prior[key] : Math.max(prior[key], next[key])
    }
  }
  messages.set(message.id, next)
}

/** Sums one file's messages; ids already in `seen` were counted elsewhere. */
export function sumClaude(messages, seen = new Set()) {
  const sum = {input:0, cacheRead:0, cacheWrite:0, output:0, thinking:0}
  let counted = 0, inherited = 0
  for (const [id, usage] of messages) {
    if (seen.has(id)) { inherited++; continue }
    seen.add(id)
    counted++
    for (const key of Object.keys(sum)) sum[key] = add(sum[key], usage[key])
  }
  return {...sum, counted, inherited}
}

export function claudeUsage(own, subagents, {partial = false} = {}) {
  const parts = subagents.counted ? [own, subagents] : [own]
  const known = own.counted + subagents.counted > 0
  const result = {provider:'Claude', known, partial, inherited: own.inherited + subagents.inherited}
  for (const key of [...fields, 'thinking']) {
    result[key] = known ? parts.reduce((total, part) => add(total, part[key]), 0) : null
  }
  result.total = fields.reduce((total, key) => add(total, result[key]), 0)
  result.subagents = subagents.counted ? fields.reduce((total, key) => add(total, subagents[key]), 0) : null
  return result
}

/**
 * Codex token_count events carry a cumulative snapshot: the latest one is the
 * total, so snapshots are never added together. Its input already includes the
 * cached tokens and its output already includes reasoning.
 */
export function codexUsage(snapshot, {partial = false} = {}) {
  const input = count(snapshot?.input_tokens)
  const output = count(snapshot?.output_tokens)
  return {
    provider:'Codex', known: input !== null || output !== null, partial,
    input,
    cacheRead: count(snapshot?.cached_input_tokens),
    cacheWrite: count(snapshot?.cache_write_input_tokens),
    output,
    thinking: count(snapshot?.reasoning_output_tokens),
    total: count(snapshot?.total_tokens) ?? add(input, output),
    subagents: null, inherited: 0,
  }
}
