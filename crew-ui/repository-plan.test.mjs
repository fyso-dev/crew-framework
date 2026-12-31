import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createAdapterRegistry, genericAdapter } from './launch-adapters.mjs'
import { inspectTaskDiff, previewRepositoryPlan, repositoryDefinitions } from './repository-plan.mjs'

async function project(t) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'crew-repository-plan-')))
  t.after(() => rm(workspace, {recursive:true, force:true}))
  const state = join(workspace, '.crew')
  await mkdir(join(state, 'tools'), {recursive:true})
  return {workspace, state, task:'T-1'}
}

async function configure(p, repositories) {
  await writeFile(join(p.state, 'repositories.json'), JSON.stringify({repositories}))
}

const git = (cwd, ...args) => execFileSync('git', args, {
  cwd, encoding:'utf8', env:{PATH:process.env.PATH, GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null'},
}).trim()

async function checkout(dir, url) {
  await mkdir(dir, {recursive:true})
  git(dir, 'init', '--quiet', '-b', 'feature/T-1')
  await writeFile(join(dir, 'tracked.txt'), 'first\n')
  git(dir, 'add', 'tracked.txt')
  git(dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '--quiet', '-m', 'initial')
  git(dir, 'remote', 'add', 'origin', url)
  return git(dir, 'rev-parse', 'HEAD')
}

test('policy is opt-in and validates path, repo, and ref fields before inspection', async t => {
  const p = await project(t)
  assert.deepEqual(await repositoryDefinitions(p), [])
  const row = {repo:'team/app', path:'.', base:'develop'}
  for (const rows of [[{...row, path:'../outside'}], [{...row, base:'main@{x}'}], [row, {...row, repo:'Team/App', path:'web'}],
    [row, {...row, repo:'team/other'}], [{...row, requireCurrentBase:'true'}]]) {
    await configure(p, rows)
    await assert.rejects(repositoryDefinitions(p), {code:'repository_policy', status:400})
  }
  await configure(p, [row, {repo:'team/flags', path:null, base:'main', requireCurrentBase:false}])
  assert.deepEqual(await repositoryDefinitions(p), [{...row, requireCurrentBase:true},
    {repo:'team/flags', path:null, base:'main', requireCurrentBase:false}])
  await assert.rejects(repositoryDefinitions({...p, state:join(p.workspace, 'other')}), {code:'repository_policy'})
  await rm(join(p.state, 'repositories.json'))
  const destination = join(p.workspace, 'policy.json')
  await writeFile(destination, '{"repositories":[]}')
  await symlink(destination, join(p.state, 'repositories.json'))
  await assert.rejects(repositoryDefinitions(p), {code:'repository_policy'})
})

test('Etendo scope previews missing ticket checkouts and keeps delivery-only policy', async t => {
  const p = {...await project(t), task:'ETP-42', etendo:true}
  await writeFile(join(p.state, 'tools', 'pr-batch.repos.json'), JSON.stringify({
    core:{repo:'team/core', expectedBase:'epic/ETP-3504'}, forge:{repo:'team/forge', expectedBase:'develop'},
    go:{repo:'team/go', expectedBase:'develop'}, sfcore:{repo:'team/sfcore', expectedBase:'develop'},
    flags:{repo:'team/flags', expectedBase:'main'},
  }))
  assert.equal((await repositoryDefinitions(p)).find(row => row.repo === 'team/flags').path, null)
  assert.deepEqual(await repositoryDefinitions({...p, task:'general'}), [])
  const {repositories} = await previewRepositoryPlan(p)
  assert.deepEqual(repositories.map(row => row.path), ['.', 'schema-forge', 'modules/com.etendoerp.go', 'schema_forge_core'])
  assert.ok(repositories.every(row => row.status === 'missing' && row.branch === null && /worktree/.test(row.action)))
  await configure(p, [])
  assert.deepEqual(await previewRepositoryPlan(p), {task:p.task, repositories:[]})
})

test('preview reports exact Git checkout evidence, isolates unsafe paths and preserves edits', async t => {
  const p = await project(t)
  const head = await checkout(p.workspace, 'https://private-token@github.com/team/app.git')
  await configure(p, [
    {repo:'team/app', path:'.', base:'develop'}, {repo:'team/empty', path:'empty', base:'main'},
    {repo:'team/unsafe', path:'unsafe', base:'main'}, {repo:'team/missing', path:'missing', base:'main'},
  ])
  await mkdir(join(p.workspace, 'empty'))
  await symlink(p.workspace, join(p.workspace, 'unsafe'))
  const initial = await previewRepositoryPlan(p)
  assert.match(initial.repositories[0].reason, /No hay una referencia local/)
  git(p.workspace, 'update-ref', 'refs/remotes/origin/develop', head)
  const {repositories} = await previewRepositoryPlan(p)
  assert.deepEqual(repositories.map(row => row.status), ['ready', 'blocked', 'blocked', 'missing'])
  assert.equal(repositories[0].head, head)
  assert.equal(repositories[0].branch, 'feature/T-1')
  assert.ok(!JSON.stringify(repositories).includes('private-token'))
  assert.ok(!JSON.stringify(repositories).includes(p.workspace))

  await writeFile(join(p.workspace, 'tracked.txt'), 'unsaved\n')
  const [dirty] = (await previewRepositoryPlan(p)).repositories
  assert.equal(dirty.status, 'blocked')
  assert.match(dirty.reason, /cambios locales/)
  assert.equal(await readFile(join(p.workspace, 'tracked.txt'), 'utf8'), 'unsaved\n')
  assert.equal(git(p.workspace, 'rev-parse', 'HEAD'), head)

  git(p.workspace, 'remote', 'set-url', 'origin', 'https://unrelated.example/team/app.git')
  const [wrongOrigin] = (await previewRepositoryPlan(p)).repositories
  assert.match(wrongOrigin.reason, /origin del checkout/)
})

test('trusted adapter can inspect its task root before a checkout exists', async t => {
  const p = await project(t)
  const dir = join(p.workspace, 'tasks', p.task)
  let launchTargetCalls = 0
  const adapters = createAdapterRegistry({adapters:[{
    ...genericAdapter, id:'tasks', claims:scope => scope === p.task,
    target() { launchTargetCalls++; throw Error('launch-only') },
    repositoryTarget:({workspace, scope}) => ({root:join(workspace, 'tasks', scope), branch:'feature/T-1'}),
  }]})
  await configure(p, [{repo:'team/app', path:'.', base:'develop', requireCurrentBase:false}])
  assert.equal((await previewRepositoryPlan({...p, adapters})).repositories[0].status, 'missing')
  await checkout(dir, 'git@github.com:team/app.git')
  assert.equal((await previewRepositoryPlan({...p, adapters})).repositories[0].status, 'ready')
  git(dir, 'switch', '--quiet', '--detach')
  const [detached] = (await previewRepositoryPlan({...p, adapters})).repositories
  assert.equal(detached.status, 'blocked')
  assert.equal(detached.branch, null)
  assert.equal(launchTargetCalls, 0)
})

test('Etendo diff only reads the exact ticket checkout and rejects a sibling branch or symlink', async t => {
  const p = {...await project(t), task:'ETP-42', etendo:true}
  const dir = join(p.workspace, 'worktrees', p.task)
  const other = join(p.workspace, 'worktrees', 'ETP-43')
  await checkout(dir, 'https://github.com/team/core.git')
  await checkout(other, 'https://github.com/team/core.git')
  await configure(p,[{repo:'team/core',path:'.',base:'develop'},{repo:'team/linked',path:'linked',base:'develop'}])
  await symlink(other, join(dir, 'linked'))
  git(dir, 'update-ref', 'refs/remotes/origin/develop', git(dir, 'rev-parse', 'HEAD'))
  await writeFile(join(dir, 'tracked.txt'), 'this-ticket\n')
  await writeFile(join(other, 'tracked.txt'), 'other-ticket\n')
  git(dir, 'branch', '-m', 'feature/ETP-43')
  const wrong = await inspectTaskDiff(p)
  assert.deepEqual(wrong.repositories.map(row => row.status), ['blocked', 'blocked'])
  assert.ok(wrong.repositories.every(row => row.local.patch === null))
  git(dir, 'branch', '-m', 'feature/ETP-42')
  const right = await inspectTaskDiff(p)
  assert.deepEqual(right.repositories.map(row => row.status), ['ready', 'blocked'])
  assert.match(right.repositories[0].local.patch, /this-ticket/)
  assert.doesNotMatch(JSON.stringify(right), /other-ticket/)
})
