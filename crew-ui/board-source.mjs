import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {isAbsolute} from 'node:path'
import {promisify} from 'node:util'

const execute = promisify(execFile)
const loginPattern = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i
const repoPattern = /^[a-z\d_.-]{1,100}$/i
const oidPattern = /^[a-f\d]{40}$/i
const nodeIdPattern = /^[a-z\d_:=+/-]{1,200}$/i
const maxRequests = 100
const deadlineMs = 120_000
const batchSize = 25
const pageInfo = 'pageInfo { hasNextPage endCursor }'
const commentFields = 'pageInfo { hasPreviousPage startCursor } nodes { body createdAt lastEditedAt }'
const resourceFields = `
  id number title url createdAt body repository { nameWithOwner }
  assignees(first:20) { ${pageInfo} nodes { login } }
  comments(last:12) { ${commentFields} }
`

const projectQuery = `
query CrewBoardPage($owner:String!, $number:Int!, $filter:String!, $after:String,
    $statusField:String!, $ticketField:String!, $readTicket:Boolean!, $prField:String!, $verifyPrField:Boolean!) {
  repositoryOwner(login:$owner) {
    login
    ... on Organization { projectV2(number:$number) { ...CrewBoardProject } }
    ... on User { projectV2(number:$number) { ...CrewBoardProject } }
  }
}
fragment CrewBoardProject on ProjectV2 {
  id number closed
  statusDefinition: field(name:$statusField) { __typename }
  ticketDefinition: field(name:$ticketField) @include(if:$readTicket) {
    __typename
    ... on ProjectV2Field { dataType }
  }
  prDefinition: field(name:$prField) @include(if:$verifyPrField) {
    __typename
    ... on ProjectV2Field { dataType }
  }
  items(first:30, after:$after, archivedStates:[NOT_ARCHIVED], query:$filter) {
    totalCount
    ${pageInfo}
    nodes {
      id isArchived updatedAt
      status: fieldValueByName(name:$statusField) {
        __typename
        ... on ProjectV2ItemFieldSingleSelectValue { name }
      }
      ticket: fieldValueByName(name:$ticketField) @include(if:$readTicket) {
        __typename
        ... on ProjectV2ItemFieldTextValue { text }
        ... on ProjectV2ItemFieldSingleSelectValue { name }
      }
      linked: fieldValueByName(name:$prField) {
        __typename
        ... on ProjectV2ItemFieldPullRequestValue {
          pullRequests(first:50) { ${pageInfo} nodes { url } }
        }
      }
      content {
        __typename
        ... on Issue {
          state ${resourceFields}
          closedByPullRequestsReferences(first:50, includeClosedPrs:true) {
            ${pageInfo} nodes { url }
          }
        }
        ... on PullRequest { state ${resourceFields} }
      }
    }
  }
}`

const olderCommentsQuery = `
query CrewBoardOlderComments($id:ID!, $before:String!) {
  node(id:$id) {
    id
    ... on Issue { comments(last:12, before:$before) { ${commentFields} } }
    ... on PullRequest { comments(last:12, before:$before) { ${commentFields} } }
  }
}`

const pullRequestFields = `
  number url repository { nameWithOwner }
  state headRefOid baseRefName baseRef { target { oid } } mergeable reviewDecision
  updatedAt mergedAt isDraft mergeCommit { oid }
  commits(last:1) { nodes { commit { oid committedDate statusCheckRollup { state } } } }
`

function requireThat(condition, detail) {
  if (!condition) throw new Error(`GitHub board source: ${detail}`)
}

// One card or pull request GitHub will not give fails every refresh: the failure names it, so the owner can act.
const cardPattern = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/\d+$/
const about = (error, what) => Object.assign(Error(error.message + ' (' + what + ')'), {paths:error.paths, data:error.data})
const pullName = ({repo, number, card}) => `pull request ${repo}#${number}` + (card ? `, linked from ${card}` : '')

