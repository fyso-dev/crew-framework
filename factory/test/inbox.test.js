import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { resolveTask } from '../src/engine.js'
import { readInbox } from '../src/inbox.js'
import { validateManifest } from '../src/queue.js'

const task = {
  files: ['src/example.js'],
  checks: [['node', '--test']],
  workflow: { mode: 'auto', worker: { provider: 'claude', model: 'haiku' }, maxAttempts: 3 },
  delivery: { repository: 'owner/destination', base: 'main', title: 'Trusted delivery title', requiredChecks: ['build'] },
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'crew-inbox-'))
  const previousPath = process.env.PATH
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
    rmSync(root, { recursive: true, force: true })
  })
  process.env.PATH = root + ':' + (previousPath ?? '')
  writeFileSync(join(root, 'gh'), `#!/bin/sh
test "$*" = 'api --method GET --hostname github.com --paginate --slurp repos/owner/repo/issues?state=open&per_page=100&labels=crew-ready' || exit 2
cat github.json
`, { mode: 0o700 })
  writeFileSync(join(root, 'jira.cjs'), `
if (process.argv[2] !== 'literal; exit 9') process.exit(2)
process.stdout.write(require('node:fs').readFileSync('jira.json'))
`)

  return {
    root,
    github: { source: { type: 'github', repository: 'Owner/Repo', label: 'crew-ready' }, task },
    jira: {
      source: { type: 'jira', command: [process.execPath, './jira.cjs', 'literal; exit 9'], project: 'ABC', status: 'Ready' },
      task,
    },
    write: (name, value) => writeFileSync(join(root, name + '.json'), JSON.stringify(value)),
  }
}

function githubIssue(number, overrides = {}) {
  return {
    number, state: 'open', labels: [{ name: 'crew-ready' }],
    html_url: 'https://github.com/Owner/Repo/issues/' + number,
    title: 'Fix\u0000 reader',
    body: 'Context\r\n\r\n## Acceptance criteria\r\n- [ ] Read pages\r\n  only after validation succeeds\r\n* Keep policy local\r\n## Notes\r\n- Excluded',
    ...overrides,
  }
}

function jiraIssue(overrides = {}) {
  const key = overrides.key ?? 'ABC-1'
  return {
    key, project: 'ABC', status: 'Ready', title: 'Import issues',
    url: 'https://jira.example.test/browse/' + key, description: 'First line\r\nSecond\u202e line',
    ...overrides,
  }
}

test('GitHub imports eligible issues across pages and collapses identical duplicates', t => {
  const { root, github, write } = fixture(t)
  const first = githubIssue(1)
  const second = githubIssue(2, {
    body: '```md\n## Acceptance criteria\n- Fake criterion\n```\n## Criterios de aceptación\n<!--\n- Hidden criterion\n## Hidden heading\n-->\n+ Leer el ticket <!-- hidden note -->',
  })
  write('github', [
    [first, githubIssue(3, { state: 'closed' }), githubIssue(4, { labels: [{ name: 'Crew-ready' }] })],
    [second, first, githubIssue(5, { pull_request: {} }), githubIssue(6, { body: 'No criteria' }),
      githubIssue(7, { html_url: 'https://github.com/owner/other/issues/7' })],
  ])
  const entries = readInbox(root, github)
  assert.deepEqual(entries.map(entry => entry.task.key), ['owner/repo#1', 'owner/repo#2'])
  assert.deepEqual(entries.map(entry => entry.task.workflow.criteria), [
    ['Read pages only after validation succeeds', 'Keep policy local'], ['Leer el ticket'],
  ])
  assert.equal(entries[0].task.url, 'https://github.com/owner/repo/issues/1')
  assert.match(entries[0].task.description, /^Context/)
  const manifest = validateManifest({ tasks: entries })
  assert.equal(manifest.tasks.length, 2)
  const [firstTask] = manifest.tasks
  assert.equal(resolveTask(firstTask.task).title, [
    'Issue title: Fix reader',
    'Issue key: owner/repo#1',
    'Issue URL: https://github.com/owner/repo/issues/1',
    'Issue description: ' + entries[0].task.description,
  ].join('\n'))
  assert.deepEqual(readInbox(root, github), entries)
})

