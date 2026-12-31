import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readGitHubProject, validateGitHubProject } from '../src/github-project.js'

const source = { owner: 'crew-org', number: 2, status: 'Listo para Crew', repository: 'crew-org/example' }
const root = '/repo'
const privateText = 'private query, token and title'

function item(number, changes = {}, issueChanges = {}) {
  return {
    id: 'item-' + number,
    type: 'ISSUE',
    isArchived: false,
    fieldValueByName: { name: source.status },
    content: {
      number,
      url: 'https://GitHub.COM/Crew-Org/Example/issues/' + number,
      title: privateText,
      body: 'Issue body',
      state: 'OPEN',
      repository: { nameWithOwner: 'Crew-Org/Example' },
      ...issueChanges,
    },
    ...changes,
  }
}

function page(nodes, totalCount, cursor = null, changes = {}) {
  return {
    data: { organization: { projectV2: {
      id: 'project',
      number: source.number,
      closed: false,
      field: { id: 'status-field', options: [{ name: source.status }, { name: 'Backlog' }] },
      items: { totalCount, pageInfo: { hasNextPage: cursor !== null, endCursor: cursor }, nodes },
      ...changes,
    } } },
  }
}

test('validates the project source', () => {
  validateGitHubProject(source)
  validateGitHubProject({ ...source, owner: 'X', repository: 'another-owner/a_b.c-d' })
  const expected = { message: 'Inbox: invalid GitHub Project source' }
  assert.throws(() => validateGitHubProject(null), expected)
  assert.throws(() => validateGitHubProject({}), expected)
  for (const invalid of [
    { owner: '-org' }, { owner: 'org--name' }, { owner: 'org-' }, { owner: 'x'.repeat(40) },
    { number: 0 }, { number: 1.5 }, { number: Number.MAX_SAFE_INTEGER + 1 }, { number: '2' },
    { status: '' }, { status: ' padded' }, { status: 'line\nbreak' }, { status: 'a\u2028b' },
    { status: 'a\tb' }, { status: 'a\u200db' }, { repository: 'org/..' }, { repository: 'a/b/c' },
  ]) {
    assert.throws(() => validateGitHubProject({ ...source, ...invalid }), expected)
  }
})

