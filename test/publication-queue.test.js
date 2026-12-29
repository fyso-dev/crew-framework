import { assert, createHash, dirname, existsSync, fixture, join, mkdirSync, once, readFileSync, renameSync, rmSync, spawn, spawnSync, task, delivery, delay, test, writeFileSync, resolveTask } from '../test-support/publication.js'

test('queue runs independent tasks during CI and keeps dependents blocked before merge', t => {
  const f = fixture(t)
  const local = { ...task, workflow: undefined }
  const manifest = f.json('queue.json', { tasks: [
    { id: 'first', revision: 'v1', priority: 10, task: { ...task, id: 'first', delivery } },
    { id: 'dependent', revision: 'v1', dependsOn: ['first'], task: { ...local, id: 'dependent' } },
    { id: 'independent', revision: 'v1', task: { ...local, id: 'independent' } },
  ] })
  const run = f.crew('queue', 'run', manifest, '--once')
  assert.equal(run.status, 0, run.stdout + run.stderr)
  const status = () => {
    const result = f.crew('queue', 'status')
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  assert.match(status(), /first@v1.*pending.*CI: pending.*https:\/\/github.com\/owner\/repo\/pull\/1/)
  assert.match(status(), /^dependent@v1.*blocked/m)
  assert.match(status(), /independent@v1.*review/)
  f.mark('passed')
  assert.match(status(), /first@v1.*ready.*CI: passed/)
  assert.match(status(), /^dependent@v1.*blocked/m)
  f.mark('merged')
  assert.match(status(), /first@v1.*merged.*base local/)
  assert.match(status(), /^dependent@v1.*blocked/m)
  const { head } = JSON.parse(f.read('pr.json'))
  f.git('merge', '--ff-only', head.sha)
  assert.match(status(), /^dependent@v1.*ready/m)
  assert.equal(f.read('pushes'), 'push\n')
})

test('queue requires the approved tree, pinned parents, PR identity, and green CI on the local base', t => {
  const f = fixture(t)
  const manifest = f.json('queue.json', { tasks: [
    { id: 'first', revision: 'v1', task: { ...task, id: 'first', delivery } },
    { id: 'dependent', revision: 'v1', dependsOn: ['first'],
      task: { ...task, id: 'dependent', workflow: undefined } },
  ] })
  const run = f.crew('queue', 'run', manifest, '--once')
  assert.equal(run.status, 0, run.stdout + run.stderr)
  const { head } = JSON.parse(f.read('pr.json'))
  const base = f.git('rev-parse', 'main')
  const tree = f.git('rev-parse', head.sha + '^{tree}')
  const wrongTree = f.git('commit-tree', base + '^{tree}', '-p', base, '-m', 'Wrong tree')
  const wrongFirstParent = f.git('commit-tree', tree, '-p', wrongTree, '-m', 'Wrong first parent')
  const wrongSecondParent = f.git('commit-tree', tree, '-p', base, '-p', wrongTree, '-m', 'Wrong second parent')
  const merge = f.git('commit-tree', tree, '-p', base, '-p', head.sha, '-m', 'Approved merge')
  const runId = head.ref.slice('crew/'.length)
  const status = (inspection, expectedExit = 0) => {
    f.json('inspection.json', { merge, conclusion: 'SUCCESS', ...inspection })
    const refresh = f.crew('publish', runId)
    assert.equal(refresh.status, expectedExit, refresh.stdout + refresh.stderr)
    const result = f.crew('queue', 'status')
    assert.equal(result.status, 0, result.stdout + result.stderr)
    return result.stdout
  }
  const blocked = (inspection, publication, label, expectedExit = 0) => {
    const output = status(inspection, expectedExit)
    assert.match(output, publication, label)
    assert.match(output, /^dependent@v1.*blocked/m, label)
  }
  const greenMerge = /first@v1.*merged.*CI: passed.*base local/
  f.mark('merged')
  blocked({ merge: 'f'.repeat(40) }, greenMerge, 'missing merge object')
  blocked({}, greenMerge, 'merge exists outside the selected base')

  // Put the reported commits on main before checking their individual proofs.
  const tip = f.git('commit-tree', tree, '-p', merge, '-p', wrongFirstParent,
    '-p', wrongSecondParent, '-m', 'Later integration')
  f.git('merge', '--ff-only', tip)
  blocked({ merge: wrongTree }, greenMerge, 'wrong tree')
  blocked({ merge: wrongFirstParent }, greenMerge, 'wrong first parent')
  blocked({ merge: wrongSecondParent }, greenMerge, 'wrong second parent')
  blocked({ head: base }, /first@v1.*blocked.*identidad/, 'wrong PR head', 1)
  blocked({ base: 'other' }, /first@v1.*blocked.*identidad/, 'wrong PR base', 1)
  for (const [inspection, ci, label] of [
    [{ conclusion: null, checkStatus: 'IN_PROGRESS' }, 'pending', 'pending required CI'],
    [{ conclusion: null }, 'pending', 'missing required CI'],
    [{ conclusion: 'FAILURE' }, 'failed', 'failed required CI'],
  ]) {
    const output = status(inspection)
    assert.match(output, new RegExp('^first@v1.*merged.*CI: ' + ci + '.*CI debe estar aprobada', 'm'), label)
    assert.ok(output.includes('crew publish ' + runId + '.'), label)
    assert.match(output, /^dependent@v1.*blocked/m, label)
  }
  blocked({ mergedBy: null }, /first@v1.*blocked.*cuenta humana/, 'missing merge actor', 1)
  blocked({ mergedBy: { login: 'automation[bot]', is_bot: false } },
    /first@v1.*blocked.*cuenta humana/, 'bot login', 1)
  assert.match(status({}), /^dependent@v1.*ready/m)
  assert.equal(f.state(runId).publication.humanMergeVerified, true)
  assert.equal(f.state(runId).publication.mergedBy, undefined)

  const cached = f.state(runId)
  delete cached.publication.humanMergeVerified
  writeFileSync(f.stateFile(runId), JSON.stringify(cached))
  const stale = f.crew('queue', 'status')
  assert.equal(stale.status, 0, stale.stdout + stale.stderr)
  assert.match(stale.stdout, /^dependent@v1.*blocked/m)
  assert.match(stale.stdout, /Falta verificar quién hizo el merge/)
  assert.match(status({}), /^dependent@v1.*ready/m)
  assert.equal(f.state(runId).publication.humanMergeVerified, true)

  assert.match(status({ conclusion: null }), /^dependent@v1.*blocked/m)
  const edited = f.state(runId)
  assert.equal(edited.publication.ci, 'pending')
  edited.publication.ci = 'passed'
  writeFileSync(f.stateFile(runId), JSON.stringify(edited))
  const calls = f.read('github-calls')
  const blockedByInspection = () => {
    const result = f.crew('queue', 'status')
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /^dependent@v1.*blocked/m)
    assert.ok(result.stdout.includes('crew publish ' + runId + '.'))
  }
  blockedByInspection()
  assert.equal(f.read('github-calls'), calls)
  assert.match(status({}), /^dependent@v1.*ready/m)
  assert.deepEqual(f.state(runId).publication, edited.publication)

  const journal = f.historyFile(runId)
  const historical = readFileSync(journal, 'utf8').trimEnd().split('\n')
    .filter(line => JSON.parse(line).type !== 'publication-inspection')
  writeFileSync(journal, historical.join('\n') + '\n')
  blockedByInspection()
  assert.match(status({}), /^dependent@v1.*ready/m)
  assert.deepEqual(f.state(runId).publication, edited.publication)
})

