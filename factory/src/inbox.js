import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { controlCommands, resolveTask } from './engine.js'
import { validateDelivery } from './delivery.js'
import { readGitHubProject, validateGitHubProject } from './github-project.js'
import { IssueScopeError, resolveIssueFiles, validateScope } from './issue-scope.js'
import { validatePullRequestPolicy } from './pull-request.js'
import { resolveWorkflow } from './workflow.js'
import { sectionBullets } from './issue-sections.js'

const repositoryPattern = /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/
const projectPattern = /^[A-Z][A-Z0-9_]*$/

function requireData(condition, message) {
  if (!condition) throw new Error('Inbox: ' + message)
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sanitize(value) {
  return value.replace(/\r\n?/g, '\n')
    .replace(/[\p{Cc}\p{Cf}]/gu, character => /[\n\t]/.test(character) ? character : '')
}

function clean(value) {
  return sanitize(value).replace(/\t/g, ' ').trim()
}

function oneLine(value) {
  return value.replace(/\s+/g, ' ').trim()
}

function readJson(root, [program, ...args], source) {
  let output
  try {
    output = execFileSync(program, args, {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
      timeout: 30_000, killSignal: 'SIGKILL',
    })
  } catch (error) {
    throw new Error('Inbox: ' + source + ' command failed (' + (error.code ?? error.signal ?? error.status) + ')')
  }
  try {
    return JSON.parse(output)
  } catch {
    throw new Error('Inbox: invalid ' + source + ' JSON')
  }
}

const criteriaHeading = /^ {0,3}## +(Acceptance criteria|Criterios de aceptación)(?: +#+)? *$/i

function issueUrl(value) {
  requireData(typeof value === 'string' && !/[\s\p{Cc}\p{Cf}\\]/u.test(value) &&
    /^https?:\/\//i.test(value), 'invalid issue URL')
  const url = URL.parse(value)
  requireData(url && !url.username && !url.password, 'invalid issue URL')
  return url
}

function issueText(title, description) {
  requireData(typeof title === 'string' && oneLine(clean(title)), 'invalid issue title')
  requireData(description === null || typeof description === 'string', 'invalid issue description')
  return { title: oneLine(clean(title)), body: sanitize(description ?? '') }
}

function validateGitHub({ repository, label }) {
  requireData(typeof repository === 'string' && repositoryPattern.test(repository) &&
    !['.', '..'].includes(repository.split('/')[1]), 'invalid GitHub repository')
  requireData(typeof label === 'string' && label.trim() && clean(label) === label &&
    !label.includes('\n'), 'invalid GitHub label')
}

// Labels and project boards share this shape so an issue keeps one identity and revision.
function normalizeGitHubIssue(repo, issue) {
  const { title, body } = issueText(issue.title, issue.body)
  return {
    identity: ['github', repo, issue.number],
    key: repo + '#' + issue.number, url: 'https://github.com/' + repo + '/issues/' + issue.number,
    title, body, criteria: sectionBullets(body, criteriaHeading).bullets,
  }
}

function githubIssues(root, { repository, label }, issueNumber) {
  const repo = repository.toLowerCase()
  const query = '?state=open&per_page=100&labels=' + encodeURIComponent(label)
  // A webhook uses the same trusted source and filters, but reads only the delivered identity.
  const pages = issueNumber === undefined
    ? readJson(root, ['gh', 'api', '--method', 'GET', '--hostname', 'github.com',
      '--paginate', '--slurp', 'repos/' + repo + '/issues' + query], 'GitHub')
    : [[readJson(root, ['gh', 'api', '--method', 'GET', '--hostname', 'github.com',
      'repos/' + repo + '/issues/' + issueNumber], 'GitHub')]]
  requireData(Array.isArray(pages) && pages.every(Array.isArray), 'invalid GitHub pages')

  const issues = []
  for (const issue of pages.flat()) {
    requireData(isRecord(issue), 'invalid GitHub issue')
    if (Object.hasOwn(issue, 'pull_request')) continue
    requireData(['open', 'closed'].includes(issue.state) &&
      Array.isArray(issue.labels) && issue.labels.every(item => isRecord(item) && typeof item.name === 'string') &&
      Number.isSafeInteger(issue.number) && issue.number > 0, 'invalid GitHub issue')
    const url = issueUrl(issue.html_url)
    const path = /^\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/([1-9][0-9]*)$/.exec(url.pathname)
    requireData(url.origin === 'https://github.com' && !url.search && !url.hash &&
      path?.[2] === String(issue.number), 'invalid GitHub issue URL')
    if (issueNumber !== undefined) requireData(issue.number === issueNumber && path[1].toLowerCase() === repo, 'la issue de GitHub no coincide con la solicitada')
    if (path[1].toLowerCase() !== repo || issue.state !== 'open' ||
        !issue.labels.some(item => item.name === label)) continue
    issues.push(normalizeGitHubIssue(repo, issue))
  }
  return issues
}

function githubProjectIssues(root, source) {
  const repo = source.repository.toLowerCase()
  return readGitHubProject(root, source, readJson).map(issue => normalizeGitHubIssue(repo, issue))
}

function validateJira({ command, project, status }) {
  requireData(typeof project === 'string' && projectPattern.test(project), 'invalid Jira project')
  requireData(typeof status === 'string' && status.trim(), 'invalid Jira status')
  requireData(Array.isArray(command) && command.length > 0 &&
    Array.from(command).every(arg => typeof arg === 'string' && !arg.includes('\0')) &&
    command[0].trim(), 'invalid Jira command')
}

function jiraIssues(root, { command, project, status }) {
  // The operator supplies a read-only command emitting a flat array of normalized issues.
  const rows = readJson(root, command, 'Jira')
  requireData(Array.isArray(rows), 'invalid Jira issue list')
  const issues = []
  for (const issue of rows) {
    requireData(isRecord(issue) && typeof issue.key === 'string', 'invalid Jira issue')
    const key = /^([A-Z][A-Z0-9_]*)-[1-9][0-9]*$/.exec(issue.key)
    requireData(key && typeof issue.project === 'string' && issue.project === key[1] &&
      typeof issue.status === 'string' && issue.status.trim(), 'invalid Jira issue identity or status')
    if (issue.project !== project || issue.status !== status) continue
    const url = issueUrl(issue.url)
    const browsePath = /(?:^|\/)browse\/([^/]+)\/?$/.exec(url.pathname)
    if (browsePath) {
      let urlKey
      try {
        urlKey = decodeURIComponent(browsePath[1])
      } catch {
        throw new Error('Inbox: invalid Jira issue URL')
      }
      requireData(!/^[A-Z][A-Z0-9_]*-[0-9]+$/i.test(urlKey) || urlKey === issue.key,
        'invalid Jira issue URL: key does not match ' + issue.key)
    }
    const text = issueText(issue.title, issue.description)
    const { title } = text
    const body = clean(text.body)
    issues.push({
      identity: ['jira', url.origin, issue.key], key: issue.key, url: url.href, title, body,
      criteria: body ? [body] : [],
    })
  }
  return issues
}

function trustedDelivery(delivery) {
  try {
    return validateDelivery(delivery)
  } catch {
    throw new Error('Inbox: invalid delivery configuration')
  }
}

export function taskPolicy(template) {
  requireData(isRecord(template), 'invalid task policy')
  const { files, checks, workflow = {}, delivery } = template
  const reviewsPullRequest = Object.hasOwn(template, 'pullRequest')
  const dynamic = Object.hasOwn(template, 'scope')
  requireData(!dynamic || !Object.hasOwn(template, 'files'), 'task policy must set either files or scope')
  requireData(isRecord(workflow), 'invalid workflow policy')
  const policy = { ...(dynamic ? { scope: validateScope(template.scope) } : { files }), checks, workflow: {} }
  for (const field of ['mode', 'planner', 'worker', 'reviewer', 'maxAttempts', 'blocks', 'flow']) {
    if (workflow[field] !== undefined) policy.workflow[field] = workflow[field]
  }
  if (Object.hasOwn(template, 'setup')) policy.setup = template.setup
  if (Object.hasOwn(template, 'persistCodexSessions')) policy.persistCodexSessions = template.persistCodexSessions
  if (Object.hasOwn(template, 'rolePrompts')) policy.rolePrompts = template.rolePrompts
  if (Object.hasOwn(template, 'context')) policy.context = template.context
  if (Object.hasOwn(template, 'compressContext')) policy.compressContext = template.compressContext
  if (Object.hasOwn(template, 'delivery')) policy.delivery = trustedDelivery(delivery)
  if (reviewsPullRequest) {
    policy.pullRequest = validatePullRequestPolicy(template.pullRequest)
    requireData(dynamic, 'pullRequest requires a scope policy')
    requireData(!policy.delivery, 'pullRequest cannot be combined with delivery')
    requireData(policy.workflow.blocks === undefined, 'pullRequest cannot be combined with workflow.blocks')
    requireData(policy.workflow.flow !== undefined, 'pullRequest requires workflow.flow')
    resolveWorkflow({ ...policy.workflow, criteria: policy.pullRequest.criteria }, { pullRequest: true })
  } else {
    resolveTask({ ...policy, files: dynamic ? ['inbox'] : files, id: 'inbox', title: 'Inbox', workflow: { ...policy.workflow, criteria: ['Inbox'] } })
  }
  return JSON.parse(JSON.stringify(policy))
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (isRecord(value)) {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  }
  return value
}

function hash(value) {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
}

const sources = {
  github: { validate: validateGitHub, read: githubIssues },
  'github-project': { validate: validateGitHubProject, read: githubProjectIssues },
  jira: { validate: validateJira, read: jiraIssues },
}

export function validateInbox(config) {
  const source = config?.source
  requireData(typeof source?.type === 'string' && Object.hasOwn(sources, source.type), 'invalid source type')
  const policy = taskPolicy(config.task)
  requireData(!policy.pullRequest, 'a pullRequest policy is only started with crew request --pull-request')
  sources[source.type].validate(source)
  return policy
}

export function readInbox(root, config, base = 'HEAD', { issueNumber } = {}) {
  const { scope, ...policy } = validateInbox(config)
  const { source } = config

  requireData(issueNumber === undefined || (source.type === 'github' && Number.isSafeInteger(issueNumber) && issueNumber > 0),
    'la issue de GitHub seleccionada no es válida')
  const issues = sources[source.type].read(root, source, issueNumber)
  const entries = new Map()
  for (const { identity, criteria, title, key, url, body } of issues) {
    let files = policy.files
    if (scope && criteria.length) {
      try {
        files = resolveIssueFiles({ root, base, scope, checks: controlCommands(policy), body })
      } catch (error) {
        if (!(error instanceof IssueScopeError)) throw error
        console.error('Inbox: ' + key + ': ' + error.message)
        continue
      }
    }
    const id = identity[0] + '-' + hash(identity).slice(0, 40)
    const description = Array.from(oneLine(body)).slice(0, 500).join('')
    const task = {
      ...structuredClone(policy), files, id, key, url, description,
      title: `Issue title: ${title}\nIssue key: ${key}\nIssue URL: ${url}\nIssue description: ${description}`,
    }
    task.workflow.criteria = criteria
    const delivery = task.delivery
    if (criteria.length && identity[0] === 'github' && delivery &&
        delivery.repository.toLowerCase() === identity[1]) {
      const marker = '(#' + identity[2] + ')'
      if (!delivery.title.includes(marker)) delivery.title += ' ' + marker
      task.delivery = trustedDelivery(delivery)
    }
    if (criteria.length) resolveTask(task)
    const revision = hash({ task, body })
    requireData(!entries.has(id) || entries.get(id).revision === revision, 'conflicting duplicate ' + key)
    entries.set(id, { id, revision, task })
  }
  return [...entries.values()].filter(entry => entry.task.workflow.criteria.length)
}
