import { assert, createHash, dirname, existsSync, fixture, join, mkdirSync, once, readFileSync, renameSync, rmSync, spawn, spawnSync, task, delivery, delay, test, writeFileSync, resolveTask } from '../test-support/publication.js'

test('repair refresh blocks duplicate successful CI on a human merge until unique evidence arrives', t => {
  const f = fixture(t)
  const manifest = f.json('queue.json', { tasks: [
    { id: 'first', revision: 'v1', task: {
      ...task, id: 'first', delivery, workflow: { ...task.workflow, maxAttempts: 2 },
      checks: [[process.execPath, '-e',
        "if (!['implemented', 'repaired'].includes(require('fs').readFileSync('app.txt', 'utf8'))) process.exit(1)"]],
    } },
    { id: 'dependent', revision: 'v1', dependsOn: ['first'],
      task: { ...task, id: 'dependent', workflow: undefined } },
  ] })
  const runCrew = (...args) => {
    const result = f.crew(...args)
    assert.equal(result.status, 0, result.stdout + result.stderr)
    return result.stdout
  }
  runCrew('queue', 'run', manifest, '--once')
  const original = JSON.parse(f.read('pr.json'))
  const runId = original.head.ref.slice('crew/'.length)
  f.json('inspection.json', { conclusion: 'FAILURE' })
  f.mark('follow-head')
  runCrew('repair', runId)
  const repaired = f.state(runId)
  assert.equal(repaired.repair, undefined)
  assert.notEqual(repaired.delivery.pr.sha, original.head.sha)
  assert.equal(repaired.delivery.pr.number, original.number)
  assert.equal(repaired.delivery.pr.url, original.html_url)
  assert.equal(repaired.delivery.pr.branch, original.head.ref)
  assert.equal(repaired.publication.status, 'pending')
  assert.equal(repaired.publication.invalidCI, undefined)
  const trace = f.read('trace')
  const head = repaired.delivery.pr.sha
  const base = f.git('rev-parse', 'main')
  const merge = f.git('commit-tree', head + '^{tree}', '-p', base, '-p', head, '-m', 'Approved merge')
  f.git('merge', '--ff-only', merge)
  f.mark('merged')

  const success = { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' }
  f.json('inspection.json', { merge, rollup: [success, success] })
  assert.match(runCrew('queue', 'status'), /^dependent@v1.*blocked/m)
  const ambiguous = f.state(runId).publication
  assert.equal(ambiguous.status, 'merged')
  assert.equal(ambiguous.humanMergeVerified, true)
  assert.equal(ambiguous.ci, 'pending')
  assert.equal(ambiguous.invalidCI, true)

  f.json('inspection.json', { merge, rollup: [success] })
  assert.match(runCrew('queue', 'status'), /^dependent@v1.*ready/m)
  assert.equal(f.state(runId).publication.ci, 'passed')
  assert.equal(f.state(runId).publication.invalidCI, undefined)
  assert.equal(f.read('trace'), trace)
  assert.equal(f.read('pushes'), 'push\npush\n')
  assert.deepEqual(JSON.parse(f.read('pr.json')), original)
})

test('repair distinguishes invalid CI evidence in the published status', t => {
  const f = fixture(t)
  const contract = f.json('repair-task.json', { ...task, delivery })
  assert.equal(f.crew('run', contract).status, 0)
  f.json('inspection.json', { conclusion: 'UNKNOWN' })

  const repair = f.crew('repair', task.id)
  assert.equal(repair.status, 1)
  assert.match(repair.stdout, /La evidencia de CI es inválida o ambigua/)
  assert.equal(f.state().publication.status, 'blocked')
  assert.match(f.crew('status').stdout, /blocked.*La evidencia de CI es inválida o ambigua/)
  assert.equal(f.state().workerAttempts, 1)

  f.mark('fail-view')
  const unavailable = f.crew('publish', task.id)
  assert.equal(unavailable.status, 1)
  assert.match(unavailable.stdout, /No se pudo consultar el PR/)
  assert.equal(f.state().publication.invalidCI, true)
  f.unmark('fail-view')
  assert.match(f.crew('status').stdout, /blocked.*La evidencia de CI es inválida o ambigua/)

  f.json('inspection.json', { checkStatus: 'IN_PROGRESS' })
  assert.match(f.crew('status').stdout, /pending.*Hay controles de CI pendientes/)
  assert.notEqual(f.state().publication.invalidCI, true)
})

test('repair retries after a pre-dispatch CI change without spending an attempt', t => {
  const f = fixture(t)
  const contract = f.json('repair-task.json', {
    ...task, delivery, workflow: { ...task.workflow, maxAttempts: 2 },
    checks: [[process.execPath, '-e',
      "if (!['implemented', 'repaired'].includes(require('fs').readFileSync('app.txt', 'utf8'))) process.exit(1)"]],
  })
  assert.equal(f.crew('run', contract).status, 0)
  const original = f.state().delivery.pr
  const trace = f.read('trace')
  f.json('inspection.json', { conclusion: 'FAILURE' })
  f.mark('change-ci-before-dispatch')
  const blocked = f.crew('repair', task.id)
  assert.equal(blocked.status, 1)
  assert.match(blocked.stdout, /Cambió la evidencia del fallo/)
  assert.equal(f.state().workerAttempts, 1)
  assert.equal(f.read('trace'), trace)
  assert.equal(f.read('pushes'), 'push\n')

  const saved = f.state()
  const statePath = f.stateFile(task.id)
  const { preDispatch, ...unproven } = saved.repair
  assert.equal(preDispatch, true)
  assert.equal(saved.checkpoint, undefined)
  writeFileSync(statePath, JSON.stringify({ ...saved, repair: unproven }))
  const rejected = f.crew('repair', task.id)
  assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr)
  assert.match(rejected.stdout, /despacho de reparación no tiene un resultado verificable/)
  assert.equal(f.read('trace'), trace)
  assert.equal(f.read('pushes'), 'push\n')

  writeFileSync(statePath, JSON.stringify(saved))
  f.mark('follow-head')
  const retried = f.crew('repair', task.id)
  assert.equal(retried.status, 0, retried.stdout + retried.stderr)
  assert.equal(f.state().workerAttempts, 2)
  assert.equal(f.state().delivery.pr.number, original.number)
  assert.notEqual(f.state().delivery.pr.sha, original.sha)
  assert.equal(f.read('trace'), trace + 'agent\nagent\n')
  assert.equal(f.read('pushes'), 'push\npush\n')
})

