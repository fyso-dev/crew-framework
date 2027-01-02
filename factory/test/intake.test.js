import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { events, queueRunId } from '../src/events.js'
import { readInbox } from '../src/inbox.js'
import { formatQueueRow, queueDirectory } from '../src/queue.js'
import { writeFakeCli } from '../test-support/fake-cli.js'

const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))

function fixture(t) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'crew-intake-')))
  const root = join(temp, 'repo')
  const bin = join(temp, 'bin')
  const trace = join(temp, 'provider.log')
  const configPath = join(temp, 'project.json')
  const snapshot = join(temp, 'issues.json')
  mkdirSync(root)
  mkdirSync(bin)
  const env = {
    ...process.env, PATH: bin + delimiter + process.env.PATH,
    GIT_CONFIG_GLOBAL: join(temp, 'global'), GIT_CONFIG_NOSYSTEM: '1',
    INBOX_SNAPSHOT: snapshot, INBOX_TRACE: trace,
  }
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' })
  git('init', '-b', 'main')
  t.after(() => {
    try {
      const records = git('worktree', 'list', '--porcelain', '-z').split('\0\0')
      for (const record of records.slice(1)) {
        const [field] = record.split('\0')
        if (field.startsWith('worktree ')) git('worktree', 'remove', '--force', field.slice(9))
      }
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })
  writeFileSync(join(root, 'app.txt'), 'baseline')
  git('add', 'app.txt')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgSign=false',
    'commit', '-m', 'Baseline')
  const reader = "process.stdout.write(require('node:fs').readFileSync(process.env.INBOX_SNAPSHOT))"
  writeFakeCli(join(bin, 'gh'), reader)
  writeFakeCli(join(bin, 'codex'), String.raw`
const fs = require('node:fs')
let prompt = ''
process.stdin.setEncoding('utf8').on('data', text => { prompt += text })
process.stdin.on('end', async () => {
  const role = prompt.startsWith('Review this checked candidate') ? 'reviewer'
    : process.argv.includes('read-only') ? 'planner' : 'worker'
  fs.appendFileSync(process.env.INBOX_TRACE, role + '\n')
  if (role === 'worker') {
    while (process.env.INBOX_GATE && !fs.existsSync(process.env.INBOX_GATE)) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    fs.appendFileSync('app.txt', '\nimplemented')
  }
  else {
    const plan = prompt.includes('First criterion') ? 'Update app.txt\nFirst criterion' : 'Update app.txt'
    const review = process.env.INBOX_REJECT ? {
      verdict: 'changes-requested',
      findings: [{ path: 'app.txt', line: 1, message: 'Private issue title and First criterion' }],
    } : { verdict: 'approved', findings: [] }
    const text = role === 'planner' ? plan : JSON.stringify(review)
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }))
  }
  console.log(JSON.stringify({ type: 'turn.completed' }))
})
`)
  const jiraReader = join(temp, 'jira.cjs')
  writeFileSync(jiraReader, reader)

  const config = source => ({
    source: source === 'github'
      ? { type: 'github', repository: 'owner/repo', label: 'crew-ready' }
      : { type: 'jira', project: 'ABC', status: 'Ready', command: [process.execPath, jiraReader] },
    task: { files: ['app.txt'], checks: [[process.execPath, '-e', '']], workflow: { mode: 'auto' } },
  })
  const crew = (...args) => {
    // Only a safety net: the CLI starts several processes and a loaded host is slow.
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: 'utf8', timeout: 60_000 })
    assert.ifError(result.error)
    assert.equal(result.signal, null)
    return result
  }
  return {
    bin, config, configPath, crew, git, root, env, temp,
    writeConfig: value => writeFileSync(configPath, JSON.stringify(value)),
    writeIssues: value => writeFileSync(snapshot, JSON.stringify(value)),
    calls: () => existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n') : [],
  }
}

function ok(result) {
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.stdout
}

