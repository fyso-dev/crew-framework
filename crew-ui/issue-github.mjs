// GitHub issues through `gh api`: the login is the one `gh` already has, and content travels as JSON on stdin,
// so no title or description is ever a command argument.
import { execFile } from 'node:child_process'

import { issueError, replaceSection } from './issue-origin.mjs'

const markers = ['<!-- crew:plan -->', '<!-- crew:plan-end -->']

export function mergeSection(body, text) { return replaceSection(body, text, markers) }

// promisify(execFile) has no way to send input.
function execute(file, args, {input, ...options}) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, options, (error, stdout, stderr) =>
      error ? reject(Object.assign(error, {stdout, stderr})) : resolve({stdout, stderr}))
    child.stdin.on('error', () => {})   // gh may exit before reading it all; the exit status says why
    child.stdin.end(input)
  })
}

// gh reports a status only in its own words. Its output is read here and never passed on: it can echo headers.
function failure(error, write) {
  const stderr = String(error?.stderr ?? '')
  const status = Number(/\(HTTP (\d{3})\)/.exec(stderr)?.[1])
  if (error?.code === 'ENOENT') return issueError('unavailable', 'The gh CLI is not installed')
  if (status === 401 || (status === 403 && !/rate limit/i.test(stderr)) || (!status && (error?.code === 4 || /gh auth login/.test(stderr)))) {
    return issueError('auth', 'GitHub refused the gh login; run gh auth login')
  }
  if (status === 404 || status === 410) return issueError('not_found', 'The GitHub issue or repository was not found')
  // Without a clear rejection a write may have happened.
  if (write && (!status || status >= 500 || status === 408)) {
    return issueError('unknown_outcome', 'GitHub did not confirm the change; check the repository before trying again')
  }
  return issueError('unavailable', status ? `GitHub request failed (HTTP ${status})` : 'GitHub did not answer')
}

export function githubProvider({repo, defaults = {}, required = []}, {run = execute, env}) {
  const [owner, name] = repo.toLowerCase().split('/')
  // The Jira token is none of gh's business.
  const {JIRA_API_TOKEN, ...inherited} = env
  const childEnv = {...inherited, GH_HOST:'github.com', GH_PROMPT_DISABLED:'1', GH_DEBUG:''}

  const number = key => {
    const match = /^(?:#|issue-)?([1-9]\d{0,9})$/.exec(String(key))
    if (!match) throw issueError('not_found', 'Not a GitHub issue of this project')
    return match[1]
  }

  async function api(method, path, body) {
    const write = method !== 'GET'
    let stdout
    try {
      ({stdout} = await run('gh', ['api', path, '--method', method, '--hostname', 'github.com', ...body ? ['--input', '-'] : []], {
        input:body && JSON.stringify(body), env:childEnv, encoding:'utf8', timeout:30_000, maxBuffer:4 * 1024 * 1024,
      }))
    } catch (error) { throw failure(error, write) }
    try { return JSON.parse(stdout) } catch {
      throw issueError(write ? 'unknown_outcome' : 'unavailable', 'GitHub returned an unreadable answer')
    }
  }

  return {
    markers,
    fields:['title', 'labels'],   // GitHub has no issue type or parent in this API
    foldLabel:label => String(label).toLowerCase(),   // one label, however it is capitalised
    format:text => String(text ?? ''),
    heading:text => '## ' + text,
    taskKey:key => 'issue-' + number(key),

    parse(input) {
      const text = String(input ?? '').trim()
      const short = /^#?([1-9]\d{0,9})$/.exec(text)
      if (short) return short[1]
      // Compared as written: URL() would fold "..", ports and credentials into something that looks right.
      const url = /^https:\/\/github\.com\/([^/?#]+)\/([^/?#]+)\/issues\/([1-9]\d{0,9})\/?(?:#[\w-]*)?$/i.exec(text)
      if (url && url[1].toLowerCase() === owner && url[2].toLowerCase() === name) return url[3]
      throw issueError('not_found', 'Not an issue of ' + repo)
    },

    async check() {
      const unsupported = ['type', 'parent'].filter(field => required.includes(field))
      if (unsupported.length) {
        throw issueError('unavailable', 'GitHub does not support the required fields: ' + unsupported.join(', '), {unsupported})
      }
      if ((await api('GET', `repos/${repo}`)).has_issues === false) throw issueError('unavailable', 'Issues are disabled in ' + repo)
    },

    async read(key) {
      const item = await api('GET', `repos/${repo}/issues/${number(key)}`)
      // The issues endpoint also answers for pull requests.
      if (item.pull_request) throw issueError('not_found', 'That number is a pull request, not an issue')
      return {
        key:String(item.number), url:item.html_url, title:item.title ?? '', body:item.body ?? '', type:'',
        labels:(item.labels ?? []).map(label => typeof label === 'string' ? label : label.name), parent:'',
        revision:item.updated_at ?? '',
      }
    },

    async create({title, body}) {
      const item = await api('POST', `repos/${repo}/issues`, {title, body, ...defaults.labels?.length ? {labels:defaults.labels} : {}})
      if (!Number.isInteger(item?.number)) throw issueError('unknown_outcome', 'GitHub did not return the new issue number')
      return String(item.number)
    },

    async write(key, changes) {
      await api('PATCH', `repos/${repo}/issues/${number(key)}`, changes)
    },
  }
}