test('repair repeats its checks without another worker after an environment failure', t => {
  const f = fixture(t)
  const fixed = f.json('fixed.json', false)
  const contract = f.json('repair-task.json', {
    ...task, delivery, checks: [[process.execPath, '-e', `
      const fs = require('fs')
      if (fs.readFileSync('app.txt', 'utf8') === 'repaired' && !JSON.parse(fs.readFileSync(process.argv[1]))) {
        console.error('npm error code ETIMEDOUT')
        process.exit(1)
      }
    `, fixed]],
  })
  assert.equal(f.crew('run', contract).status, 0)
  f.json('inspection.json', { conclusion: 'FAILURE' })
  f.mark('follow-head')
  assert.equal(f.crew('repair', task.id).status, 1)
  assert.equal(f.state().outcome.reason, 'check-environment')
  assert.match(f.state().outcome.message, /ETIMEDOUT.*crew repair flow/)
  const trace = f.read('trace')

  f.json('fixed.json', true)
  const retried = f.crew('repair', task.id)
  assert.equal(retried.status, 0, retried.stdout + retried.stderr)
  assert.equal(f.state().workerAttempts, 2)
  assert.equal(f.state().repair, undefined)
  // Only the independent review ran again.
  assert.equal(f.read('trace'), trace + 'agent\n')
  assert.equal(f.read('pushes'), 'push\npush\n')
})

test('repair repeats a review that the provider did not answer, on the same candidate', t => {
  const f = fixture(t)
  const contract = f.json('repair-task.json', {
    ...task, delivery, checks: [[process.execPath, '-e',
      "if (!['implemented', 'repaired'].includes(require('fs').readFileSync('app.txt', 'utf8'))) process.exit(1)"]],
  })
  assert.equal(f.crew('run', contract).status, 0)
  f.json('inspection.json', { conclusion: 'FAILURE' })
  f.mark('follow-head')
  f.mark('review-failure')
  assert.equal(f.crew('repair', task.id).status, 1)
  assert.equal(f.state().outcome.reason, 'provider-error')
  assert.match(f.state().outcome.message, /401 Unauthorized.*crew repair flow/)
  const trace = f.read('trace')

  f.unmark('review-failure')
  const retried = f.crew('repair', task.id)
  assert.equal(retried.status, 0, retried.stdout + retried.stderr)
  assert.equal(f.state().workerAttempts, 2)
  assert.equal(f.read('trace'), trace + 'agent\n')
  assert.equal(f.read('pushes'), 'push\npush\n')
})