test('queue labels only validated normalized inbox identities and preserves malformed rows', () => {
  const revision = 'a'.repeat(64)
  const runId = 'queue-' + 'b'.repeat(40)
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 40)
  const github = {
    id: 'github-' + hash(['github', 'owner/repo', 1]), revision, runId,
    task: { key: 'owner/repo#1', url: 'https://github.com/owner/repo/issues/1' }, status: 'review',
  }
  const jira = {
    id: 'jira-' + hash(['jira', 'https://jira.example.test', 'ABC-1']), revision, runId,
    task: { key: 'ABC-1', url: 'https://jira.example.test/browse/ABC-1' }, status: 'review',
  }
  const jiraPortal = { ...jira, task: { ...jira.task, url: 'https://jira.example.test/portal/requests/ABC-1' } }
  for (const row of [github, jira, jiraPortal]) {
    assert.equal(formatQueueRow(row), `${row.task.key} · ${row.id}@${revision.slice(0, 12)} · ${runId} · review`)
  }
  const malformed = [
    { ...github, id: 'github-' + 'c'.repeat(40) },
    { ...github, task: { ...github.task, key: 'OWNER/repo#1' } },
    { ...github, revision: 'short' },
    { id: 'manual', revision: 'v1', runId, status: 'ready' },
  ]
  for (const row of malformed) {
    assert.equal(formatQueueRow(row), `${row.id}@${row.revision} · ${runId} · ${row.status}`)
  }
})

