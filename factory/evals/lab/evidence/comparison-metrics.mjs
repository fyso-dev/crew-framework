// Summarize only typed metrics from the exact archived operator and Factory run.
import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { sha } from '../isolation.mjs'
import { privateDirectory, readPrivateJson } from './operator-record.mjs'

export const comparisonRoles = Object.freeze(['operator', 'scope', 'plan', 'worker', 'review'])
const usageFields = ['input', 'cached', 'output']
const modelName = value => typeof value === 'string' && /^claude-(?:opus|sonnet|haiku|fable)(?:-[a-z0-9]+){1,6}$/i.test(value) ? value : null
const bounded = value => Number.isSafeInteger(value) && value >= 0 ? value : null
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)
const requestPattern = /^flow-[a-f0-9]{8}-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

export function coveredSum(values) {
  return values.length && values.every(value => bounded(value) !== null)
    ? bounded(values.reduce((total, value) => total + value, 0)) : null
}

function usage(record) {
  return Object.fromEntries(usageFields.map(key => [key, bounded(record?.[key])]))
}

export function readMetricsText(path, limit) {
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || info.mode & 0o077 || info.size > limit) return null
    const bytes = readFileSync(fd)
    if (bytes.length > limit) return null
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch { return null }
  finally { if (fd !== undefined) closeSync(fd) }
}

function journal(path, maxBytes) {
  try {
    const content = readMetricsText(path, maxBytes)
    if (!content?.trim()) return null
    const lines = content.trimEnd().split('\n')
    if (lines.length > 10000 || lines.some(line => line.length > 256 * 1024)) return null
    return lines.map(line => JSON.parse(line))
  } catch { return null }
}

function operatorModels(project, sessionId) {
  if (!uuid(sessionId)) return null
  const base = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  const projects = join(base, 'projects')
  const root = join(projects, project.replace(/[^a-zA-Z0-9]/g, '-'))
  if (![base, projects, root].every(privateDirectory)) return null
  const events = journal(join(root, sessionId + '.jsonl'), 8 * 1024 * 1024)
  if (!events?.length || events.some(event => event?.sessionId !== undefined && event.sessionId !== sessionId ||
      event?.cwd !== undefined && event.cwd !== project)) return null
  const models = events.filter(event => event?.type === 'assistant' && !event.isSidechain && !event.isMeta &&
    event.cwd === project && event.sessionId === sessionId).map(event => modelName(event.message?.model)).filter(Boolean)
  return models.length ? [...new Set(models)].sort() : null
}

function duration(start, end) {
  const from = Date.parse(start)
  const to = Date.parse(end)
  return bounded(to - from)
}

function attemptUsage(attempts) {
  if (!attempts?.length) return { models: null, attempts: null, elapsedMs: null, tokens: usage() }
  const tokens = Object.fromEntries(usageFields.map(key => [key, coveredSum(attempts.map(attempt =>
    coveredSum(attempt.usage.map(record => record[key]))))]))
  const models = attempts.flatMap(attempt => attempt.models)
  return { models: attempts.every(attempt => attempt.models.length) ? [...new Set(models)].sort() : null,
    attempts: attempts.length, elapsedMs: coveredSum(attempts.map(attempt => duration(attempt.start, attempt.end))), tokens }
}

function factoryCoverage(project, links) {
  if (!Array.isArray(links) || !links.length) return 'unavailable'
  if (new Set(links.map(link => link.requestId)).size > 1) return 'partial'
  const git = join(project, '.git')
  const requests = join(git, 'crew-requests')
  if (![git, requests].every(privateDirectory)) return 'unavailable'
  try {
    const names = readdirSync(requests, { withFileTypes: true })
    const linked = names.filter(entry => entry.isDirectory() && requestPattern.test(entry.name))
    return linked.length === 1 ? 'single' : linked.length > 1 ? 'partial' : 'unavailable'
  } catch { return 'unavailable' }
}

