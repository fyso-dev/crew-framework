import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { startLocalForge, stopLocalForge } from '../evals/lab/forge/gitea.mjs'
import { acquireInstance, unixRequest } from '../evals/lab/forge/gitea-instance.mjs'

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'crew-forge-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test('the forge never reuses an existing directory', async t => {
  const directory = await temporaryDirectory(t)
  await writeFile(join(directory, 'keep'), 'untouched')
  await assert.rejects(startLocalForge({ binary: process.execPath, directory }), { code: 'EEXIST' })
  assert.equal(await readFile(join(directory, 'keep'), 'utf8'), 'untouched')
})

const binary = process.env.CREW_LAB_GITEA_BINARY
test('Gitea publishes exact refs and integrates only an accepted delivery on loopback',
  { skip: binary ? false : 'set CREW_LAB_GITEA_BINARY to a local Gitea executable', timeout: 90000 }, async t => {
    const root = await temporaryDirectory(t)
    const project = join(root, 'project')
    const directory = join(root, 'forge')
    await mkdir(project)
    const env = { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
    const git = (...args) => execFileSync('git', args, { cwd: project, env, encoding: 'utf8' }).trim()
    git('init', '-q', '--template=', '--object-format=sha1', '-b', 'main')
    git('config', 'user.name', 'Lab Fixture')
    git('config', 'user.email', 'crew@example.invalid')
    // The source project's remotes are never used or changed.
    git('remote', 'add', 'origin', 'https://example.invalid/irrelevant')
    git('commit', '-qm', 'Start from an empty project', '--allow-empty')
    const seed = git('rev-parse', 'HEAD')
    await writeFile(join(project, 'service.txt'), 'accepted delivery\n')
    git('add', 'service.txt')
    git('commit', '-qm', 'Implement the fixture')
    const head = git('rev-parse', 'HEAD')
    const tree = git('rev-parse', 'HEAD^{tree}')
    const initialConfig = await readFile(join(project, '.git', 'config'), 'utf8')

    const forge = await startLocalForge({ binary, directory })
    try {
      assert.match(forge.url, /^http:\/\/127\.0\.0\.1:\d+\/crew-lab\/delivery$/)
      assert.equal((await stat(directory)).mode & 0o777, 0o700)
      await assert.rejects(forge.push({ project, seed: head, head: seed }), /merge-base/)
      await forge.push({ project, seed, head })
      await assert.rejects(forge.task({ project, base: seed, head, index: 1 }), /modo de entrega única/)
      assert.equal(await readFile(join(project, '.git', 'config'), 'utf8'), initialConfig)
      assert.equal(git('status', '--porcelain'), '')
      assert.equal((await forge.proof()).commit, seed)

      const { number, url } = await forge.open({ title: 'Deliver fixture', body: 'Accepted tree under test.' })
      assert.deepEqual(await forge.open({ title: 'Deliver fixture', body: 'Accepted tree under test.' }), { number, url })
      assert.equal((await fetch(url, { redirect: 'error' })).status, 200)
      const initial = await forge.inspect(number)
      assert.equal(initial.state, 'open')
      assert.equal(initial.head, head)
      assert.equal(initial.base, seed)
      assert.equal(initial.headRef, 'delivery')
      assert.equal(initial.baseRef, 'main')
      assert.equal(initial.merged, false)

      await forge.status(head, 'pending', 'Checking the fixture')
      await assert.rejects(forge.merge(number, head), /aceptación/)
      await forge.status(head, 'failure', 'Fixture rejected')
      await assert.rejects(forge.merge(number, head), /aceptación/)
      assert.equal((await forge.proof()).commit, seed)
      await forge.status(head, 'success', 'Fixture accepted')
      await assert.rejects(forge.merge(number, seed), /SHA/)
      const merged = await forge.merge(number, head)
      assert.equal(merged.state, 'closed')
      assert.equal(merged.merged, true)
      assert.deepEqual(await forge.proof(), { commit: merged.mergeCommit, tree, parents: [seed, head] })
      assert.deepEqual(await forge.merge(number, head), merged)
      forge.detach()
      assert.equal((await fetch(url, { redirect: 'error' })).status, 200)
    } finally {
      await forge.close()
    }
    await assert.rejects(fetch(forge.url))
    const named = await startLocalForge({ binary, directory: join(root, 'named'), repository: 'inventario-0123456789ab' })
    try {
      assert.match(named.url, /\/inventario-0123456789ab$/)
      await named.seed({ project, seed })
      assert.equal((await named.proof()).commit, seed)
    } finally {
      await named.close()
    }
  })

test('shared Gitea rejects a non-private home and arbitrary repository names before launching', async t => {
  const root = await temporaryDirectory(t)
  const home = join(root, 'unsafe')
  await mkdir(home, { mode: 0o755 })
  const options = { binary: process.execPath, directory: join(root, 'first'), repository: 'inventario-000000000001' }
  await assert.rejects(startLocalForge({ ...options, home }), /privado/)
  await assert.rejects(startLocalForge({ ...options, directory: join(root, 'second'), home, repository: '../external' }), /repositorio/)
  const checkout = join(root, 'checkout')
  await mkdir(join(checkout, '.git'), { recursive: true })
  await assert.rejects(startLocalForge({ ...options, directory: join(root, 'third'), home: join(checkout, 'forge') }), /checkout/)
})

test('shared Gitea isolates repositories, seeds once, and restarts safely on loopback',
  { skip: binary ? false : 'set CREW_LAB_GITEA_BINARY to a local Gitea executable', timeout: 90000 }, async t => {
    const root = await temporaryDirectory(t)
    const home = join(root, 'shared')
    const project = join(root, 'project')
    await mkdir(project, { mode: 0o700 })
    const env = { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
    const git = (...args) => execFileSync('git', args, { cwd: project, env, encoding: 'utf8' }).trim()
    git('init', '-q', '--template=', '--object-format=sha1', '-b', 'main')
    git('config', 'user.name', 'Lab Fixture')
    git('config', 'user.email', 'crew@example.invalid')
    git('commit', '-qm', 'Seed for shared Gitea', '--allow-empty')
    const seed = git('rev-parse', 'HEAD')
    await writeFile(join(project, 'service.txt'), 'one delivery\n')
    git('add', 'service.txt')
    git('commit', '-qm', 'Implement the fixture')
    const head = git('rev-parse', 'HEAD')
    const start = (id, name = id) => startLocalForge({ binary, home, directory: join(root, 'run-' + name),
      repository: 'inventario-' + id.padStart(12, '0') })
    let stale
    try {
      const [first, second] = await Promise.all([start('1'), start('2')])
      assert.equal(new URL(first.url).origin, new URL(second.url).origin)
      assert.notEqual(first.url, second.url)
      assert.equal((await stat(home)).mode & 0o777, 0o700)
      assert.equal((await stat(join(home, 'password'))).mode & 0o777, 0o600)
      assert.equal((await stat(join(home, 'instance.json'))).mode & 0o777, 0o600)
      await assert.rejects(start('1', 'duplicate'), /Gitea rechazó/)
      await assert.rejects(second.push({ project, seed, head }), /primero la semilla/)
      await first.seed({ project, seed })
      await second.seed({ project, seed })
      await assert.rejects(first.seed({ project, seed }), /ya tiene una semilla/)
      assert.equal((await fetch(first.url, { redirect: 'error' })).status, 200)
      assert.equal((await first.proof()).commit, seed)
      await first.push({ project, seed, head })
      assert.equal((await first.proof()).commit, seed)
      const pr = await first.open({ title: 'Deliver first fixture', body: 'This PR belongs only to the first repository.' })
      assert.equal((await first.inspect(pr.number)).head, head)
      await first.close()
      await assert.rejects(second.inspect(pr.number), /PR ajeno/)
      assert.equal((await second.proof()).commit, seed)
      assert.equal((await fetch(pr.url, { redirect: 'error' })).status, 200)

      await stopLocalForge({ home })
      await assert.rejects(fetch(second.url))
      const third = await start('3')
      assert.equal(new URL(third.url).origin, new URL(second.url).origin)
      assert.equal((await fetch(pr.url, { redirect: 'error' })).status, 200)

      await stopLocalForge({ home })
      let traffic = 0
      stale = createServer((_req, res) => { traffic++; res.end('unrelated process') })
      stale.listen(Number(new URL(third.url).port), '127.0.0.1')
      await once(stale, 'listening')
      const fourth = await start('4')
      assert.notEqual(new URL(fourth.url).origin, new URL(third.url).origin)
      await fourth.seed({ project, seed })
      assert.equal((await fourth.proof()).commit, seed)
      assert.equal(traffic, 0)
    } finally {
      if (stale) await new Promise(resolve => stale.close(resolve))
      await stopLocalForge({ home })
    }
  })

test('Gitea integrates consecutive task PRs at the exact reviewed commits by fast-forward only',
  { skip: binary ? false : 'set CREW_LAB_GITEA_BINARY to a local Gitea executable', timeout: 90000 }, async t => {
    const root = await temporaryDirectory(t)
    const home = join(root, 'shared')
    const project = join(root, 'project')
    await mkdir(project, { mode: 0o700 })
    const env = { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
    const git = (...args) => execFileSync('git', args, { cwd: project, env, encoding: 'utf8' }).trim()
    git('init', '-q', '--template=', '--object-format=sha1', '-b', 'main')
    git('config', 'user.name', 'Lab Fixture')
    git('config', 'user.email', 'crew@example.invalid')
    git('commit', '-qm', 'Seed', '--allow-empty')
    const seed = git('rev-parse', 'HEAD')
    await writeFile(join(project, 'service.txt'), 'first feature\n')
    git('add', 'service.txt')
    git('commit', '-qm', 'First reviewed task')
    const first = git('rev-parse', 'HEAD')
    await writeFile(join(project, 'service.txt'), 'first feature\nsecond feature\n')
    git('add', 'service.txt')
    git('commit', '-qm', 'Second reviewed task')
    const second = git('rev-parse', 'HEAD')
    git('switch', '-q', '--detach', seed)
    git('commit', '-qm', 'Unrelated change', '--allow-empty')
    const divergent = git('rev-parse', 'HEAD')
    git('switch', '-q', 'main')
    const foreign = join(root, 'foreign')
    git('clone', '-q', project, foreign)

    const repository = 'inventario-000000000001'
    const start = name => startLocalForge({ binary, home, directory: join(root, name), repository: name })
    const remote = (fixture, branch) => git('ls-remote', fixture.url + '.git', 'refs/heads/' + branch).split(/\s+/)[0]
    const updateFixtureRef = (branch, commit) => git('--git-dir=' + join(home, 'repositories', 'crew-lab', repository + '.git'),
      'update-ref', 'refs/heads/' + branch, commit)
    try {
      const forge = await start(repository)
      await assert.rejects(forge.task({ project, base: seed, head: first, index: 1 }), /semilla/)
      await forge.seed({ project, seed })
      await assert.rejects(forge.task({ project: foreign, base: seed, head: first, index: 1 }), /proyecto/)
      await assert.rejects(forge.task({ project, base: first, head: second, index: 1 }), /base/)
      await assert.rejects(forge.task({ project, base: seed, head: first, index: 2 }), /índice/)
      await assert.rejects(forge.task({ project, base: seed, head: second, index: 1 }), /hijo directo/)

      const one = await forge.task({ project, base: seed, head: first, index: 1 })
      assert.equal(remote(forge, 'delivery-1'), first)
      assert.equal(remote(forge, 'main'), seed)
      await assert.rejects(forge.push({ project, seed, head: first }), /PR por tarea/)
      await assert.rejects(forge.task({ project, base: first, head: second, index: 2 }), /tarea anterior/)
      const pr1 = await one.open({ title: 'First reviewed task', body: '' })
      const firstPR = await one.inspect(pr1.number)
      assert.equal(firstPR.base, seed)
      assert.equal(firstPR.head, first)
      assert.equal(firstPR.headRef, 'delivery-1')
      await one.status(first, 'pending', 'Checking the first task')
      await assert.rejects(one.merge(pr1.number, first), /aceptación/)
      await one.status(first, 'failure', 'First attempt rejected')
      await assert.rejects(one.merge(pr1.number, first), /aceptación/)
      await assert.rejects(one.merge(pr1.number, second), /SHA/)
      await one.status(first, 'success', 'First task accepted')

      const instance = await acquireInstance({ home: await realpath(home), binary: await realpath(binary) })
      const headers = { host: instance.host, authorization: instance.authorization }
      const path = '/api/v1/repos/crew-lab/' + repository + '/branch_protections'
      assert.equal((await unixRequest(instance.socket, path + '/main', { method: 'DELETE', headers })).status, 204)
      await assert.rejects(one.merge(pr1.number, first), /protección/)
      const protection = JSON.stringify({ branch_name: 'main', rule_name: 'main', enable_push: false,
        enable_status_check: true, status_check_contexts: ['crew-lab/acceptance'], block_on_outdated_branch: true })
      assert.equal((await unixRequest(instance.socket, path, { method: 'POST', body: protection, headers: {
        ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(protection),
      } })).status, 201)
      await one.merge(pr1.number, first)
      assert.deepEqual(await one.proof(), { commit: first, tree: git('rev-parse', first + '^{tree}'), parents: [seed] })
      await assert.rejects(forge.task({ project, base: first, head: divergent, index: 2 }), /hijo directo/)

      updateFixtureRef('main', seed)
      await assert.rejects(forge.task({ project, base: first, head: second, index: 2 }), /referencias/)
      updateFixtureRef('main', first)

      const two = await forge.task({ project, base: first, head: second, index: 2 })
      const pr2 = await two.open({ title: 'Second reviewed task', body: '' })
      assert.notEqual(pr2.number, pr1.number)
      await assert.rejects(two.inspect(pr1.number), /PR ajeno/)
      const secondPR = await two.inspect(pr2.number)
      assert.equal(secondPR.base, first)
      assert.equal(secondPR.head, second)
      assert.equal(secondPR.headRef, 'delivery-2')
      assert.equal(remote(forge, 'main'), first)
      await two.status(second, 'success', 'Second task accepted')
      updateFixtureRef('delivery-2', first)
      await assert.rejects(two.merge(pr2.number, second), /referencias|PR cambió/)
      updateFixtureRef('delivery-2', second)
      const merged = await two.merge(pr2.number, second)
      assert.equal(merged.mergeCommit, second)
      assert.equal(remote(forge, 'main'), second)
      const proof = await two.proof()
      assert.deepEqual(proof, { commit: second, tree: git('rev-parse', second + '^{tree}'), parents: [first] })
      assert.deepEqual(await two.merge(pr2.number, second), merged)

      const unauthorizedRepo = 'inventario-000000000002'
      const unauthorized = await start(unauthorizedRepo)
      await unauthorized.seed({ project, seed })
      const outOfBand = await unauthorized.task({ project, base: seed, head: first, index: 1 })
      const outOfBandPR = await outOfBand.open({ title: 'Out-of-band merge', body: '' })
      await outOfBand.status(first, 'success', 'Acceptance was recorded')
      const body = JSON.stringify({
        Do: 'fast-forward-only', head_commit_id: first, force_merge: false, delete_branch_after_merge: false,
      })
      const unauthorizedMerge = await unixRequest(instance.socket,
        '/api/v1/repos/crew-lab/' + unauthorizedRepo + '/pulls/' + outOfBandPR.number + '/merge', { method: 'POST', body, headers: {
          ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
        } })
      assert.ok([200, 204].includes(unauthorizedMerge.status))
      assert.equal((await outOfBand.inspect(outOfBandPR.number)).merged, true)
      await assert.rejects(outOfBand.merge(outOfBandPR.number, first), /sin autorización/)
      await assert.rejects(unauthorized.task({ project, base: first, head: second, index: 2 }), /tarea anterior/)
      assert.equal(git('status', '--porcelain'), '')
    } finally {
      await stopLocalForge({ home })
    }
  })
