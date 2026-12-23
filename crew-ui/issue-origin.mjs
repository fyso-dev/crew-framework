// Where a task's issue lives. Crew calls the tracker itself, never an agent, so no worker needs write access to Jira or
// GitHub. Whatever a tracker returns is untrusted data: it is handed back as values and never reaches a command line.
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { githubProvider } from './issue-github.mjs'
import { jiraProvider } from './issue-jira.mjs'

// The provider modules import the two helpers below back from here. That cycle is safe because they are function
// declarations, used only at call time.

/** Every tracker error carries a code. Messages are written here: never pass on a response, a command or a cause. */
export function issueError(code, message, details) {
  return Object.assign(Error(message), {code, ...details})
}

const lines = text => String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
const escaped = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// A marker counts only on a line of its own, so an issue may mention one in a sentence.
function sectionOf(body, [start, end]) {
  const find = marker => [...body.matchAll(new RegExp(`^${escaped(marker)}[ \\t]*(?=\\r?$)`, 'gm'))]
  const starts = find(start)
  const ends = find(end)
  if (!starts.length && !ends.length) return null
  // Guessing where a half-deleted or repeated section ends could erase text a person wrote.
  if (starts.length !== 1 || ends.length !== 1 || ends[0].index < starts[0].index) {
    throw issueError('changed', 'The marked plan section of the issue is damaged')
  }
  return {from:starts[0].index, to:ends[0].index + ends[0][0].length}
}

/** A marker inside published text would cut the section short on the next publication. */
function neutralize(text, markers) {
  return lines(text).map(line => markers.includes(line.trimEnd()) ? line.replace(':', ': ') : line).join('\n')
}

/** Replaces the marked section of an issue body, or appends it, leaving the rest as it was. */
export function replaceSection(body, text, markers) {
  const current = String(body ?? '')
  const section = sectionOf(current, markers)
  // Keep the line ending the body already uses.
  const eol = current.includes('\r\n') ? '\r\n' : '\n'
  const block = [markers[0], ...lines(neutralize(text, markers).trim()), markers[1]].join(eol)
  if (section) return current.slice(0, section.from) + block + current.slice(section.to)
  return current.trim() ? current.trimEnd() + eol + eol + block : block
}

const providers = {
  jira:{create:jiraProvider, own:'project', pattern:/^[A-Z][A-Z0-9_]{0,19}$/},
  github:{create:githubProvider, own:'repo', pattern:/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i},
}
const headings = {es:'Requerimiento original', en:'Original requirement'}
const requiredField = /^(?:title|type|parent|labels(?::.+)?)$/
const invalid = reason => Error('Invalid issues config: ' + reason)
const plain = value => !!value && typeof value === 'object' && !Array.isArray(value)
const word = value => typeof value === 'string' && value.trim() !== ''
const words = value => Array.isArray(value) && value.every(word)

function validConfig(issues) {
  if (!plain(issues)) throw invalid('"issues" must be an object')
  if (!Object.hasOwn(providers, issues.provider)) throw invalid('provider must be "jira" or "github"')
  const {own, pattern} = providers[issues.provider]
  // Only Jira has a token to keep.
  const allowed = ['provider', own, 'defaults', 'required', 'language', ...(issues.provider === 'jira' ? ['tokenRoles'] : [])]
  const unknown = Object.keys(issues).find(key => !allowed.includes(key))
  if (unknown) throw invalid('unknown key ' + unknown)
  const {provider, defaults = {}, required = [], language = 'es', tokenRoles} = issues
  if (tokenRoles !== undefined && !words(tokenRoles)) throw invalid('tokenRoles must be a list of role names')
  if (typeof issues[own] !== 'string' || !pattern.test(issues[own])) throw invalid(own + ' is missing or malformed')
  if (!plain(defaults) || Object.entries(defaults).some(([key, value]) =>
    key === 'labels' ? !words(value) : !['type', 'parent'].includes(key) || !word(value))) {
    throw invalid('defaults accepts type, parent and a list of labels')
  }
  if (!words(required) || !required.every(field => requiredField.test(field))) throw invalid('unknown required field')
  if (!word(language)) throw invalid('language must be a text')
  return {provider, [own]:issues[own], defaults, required, language, ...(tokenRoles ? {tokenRoles} : {})}
}

