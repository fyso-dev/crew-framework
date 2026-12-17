import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdir,mkdtemp,realpath,rm,symlink,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {runnerMonitor} from './runner-version.mjs'

async function fixture(t) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-runner-')))
  t.after(() => rm(workspace,{recursive:true,force:true}))
  const root = join(workspace,'source')
  const toolchain = join(workspace,'.crew/toolchain')
  const installed = join(toolchain,'node_modules/@fyso-dev/crew-framework')
  const wrapper = join(workspace,'bin/crew-ui')
  const bin = join(toolchain,'node_modules/.bin')
  for (const path of [join(root,'crew-ui'),installed,wrapper,bin]) await mkdir(path,{recursive:true})
  for (const path of [root,installed]) {
    await writeFile(join(path,'crew.mjs'),'runner')
    await writeFile(join(path,'package.json'),JSON.stringify({version:'0.4.0'}))
  }
  for (const path of [join(root,'crew-ui'),wrapper]) {
    await writeFile(join(path,'entry.mjs'),'wrapper')
    await writeFile(join(path,'launch.py'),'launch')
  }
  await symlink(join(wrapper,'entry.mjs'),join(bin,'crew'))
  const lock = revision => writeFile(join(toolchain,'package-lock.json'),JSON.stringify({
    packages:{'node_modules/@fyso-dev/crew-framework':{resolved:'file:crew-'+revision+'.tgz'}}
  }))
  await lock('abcdef1')
  return {workspace,root,installed,wrapper,lock}
}

test('snapshot checks same-semver revision and follows the active wrapper, refreshing after repair',async t => {
  const {workspace,root,installed,wrapper,lock} = await fixture(t)
  await writeFile(join(root,'.crew-snapshot.json'),JSON.stringify({sha:'abcdef1'+'0'.repeat(33)}))
  const read = runnerMonitor(workspace,{root,etendo:true,ttl:0})
  const report = await read()
  assert.equal(report.server.kind,'snapshot')
  assert.equal(report.entry,'entry.mjs')
  assert.deepEqual(report.different,[])
  assert.deepEqual(report.unknown,[])
  await lock('abcdeff')
  assert.deepEqual((await read()).different,['revisión'])
  await lock('abcdef1')
  await writeFile(join(wrapper,'launch.py'),'older')
  assert.deepEqual((await read()).different,['launch.py'])
  await writeFile(join(wrapper,'launch.py'),'launch')
  await writeFile(join(wrapper,'entry.mjs'),'other')
  await writeFile(join(installed,'crew.mjs'),'different')
  assert.deepEqual((await read()).different,['crew.mjs','entry.mjs'])
})

test('DEV uses its source revision, ignoring UI-only edits and generic sessions',async t => {
  const {workspace,root} = await fixture(t)
  await writeFile(join(root,'package.json'),JSON.stringify({version:'0.4.0',gitHead:'abcdef1'+'0'.repeat(33)}))
  await writeFile(join(root,'crew-ui/index.html'),'DEV')
  const report = await runnerMonitor(workspace,{root,etendo:true,dev:true})()
  assert.equal(report.server.kind,'DEV')
  assert.deepEqual(report.different,[])
  assert.deepEqual(report.unknown,[])
  assert.equal(runnerMonitor(workspace,{root})(),null)
})