test('Jira imports only the configured project and status and ignores executable issue fields', t => {
  const { root, jira, write } = fixture(t)
  const issue = jiraIssue({
    files: ['other.js'], checks: [['unexpected']], model: 'opus', id: 'override',
    workflow: { maxAttempts: 5 }, delivery: { repository: 'other/repo' },
  })
  write('jira', [issue, jiraIssue({ key: 'XYZ-1', project: 'XYZ' }),
    jiraIssue({ key: 'ABC-2', status: 'ready' }), jiraIssue({ key: 'ABC-3', description: null })])
  const [entry, ...rest] = readInbox(root, jira)
  assert.deepEqual(rest, [])
  assert.match(entry.id, /^jira-[a-f0-9]{40}$/)
  assert.deepEqual(entry.task, {
    ...task, id: entry.id, key: issue.key, url: issue.url,
    title: [
      'Issue title: Import issues',
      'Issue key: ABC-1',
      'Issue URL: https://jira.example.test/browse/ABC-1',
      'Issue description: First line Second line',
    ].join('\n'),
    description: 'First line Second line',
    workflow: { ...task.workflow, criteria: ['First line\nSecond line'] },
  })

  write('jira', [jiraIssue(), jiraIssue()])
  assert.deepEqual(readInbox(root, jira), [entry])
})

test('Jira scopes issue keys to the URL origin and entries survive JSON roundtrips with default policy', t => {
  const { root, jira, write } = fixture(t)
  write('jira', [jiraIssue(), jiraIssue({ url: 'https://another.example.test/browse/ABC-1' })])
  const entries = readInbox(root, { ...jira, task: { files: task.files, checks: task.checks } })
  assert.equal(entries.length, 2)
  assert.notEqual(entries[0].id, entries[1].id)
  assert.deepEqual(Object.keys(entries[0].task.workflow), ['criteria'])
  assert.deepEqual(JSON.parse(JSON.stringify(entries)), entries)
})

test('GitHub body edits beyond the planner summary change the revision', t => {
  const { root, github, write } = fixture(t)
  const body = 'Context '.repeat(100) + '\n## Acceptance criteria\n- Read pages\n## Notes\n'
  const first = githubIssue(1, { body: body + 'Original note' })
  const second = githubIssue(1, { body: body + 'Updated note' })
  write('github', [[first]])
  const [original] = readInbox(root, github)
  write('github', [[second]])
  const [changed] = readInbox(root, github)
  assert.equal(changed.task.description.length, 500)
  assert.deepEqual(changed.task, original.task)
  assert.notEqual(changed.revision, original.revision)
  write('github', [[first, second]])
  assert.throws(() => readInbox(root, github), /conflicting duplicate/)
})

test('only the matching GitHub repository gets an issue marker in its trusted delivery title', t => {
  const { root, github, jira, write } = fixture(t)
  write('github', [[githubIssue(1)]])
  write('jira', [jiraIssue()])
  const config = (title, repository = 'OWNER/RePo') => ({
    ...github, task: { ...task, delivery: { ...task.delivery, repository, title } },
  })
  const input = config('Trusted title (#10)')
  const before = structuredClone(input)
  const [entry] = readInbox(root, input)
  assert.equal(entry.task.delivery.title, 'Trusted title (#10) (#1)')
  assert.deepEqual(entry.task.delivery.requiredChecks, ['build'])
  assert.deepEqual(input, before)
  assert.deepEqual(readInbox(root, config('Trusted title (#10) (#1)')), [entry])
  assert.notEqual(readInbox(root, config('Another title'))[0].revision, entry.revision)
  assert.equal(readInbox(root, config('Trusted title', 'owner/destination'))[0].task.delivery.title, 'Trusted title')
  assert.equal(readInbox(root, { ...jira, task: input.task })[0].task.delivery.title, input.task.delivery.title)
  assert.equal(readInbox(root, config('x'.repeat(251)))[0].task.delivery.title.length, 256)
  assert.throws(() => readInbox(root, config('x'.repeat(252))), /invalid delivery configuration/)
  write('github', [[githubIssue(1, { body: 'No criteria' })]])
  assert.deepEqual(readInbox(root, config('x'.repeat(252))), [])
})

test('invalid delivery targets fail before fetching issues', t => {
  const { root, github } = fixture(t)
  for (const delivery of [null, [],
    { ...task.delivery, repository: 42 },
    { ...task.delivery, repository: 'owner/..' },
    { ...task.delivery, base: 'bad..branch' },
    { ...task.delivery, base: '-branch' },
  ]) {
    assert.throws(() => readInbox(root, {
      ...github, task: { ...task, delivery },
    }), /invalid delivery configuration/)
  }
})