test('repair retries the reviewed commit after a confirmed pre-push rejection', t => {
  const f = fixture(t)
  const contract = f.json('repair-task.json', {
    ...task, delivery, workflow: { ...task.workflow, maxAttempts: 2 },
    checks: [[process.execPath, '-e',
      "if (!['implemented', 'repaired'].includes(require('fs').readFileSync('app.txt', 'utf8'))) process.exit(1)"]],
  })
  assert.equal(f.crew('run', contract).status, 0)
  const original = f.state().delivery.pr
  f.json('inspection.json', { conclusion: 'FAILURE' })
  const hook = f.git('rev-parse', '--path-format=absolute', '--git-path', 'hooks/pre-push')
  mkdirSync(dirname(hook), { recursive: true })
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o700 })
  const rejected = f.crew('repair', task.id)
  assert.equal(rejected.status, 1)
  assert.match(rejected.stdout, /pre-push hook rejected/)
  const sha = f.state().repair.sha
  const trace = f.read('trace')
  const remoteHead = () => f.git('-C', f.remote, 'rev-parse', 'refs/heads/' + original.branch)
  assert.equal(remoteHead(), original.sha)
  assert.equal(f.state().repair.sending, undefined)
  assert.equal(f.state().workerAttempts, 2)

  writeFileSync(hook, '#!/bin/sh\nexit 0\n')
  f.mark('follow-head')
  const retried = f.crew('repair', task.id)
  assert.equal(retried.status, 0, retried.stdout + retried.stderr)
  assert.equal(remoteHead(), sha)
  assert.deepEqual(f.state().delivery.pr, { ...original, sha })
  assert.equal(f.state().workerAttempts, 2)
  assert.equal(f.read('trace'), trace)
})

test('repairs required CI on the original PR and reconciles a delayed head without another push', async t => {
  const f = fixture(t)
  const contract = f.json('repair-task.json', {
    ...task, delivery, workflow: { ...task.workflow, maxAttempts: 3 },
    checks: [[process.execPath, '-e',
      "if (!['implemented', 'repaired'].includes(require('fs').readFileSync('app.txt', 'utf8'))) process.exit(1)"]],
  })
  const run = f.crew('run', contract)
  assert.equal(run.status, 0, run.stdout + run.stderr)
  const original = f.state().delivery.pr
  const firstTrace = f.read('trace')
  const pending = f.crew('repair', task.id)
  assert.equal(pending.status, 0, pending.stdout + pending.stderr)
  for (const inspection of [
    { conclusion: 'TIMED_OUT' },
    { conclusion: 'FAILURE', mergeable: 'UNKNOWN' },
    { conclusion: 'FAILURE', reviewDecision: 'CHANGES_REQUESTED' },
    { conclusion: 'FAILURE', head: 'a'.repeat(40) },
    { conclusion: 'FAILURE', parent: 'b'.repeat(40) },
  ]) {
    f.json('inspection.json', inspection)
    assert.equal(f.crew('repair', task.id).status, 1)
  }
  f.json('inspection.json', { conclusion: 'FAILURE' })
  assert.equal(f.crew('publish', task.id).status, 1)
  assert.equal(f.crew('status').status, 0)
  assert.equal(f.read('trace'), firstTrace)
  assert.equal(f.read('pushes'), 'push\n')

  // The update reaches the remote, but the first inspection still sees the old head.
  const interrupted = f.crew('repair', task.id)
  assert.equal(interrupted.status, 1, interrupted.stdout + interrupted.stderr)
  assert.match(interrupted.stdout, /GitHub aún no confirma/)
  const reserved = f.state().repair
  assert.equal(reserved.pr.sha, original.sha)
  assert.equal(f.state().workerAttempts, 2)
  assert.equal(f.git('rev-parse', reserved.sha + '^'), original.sha)
  assert.equal(f.read('pushes'), 'push\npush\n')
  assert.equal(f.crew('resume', task.id).status, 1)
  assert.equal(f.crew('repair', task.id).status, 1)
  assert.equal(f.read('trace'), firstTrace + 'agent\nagent\n')
  assert.equal(f.read('pushes'), 'push\npush\n')

  f.mark('follow-head')
  const watcher = f.start('repair', task.id, '--watch')
  t.after(() => watcher.kill())
  let output = ''
  watcher.stdout.on('data', chunk => { output += chunk })
  watcher.stderr.on('data', chunk => { output += chunk })
  const stopped = once(watcher, 'close')
  const waitFor = async (message, cursor = 0) => {
    const deadline = Date.now() + 15_000
    while (watcher.exitCode === null && !output.slice(cursor).includes(message) && Date.now() < deadline) {
      await delay(50)
    }
    assert.ok(output.slice(cursor).includes(message), output)
    assert.equal(watcher.exitCode, null)
  }
  await waitFor('Hay controles de CI pendientes')
  assert.deepEqual(f.state().delivery.pr, { ...original, sha: reserved.sha })
  assert.equal(f.state().publication.ci, 'pending')
  f.json('inspection.json', { mergeable: 'UNKNOWN', newConclusion: 'FAILURE' })
  await waitFor('Falló la CI requerida y GitHub aún no confirmó si hay conflictos')
  assert.equal(f.state().publication.ci, 'failed')
  assert.equal(f.read('pushes'), 'push\npush\n')
  assert.equal(f.read('trace'), firstTrace + 'agent\nagent\n')
  const cursor = output.length
  f.json('inspection.json', { mergeable: 'UNKNOWN' })
  f.mark('passed')
  await waitFor('GitHub aún no confirmó si hay conflictos', cursor)
  assert.equal(f.state().publication.ci, 'passed')
  f.json('inspection.json', {})
  const [code] = await stopped
  assert.equal(code, 0, output)
  assert.match(output, /Listo para revisión humana/)
  assert.equal(f.crew('publish', task.id).status, 0)
  assert.equal(f.state().publication.ci, 'passed')
  assert.equal(f.read('pushes'), 'push\npush\n')
  assert.equal(f.read('trace'), firstTrace + 'agent\nagent\n')

  f.unmark('passed')
  f.json('inspection.json', { newConclusion: 'FAILURE' })
  const unchanged = f.crew('repair', task.id, '--watch')
  assert.equal(unchanged.status, 1, unchanged.stdout + unchanged.stderr)
  assert.match(unchanged.stdout, /árbol ya entregado/)
  assert.equal(f.state().workerAttempts, 3)
  assert.equal(f.crew('repair', task.id).status, 1)
  assert.equal(f.read('pushes'), 'push\npush\n')
  assert.equal(f.read('trace'), firstTrace + 'agent\nagent\nagent\nagent\n')
})