test('reads two complete pages with only read-only GraphQL calls', () => {
  const pages = [
    page([
      item(1),
      item(2, { type: 'PULL_REQUEST', content: null }),
      item(3, { type: 'DRAFT_ISSUE', content: null }),
      item(4, { isArchived: true, content: null }),
    ], 9, 'opaque+cursor='),
    page([
      item(5, {}, { state: 'CLOSED' }),
      item(6, {}, { repository: { nameWithOwner: 'other/repo' } }),
      item(7, { fieldValueByName: { name: 'Backlog' }, content: null }),
      item(8, { type: 'REDACTED', fieldValueByName: { name: 'Backlog' }, content: null }),
      item(9),
    ], 9),
  ]
  const calls = []
  const rows = readGitHubProject(root, source, (...args) => {
    calls.push(args)
    return pages.shift()
  })
  assert.deepEqual(rows, [1, 9].map(number => ({
    number, html_url: item(number).content.url, title: privateText, body: 'Issue body', state: 'open',
  })))
  assert.equal(calls.length, 2)
  for (const [index, [directory, argv, label]] of calls.entries()) {
    assert.equal(directory, root)
    assert.equal(label, 'GitHub Project')
    const query = argv[6]
    assert.match(query, /^query=query\(/)
    assert.match(query, /items\(first: 100, after: \$cursor\)/)
    assert.doesNotMatch(query, /\bmutation\b/)
    assert.deepEqual(argv, ['gh', 'api', 'graphql', '--hostname', 'github.com',
      '-f', query, '-f', 'owner=crew-org', '-F', 'number=2',
      ...(index === 0 ? ['-F', 'cursor=null'] : ['-f', 'cursor=opaque+cursor=']),
    ])
  }
})

test('accepts an empty complete board', () => {
  assert.deepEqual(readGitHubProject(root, source, () => page([], 0)), [])
})

const finalPage = page([item(2)], 2)
const failures = [
  ['command failure', () => { throw new Error(privateText) }, 'GitHub Project request failed'],
  ['errors with complete data', () => ({ ...finalPage, errors: [{ message: privateText }] })],
  ['errors key with null', () => ({ ...finalPage, errors: null })],
  ['partial data', () => ({ data: { organization: { projectV2: null } } }), 'invalid or closed GitHub Project'],
  ['closed project', () => page([item(2)], 2, null, { closed: true }), 'invalid or closed GitHub Project'],
  ['different project number', () => page([item(2)], 2, null, { number: 3 }), 'invalid or closed GitHub Project'],
  ['missing single-select field', () => page([item(2)], 2, null, { field: {} }), 'invalid GitHub Project Status field'],
  ['duplicate matching option', () => page([item(2)], 2, null, {
    field: { id: 'status-field', options: [{ name: source.status }, { name: source.status }] },
  }), 'invalid GitHub Project Status field'],
  ['changed project ID', () => page([item(2)], 2, null, { id: 'other-project' }), 'GitHub Project changed during pagination'],
  ['changed field ID', () => page([item(2)], 2, null, {
    field: { id: 'other-field', options: [{ name: source.status }] },
  }), 'GitHub Project changed during pagination'],
  ['changed total', () => page([item(2)], 3), 'GitHub Project changed during pagination'],
  ['repeated cursor', () => page([item(2)], 2, 'next'), 'invalid GitHub Project cursor'],
  ['empty cursor', () => page([item(2)], 2, ''), 'invalid GitHub Project cursor'],
  ['missing final page', () => undefined],
  ['missing final cursor', () => {
    const response = page([item(2)], 2)
    delete response.data.organization.projectV2.items.pageInfo.endCursor
    return response
  }, 'invalid GitHub Project page'],
  ['invalid final cursor type', () => {
    const response = page([item(2)], 2)
    response.data.organization.projectV2.items.pageInfo.endCursor = { secret: privateText }
    return response
  }, 'invalid GitHub Project page'],
  ['too few items', () => page([], 2), 'invalid GitHub Project item count'],
  ['too many items', () => page([item(2), item(3)], 2), 'invalid GitHub Project item count'],
  ['duplicate item ID', () => page([item(1)], 2), 'invalid GitHub Project item'],
  ['missing content', () => page([item(2, { content: null })], 2), 'inaccessible GitHub Project issue'],
  ['redacted matching item', () => page([item(2, { type: 'REDACTED', content: null })], 2), 'inaccessible GitHub Project issue'],
  ['redacted item without visible status', () => page([
    item(2, { type: 'REDACTED', fieldValueByName: null, content: null }),
  ], 2), 'inaccessible GitHub Project issue'],
  ['unknown item status', () => page([item(2, { fieldValueByName: undefined })], 2), 'invalid GitHub Project item status'],
  ['missing status on an excluded item', () => {
    const { fieldValueByName, ...draft } = item(2, { type: 'DRAFT_ISSUE', content: null })
    return page([draft], 2)
  }, 'invalid GitHub Project item'],
  ['missing issue state', () => page([item(2, {}, { state: undefined })], 2), 'invalid GitHub Project issue state'],
  ['missing repository', () => page([item(2, {}, { repository: null })], 2), 'invalid GitHub Project issue repository'],
  ['invalid issue number', () => page([item(2, {}, { number: 0 })], 2), 'invalid GitHub Project issue'],
  ['invalid issue URL', () => page([item(2, {}, { url: 'https://github.com/another/repo/issues/2' })], 2), 'invalid GitHub Project issue'],
  ['uppercase issue path', () => page([item(2, {}, { url: 'https://github.com/Crew-Org/Example/ISSUES/2' })], 2), 'invalid GitHub Project issue'],
]

for (const [name, secondPage, message = 'invalid GitHub Project response'] of failures) {
  test('blocks the read after a valid first page on ' + name, () => {
    let calls = 0
    assert.throws(() => readGitHubProject(root, source, () => {
      calls++
      return calls === 1 ? page([item(1)], 2, 'next') : secondPage()
    }), { message: 'Inbox: ' + message })
    assert.equal(calls, 2)
  })
}

test('stops after 1,000 pages without a final page', () => {
  let calls = 0
  assert.throws(() => readGitHubProject(root, source, () => {
    calls++
    return page([], 1, 'cursor-' + calls)
  }), { message: 'Inbox: GitHub Project page limit exceeded' })
  assert.equal(calls, 1_000)
})