test('invalid trusted delivery titles fail before fetching issues', t => {
  const { root, github } = fixture(t)
  for (const title of [undefined, null, 1, '', ' ', 'Line one\nLine two', 'x'.repeat(257)]) {
    assert.throws(() => readInbox(root, {
      ...github, task: { ...task, delivery: { ...task.delivery, title } },
    }), /invalid delivery configuration/)
  }
})

test('revisions track normalized issue content and trusted policy independently of object order', t => {
  const { root, jira, write } = fixture(t)
  write('jira', [jiraIssue()])
  const [original] = readInbox(root, jira)
  const reordered = { ...task, delivery: { requiredChecks: ['build'], title: 'Trusted delivery title', base: 'main', repository: 'owner/destination' } }
  assert.equal(readInbox(root, { ...jira, task: reordered })[0].revision, original.revision)
  for (const template of [
    { ...task, files: ['src/other.js'] },
    { ...task, checks: [['node', '--version']] },
    { ...task, workflow: { ...task.workflow, maxAttempts: 2 } },
    { ...task, delivery: { ...task.delivery, base: 'next' } },
  ]) {
    const [changed] = readInbox(root, { ...jira, task: template })
    assert.equal(changed.id, original.id)
    assert.notEqual(changed.revision, original.revision)
  }
  write('jira', [jiraIssue({ description: 'Changed criterion' })])
  const [changed] = readInbox(root, jira)
  assert.equal(changed.id, original.id)
  assert.notEqual(changed.revision, original.revision)
})

test('empty sources and issues without criteria yield no entries', t => {
  const { root, github, jira, write } = fixture(t)
  write('github', [[]])
  write('jira', [])
  assert.deepEqual(readInbox(root, github), [])
  assert.deepEqual(readInbox(root, jira), [])
  write('github', [[
    githubIssue(1, { body: '## Acceptance criteria\n- [ ]\n## Notes\n- Outside section' }),
    githubIssue(2, { body: '<!--\n## Acceptance criteria\n- Hidden template placeholder\n-->' }),
    githubIssue(3, { body: '## Acceptance criteria\n<!--\n- Hidden placeholder' }),
    githubIssue(4, { body: '    ## Acceptance criteria\n- Outside the code block' }),
    githubIssue(5, { body: '\t## Acceptance criteria\n- Outside the code block' }),
  ]])
  write('jira', [jiraIssue({ description: ' \u0000\r\n' })])
  assert.deepEqual(readInbox(root, github), [])
  assert.deepEqual(readInbox(root, jira), [])
})

test('malformed output, invalid identities, duplicate conflicts and command failures abort reads', t => {
  const { root, github, jira, write } = fixture(t)
  assert.throws(() => readInbox(root, jira), /Jira command failed/)
  writeFileSync(join(root, 'jira.json'), '{invalid')
  assert.throws(() => readInbox(root, jira), /invalid Jira JSON/)
  for (const issue of [
    jiraIssue({ key: 'ABC-1\ncommand' }),
    jiraIssue({ project: 'XYZ' }),
    jiraIssue({ url: 'javascript:alert(1)' }),
    jiraIssue({ url: 'https://jira.example.test@evil.test/browse/ABC-1' }),
    jiraIssue({ description: { text: 'Structured Jira document' } }),
  ]) {
    write('jira', [issue])
    assert.throws(() => readInbox(root, jira), /invalid/)
  }
  write('jira', [jiraIssue(), jiraIssue({ title: 'Conflicting title' })])
  assert.throws(() => readInbox(root, jira), /conflicting duplicate/)
  for (const path of ['/browse/ABC-2', '/jira/browse/%41BC-2/']) {
    write('jira', [jiraIssue({ url: 'https://jira.example.test' + path })])
    assert.throws(() => readInbox(root, jira), /key does not match ABC-1/)
  }
  assert.throws(() => readInbox(root, { ...jira, source: { ...jira.source, command: 'jira search' } }),
    /invalid Jira command/)

  write('github', [[githubIssue(1, { html_url: 'https://evil.test/owner/repo/issues/1' })]])
  assert.throws(() => readInbox(root, github), /invalid GitHub issue URL/)
  write('github', { items: [] })
  assert.throws(() => readInbox(root, github), /invalid GitHub pages/)
})

test('delivery is optional for eligible issues', t => {
  const { root, github, write } = fixture(t)
  write('github', [[githubIssue(1)]])
  const { delivery, ...local } = task
  const [entry] = readInbox(root, { ...github, task: local })
  assert.equal(Object.hasOwn(entry.task, 'delivery'), false)
})