test('publish pins every delivery field to the original plan before accessing GitHub', t => {
  const f = fixture(t)
  f.mark('fail-post')
  const run = f.crew('run', f.json('task.json', { ...task, delivery }))
  assert.equal(run.status, 1, run.stdout + run.stderr)
  const state = f.state()
  const calls = f.read('github-calls')
  for (const change of [{ repository: 'other/repo' }, { base: 'other' },
    { title: 'Different title' }, { requiredChecks: [] }]) {
    writeFileSync(f.stateFile(task.id), JSON.stringify({
      ...state, task: { ...state.task, delivery: { ...delivery, ...change } },
    }))
    const result = f.crew('publish', task.id)
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.match(result.stdout, /original task delivery authorization/)
    assert.equal(f.read('github-calls'), calls)
  }
})

test('a locally reviewed task cannot opt into delivery retroactively', t => {
  const f = fixture(t)
  const run = f.crew('run', f.json('task.json', task))
  assert.equal(run.status, 0, run.stdout + run.stderr)
  const local = f.crew('publish', task.id)
  assert.equal(local.status, 1)
  assert.match(local.stderr, /no tiene una entrega revisada/)
  const state = f.state()
  state.task.delivery = delivery
  writeFileSync(f.stateFile(task.id), JSON.stringify(state))
  const result = f.crew('publish', task.id)
  assert.equal(result.status, 1)
  assert.match(result.stdout, /original task delivery authorization/)
  assert.equal(f.exists('github-calls'), false)
})

