import { assert, createHash, dirname, existsSync, fixture, join, mkdirSync, once, readFileSync, readdirSync, renameSync, rmSync, spawn, spawnSync, task, delivery, delay, test, writeFileSync, resolveTask } from '../test-support/publication.js'

for (const scenario of [
  'edited PR and SHA', 'missing supervised approval', 'verified event without worktree', 'modern reservation alone',
  'legacy reservation with commit receipt', 'legacy reservation without commit receipt',
  'edited parent without worktree', 'missing PR with verified receipt', 'missing delivery with verified receipt',
  'conflicting SHA with verified receipt', 'pruned head', 'pruned head with edited parent',
  'pruned head with edited SHA', 'pruned head without recorded review',
  'pruned head with missing PR',
]) {
  test('saved PR refresh with ' + scenario, t => {
    const f = fixture(t)
    const supervised = scenario === 'missing supervised approval'
    const workflow = { ...task.workflow, mode: supervised ? 'supervised' : 'auto' }
    const run = f.crew('run', f.json('task.json', { ...task, delivery, workflow }))
    assert.equal(run.status, 0, run.stdout + run.stderr)
    if (supervised) {
      const approved = f.crew('approve', task.id)
      assert.equal(approved.status, 0, approved.stdout + approved.stderr)
      const path = f.historyFile(task.id)
      const history = readFileSync(path, 'utf8').trim().split('\n').map(JSON.parse)
      writeFileSync(path, history.filter(event => event.type !== 'plan-approved' &&
        !(event.type === 'starting' && event.message === 'Plan aprobado por el operador'))
        .map(event => JSON.stringify(event)).join('\n') + '\n')
    }

    const state = f.state()
    const pruned = scenario.startsWith('pruned head')
    const originalPR = { ...state.delivery.pr }
    if (scenario === 'pruned head with edited SHA') {
      const missingSHA = 'f'.repeat(originalPR.sha.length)
      state.delivery.sha = missingSHA
      state.delivery.pr.sha = missingSHA
      f.json('inspection.json', { head: missingSHA })
      assert.equal(f.git('cat-file', '--batch-all-objects', '--batch-check=%(objectname)')
        .split('\n').includes(missingSHA), false)
    }
    if (scenario === 'edited PR and SHA') {
      const { base, tree } = state.outcome.candidate
      const sha = f.git('commit-tree', tree, '-p', base, '-m', 'Substitute')
      state.delivery.sha = sha
      state.delivery.pr.sha = sha
      const remotePR = JSON.parse(f.read('pr.json'))
      remotePR.head.sha = sha
      writeFileSync(f.pr, JSON.stringify(remotePR))
    }
    const editedParent = scenario === 'edited parent without worktree' ||
      scenario === 'pruned head with edited parent'
    const missingPR = scenario === 'missing PR with verified receipt' || scenario === 'pruned head with missing PR'
    const missingDelivery = scenario === 'missing delivery with verified receipt'
    if (editedParent) {
      const parent = f.git('commit-tree', state.outcome.candidate.tree, '-m', 'Substitute parent')
      f.json('inspection.json', { parent })
      state.workspace.base = parent
      state.outcome.candidate.base = parent
      state.lastReview.candidate.base = parent
      state.delivery.identity.candidate.base = parent
    }
    if (missingPR) delete state.delivery.pr
    if (scenario === 'conflicting SHA with verified receipt') {
      delete state.delivery.pr
      const { base, tree } = state.outcome.candidate
      state.delivery.sha = f.git('commit-tree', tree, '-p', base, '-m', 'Substitute')
    }
    if (missingDelivery) delete state.delivery
    const eventOnly = scenario === 'verified event without worktree'
    const reservationOnly = scenario === 'modern reservation alone'
    const legacy = scenario.startsWith('legacy reservation')
    const legacyReceipt = scenario === 'legacy reservation with commit receipt'
    if (legacy) {
      const metadata = f.git('rev-parse', '--absolute-git-dir')
      const worktree = f.git('-C', state.workspace.cwd, 'rev-parse', '--absolute-git-dir')
      const filename = readdirSync(metadata).find(name => /^crew-delivery-.*\.json$/.test(name))
      renameSync(join(metadata, filename), join(worktree, filename))
    }
    if (reservationOnly || legacy || scenario === 'pruned head without recorded review') {
      const path = f.historyFile(task.id)
      const history = readFileSync(path, 'utf8').trim().split('\n')
      const removed = scenario === 'pruned head without recorded review'
        ? ['review-verdict'] : ['delivery-pr-verified']
      if (legacy && !legacyReceipt) removed.push('delivery-commit-saved')
      writeFileSync(path, history.filter(line => !removed.includes(JSON.parse(line).type)).join('\n') + '\n')
    }
    if (eventOnly || editedParent || missingDelivery || pruned) {
      f.git('worktree', 'remove', '--force', state.workspace.cwd)
      const metadata = f.git('rev-parse', '--absolute-git-dir')
      for (const file of readdirSync(metadata).filter(name => /^crew-delivery-.*\.json$/.test(name))) {
        rmSync(join(metadata, file))
      }
    }
    if (pruned) f.isolateLocalCommit(originalPR.sha)
    state.publicationCheckedAt = 0
    writeFileSync(f.stateFile(task.id), JSON.stringify(state))
    f.mark('view-only')
    f.mark('passed')
    const calls = f.read('github-calls')
    const readOnly = eventOnly || reservationOnly || legacyReceipt || missingPR || missingDelivery ||
      scenario === 'pruned head'
    if (legacyReceipt) {
      const status = f.crew('status')
      assert.equal(status.status, 0, status.stdout + status.stderr)
      assert.match(status.stdout, /CI: passed/)
      assert.equal(f.read('github-calls'), calls + 'gh\n')
    }
    if (!readOnly) {
      const status = f.crew('status')
      assert.equal(status.status, 0, status.stdout + status.stderr)
      assert.match(status.stdout, /blocked.*CI: pending/)
      assert.equal(f.read('github-calls'), calls)
    }
    const refreshed = f.crew('publish', task.id)
    assert.equal(refreshed.status, readOnly ? 0 : 1, refreshed.stdout + refreshed.stderr)
    assert.equal(f.state().publication.ci, readOnly ? 'passed' : 'pending')
    if (missingPR || missingDelivery) assert.deepEqual(f.state().delivery.pr, originalPR)
    assert.equal(f.read('github-calls'), calls + (legacyReceipt ? 'gh\n' : '') + (readOnly ? 'gh\n' : ''))
    assert.equal(f.read('pushes'), 'push\n')
  })
}