for (const source of ['github', 'jira']) {
  test(source + ' inbox imports each revision once across CLI restarts', async t => {
    const f = fixture(t)
    f.writeConfig(f.config(source))
    const issues = criterion => source === 'github' ? [[{
      number: 1, title: 'Private issue title', state: 'open', labels: [{ name: 'crew-ready' }],
      html_url: 'https://github.com/owner/repo/issues/1', body: '## Acceptance criteria\n- ' + criterion,
    }]] : [{
      key: 'ABC-1', project: 'ABC', status: 'Ready', title: 'Private issue title',
      url: 'https://jira.example.test/browse/ABC-1', description: criterion,
    }]
    const inbox = () => ok(f.crew('inbox', f.configPath, '--once'))
    f.writeIssues([])
    assert.match(inbox(), /sin issues elegibles/)
    assert.deepEqual(f.calls(), [])

    const first = issues('First criterion')
    const issueUrl = source === 'github' ? first[0][0].html_url : first[0].url
    f.writeIssues(first)
    const output = inbox()
    assert.doesNotMatch(output, /Private issue title|First criterion/)
    assert.ok(!output.includes(issueUrl), output)
    const key = source === 'github' ? 'owner/repo#1' : 'ABC-1'
    assert.ok(output.includes('  plan  ' + key + ' · '))
    assert.ok(output.includes('  workflow-plan  ' + key + ' · Plan registrado'))
    const cycle = ['planner', 'worker', 'reviewer']
    assert.deepEqual(f.calls(), cycle)
    const firstStatus = ok(f.crew('queue', 'status'))
    assert.match(firstStatus, source === 'github'
      ? /^owner\/repo#1 · github-[a-f0-9]{40}@[a-f0-9]{12} · queue-[a-f0-9]{40} · review/m
      : /^ABC-1 · jira-[a-f0-9]{40}@[a-f0-9]{12} · queue-[a-f0-9]{40} · review/m)
    assert.doesNotMatch(firstStatus, /Private issue title|First criterion|https:\/\//)
    const runId = /^.* · (queue-[a-f0-9]{40}) · review/m.exec(firstStatus)[1]
    const directory = join(f.root, '.git', 'crew-runs')
    const { task, plan } = JSON.parse(readFileSync(join(directory, runId, 'state.json'), 'utf8'))
    assert.match(task.title, /^Issue title: Private issue title\n/)
    assert.ok(task.title.includes('Issue URL: ' + issueUrl))
    assert.deepEqual(task.workflow.criteria, ['First criterion'])
    assert.match(plan, /First criterion/)
    const queueDir = queueDirectory(directory)
    const queueStatePath = join(queueDir, 'state', 'state.json')
    const queue = JSON.parse(readFileSync(queueStatePath, 'utf8'))
    const { id: importedId, revision } = queue.manifest.tasks.find(entry => entry.runId === runId)
    const history = events(queueDir, runId)
    const reservation = history.find(event => event.type === 'queue-reserved')
    assert.equal(reservation.message, importedId + '@' + revision + ' · reserved · ' + queue.reserved[runId].base)
    const transition = runId + '  queue-reserved  ' + key + ' · ' + reservation.message
    assert.ok(output.includes(transition), output)
    assert.doesNotMatch(history.map(event => event.message).join('\n'), /Private issue title|First criterion|https:\/\//)
    assert.match(firstStatus, / · review/)
    f.writeIssues([])
    assert.match(inbox(), /sin issues elegibles/)
    assert.equal(ok(f.crew('queue', 'status')), firstStatus)
    assert.deepEqual(f.calls(), cycle)
    f.writeIssues(first)
    const replay = inbox()
    assert.match(replay, /revisiones ya registradas/)
    assert.doesNotMatch(replay, /Private issue title|First criterion/)
    assert.deepEqual(f.calls(), cycle)
    assert.equal(ok(f.crew('queue', 'status')), firstStatus)

    // Simulate a legacy definition before a new revision replaces its manifest entry.
    delete queue.definitions[runId].id
    delete queue.definitions[runId].revision
    writeFileSync(queueStatePath, JSON.stringify(queue))
    f.writeIssues(issues('Changed criterion'))
    inbox()
    assert.deepEqual(f.calls(), [...cycle, ...cycle])
    assert.notEqual(ok(f.crew('queue', 'status')), firstStatus)
    const assertSafeWatch = () => {
      const watch = ok(f.crew('watch', runId))
      assert.ok(watch.includes('  plan  ' + key + ' · '))
      assert.ok(watch.includes('  workflow-plan  ' + key + ' · Plan registrado'))
      assert.doesNotMatch(watch, /Private issue title|First criterion/)
      assert.ok(!watch.includes(issueUrl), watch)
    }
    assertSafeWatch()

    const watcher = spawn(process.execPath, [cli, 'watch'], {
      cwd: f.root, env: f.env, stdio: ['ignore', 'pipe', 'pipe'],
    })
    const closed = once(watcher, 'close')
    t.after(async () => {
      watcher.kill('SIGKILL')
      await closed
    })
    let watched = ''
    let stderr = ''
    watcher.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
    watcher.stdout.setEncoding('utf8').on('data', chunk => {
      watched += chunk
      if (watched.includes(transition)) watcher.kill()
    })
    const timeout = setTimeout(() => watcher.kill(), 10_000)
    try {
      assert.deepEqual(await closed, [null, 'SIGTERM'], stderr)
      assert.ok(watched.includes(transition), watched)
      assert.doesNotMatch(watched, /Private issue title|First criterion/)
      assert.ok(!watched.includes(issueUrl), watched)
    } finally {
      clearTimeout(timeout)
    }
    // The run's persisted definition suffices even without a reservation event log.
    rmSync(join(queueDir, runId + '.jsonl'))
    assertSafeWatch()
    // Simulate a revision already superseded when Crew is upgraded.
    const superseded = JSON.parse(readFileSync(queueStatePath, 'utf8'))
    assert.ok(!superseded.manifest.tasks.some(entry => entry.runId === runId))
    superseded.definitions[runId] = queue.definitions[runId]
    writeFileSync(queueStatePath, JSON.stringify(superseded))
    assertSafeWatch()
    const details = ok(f.crew('watch', runId, '--details'))
    assert.ok(details.includes('Private issue title'))
    assert.ok(details.includes(issueUrl))
    assert.match(details, /Update app.txt\n    First criterion/)
    f.writeIssues(first)
    inbox()
    assert.deepEqual(f.calls(), [...cycle, ...cycle])
    assert.equal(ok(f.crew('queue', 'status')), firstStatus)
  })
}

test('a supervised inbox run reveals private plans and findings only on demand', t => {
  const f = fixture(t)
  const config = f.config('jira')
  config.task.workflow = { mode: 'supervised', maxAttempts: 1 }
  f.env.INBOX_REJECT = '1'
  f.writeConfig(config)
  f.writeIssues([{
    key: 'ABC-1', project: 'ABC', status: 'Ready', title: 'Private issue title',
    url: 'https://jira.example.test/browse/ABC-1', description: 'First criterion',
  }])

  const privateText = /Private issue title|First criterion|jira\.example\.test/
  const intake = ok(f.crew('inbox', f.configPath, '--once'))
  assert.doesNotMatch(intake, privateText)
  assert.deepEqual(f.calls(), ['planner'])
  const status = ok(f.crew('queue', 'status'))
  const runId = /^ABC-1 .* · (queue-[a-f0-9]{40}) · awaiting-approval/m.exec(status)?.[1]
  assert.ok(runId, status)
  assert.match(ok(f.crew('watch', runId, '--details')), /Update app.txt\n    First criterion/)

  const instruction = 'Private steering instruction'
  const steering = ok(f.crew('steer', runId, instruction))
  const routineWatch = ok(f.crew('watch', runId))
  for (const output of [steering, routineWatch]) {
    assert.match(output, /steered  ABC-1 · Instrucción registrada/)
    assert.ok(!output.includes(instruction), output)
  }
  assert.ok(ok(f.crew('watch', runId, '--details')).includes('steered  ' + instruction))
  const history = events(join(f.root, '.git', 'crew-runs'), runId)
  assert.equal(history.find(event => event.type === 'steered')?.instruction, instruction)

  const approval = f.crew('approve', runId)
  assert.equal(approval.status, 1, approval.stdout + approval.stderr)
  assert.deepEqual(f.calls(), ['planner', 'worker', 'reviewer'])
  const safeFinding = /review-verdict  .*changes-requested · app\.txt:1/
  const replay = ok(f.crew('watch', runId))
  for (const output of [approval.stdout, replay]) {
    assert.match(output, safeFinding)
    assert.doesNotMatch(output, privateText)
  }
  assert.match(ok(f.crew('watch', runId, '--details')), /app\.txt:1 · Private issue title and First criterion/)
  const review = events(join(f.root, '.git', 'crew-runs'), runId).find(event => event.type === 'review-verdict')
  assert.deepEqual(review.findings, [
    { path: 'app.txt', line: 1, message: 'Private issue title and First criterion' },
  ])

  const localTask = join(f.temp, 'local.json')
  writeFileSync(localTask, JSON.stringify({
    ...config.task, id: 'local-task', title: 'Local task title',
    workflow: { ...config.task.workflow, criteria: ['First criterion'] },
  }))
  assert.match(ok(f.crew('run', localTask)), /Local task title/)
  assert.match(ok(f.crew('watch', 'local-task')), /Update app.txt\n    First criterion/)

  const manifest = join(f.temp, 'manual.json')
  writeFileSync(manifest, JSON.stringify({ tasks: [{
    id: 'manual', revision: 'v1',
    task: {
      ...config.task, title: 'Issue title: Manual task', key: 'ABC-1',
      url: 'https://jira.example.test/browse/ABC-1',
      workflow: { ...config.task.workflow, criteria: ['First criterion'] },
    },
  }] }))
  const manual = ok(f.crew('queue', 'run', manifest, '--once'))
  const manualId = /^manual@v1 · (queue-[a-f0-9]{40}) · awaiting-approval/m.exec(ok(f.crew('queue', 'status')))?.[1]
  assert.ok(manualId)
  assert.match(manual, /Issue title: Manual task/)
  assert.match(ok(f.crew('watch', manualId)), /Update app.txt\n    First criterion/)
  const manualApproval = f.crew('approve', manualId)
  assert.equal(manualApproval.status, 1, manualApproval.stdout + manualApproval.stderr)
  assert.match(manualApproval.stdout, /app\.txt:1 · Private issue title and First criterion/)
  assert.match(ok(f.crew('watch', manualId)), /app\.txt:1 · Private issue title and First criterion/)

  const queueStatePath = join(f.root, '.git', 'crew-queue', 'state', 'state.json')
  const queue = JSON.parse(readFileSync(queueStatePath, 'utf8'))
  assert.ok(!queue.manifest.tasks.some(entry => entry.runId === runId))
  delete queue.definitions[runId].id
  delete queue.definitions[runId].revision
  writeFileSync(queueStatePath, JSON.stringify(queue))
  const historical = ok(f.crew('watch', runId))
  assert.match(historical, /review-verdict  ABC-1 · changes-requested · app\.txt:1/)
  assert.doesNotMatch(historical, privateText)
  assert.match(ok(f.crew('watch', runId, '--details')), /app\.txt:1 · Private issue title and First criterion/)
})

test('an inbox definition cannot redact a standalone run that the queue never reserved', t => {
  const f = fixture(t)
  const config = f.config('jira')
  const issues = [{
    key: 'ABC-1', project: 'ABC', status: 'Ready', title: 'Imported title',
    url: 'https://jira.example.test/browse/ABC-1', description: 'First criterion',
  }]
  config.source.command = [process.execPath, '-p', JSON.stringify(JSON.stringify(issues))]
  f.writeConfig(config)
  const [{ id, revision }] = readInbox(f.root, config)
  const runId = queueRunId(id, revision)
  const localTask = join(f.temp, 'local.json')
  writeFileSync(localTask, JSON.stringify({
    ...config.task, id: runId, title: 'Standalone task title',
    workflow: { mode: 'supervised', criteria: ['First criterion'] },
  }))
  ok(f.crew('run', localTask))

  ok(f.crew('inbox', f.configPath, '--once'))
  const status = ok(f.crew('queue', 'status'))
  assert.match(status, /^ABC-1 .* · intervention · El ID de ejecución ya existe fuera de la cola/m)
  const queue = JSON.parse(readFileSync(join(f.root, '.git', 'crew-queue', 'state', 'state.json'), 'utf8'))
  assert.ok(queue.definitions[runId])
  assert.equal(queue.reserved[runId], undefined)

  const instruction = 'Standalone steering instruction'
  assert.ok(ok(f.crew('steer', runId, instruction)).includes('steered  ' + instruction))
  const watch = ok(f.crew('watch', runId))
  assert.match(watch, /plan  Standalone task title/)
  assert.match(watch, /workflow-plan  Update app.txt\n    First criterion/)
  assert.ok(watch.includes('steered  ' + instruction))
})

test('inbox help, strict arguments and invalid config do not start providers', t => {
  const f = fixture(t)
  assert.match(ok(f.crew('--help')), /inbox <proyecto\.json> \[--once\]/)
  for (const args of [[], ['--once'], [f.configPath, '--other'], [f.configPath, '--once', 'extra']]) {
    const result = f.crew('inbox', ...args)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Uso inválido/)
  }
  writeFileSync(f.configPath, '{"secret":"PRIVATE_VALUE",')
  const malformed = f.crew('inbox', f.configPath, '--once')
  assert.equal(malformed.status, 1)
  assert.match(malformed.stderr, /JSON de configuración inválido/)
  assert.doesNotMatch(malformed.stderr, /PRIVATE_VALUE/)

  const config = f.config('jira')
  config.task = null
  f.writeConfig(config)
  const invalid = f.crew('inbox', f.configPath, '--once')
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /invalid task policy/)
  assert.deepEqual(f.calls(), [])
})