// The "issues" value of the project configuration, as written.
async function issuesBlock(state) {
  let text
  try { text = await readFile(join(state, 'config.json'), 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
  try { return JSON.parse(text)?.issues } catch { throw invalid('config.json is not valid JSON') }
}

/** The project's issue origin, or null when the project declares none. */
export async function issueConfig(state) {
  const issues = await issuesBlock(state)
  if (issues === undefined) return null
  const config = validConfig(issues)
  if (config.tokenRoles?.length) {
    const {developmentRoles} = await import('./operator.mjs')
    const roles = await developmentRoles(dirname(state))
    const unknown = config.tokenRoles.find(role => !roles.includes(role))
    if (unknown !== undefined) throw invalid('tokenRoles names an unknown role: ' + unknown)
  }
  return config
}

/** The environment for a process that reads issue text or runs project commands. Crew writes the issues itself, so the
 *  token stays only in a project with no "issues" block or with GitHub as its provider; anything else counts as Jira,
 *  so that a typing mistake or a configuration that cannot be read does not hand it out. `role` is given for a flow
 *  stage only: one listed in "tokenRoles" keeps it. */
export async function withoutIssueToken(state, env, role) {
  let issues
  try { issues = await issuesBlock(state) } catch { issues = null }
  if (issues === undefined || issues?.provider === 'github') return env
  if (role !== undefined && Array.isArray(issues?.tokenRoles) && issues.tokenRoles.includes(role)) return env
  const {JIRA_API_TOKEN, ...rest} = env
  return rest
}

// Trackers choose their own line endings and spacing; only the lines with content are compared.
const content = text => lines(text).map(line => line.trimEnd()).filter(Boolean).join('\n')
const comparable = {
  title:value => String(value ?? '').trim(),
  type:value => String(value ?? '').toLowerCase(),
  parent:value => String(value ?? '').toUpperCase(),
  body:content,
}

// Words only: a tracker that drops the markers may also rewrap lines or glue a marker to its neighbour.
function flat(text, markers) {
  const words = markers.reduce((value, marker) => value.split(marker).join(' '), String(text ?? '')).split(/\s+/).filter(Boolean)
  return words.length ? ` ${words.join(' ')} ` : ''
}

export function issueOrigin(config, {run, fetch = globalThis.fetch, env = process.env} = {}) {
  if (!Object.hasOwn(providers, config?.provider)) throw invalid('provider must be "jira" or "github"')
  const provider = providers[config.provider].create(config, {run, fetch, env})
  const heading = headings[config.language] ?? headings.en
  const {markers, fields, foldLabel} = provider
  const distinct = labels => (labels ?? []).filter((label, index, all) => all.findIndex(other => foldLabel(other) === foldLabel(label)) === index)
  const labelSet = labels => JSON.stringify(distinct(labels).map(foldLabel).sort())
  const same = (field, a, b) => field === 'labels' ? labelSet(a) === labelSet(b) : comparable[field](a) === comparable[field](b)
  // Every refusal over an unmarked description ends the same way: the person marks where the plan goes.
  const unmarked = reason => issueError('changed',
    `${reason}. Put ${markers[0]} and ${markers[1]} on their own lines in the description, around any earlier copy of the plan, then retry`)
  const lostMarkers = () => unmarked('The plan section markers were lost from the issue, so publishing again could copy the plan twice')
  // The body of a new issue as this tracker is sent it.
  const sent = body => neutralize(provider.format(body), markers)

  // `attempted` says an earlier publication of this run may have reached the tracker, and `before` is the body as
  // it was before the run first wrote to it. `expected` is what was shown to whoever approved.
  async function send(key, {issue = {}, body, created = false, expected, before, attempted = false} = {}, writing) {
    const current = await provider.read(key)
    // An empty header field means "not decided", never "erase it".
    const target = Object.fromEntries(fields.filter(field => issue[field]?.length).map(field => [field, issue[field]]))
    if (target.labels) target.labels = distinct(target.labels)
    const text = provider.format(body)
    const section = sectionOf(current.body, markers)
    // Without its markers an earlier publication cannot be replaced, only copied below itself.
    if (!section) {
      const plan = flat(neutralize(text, markers), markers)
      if (plan && flat(current.body, markers).includes(plan)) {
        throw attempted ? lostMarkers() : unmarked('The description already contains the plan without its section markers, so publishing would copy it twice')
      }
      // A tracker may rewrite the text too, so after an attempt only the body from before the first write proves
      // that nothing landed. What was shown cannot: a later approval may be showing the earlier plan.
      const recorded = typeof before === 'string'
      if (attempted && !(recorded && same('body', current.body, before))) {
        if (expected?.body !== undefined && !same('body', current.body, expected.body)) {
          throw unmarked('The description of the issue changed since it was read and has no plan section, so nothing was written')
        }
        if (!recorded) throw unmarked('Crew has no record of the description before its first write, so it cannot tell whether an earlier publication reached the issue')
        throw lostMarkers()
      }
    }
    // The first publication of an issue Crew created moves its body, the requirement, below the plan. From then on
    // it is an ordinary marked section, so publishing again never stacks a second copy.
    if (created && !section) {
      const original = current.body.trim()
      target.body = replaceSection('', text, markers) + (original ? `\n\n${provider.heading(heading)}\n\n${original}` : '')
    } else target.body = replaceSection(current.body, text, markers)
    // A value that already equals what would be written is not a conflict: that is how a retry finds its own write.
    for (const field of [...fields, 'body']) {
      if (expected?.[field] !== undefined && !same(field, current[field], expected[field]) &&
          !(Object.hasOwn(target, field) && same(field, current[field], target[field]))) {
        throw issueError('changed', `The ${field} of the issue changed after it was shown`)
      }
    }
    const changes = Object.fromEntries(Object.entries(target).filter(([field, value]) => !same(field, current[field], value)))
    if (!Object.keys(changes).length) return current
    writing()
    await provider.write(current.key, changes)
    const published = await provider.read(current.key)
    const lost = Object.keys(changes).find(field => !same(field, published[field], changes[field]))
    if (lost === 'body' && !sectionOf(published.body, markers)) throw lostMarkers()
    if (lost) throw issueError('changed', `The tracker did not keep the published ${lost}`)
    return published
  }

  // An error marked `unwritten` was raised before anything was sent to the tracker.
  async function publish(key, request) {
    let sent = false
    try { return await send(key,request,() => { sent = true }) }
    catch (error) {
      if (!sent) error.unwritten = true
      throw error
    }
  }

  return {
    fields,   // the header fields this tracker can change
    check:() => provider.check(),
    read:key => provider.read(key),
    create:({title, body}) => provider.create({title, body:sent(body)}),
    // Whether an issue still has the body it was created with from this text.
    isAsCreated:(current, body) => same('body', current, sent(body)),
    publish,
    taskKey:key => provider.taskKey(key),
    parse:input => provider.parse(input),
  }
}
