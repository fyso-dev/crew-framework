import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { startLocalForge } from '../evals/lab/forge/gitea.mjs'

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
  })