test('inbox switches from a manual HEAD base and keeps retained runs on their original branch', t => {
  const f = fixture(t)
  f.git('config', 'user.name', 'Crew fixture')
  f.git('config', 'user.email', 'crew@example.test')
  f.git('config', 'commit.gpgSign', 'false')
  const main = f.git('rev-parse', 'HEAD').trim()
  const manifest = join(f.temp, 'queue.json')
  const task = { ...f.config('jira').task, title: 'Update app', workflow: { mode: 'auto', criteria: ['Update app.txt'] } }
  const tasks = [
    { id: 'manual', revision: 'v1', task },
    { id: 'waiting', revision: 'v1', task, dependsOn: ['manual'] },
  ]
  writeFileSync(manifest, JSON.stringify({ tasks }))
  ok(f.crew('queue', 'run', manifest, '--once'))
  const cycle = ['planner', 'worker', 'reviewer']
  assert.deepEqual(f.calls(), cycle)
  const status = () => ok(f.crew('queue', 'status'))
  const runId = /^manual@v1 · (queue-\w+) · review/m.exec(status())[1]
  const readRun = id => JSON.parse(readFileSync(join(f.root, '.git', 'crew-runs', id, 'state.json'), 'utf8'))
  const { workspace, outcome } = readRun(runId)
  f.git('-C', workspace.cwd, 'add', 'app.txt')
  const tree = f.git('-C', workspace.cwd, 'write-tree').trim()
  assert.equal(tree, outcome.candidate.tree)
  const reviewed = f.git('commit-tree', tree, '-p', main, '-m', 'Integrate reviewed change').trim()
  f.git('switch', '-c', 'inbox')
  f.git('commit', '--allow-empty', '-m', 'Separate inbox base')
  const inboxBase = f.git('rev-parse', 'HEAD').trim()
  f.writeConfig(f.config('jira'))
  const issue = key => ({
    key, project: 'ABC', status: 'Ready', title: 'Update app',
    url: 'https://jira.example.test/browse/' + key, description: 'Update app.txt',
  })
  const inbox = () => ok(f.crew('inbox', f.configPath, '--once'))
  f.writeIssues([issue('ABC-1')])
  inbox()
  const firstRun = /^ABC-1 · jira-[a-f0-9]{40}@[a-f0-9]{12} · (queue-[a-f0-9]{40}) · review/m.exec(status())[1]
  assert.equal(readRun(firstRun).workspace.base, inboxBase)

  // A reviewed commit on the inbox branch alone cannot satisfy local acceptance.
  f.git('update-ref', 'refs/heads/inbox', reviewed, inboxBase)
  const accept = () => f.crew('queue', 'accept', 'manual', reviewed)
  const rejected = accept()
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr, /estar en la base seleccionada/)
  f.git('update-ref', 'refs/heads/inbox', inboxBase, reviewed)
  f.git('update-ref', 'refs/heads/main', reviewed, main)
  ok(accept())
  assert.match(status(), /^manual@v1 · queue-\w+ · accepted/m)
  assert.match(status(), /^waiting@v1 · queue-\w+ · blocked · Dependencias pendientes en la base: manual$/m)

  f.writeIssues([issue('ABC-2')])
  inbox()
  const rows = status()
  const inboxRuns = [...rows.matchAll(/^ABC-[12] · jira-[a-f0-9]{40}@[a-f0-9]{12} · (queue-[a-f0-9]{40}) · review/gm)].map(match => match[1])
  assert.equal(inboxRuns.length, 2)
  assert.equal(readRun(inboxRuns.find(id => id !== firstRun)).workspace.base, inboxBase)
  assert.match(rows, /^waiting@v1 · queue-\w+ · blocked/m)
  assert.match(rows, /^manual@v1 · queue-\w+ · accepted/m)
  assert.deepEqual(f.calls(), [...cycle, ...cycle, ...cycle])

  const dependent = { ...tasks[1], id: 'dependent' }
  writeFileSync(manifest, JSON.stringify({ base: 'refs/heads/inbox', tasks: [tasks[0], dependent] }))
  const run = () => ok(f.crew('queue', 'run', manifest, '--once'))
  run()
  const dependentRun = queueRunId(dependent.id, dependent.revision)
  assert.match(status(), /^dependent@v1 · queue-\w+ · blocked/m)
  assert.match(status(), /^manual@v1 · queue-\w+ · accepted/m)
  assert.equal(existsSync(join(f.root, '.git', 'crew-runs', dependentRun, 'state.json')), false)
  assert.deepEqual(f.calls(), [...cycle, ...cycle, ...cycle])

  f.git('switch', 'main')
  f.git('branch', '-D', 'inbox')
  const withoutBase = status()
  assert.match(withoutBase, /^manual@v1 · queue-\w+ · accepted/m)
  assert.match(withoutBase, /^dependent@v1 · queue-\w+ · blocked · La base seleccionada no apunta a un commit válido$/m)

  f.git('switch', '-c', 'inbox', inboxBase)
  f.git('merge', '--no-edit', 'main')
  const synced = f.git('rev-parse', 'HEAD').trim()
  assert.match(status(), /^dependent@v1 · queue-\w+ · ready$/m)
  run()
  assert.equal(readRun(dependentRun).workspace.base, synced)
  assert.deepEqual(f.calls(), [...cycle, ...cycle, ...cycle, ...cycle])
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  test('polling inbox exits cleanly on ' + signal, { timeout: 10_000 }, async t => {
    const f = fixture(t)
    f.writeConfig(f.config('jira'))
    f.writeIssues([])
    const child = spawn(process.execPath, [cli, 'inbox', f.configPath], {
      cwd: f.root, env: f.env, stdio: ['ignore', 'pipe', 'pipe'],
    })
    const closed = once(child, 'close')
    t.after(async () => {
      child.kill('SIGKILL')
      await closed
    })
    let stdout = ''
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk
      if (stdout.includes('sin issues elegibles')) child.kill(signal)
    })
    assert.deepEqual(await closed, [0, null], stderr)
    assert.match(stdout, /sin issues elegibles/)
    assert.deepEqual(f.calls(), [])
  })
}