function factoryUsage(project, links, evidence) {
  if (!Array.isArray(links)) return {}
  const selected = evidence?.proof?.attemptDigest
    ? links.filter(link => sha(JSON.stringify([link?.attemptId, link?.requestId])) === evidence.proof.attemptDigest) : links
  if (selected.length !== 1) return {}
  const { requestId } = selected[0]
  if (typeof requestId !== 'string' || !requestPattern.test(requestId)) return {}
  const git = join(project, '.git')
  const requests = join(git, 'crew-requests')
  const requestDir = join(requests, requestId)
  const runs = join(git, 'crew-runs')
  const runDir = join(runs, requestId)
  if (![git, requests, requestDir, runs, runDir].every(privateDirectory)) return {}
  let request, run
  try {
    request = readPrivateJson(join(requestDir, 'state.json'), 2 * 1024 * 1024)
    run = readPrivateJson(join(runDir, 'state.json'), 2 * 1024 * 1024)
  } catch { return {} }
  if (request?.id !== requestId || run?.task?.id !== requestId || run.workspace?.base !== request.base) return {}
  const events = journal(join(runs, requestId + '.jsonl'), 8 * 1024 * 1024)
  if (!events?.length || events.some(event => event?.id !== requestId)) return {}

  const stages = { planning: 'plan', attempt: 'worker', reviewing: 'review' }
  const endings = { plan: 'workflow-plan', worker: 'check', review: 'review-verdict' }
  const attempts = { plan: [], worker: [], review: [] }
  let active
  for (const event of events) {
    if (Object.hasOwn(stages, event.type)) {
      active = { role: stages[event.type], start: event.time, models: [], usage: [] }
      attempts[active.role].push(active)
    } else if (active && !active.end) {
      if (event.type === endings[active.role]) active.end = event.time
      else if (event.type === 'usage') active.usage.push(usage(event))
      else if (event.type === 'activity' && modelName(event.reportedModel) &&
          (event.role === active.role || (active.role === 'worker' && event.role === undefined))) {
        active.models.push(event.reportedModel)
      }
    }
  }
  const scopeModel = request.scopeAgent?.provider === 'claude' && modelName(request.scopeAgent.model)
  return { scope: { models: scopeModel ? [scopeModel] : null, attempts: request.scopeAgent ? 1 : null,
    elapsedMs: duration(request.time, events.find(event => event.type === 'planning')?.time),
    tokens: usage(request.usage) },
    ...Object.fromEntries(Object.entries(attempts).map(([role, current]) => [role, attemptUsage(current)])) }
}

export function readComparisonMetrics({ project, job, activity }, evidence) {
  const coverage = factoryCoverage(project, activity.factoryLinks)
  const factory = factoryUsage(project, activity.factoryLinks, evidence.factory)
  const operator = { models: operatorModels(project, job.sessionId), attempts: 1, elapsedMs: bounded(job.ms),
    tokens: { input: coveredSum([job.usage?.input, job.usage?.cacheCreation, job.usage?.cacheRead]),
      cached: bounded(job.usage?.cacheRead), output: bounded(job.usage?.output) } }
  const roles = Object.fromEntries(comparisonRoles.map(role => {
    const metrics = role === 'operator' ? operator : factory[role] ?? attemptUsage()
    // Tool evidence spans every linked request, while stage metrics describe only the delivered one.
    if (role !== 'operator' && coverage !== 'single') return [role, { ...metrics, tools: null }]
    const tools = (evidence.agentTools ?? []).filter(tool => tool.role === role).map(({ name, calls, errors }) =>
      ({ name, calls, errors }))
    return [role, { ...metrics, tools: tools.length ? tools : null }]
  }))
  return { roles, factoryCoverage: coverage, total: Object.fromEntries(usageFields.map(key =>
    [key, coverage === 'single' ? coveredSum(Object.values(roles).map(role => role.tokens[key])) : null])) }
}