test('queue schedules a newly eligible task while a GitHub inspection is in flight', async t => {
  const f = fixture(t)
  const local = { ...task, workflow: undefined }
  const manifest = f.json('queue.json', { tasks: [
    { id: 'published', revision: 'v1', priority: 10, task: { ...task, id: 'published', delivery } },
    { id: 'local', revision: 'v1', task: { ...local, id: 'local' } },
    { id: 'next', revision: 'v1', dependsOn: ['local'], task: { ...local, id: 'next' } },
  ] })
  const first = f.crew('queue', 'run', manifest, '--once')
  assert.equal(first.status, 0, first.stdout + first.stderr)
  const id = name => 'queue-' + createHash('sha256').update(JSON.stringify([name, 'v1'])).digest('hex').slice(0, 40)
  const published = f.state(id('published'))
  published.publicationCheckedAt = 0
  writeFileSync(f.stateFile(id('published')), JSON.stringify(published))
  const { workspace } = f.state(id('local'))
  f.git('-C', workspace.cwd, 'add', 'app.txt')
  const tree = f.git('-C', workspace.cwd, 'write-tree')
  const sha = f.git('commit-tree', tree, '-p', workspace.base, '-m', 'Integrate local task')
  f.git('merge', '--ff-only', sha)

  f.mark('hold-view')
  const child = f.start('queue', 'run', manifest)
  child.stdout.resume()
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data })
  const closed = once(child, 'close', { signal: AbortSignal.timeout(45_000) })
  closed.catch(() => {})
  const waitFor = async condition => {
    for (let i = 0; i < 100 && !condition() && child.exitCode === null; i++) await delay(50)
    assert.ok(condition(), stderr)
  }
  try {
    await waitFor(() => f.exists('view-started'))
    let accepted = f.crew('queue', 'accept', 'local', sha)
    for (let i = 0; i < 5 && /otro proceso supervisándola/.test(accepted.stderr); i++) {
      await delay(80)
      accepted = f.crew('queue', 'accept', 'local', sha)
    }
    assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr)
    const next = id('next')
    await waitFor(() => existsSync(f.stateFile(next)) &&
      ['review', 'failed'].includes(f.state(next).phase))
    assert.equal(f.exists('view-finished'), false)
  } finally {
    f.mark('release-view')
    for (let i = 0; i < 100 && !f.exists('view-finished') && child.exitCode === null; i++) await delay(50)
    child.kill()
    await closed
  }
})

test('queue finishes an independent task while the first inspection of a new PR is held', async t => {
  const f = fixture(t)
  const manifest = f.json('queue.json', { tasks: [
    { id: 'published', revision: 'v1', priority: 10, task: { ...task, id: 'published', delivery } },
    { id: 'independent', revision: 'v1', task: { ...task, id: 'independent', workflow: undefined } },
  ] })
  const id = name => 'queue-' + createHash('sha256').update(JSON.stringify([name, 'v1'])).digest('hex').slice(0, 40)
  f.mark('hold-view')
  const child = f.start('queue', 'run', manifest, '--once')
  let output = ''
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', data => { output += data })
  }
  const closed = once(child, 'close')
  const waitFor = async (condition, timeout) => {
    const deadline = Date.now() + timeout
    while (!condition() && child.exitCode === null && Date.now() < deadline) await delay(50)
    assert.ok(condition(), output)
  }
  try {
    await waitFor(() => f.exists('view-started'), 30_000)
    const published = f.state(id('published'))
    assert.equal(published.publication.stage, 'published')
    assert.equal(published.delivery.pr.number, 1)
    const independent = id('independent')
    await waitFor(() => existsSync(f.stateFile(independent)) &&
      f.state(independent).phase === 'review', 8_000)
    assert.equal(f.exists('view-finished'), false)
    f.mark('release-view')
    const [code] = await closed
    assert.equal(code, 0, output)
    assert.equal(f.state(id('published')).publication.stage, 'inspected')
  } finally {
    f.mark('release-view')
    if (child.exitCode === null) child.kill()
    await closed
  }
})