test('shutdown during a workflow lets the complete queue cycle settle',
  { timeout: 120_000 }, async t => {
    const f = fixture(t)
    const gate = join(f.root, '..', 'release-worker')
    f.writeConfig(f.config('jira'))
    const issues = ['ABC-1', 'ABC-2'].map(key => ({
      key, project: 'ABC', status: 'Ready', title: 'Implement change',
      url: 'https://jira.example.test/browse/' + key, description: 'Update app.txt',
    }))
    f.writeIssues(issues)
    const child = spawn(process.execPath, [cli, 'inbox', f.configPath], {
      cwd: f.root, env: { ...f.env, INBOX_GATE: gate }, stdio: ['ignore', 'ignore', 'pipe'],
    })
    const closed = once(child, 'close')
    try {
      let stderr = ''
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
      for (const deadline = Date.now() + 60_000; !f.calls().includes('worker') &&
        child.exitCode === null && child.signalCode === null && Date.now() < deadline;) await delay(25)
      assert.deepEqual(f.calls(), ['planner', 'worker'], stderr)
      assert.equal(child.kill('SIGTERM'), true)
      await delay(100)
      writeFileSync(gate, '')
      assert.deepEqual(await closed, [0, null], stderr)
      const cycle = ['planner', 'worker', 'reviewer']
      assert.deepEqual(f.calls(), cycle)
      const status = ok(f.crew('queue', 'status'))
      const rows = status.trim().split('\n')
      assert.equal(rows.length, 2, status)
      assert.match(rows[0], /^ABC-1 · jira-[a-f0-9]{40}@[a-f0-9]{12} · queue-[a-f0-9]{40} · review · Requiere crew queue accept$/)
      assert.match(rows[1], /^ABC-2 · jira-[a-f0-9]{40}@[a-f0-9]{12} · queue-[a-f0-9]{40} · ready$/)
      f.writeIssues([issues[0]])
      ok(f.crew('inbox', f.configPath, '--once'))
      assert.deepEqual(f.calls(), cycle)
      assert.equal(ok(f.crew('queue', 'status')), status)
      f.writeIssues([])
      assert.match(ok(f.crew('inbox', f.configPath, '--once')), /sin issues elegibles/)
      assert.deepEqual(f.calls(), cycle)
      assert.equal(ok(f.crew('queue', 'status')), status)

      f.writeIssues(issues)
      ok(f.crew('inbox', f.configPath, '--once'))
      assert.deepEqual(f.calls(), [...cycle, ...cycle])
      const finalRows = ok(f.crew('queue', 'status')).trim().split('\n')
      assert.equal(finalRows.length, 2)
      for (const row of finalRows) assert.match(row, /^ABC-[12] · jira-[a-f0-9]{40}@[a-f0-9]{12} · queue-[a-f0-9]{40} · review · Requiere crew queue accept$/)
    } finally {
      writeFileSync(gate, '')
      child.kill()
      await closed
    }
  })