test('saved PR refresh recovers verification once and survives a pruned commit', t => {
  const f = fixture(t)
  const run = f.crew('run', f.json('task.json', { ...task, delivery }))
  assert.equal(run.status, 0, run.stdout + run.stderr)
  const state = f.state()
  const path = f.historyFile(task.id)
  const receiptType = 'delivery-pr-verified'
  const history = () => readFileSync(path, 'utf8').trim().split('\n').map(JSON.parse)
  const receipts = () => history().filter(event => event.type === receiptType)
  assert.equal(receipts().length, 1)
  writeFileSync(path, history().filter(event => event.type !== receiptType)
    .map(event => JSON.stringify(event)).join('\n') + '\n')

  f.mark('view-only')
  f.mark('passed')
  const calls = f.read('github-calls')
  f.json('inspection.json', { base: 'other' })
  const rejected = f.crew('publish', task.id)
  assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr)
  assert.match(rejected.stdout, /La identidad del PR no coincide/)
  assert.equal(receipts().length, 0)

  f.json('inspection.json', {})
  const refresh = () => {
    const result = f.crew('publish', task.id)
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.equal(f.state().publication.ci, 'passed')
    const [receipt] = receipts()
    assert.equal(receipts().length, 1)
    for (const [key, value] of Object.entries(state.delivery.pr)) assert.equal(receipt[key], value)
  }
  refresh()
  refresh()
  f.git('worktree', 'remove', '--force', state.workspace.cwd)
  f.isolateLocalCommit(state.delivery.pr.sha)
  refresh()
  assert.equal(f.read('github-calls'), calls + 'gh\n'.repeat(4))
  assert.equal(f.read('pushes'), 'push\n')
})

