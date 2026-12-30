const repositoryPattern = /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/
const ownerPattern = /^(?=.{1,39}$)[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/
const maxPages = 1_000
const query = `query($owner: String!, $number: Int!, $cursor: String) {
  organization(login: $owner) {
    projectV2(number: $number) {
      id
      number
      closed
      field(name: "Status") {
        ... on ProjectV2SingleSelectField { id options { name } }
      }
      items(first: 100, after: $cursor) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          type
          isArchived
          fieldValueByName(name: "Status") {
            ... on ProjectV2ItemFieldSingleSelectValue { name }
          }
          content {
            ... on Issue { number url title body state repository { nameWithOwner } }
          }
        }
      }
    }
  }
}`

function requireData(condition, message = 'invalid GitHub Project response') {
  if (!condition) throw new Error('Inbox: ' + message)
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function isPositiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0
}

function isRepository(value) {
  return typeof value === 'string' && repositoryPattern.test(value) &&
    !['.', '..'].includes(value.split('/')[1])
}

export function validateGitHubProject(source) {
  const { owner, number, status, repository } = source ?? {}
  requireData(typeof owner === 'string' && ownerPattern.test(owner) &&
    isPositiveInteger(number) && isNonEmptyString(status) && status === status.trim() &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(status) && isRepository(repository),
  'invalid GitHub Project source')
}

function readPage(root, { owner, number, status }, cursor, readJson) {
  let response
  try {
    response = readJson(root, ['gh', 'api', 'graphql', '--hostname', 'github.com',
      '-f', 'query=' + query, '-f', 'owner=' + owner, '-F', 'number=' + number,
      cursor === null ? '-F' : '-f', 'cursor=' + cursor], 'GitHub Project')
  } catch {
    throw new Error('Inbox: GitHub Project request failed')
  }

  requireData(isRecord(response) && !Object.hasOwn(response, 'errors'))
  const project = response.data?.organization?.projectV2
  requireData(isRecord(project) && isNonEmptyString(project.id) &&
    project.number === number && project.closed === false, 'invalid or closed GitHub Project')

  const { field, items } = project
  requireData(isRecord(field) && isNonEmptyString(field.id) && Array.isArray(field.options) &&
    field.options.every(option => isRecord(option) && isNonEmptyString(option.name)) &&
    field.options.filter(option => option.name === status).length === 1,
  'invalid GitHub Project Status field')

  requireData(isRecord(items) && Number.isSafeInteger(items.totalCount) && items.totalCount >= 0 &&
    Array.isArray(items.nodes) && items.nodes.length <= 100 && isRecord(items.pageInfo) &&
    typeof items.pageInfo.hasNextPage === 'boolean' && Object.hasOwn(items.pageInfo, 'endCursor') &&
    (items.pageInfo.endCursor === null || typeof items.pageInfo.endCursor === 'string'),
  'invalid GitHub Project page')
  return project
}

function readIssue(item, status, repository) {
  if (item.isArchived === true || item.type === 'PULL_REQUEST' || item.type === 'DRAFT_ISSUE') return
  const value = item.fieldValueByName
  if (value === null) {
    requireData(item.type !== 'REDACTED', 'inaccessible GitHub Project issue')
    return
  }
  requireData(isRecord(value) && isNonEmptyString(value.name), 'invalid GitHub Project item status')
  if (value.name !== status) return

  requireData(item.type === 'ISSUE' && item.isArchived === false && isRecord(item.content),
    'inaccessible GitHub Project issue')
  const issue = item.content
  requireData(['OPEN', 'CLOSED'].includes(issue.state), 'invalid GitHub Project issue state')
  if (issue.state === 'CLOSED') return
  const issueRepository = issue.repository?.nameWithOwner
  requireData(isRepository(issueRepository), 'invalid GitHub Project issue repository')
  if (issueRepository.toLowerCase() !== repository) return

  requireData(isPositiveInteger(issue.number), 'invalid GitHub Project issue')
  const originAndRepository = 'github.com/' + repository
  const issuePath = '/issues/' + issue.number
  requireData(typeof issue.url === 'string' &&
    issue.url.startsWith('https://') &&
    issue.url.slice('https://'.length, -issuePath.length).toLowerCase() === originAndRepository &&
    issue.url.endsWith(issuePath) && isNonEmptyString(issue.title) &&
    typeof issue.body === 'string', 'invalid GitHub Project issue')
  return { number: issue.number, html_url: issue.url, title: issue.title, body: issue.body, state: 'open' }
}

export function readGitHubProject(root, source, readJson) {
  validateGitHubProject(source)
  const repository = source.repository.toLowerCase()
  const itemIds = new Set()
  const cursors = new Set()
  const rows = []
  let firstPage
  let cursor = null

  for (let page = 0; page < maxPages; page++) {
    const project = readPage(root, source, cursor, readJson)
    firstPage ??= project
    const { nodes, totalCount, pageInfo } = project.items
    requireData(project.id === firstPage.id && project.field.id === firstPage.field.id &&
      totalCount === firstPage.items.totalCount, 'GitHub Project changed during pagination')

    for (const item of nodes) {
      requireData(isRecord(item) && isNonEmptyString(item.id) && !itemIds.has(item.id) &&
        ['ISSUE', 'PULL_REQUEST', 'DRAFT_ISSUE', 'REDACTED'].includes(item.type) &&
        typeof item.isArchived === 'boolean' && Object.hasOwn(item, 'fieldValueByName'), 'invalid GitHub Project item')
      itemIds.add(item.id)
      const issue = readIssue(item, source.status, repository)
      if (issue) rows.push(issue)
    }

    requireData(itemIds.size <= totalCount, 'invalid GitHub Project item count')
    if (!pageInfo.hasNextPage) {
      requireData(itemIds.size === totalCount, 'invalid GitHub Project item count')
      return rows
    }

    cursor = pageInfo.endCursor
    requireData(isNonEmptyString(cursor) && !cursors.has(cursor), 'invalid GitHub Project cursor')
    cursors.add(cursor)
  }
  throw new Error('Inbox: GitHub Project page limit exceeded')
}