function cleanConfig(config) {
  const {owner, number, assignee, statusField = 'Status', ticketField,
    prField = 'Linked pull requests', ticketPrefix} = config ?? {}
  const fieldName = value => typeof value === 'string' && value.length > 0 &&
    value.length <= 100 && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value)
  requireThat(typeof owner === 'string' && loginPattern.test(owner) &&
    typeof assignee === 'string' && loginPattern.test(assignee) &&
    Number.isInteger(number) && number > 0 && number <= 2147483647 &&
    fieldName(statusField) && fieldName(prField) &&
    (ticketField === undefined || fieldName(ticketField)), 'invalid project settings')
  requireThat(ticketPrefix === undefined || (typeof ticketPrefix === 'string' &&
    /^[a-z][a-z0-9]{0,19}-?$/i.test(ticketPrefix)), 'invalid ticket prefix')
  const prefix = ticketPrefix?.replace(/-$/, '') ?? '[A-Z][A-Z0-9]{0,19}'
  const ticketKey = new RegExp(`\\b${prefix}-[1-9][0-9]{0,9}\\b`, 'gi')
  return {owner, number, assignee, statusField, ticketField, prField, ticketKey}
}

// A quote would end the value and widen the server filter.
function statusFilter(statuses) {
  if (statuses === undefined) return null
  requireThat(Array.isArray(statuses) && statuses.length > 0 && statuses.every(name =>
    typeof name === 'string' && name && !/["\x00-\x1f\x7f]/.test(name)), 'invalid status names')
  return 'status:' + statuses.map(name => `"${name}"`).join(',')
}

async function ghGraphql({workspace, query, variables, timeout}) {
  const args = ['api', 'graphql', '--hostname', 'github.com', '-f', 'query=' + query]
  for (const [key, value] of Object.entries(variables)) {
    if (value !== null) args.push(typeof value === 'string' ? '-f' : '-F', key + '=' + value)
  }
  let stdout
  try {
    ({stdout} = await execute('gh', args, {cwd:workspace, timeout, maxBuffer:16 * 1024 * 1024,
      env:{...process.env, GH_HOST:'github.com', GH_PROMPT_DISABLED:'1'}}))
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('GitHub board source: GitHub CLI or workspace unavailable')
    if (error.killed) throw new Error('GitHub board source: GitHub CLI timed out')
    // gh exits 1 on a field error but still prints the answer, which says which field GitHub refused.
    const answer = fieldErrors(error.stdout)
    if (answer) return answer
    throw new Error('GitHub board source: GitHub CLI request failed')
  }
  try { return JSON.parse(stdout) } catch { throw new Error('GitHub board source: invalid GitHub CLI response') }
}

function fieldErrors(stdout) {
  try {
    const answer = JSON.parse(stdout)
    return answer?.errors?.length && answer.errors.every(error => Array.isArray(error?.path)) ? answer : null
  } catch { return null }
}

function requestReader(workspace, runGraphql) {
  const deadline = Date.now() + deadlineMs
  let requests = 0
  return async (query, variables) => {
    const timeout = Math.min(15_000, deadline - Date.now())
    requireThat(++requests <= maxRequests && timeout > 0, 'refresh exceeded its read budget')
    return graphqlData(await runGraphql({workspace, query, variables, timeout}))
  }
}

function graphqlData(result) {
  if (result?.data && (!Object.hasOwn(result, 'errors') || Array.isArray(result.errors) && result.errors.length === 0))
    return result.data
  // Where GitHub refused travels with the failure, for a caller that can say which card or pull request that is.
  throw Object.assign(Error('GitHub board source: GitHub returned incomplete GraphQL data'),
    {data:result?.data, paths:Array.isArray(result?.errors) ? result.errors.map(error => error?.path ?? []) : []})
}

function repoIdentity(repo) {
  if (typeof repo !== 'string') return null
  const [owner, name, extra] = repo.split('/')
  if (!loginPattern.test(owner) || !name || !repoPattern.test(name) ||
      name === '.' || name === '..' || extra !== undefined) return null
  return {owner, name}
}

export function pullReference(value) {
  if (typeof value !== 'string') return null
  const match = /^https:\/\/github\.com\/([^/?#]+\/[^/?#]+)\/pull\/([1-9]\d{0,9})(?:[?#].*)?$/i.exec(value)
  if (!match || !repoIdentity(match[1]) || Number(match[2]) > 2147483647) return null
  const [, repo, number] = match
  return {repo, number:Number(number), key:`${repo.toLowerCase()}#${number}`}
}

function listNodes(connection, detail) {
  requireThat(Array.isArray(connection?.nodes) && typeof connection.pageInfo?.hasNextPage === 'boolean', detail)
  return connection.nodes
}

function completeNodes(connection, detail) {
  const rows = listNodes(connection, detail)
  requireThat(!connection.pageInfo.hasNextPage, detail)
  return rows
}

function fieldValue(field, types, detail) {
  if (field === null) return null
  requireThat(field && types.includes(field.__typename), detail)
  const value = field.__typename === 'ProjectV2ItemFieldTextValue' ? field.text : field.name
  requireThat(typeof value === 'string', detail)
  return value
}

const mirrorBlock = /<!--\s*board-sync:([a-z\d_-]+)\s*-->[\s\S]*?<!--\s*\/board-sync:\1\s*-->/gi
const jiraMirror = /<!--\s*jira-mirror(?:[:\s][^>]*?)?\s*-->[\s\S]*?<!--\s*\/jira-mirror\s*-->/gi
const pullBlock = /<!--\s*board-sync:pr\s*-->([\s\S]*?)<!--\s*\/board-sync:pr\s*-->/gi
const urlToken = /https?:\/\/[^\s<>()\[\]"']+/gi
const substantive = body => body.replace(mirrorBlock, '').replace(jiraMirror, '').replace(/\r\n/g, '\n').trim()
const jiraMirrorComment = /^\s*<!--\s*jira-mirror\s*-->/
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function ticketFrom(pattern, ...sources) {
  for (const source of sources) {
    if (!source) continue
    const keys = new Set([...source.matchAll(pattern)].map(match => match[0].toUpperCase()))
    if (keys.size) return keys.size === 1 ? keys.values().next().value : null
  }
  return null
}

function date(value) {
  requireThat(typeof value === 'string' && Number.isFinite(Date.parse(value)), 'invalid GitHub activity timestamp')
  return new Date(value).toISOString()
}

async function latestDiscussion(content, request) {
  let comments = content.comments
  const cursors = new Set()
  for (;;) {
    requireThat(Array.isArray(comments?.nodes) && typeof comments.pageInfo?.hasPreviousPage === 'boolean',
      'incomplete discussion connection')
    const discussion = comments.nodes.map(comment => {
      requireThat(typeof comment?.body === 'string', 'inaccessible discussion comment')
      const body = substantive(comment.body)
      return {body:jiraMirrorComment.test(body) ? '' : body, at:date(comment.lastEditedAt ?? comment.createdAt)}
    }).filter(comment => comment.body)
    if (discussion.length) return discussion.at(-1)
    if (!comments.pageInfo.hasPreviousPage) return null
    const before = comments.pageInfo.startCursor
    requireThat(typeof before === 'string' && before.length > 0 && before.length <= 1024 &&
      !cursors.has(before), 'invalid discussion cursor')
    cursors.add(before)
    const result = await request(olderCommentsQuery, {id:content.id, before})
    requireThat(result.node?.id === content.id, 'inaccessible discussion history')
    comments = result.node.comments
  }
}

function referencesFor(row) {
  const {content} = row
  const urls = []
  if (row.linked !== null) {
    requireThat(row.linked?.__typename === 'ProjectV2ItemFieldPullRequestValue', 'invalid pull request field')
    urls.push(...completeNodes(row.linked.pullRequests, 'incomplete project pull request field').map(pr => pr?.url))
  }
  if (content.__typename === 'Issue') {
    urls.push(...completeNodes(content.closedByPullRequestsReferences, 'incomplete closing references').map(pr => pr?.url))
  } else {
    urls.push(content.url)
  }
  const refs = new Map()
  for (const url of urls) {
    const ref = pullReference(url)
    requireThat(ref, 'invalid or inaccessible GitHub pull request reference')
    refs.set(ref.key, {...ref, linkVerified:true})
  }
  for (const [, body] of content.body.matchAll(pullBlock)) {
    for (const [url] of body.matchAll(urlToken)) {
      const ref = pullReference(url)
      if (ref && !refs.has(ref.key)) refs.set(ref.key, {...ref, linkVerified:false})
    }
  }
  return [...refs.values()]
}

async function normalizeRow(row, config, request) {
  requireThat(typeof row.isArchived === 'boolean', 'incomplete project row')
  if (row.isArchived) return null
  const {content} = row
  if (content?.__typename === 'DraftIssue') return null
  requireThat(['Issue', 'PullRequest'].includes(content?.__typename) && ['OPEN', 'CLOSED', 'MERGED'].includes(content.state),
    'inaccessible project content')
  if (content.state !== 'OPEN' && !(config.includeClosed && content.state === 'CLOSED')) return null
  const assignees = completeNodes(content.assignees, 'incomplete assignee connection').map(user => {
    requireThat(typeof user?.login === 'string' && loginPattern.test(user.login), 'inaccessible assignee')
    return user.login.toLowerCase()
  })
  if (!assignees.includes(config.assignee.toLowerCase())) return null

  const type = content.__typename
  const number = content.number
  const repo = content.repository?.nameWithOwner
  const url = `https://github.com/${repo}/${type === 'Issue' ? 'issues' : 'pull'}/${number}`
  requireThat(typeof content.id === 'string' && nodeIdPattern.test(content.id) &&
    typeof content.title === 'string' && typeof content.body === 'string' && repoIdentity(repo) &&
    Number.isInteger(number) && number > 0 && number <= 2147483647 && content.url?.toLowerCase() === url.toLowerCase(),
    'invalid GitHub resource identity')
  const status = fieldValue(row.status, ['ProjectV2ItemFieldSingleSelectValue'], 'invalid status field')
  const ticketField = config.ticketField ? fieldValue(row.ticket,
    ['ProjectV2ItemFieldTextValue', 'ProjectV2ItemFieldSingleSelectValue'], 'invalid ticket field') : null
  const body = substantive(content.body)
  const refs = referencesFor(row)
  const discussion = await latestDiscussion(content, request)
  const lastActivityAt = [date(content.createdAt), discussion?.at].filter(Boolean).sort().at(-1)
  return {id:row.id, type, state:content.state, number, repo, url, title:content.title, status,
    assignees:[...new Set(assignees)].sort(), updatedAt:date(row.updatedAt), lastActivityAt,
    ticket:ticketFrom(config.ticketKey, ticketField, content.title, body),
    evidenceDigest:digest([body, discussion?.body ?? null]), refs}
}

function normalizePullRequest(pr, expected) {
  const ref = pullReference(pr?.url)
  const repo = pr?.repository?.nameWithOwner
  requireThat(ref && ref.key === expected.key && repo?.toLowerCase() === expected.repo.toLowerCase() &&
    pr.number === expected.number, 'inaccessible referenced pull request')
  requireThat(['OPEN', 'CLOSED', 'MERGED'].includes(pr.state) &&
    typeof pr.headRefOid === 'string' && oidPattern.test(pr.headRefOid) &&
    typeof pr.baseRefName === 'string' && pr.baseRefName &&
    ['MERGEABLE', 'CONFLICTING', 'UNKNOWN'].includes(pr.mergeable) && typeof pr.isDraft === 'boolean' &&
    [null, 'APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED'].includes(pr.reviewDecision) &&
    (pr.mergeCommit === null || typeof pr.mergeCommit?.oid === 'string' && oidPattern.test(pr.mergeCommit.oid)),
    'incomplete pull request evidence')
  const head = pr.commits?.nodes?.[0]?.commit
  requireThat(head?.oid === pr.headRefOid && (head.statusCheckRollup === null ||
    ['SUCCESS', 'FAILURE', 'PENDING', 'EXPECTED', 'ERROR'].includes(head.statusCheckRollup?.state)),
    'missing check evidence for the current pull request head')
  const targetOid = pr.baseRef?.target?.oid
  const baseVerified = typeof targetOid === 'string' && oidPattern.test(targetOid)
  return {repo, number:pr.number, url:`https://github.com/${repo}/pull/${pr.number}`,
    state:pr.state, head:pr.headRefOid, base:pr.baseRefName, baseOid:baseVerified ? targetOid : null, baseVerified,
    checks:head.statusCheckRollup?.state ?? null, mergeable:pr.mergeable, reviewDecision:pr.reviewDecision,
    updatedAt:date(pr.updatedAt), mergedAt:pr.mergedAt === null ? null : date(pr.mergedAt),
    mergeCommit:pr.mergeCommit?.oid ?? null, headCommittedAt:date(head.committedDate), draft:pr.isDraft}
}

async function pullRequests(refs, request, includeMergeState = false) {
  const result = new Map()
  for (let start = 0; start < refs.length; start += batchSize) {
    const batch = refs.slice(start, start + batchSize)
    const variables = {}
    const params = []
    const selections = batch.map((ref, i) => {
      const {owner, name} = repoIdentity(ref.repo)
      variables['owner' + i] = owner
      variables['name' + i] = name
      variables['number' + i] = ref.number
      params.push(`$owner${i}:String!, $name${i}:String!, $number${i}:Int!`)
      return `r${i}:repository(owner:$owner${i}, name:$name${i}) {
        pullRequest(number:$number${i}) { ${pullRequestFields} ${includeMergeState ? 'mergeStateStatus headRefName title isCrossRepository' : ''} }
      }`
    })
    const data = await request(`query CrewBoardPullRequests(${params.join(', ')}) { ${selections.join('\n')} }`, variables)
      .catch(error => {
        const ref = error.paths?.map(path => batch[/^r(\d+)$/.exec(path[0])?.[1]]).find(Boolean)
        throw ref ? about(error, pullName(ref)) : error
      })
    batch.forEach((ref, i) => {
      const raw = data['r' + i]?.pullRequest
      let pr
      try { pr = normalizePullRequest(raw, ref) } catch (error) { throw about(error, pullName(ref)) }
      if (includeMergeState) {
        pr.mergeState = raw.mergeStateStatus ?? null
        pr.headBranch = typeof raw.headRefName === 'string' ? raw.headRefName : null
        pr.title = typeof raw.title === 'string' ? raw.title : null
        // Unknown counts as a fork.
        pr.crossRepository = raw.isCrossRepository !== false
      }
      result.set(ref.key, pr)
    })
  }
  return result
}

// Use one GitHub request per PR so incomplete GraphQL data affects only that PR.
const openPullsQuery = `query CrewOpenPulls($owner:String!, $name:String!, $after:String) {
  repository(owner:$owner, name:$name) {
    pullRequests(states:OPEN, first:100, after:$after) {
      pageInfo { hasNextPage endCursor }
      nodes { number url title headRefName }
    }
  }
}`

/** Every open pull request of a repository, as {number, url, title, head}. An incomplete listing fails. */
export async function fetchOpenPullRequests({workspace, repo, runGraphql = ghGraphql}) {
  const identity = repoIdentity(repo)
  requireThat(identity, 'invalid repository')
  const request = requestReader(workspace, runGraphql)
  const detail = 'incomplete list of open pull requests of ' + repo
  const pulls = [], cursors = new Set()
  let after = null
  for (;;) {
    const connection = (await request(openPullsQuery, {...identity, after})).repository?.pullRequests
    const rows = listNodes(connection, detail)
    for (const pr of rows) {
      requireThat(pullReference(pr?.url) && typeof pr.title === 'string' && typeof pr.headRefName === 'string', detail)
      pulls.push({number:pr.number, url:pr.url, title:pr.title, head:pr.headRefName})
    }
    if (!connection.pageInfo.hasNextPage) return pulls
    after = connection.pageInfo.endCursor
    requireThat(rows.length > 0 && typeof after === 'string' && after && !cursors.has(after), detail)
    cursors.add(after)
  }
}

export async function fetchDeliveryPullRequest({workspace, reference, timeout, runGraphql = ghGraphql}) {
  const request = async (query, variables) => graphqlData(await runGraphql({workspace, query, variables, timeout}))
  return (await pullRequests([reference], request, true)).get(reference.key)
}

export async function fetchBoardItems({workspace, config, runGraphql = ghGraphql, includeClosed = false, statuses}) {
  requireThat(typeof workspace === 'string' && isAbsolute(workspace) && typeof runGraphql === 'function',
    'absolute workspace and GraphQL reader required')
  const settings = {...cleanConfig(config), includeClosed}
  const {owner, number, assignee, statusField, ticketField, prField} = settings
  const filter = [includeClosed ? null : 'is:open', `assignee:${assignee}`, statusFilter(statuses)]
    .filter(Boolean).join(' ')
  const readTicket = ticketField !== undefined
  const verifyPrField = config.prField !== undefined
  const request = requestReader(workspace, runGraphql)
  const items = []
  const seen = new Set()
  const cursors = new Set()
  let after = null
  let projectId
  let totalCount
  for (;;) {
    const data = await request(projectQuery, {owner, number, filter, after,
      statusField, ticketField:ticketField ?? 'Title', readTicket, prField, verifyPrField}).catch(error => {
      // The path of a refused field inside a card goes through repositoryOwner.projectV2.items.nodes.<n>.
      const url = error.paths?.map(path => error.data?.repositoryOwner?.projectV2?.items?.nodes?.[path[4]]?.content?.url)
        .find(value => cardPattern.test(value))
      throw url ? about(error, 'card ' + url) : error
    })
    const subject = data.repositoryOwner
    const project = subject?.projectV2
    requireThat(subject?.login?.toLowerCase() === owner.toLowerCase() &&
      typeof project?.id === 'string' && nodeIdPattern.test(project.id) &&
      project.number === number && project.closed === false && (!projectId || projectId === project.id),
      'project unavailable or identity changed')
    requireThat(project.statusDefinition?.__typename === 'ProjectV2SingleSelectField', 'status field unavailable')
    if (readTicket) {
      const field = project.ticketDefinition
      requireThat(field?.__typename === 'ProjectV2SingleSelectField' ||
        field?.__typename === 'ProjectV2Field' && field.dataType === 'TEXT', 'configured ticket field unavailable or unsupported')
    }
    if (verifyPrField) {
      const field = project.prDefinition
      requireThat(field?.__typename === 'ProjectV2Field' && field.dataType === 'LINKED_PULL_REQUESTS',
        'configured pull request field unavailable or unsupported')
    }
    projectId = project.id
    const rows = listNodes(project.items, 'incomplete project page')
    const count = project.items.totalCount
    requireThat(Number.isInteger(count) && count >= 0 && (totalCount === undefined || totalCount === count),
      'project item count changed during refresh')
    totalCount = count
    for (const row of rows) {
      requireThat(typeof row?.id === 'string' && nodeIdPattern.test(row.id) && !seen.has(row.id),
        'inaccessible or duplicate project item')
      seen.add(row.id)
      const item = await normalizeRow(row, settings, request).catch(error => {
        throw cardPattern.test(row.content?.url) ? about(error, 'card ' + row.content.url) : error
      })
      // The result is sorted by id below, so the board order travels with each item.
      if (item) items.push({...item, position:seen.size - 1})
    }
    if (!project.items.pageInfo.hasNextPage) break
    after = project.items.pageInfo.endCursor
    requireThat(rows.length > 0 && typeof after === 'string' && after.length > 0 && after.length <= 1024 &&
      !cursors.has(after), 'invalid project page cursor')
    cursors.add(after)
  }
  requireThat(seen.size === totalCount, 'incomplete project item listing')

  const refs = [...new Map(items.flatMap(item => item.refs.map(ref => [ref.key, {...ref, card:item.url}]))).values()]
  const prs = await pullRequests(refs, request)
  return items.map(({refs, ...item}) => {
    const linked = refs.map(({key,linkVerified}) => ({...prs.get(key), linkVerified}))
      .sort((a, b) => a.url.localeCompare(b.url))
    const lastActivityAt = [item.lastActivityAt, ...linked.flatMap(pr => [pr.headCommittedAt, pr.mergedAt])]
      .filter(Boolean).sort().at(-1)
    return {...item, lastActivityAt, prs:linked}
  }).sort((a, b) => a.id.localeCompare(b.id))
}

function comparable(item) {
  const prs = (item.prs ?? []).map(pr => [pr.repo, pr.number, pr.url, pr.state, pr.head, pr.base,
    pr.state === 'OPEN' ? pr.baseOid : null, pr.state === 'OPEN' ? pr.baseVerified : null, pr.checks, pr.mergeable, pr.reviewDecision, pr.mergedAt, pr.mergeCommit, pr.headCommittedAt, pr.draft, pr.linkVerified])
  return JSON.stringify([item.type, item.state, item.number, item.repo, item.url, item.title, item.status,
    [...(item.assignees ?? [])].sort(), item.lastActivityAt, item.ticket, item.evidenceDigest, prs.sort()])
}

export function diffBoardItems(previous, items) {
  const oldItems = new Map((previous ?? []).map(item => [item.id, item]))
  const newItems = new Map(items.map(item => [item.id, item]))
  const diff = {added:[], changed:[], removed:[], unchanged:[]}
  for (const id of [...new Set([...oldItems.keys(), ...newItems.keys()])].sort()) {
    if (!oldItems.has(id)) diff.added.push(id)
    else if (!newItems.has(id)) diff.removed.push(id)
    else if (comparable(oldItems.get(id)) !== comparable(newItems.get(id))) diff.changed.push(id)
    else diff.unchanged.push(id)
  }
  return diff
}