test('inbox retains and refreshes a PR after its issue loses eligibility', t => {
  const f = fixture(t)
  f.env.INBOX_DELIVERY = f.temp
  f.git('config', 'user.name', 'Crew fixture')
  f.git('config', 'user.email', 'crew@example.test')
  f.git('clone', '--bare', f.root, join(f.temp, 'remote'))
  f.git('remote', 'add', 'origin', 'git@github.com:owner/repo.git')
  const script = (name, code) => writeFakeCli(join(f.bin, name), code)
  script('ssh', String.raw`
    const { spawnSync } = require('node:child_process')
    const args = process.argv.slice(2)
    const match = /^(git-upload-pack|git-receive-pack) '\/?owner\/repo\.git'$/.exec(args.at(-1))
    if (!match || !args.includes('git@github.com')) process.exit(1)
    const dir = process.env.INBOX_DELIVERY
    process.exit(spawnSync(match[1], [dir + '/remote'], { stdio: 'inherit' }).status ?? 1)
  `)
  script('gh', String.raw`
    const fs = require('node:fs')
    const { execFileSync } = require('node:child_process')
    const dir = process.env.INBOX_DELIVERY
    const file = dir + '/pr.json'
    const args = process.argv.slice(2)
    if (args[0] === 'api' && args.at(-1).startsWith('repos/owner/repo/issues?')) {
      return process.stdout.write(fs.readFileSync(process.env.INBOX_SNAPSHOT))
    }
    const emit = value => console.log(JSON.stringify(value))
    const repo = { full_name: 'owner/repo' }
    const existing = fs.existsSync(file) && JSON.parse(fs.readFileSync(file))
    const remoteSha = ref => execFileSync('git', ['-C', dir + '/remote', 'rev-parse', ref], { encoding: 'utf8' }).trim()
    if (args[0] === 'pr' && args[1] === 'view' && args[2] === '1' && existing) {
      return emit({
        url: existing.html_url, headRefOid: existing.head.sha, headRefName: existing.head.ref,
        baseRefName: 'main', baseRefOid: remoteSha('refs/heads/main'),
        headRepository: { nameWithOwner: 'owner/repo' }, isCrossRepository: false,
        state: fs.existsSync(dir + '/merged') ? 'MERGED' : 'OPEN', isDraft: false, mergeable: 'MERGEABLE',
        mergeCommit: fs.existsSync(dir + '/merged') ? { oid: existing.head.sha } : null,
        mergedBy: fs.existsSync(dir + '/merged')
          ? { id: 'user-id', is_bot: false, login: 'operator', name: '' } : null,
        statusCheckRollup: fs.existsSync(dir + '/passed') ?
          [{ __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' }] : [],
      })
    }
    if (args[0] !== 'api' || !args.includes('github.com')) process.exit(1)
    if (args.includes('repos/owner/repo') && args.includes('GET')) return emit(repo)
    if (!args.includes('repos/owner/repo/pulls') || !args.includes('base=main')) process.exit(1)
    if (args.includes('GET')) return emit(existing ? [[existing]] : [[]])
    if (!args.includes('POST') || existing) process.exit(1)
    const ref = args.find(arg => arg.startsWith('head=')).slice(5)
    const pr = { number: 1, html_url: 'https://github.com/owner/repo/pull/1',
      base: { ref: 'main', repo }, head: { ref, repo, sha: remoteSha('refs/heads/' + ref) } }
    fs.writeFileSync(file, JSON.stringify(pr))
    emit(pr)
  `)
  const config = f.config('github')
  config.task.delivery = { repository: 'owner/repo', base: 'main', title: 'Update app', requiredChecks: ['build'] }
  f.writeConfig(config)
  const issue = (number, labels) => ({
    number, state: 'open', labels, title: 'Update app',
    html_url: 'https://github.com/owner/repo/issues/' + number,
    body: '## Acceptance criteria\n- Update app.txt',
  })
  const ready = [{ name: 'crew-ready' }]
  f.writeIssues([[issue(1, ready)]])
  const inbox = () => ok(f.crew('inbox', f.configPath, '--once'))
  inbox()
  const initial = ok(f.crew('queue', 'status'))
  assert.match(initial, /^owner\/repo#1 · github-[a-f0-9]{40}@[a-f0-9]{12} · queue-[a-f0-9]{40} · .*CI: pending.*https:\/\/github.com\/owner\/repo\/pull\/1$/m)
  const runId = initial.split(' · ')[2]
  const statePath = join(f.root, '.git', 'crew-runs', runId, 'state.json')
  f.git('switch', '-c', 'inbox')
  f.git('commit', '--allow-empty', '-m', 'Separate inbox base')
  f.writeConfig(f.config('github'))
  f.writeIssues([[issue(1, []), issue(2, ready)]])
  inbox()
  const rows = ok(f.crew('queue', 'status')).trim().split('\n')
  assert.equal(rows.length, 2)
  assert.match(rows[0], /^owner\/repo#2 · github-[a-f0-9]{40}@[a-f0-9]{12} · queue-[a-f0-9]{40} · review · Requiere crew queue accept$/)
  assert.equal(rows[1], initial.trim())

  f.writeIssues([])
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).publication.ci, 'pending')
  writeFileSync(join(f.temp, 'passed'), '')
  assert.match(inbox(), /sin issues elegibles/)
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).publication.ci, 'passed')
  const { delivery: { sha } } = JSON.parse(readFileSync(statePath, 'utf8'))
  writeFileSync(join(f.temp, 'merged'), '')
  assert.match(ok(f.crew('queue', 'status')), /El merge aún no está verificado/)
  f.git('update-ref', 'refs/heads/main', sha)
  const merged = ok(f.crew('queue', 'status'))
  assert.match(merged, / · merged · CI: passed · Merge verificado\./)
  assert.doesNotMatch(merged, /El merge aún no está verificado/)
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).publication.humanMergeVerified, true)
  const cycle = ['planner', 'worker', 'reviewer']
  assert.deepEqual(f.calls(), [...cycle, ...cycle])

  const directory = join(f.root, '.git', 'crew-runs')
  const queueState = JSON.parse(readFileSync(join(queueDirectory(directory), 'state', 'state.json'), 'utf8'))
  const { id, revision, task: { id: _runId, ...task } } =
    queueState.manifest.tasks.find(entry => entry.runId === runId)
  const manifest = join(f.temp, 'queue.json')
  writeFileSync(manifest, JSON.stringify({
    base: 'refs/heads/inbox',
    tasks: [
      { id, revision, task },
      { id: 'dependent', revision: 'v1', dependsOn: [id], task: {
        title: 'Update app after merge', files: ['app.txt'], checks: task.checks,
      } },
    ],
  }))
  const run = () => ok(f.crew('queue', 'run', manifest, '--once'))
  const dependent = queueRunId('dependent', 'v1')
  const dependentState = join(directory, dependent, 'state.json')
  run()
  const blocked = ok(f.crew('queue', 'status'))
  assert.match(blocked, / · merged · CI: passed · Merge verificado\./)
  assert.match(blocked, /^dependent@v1 · queue-\w+ · blocked/m)
  assert.equal(existsSync(dependentState), false)
  assert.deepEqual(f.calls(), [...cycle, ...cycle])

  f.git('merge', '--no-edit', 'main')
  assert.match(ok(f.crew('queue', 'status')), /^dependent@v1 · queue-\w+ · ready$/m)
  run()
  assert.equal(JSON.parse(readFileSync(dependentState, 'utf8')).workspace.base, f.git('rev-parse', 'HEAD').trim())
  assert.deepEqual(f.calls(), [...cycle, ...cycle, 'worker'])
})
