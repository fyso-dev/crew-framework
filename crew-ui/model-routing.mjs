// Which provider, model and effort a flow stage runs with. Resolving is separate from launching: flows.mjs
// pins the result with the run, and every later attempt uses the pinned one.
import { readFile } from 'node:fs/promises'
import { identityPattern, modelPattern, rolePath } from './operator.mjs'

export const efforts = Object.freeze(['low','medium','high','xhigh'])
export const providers = Object.freeze(['claude'])
export const builtin = Object.freeze({provider:'claude', model:'sonnet'})

const record = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const checks = {
  provider:[value => providers.includes(value), 'supported providers: ' + providers.join(', '),
    'proveedores admitidos: ' + providers.join(', ')],
  model:[value => typeof value === 'string' && modelPattern.test(value), 'expected opus, sonnet, haiku, fable or a claude-* id',
    'se espera opus, sonnet, haiku, fable o un id claude-*'],
  effort:[value => efforts.includes(value), 'supported efforts: ' + efforts.join(', '),
    'esfuerzos admitidos: ' + efforts.join(', ')],
}

// `detail` is the same reason for the page, which words workflow errors in Spanish.
const refuse = (message, detail) => { throw Object.assign(Error('Invalid workflow ' + message), {detail}) }

function checkRoute(value, field, extra = []) {
  if (!record(value)) refuse(field + ': expected an object', field + ' debe ser un objeto.')
  for (const [key, item] of Object.entries(value)) {
    if (extra.includes(key)) continue
    if (!Object.hasOwn(checks, key)) refuse(field + ': unknown option ' + key, field + ' no admite ' + key + '.')
    const [valid, english, spanish] = checks[key]
    if (!valid(item)) refuse(field + '.' + key + ' ' + JSON.stringify(item) + ': ' + english,
      field + '.' + key + ' no admite ' + JSON.stringify(item) + ': ' + spanish + '.')
  }
  return value
}

/** `roles` and `routing` of workflow.json. A role is its name, or an object that also routes its stage. */
export function parseRouting(roles, routing) {
  if (!record(roles)) refuse('roles', 'roles debe ser un objeto.')
  const names = {}, routes = {}
  for (const [status, value] of Object.entries(roles)) {
    const field = 'roles.' + status
    const entry = record(value) ? checkRoute(value, field, ['agent']) : {agent:value}
    const {agent, ...route} = entry
    if (typeof agent !== 'string' || !identityPattern.test(agent)) refuse('roles', field + ' necesita un agente.')
    names[status] = agent
    if (Object.keys(route).length) routes[status] = route
  }
  return {roles:names, routes, routing:routing === undefined ? undefined : checkRoute(routing, 'routing')}
}

// Other tools read these files too, so a value Crew does not support is skipped instead of refused.
export function frontmatterRoute(text) {
  const block = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1]
  const route = {}
  for (const line of block?.split(/\r?\n/) ?? []) {
    const [, key, raw] = /^(model|effort):[ \t]*(.*)$/.exec(line) ?? []
    if (!key) continue
    const value = raw.replace(/\s+#.*$/, '').trim().replace(/^(["'])(.*)\1$/, '$2')
    if (checks[key][0](value)) route[key] = value
  }
  return route
}

export async function agentRoute(workspace, agent) {
  const text = await readFile(rolePath(workspace, agent), 'utf8').catch(() => '')
  return frontmatterRoute(text)
}

/** Model and effort are resolved separately, the most specific choice first. No effort means no flag. */
export function resolveRoute({step = {}, role = {}, launchModel, frontmatter = {}, routing = {}}) {
  const model = step.model ?? role.model ?? launchModel ?? frontmatter.model ?? routing.model ?? builtin.model
  const effort = step.effort ?? role.effort ?? frontmatter.effort ?? routing.effort
  return {provider:role.provider ?? routing.provider ?? builtin.provider, model, ...(effort ? {effort} : {})}
}

export const effortArgs = effort => effort === undefined ? [] : ['--effort', effort]
