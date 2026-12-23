// Jira issues through REST v2. The jira CLI is not used to write: its Markdown conversion silently drops
// `<placeholders>` and mangles lists. Only its configuration is read, for the server and login. The token comes
// from JIRA_API_TOKEN and appears in the request header alone.
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { issueError, replaceSection } from './issue-origin.mjs'

const markers = ['{anchor:crew-plan}', '{anchor:crew-plan-end}']

export function mergeSection(body, text) { return replaceSection(body, text, markers) }

// Characters that open a macro, a link or a table cell. Nothing else is escaped: hyphens, underscores and angle
// brackets are what identifiers and `<placeholders>` are made of.
const literal = text => text.replace(/[{}[\]|]/g, '\\$&')

const inlineSyntax = new RegExp([
  /(`+)(.+?)\1/,                                                              // 1-2 code
  /!?\[([^\]]*)\]\(\s*<?((?:https?:\/\/|mailto:)(?:[^()\s>]|\([^()\s]*\))+)>?(?:\s+"[^"]*")?\s*\)/,   // 3-4 link
  /<(https?:\/\/[^\s<>]+)>/,                                                  // 5 bare link
  /(\\.)/,                                                                    // 6 escaped by the author
  // Asterisks next to a slash or inside a word are a glob or an operator. `__x__` is left alone: it is a name.
  /(?<![\w*\/\\.])\*\*(?![\s*\/])(.+?)(?<![\s*\/])\*\*(?![\w*\/])/,               // 7 bold
  /~~(.+?)~~/,                                                                // 8 struck
  /(?<![*\w\/\\.])\*(?![\s*\/.])([^*]+?)(?<![\s*\/])\*(?![*\w\/]|\.\w)/,         // 9 italic
  /([{}[\]|])/,                                                               // 10 literal
].map(part => part.source).join('|'), 'g')

const inline = text => text.replace(inlineSyntax, (match, ticks, code, label, href, bare, kept, bold, struck, italic, special) => {
  if (ticks) return '{{' + literal(code.replace(/\\\|/g, '|').trim()) + '}}'
  if (href) return label ? `[${inline(label)}|${href}]` : `[${href}]`
  if (bare) return `[${bare}]`
  if (kept) return kept
  if (bold) return `*${inline(bold)}*`
  if (struck) return `-${inline(struck)}-`
  if (italic) return `_${inline(italic)}_`
  return '\\' + special
})

const listItem = /^(\s*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/
const tableRow = /^\s*\|.*\|\s*$/
const tableRule = /^\s*\|?(?:\s*:?-+:?\s*\|)+(?:\s*:?-+:?\s*)?$/
const languages = {bash:'bash', sh:'bash', shell:'bash', java:'java', javascript:'javascript', js:'javascript', json:'javascript',
  sql:'sql', xml:'xml', html:'xml', python:'python', py:'python', yaml:'yaml', yml:'yaml', css:'css', diff:'diff'}

const width = line => /^[ \t]*/.exec(line)[0].replace(/\t/g, '    ').length

// What is inside is shown as written.
function codeBlock(block, language = '') {
  const macro = block.some(value => value.includes('{code}')) ? 'noformat' : 'code'
  const name = language.toLowerCase()
  const known = macro === 'code' && Object.hasOwn(languages, name) && languages[name]
  return [known ? `{code:${known}}` : `{${macro}}`, ...block, `{${macro}}`]
}

function row(line, separator) {
  const cells = line.trim().slice(1, -1).split(/(?<!\\)\|/)
  return separator + cells.map(cell => inline(cell.trim())).join(separator) + separator
}

/** The plan's Markdown (headings, lists, code, links, quotes, tables) as Jira wiki markup. */
export function jiraMarkup(markdown) {
  const source = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n')
  const out = []
  let levels = []   // open list levels: {indent, column, mark}
  for (let i = 0; i < source.length; i++) {
    const line = source[i]
    // Indented code: after a blank line, four columns past the text of the open list item, or past the margin.
    const code = (levels.at(-1)?.column ?? 0) + 4
    if (line.trim() && width(line) >= code && !source[i - 1]?.trim()) {
      let end = i
      for (let next = i + 1; next < source.length && (!source[next].trim() || width(source[next]) >= code); next++) {
        if (source[next].trim()) end = next
      }
      out.push(...codeBlock(source.slice(i, end + 1)))
      i = end
      continue
    }
    const fence = /^(\s*)(`{3,}|~{3,})[ \t]*([\w+-]*)/.exec(line)
    const item = !fence && !/^\s*([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line) && listItem.exec(line)
    if (item) {
      const indent = item[1].length
      while (levels.length && indent < levels.at(-1).indent) levels.pop()
      if (!levels.length || indent > levels.at(-1).indent) levels.push({indent})
      Object.assign(levels.at(-1), {column:item[0].length - item[3].length, mark:/\d/.test(item[2]) ? '#' : '*'})
      out.push(levels.map(level => level.mark).join('') + ' ' + inline(item[3]))
      continue
    }
    if (!line.trim()) {
      // A blank line between two items would restart Jira's numbering. A different kind of list at the margin is a
      // new list, so it keeps its blank line.
      const after = levels.length && listItem.exec(source.slice(i + 1).find(next => next.trim()) ?? '')
      if (after && (after[1] || (/\d/.test(after[2]) ? '#' : '*') === levels[0].mark)) continue
      out.push('')
      continue
    }
    if (!/^\s/.test(line)) levels = []
    if (fence) {
      const closing = new RegExp(`^\\s*${fence[2][0]}{${fence[2].length},}\\s*$`)
      const block = []
      while (++i < source.length && !closing.test(source[i])) {
        block.push(source[i].startsWith(fence[1]) ? source[i].slice(fence[1].length) : source[i])
      }
      out.push(...codeBlock(block, fence[3]))
    } else if (/^\s*>/.test(line)) {
      const quoted = [line]
      while (/^\s*>/.test(source[i + 1] ?? '')) quoted.push(source[++i])
      out.push('{quote}', jiraMarkup(quoted.map(value => value.replace(/^\s*> ?/, '')).join('\n')), '{quote}')
    } else if (tableRow.test(line) && tableRule.test(source[i + 1] ?? '')) {
      out.push(row(line, '||'))
      for (i++; tableRow.test(source[i + 1] ?? '');) out.push(row(source[++i], '|'))
    } else {
      const heading = /^(#{1,6})[ \t]+(.*)$/.exec(line)
      if (heading) out.push(`h${heading[1].length}. ${inline(heading[2].replace(/[ \t]+#*[ \t]*$/, ''))}`)
      else if (/^\s*([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line)) out.push('----')
      else out.push(inline(line))
    }
  }
  return out.join('\n')
}

// Only the three top-level scalars Crew needs, so no YAML dependency.
function setting(text, name) {
  const value = new RegExp(`^${name}:[ \\t]*(.*)$`, 'm').exec(text)?.[1].trim() ?? ''
  return /^(["'])(.*)\1$/.exec(value)?.[2] ?? value.replace(/\s+#.*$/, '')
}

export function jiraProvider({project, defaults = {}}, {fetch, env}) {
  const keyPattern = new RegExp(`^${project}-[1-9]\\d{0,9}$`)
  const valid = key => {
    if (!keyPattern.test(String(key))) throw issueError('not_found', 'Not an issue of project ' + project)
    return String(key)
  }

  async function connection() {
    const token = env.JIRA_API_TOKEN?.trim()
    if (!token) throw issueError('auth', 'JIRA_API_TOKEN is not set for Crew')
    let text
    try {
      text = await readFile(env.JIRA_CONFIG_FILE || join(env.HOME || homedir(), '.config', '.jira', '.config.yml'), 'utf8')
    } catch { throw issueError('auth', 'The jira CLI configuration cannot be read; run jira init') }
    const server = setting(text, 'server').replace(/\/+$/, '')
    // The token is never sent in clear text.
    if (!/^https:\/\/[^\s/]+/i.test(server)) throw issueError('auth', 'The jira CLI configuration needs an https server')
    const type = (env.JIRA_AUTH_TYPE || setting(text, 'auth_type') || 'basic').toLowerCase()
    if (type === 'bearer') return {server, authorization:'Bearer ' + token}
    const login = setting(text, 'login')
    if (type !== 'basic' || !login) throw issueError('auth', 'Crew supports the basic and bearer logins of the jira CLI')
    return {server, authorization:'Basic ' + Buffer.from(login + ':' + token).toString('base64')}
  }

  async function request(method, path, body) {
    const {server, authorization} = await connection()
    const write = method !== 'GET'
    const unsure = () => issueError(write ? 'unknown_outcome' : 'unavailable',
      write ? 'Jira did not confirm the change; check the project before trying again' : 'Jira did not answer')
    let response
    // What fetch throws can quote the headers, so it is dropped, not wrapped.
    try {
      response = await fetch(server + '/rest/api/2/' + path, {
        method, redirect:'manual', signal:AbortSignal.timeout(30_000), body:body && JSON.stringify(body),
        headers:{Authorization:authorization, Accept:'application/json', 'Content-Type':'application/json',
          // Issue type names are otherwise translated to the account's language.
          'Accept-Language':'en-US', 'X-Force-Accept-Language':'true'},
      })
    } catch { throw unsure() }
    const {status} = response
    if (status === 401) throw issueError('auth', 'Jira refused the login (HTTP 401)')
    if (status === 403) {
      const action = {GET:'read', POST:'create', PUT:'edit'}[method]
      throw issueError('auth', `The Jira account has no permission to ${action} issues of ${project} (HTTP 403)`)
    }
    if (status === 404) throw issueError('not_found', 'The Jira issue or project was not found')
    if (!response.ok) {
      if (write && (status >= 500 || status === 408)) throw unsure()
      // Only the names of the rejected fields: the messages are the server's text.
      let fields = []
      try { fields = Object.keys((await response.json()).errors ?? {}).filter(name => /^\w{1,40}$/.test(name)) } catch { /* no detail */ }
      throw issueError('unavailable', `Jira rejected the request (HTTP ${status})` + (fields.length ? ': ' + fields.join(', ') : ''))
    }
    if (status === 204) return null
    try { return await response.json() } catch { throw unsure() }
  }

  return {
    markers,
    fields:['title', 'type', 'labels', 'parent'],
    foldLabel:label => label,
    format:jiraMarkup,
    heading:text => 'h2. ' + text,
    taskKey:valid,
    parse:input => valid(String(input ?? '').trim()),

    async check() {
      await request('GET', 'myself')
      await request('GET', `project/${project}`)
    },

    async read(key) {
      const data = await request('GET', `issue/${valid(key)}?fields=summary,description,issuetype,labels,parent,updated`)
      const fields = data?.fields
      if (!fields) throw issueError('unavailable', 'Jira returned an unreadable issue')
      const {server} = await connection()
      return {
        key:valid(data.key), url:`${server}/browse/${data.key}`, title:fields.summary ?? '', body:fields.description ?? '',
        type:fields.issuetype?.name ?? '', labels:fields.labels ?? [], parent:fields.parent?.key ?? '', revision:fields.updated ?? '',
      }
    },

    async create({title, body}) {
      const {type = 'Task', labels, parent} = defaults
      const data = await request('POST', 'issue', {fields:{
        project:{key:project}, issuetype:{name:type}, summary:title, description:body,
        ...labels?.length ? {labels} : {}, ...parent ? {parent:{key:parent}} : {},
      }})
      if (!keyPattern.test(data?.key)) throw issueError('unknown_outcome', 'Jira did not return the new issue key')
      return data.key
    },

    async write(key, {title, body, type, labels, parent}) {
      await request('PUT', `issue/${valid(key)}`, {fields:{
        summary:title, description:body, labels,
        issuetype:type && {name:type}, parent:parent && {key:parent},
      }})
    },
  }
}