test('repair watch waits for its push and reconciles a human merge before recording the repaired PR', async t => {
  const f = fixture(t)
  const contract = f.json('repair-task.json', {
    ...task, delivery, workflow: { ...task.workflow, maxAttempts: 2 },
    checks: [[process.execPath, '-e',
      "if (!['implemented', 'repaired'].includes(require('fs').readFileSync('app.txt', 'utf8'))) process.exit(1)"]],
  })
  const run = f.crew('run', contract)
  assert.equal(run.status, 0, run.stdout + run.stderr)
  const original = f.state().delivery.pr
  f.json('inspection.json', { conclusion: 'FAILURE' })
  const watcher = f.start('repair', task.id, '--watch')
  t.after(() => watcher.kill())
  let output = ''
  watcher.stdout.on('data', chunk => { output += chunk })
  watcher.stderr.on('data', chunk => { output += chunk })
  const stopped = once(watcher, 'close')
  const deadline = Date.now() + 15_000
  while (watcher.exitCode === null && !output.includes('GitHub aún no confirma') && Date.now() < deadline) {
    await delay(50)
  }
  assert.match(output, /GitHub aún no confirma/)
  assert.equal(watcher.exitCode, null, output)
  assert.equal(f.read('pushes'), 'push\npush\n')
  const reserved = f.state().repair
  const trace = f.read('trace')
  f.mark('merged')
  f.mark('passed')
  f.mark('follow-head')
  const [code] = await stopped
  assert.equal(code, 0, output)
  assert.deepEqual(f.state().delivery.pr, { ...original, sha: reserved.sha })
  assert.equal(f.state().publication.status, 'merged')
  assert.equal(f.state().publication.ci, 'passed')
  assert.equal(f.read('pushes'), 'push\npush\n')
  assert.equal(f.read('trace'), trace)
})

test('one-shot repair reports intervention when the post-push refresh fails', t => {
  const f = fixture(t)
  const contract = f.json('repair-task.json', {
    ...task, delivery, workflow: { ...task.workflow, maxAttempts: 3 },
    checks: [[process.execPath, '-e',
      "if (!['implemented', 'repaired'].includes(require('fs').readFileSync('app.txt', 'utf8'))) process.exit(1)"]],
  })
  const run = f.crew('run', contract)
  assert.equal(run.status, 0, run.stdout + run.stderr)
  const original = f.state().delivery.pr
  f.mark('follow-head')
  f.mark('fail-repaired-refresh')
  f.json('inspection.json', { conclusion: 'FAILURE', newConclusion: 'SUCCESS' })

  const result = f.crew('repair', task.id)
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stdout, /Se requiere intervención/)
  assert.equal(f.state().publication.status, 'blocked')
  assert.equal(f.state().delivery.pr.number, original.number)
  assert.notEqual(f.state().delivery.pr.sha, original.sha)
  assert.equal(f.read('pushes'), 'push\npush\n')
})
