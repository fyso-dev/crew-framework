import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, utimes, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {setFlowAfter} from '../crew-ui/flows.mjs'
import {applyRetention} from '../crew-ui/retention.mjs'
import {backupFile, collectBackups, pruneBackups} from '../tools/backups.mjs'

const day = 86400_000
const cli = fileURLToPath(new URL('../crew.mjs',import.meta.url))

async function project(t) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'backups-')))
  t.after(() => rm(workspace,{recursive:true,force:true}))
  const state = join(workspace,'.crew')
  for (const folder of ['agents','knowledge','flows']) await mkdir(join(state,folder),{recursive:true})
  const put = async (path, text = path, age = 2 * 3600_000) => {
    await writeFile(join(state,path),text)
    const at = new Date(Date.now() - age)
    await utimes(join(state,path),at,at)
  }
  const copies = async original => (await readdir(join(state,'backups',original)).catch(() => [])).sort()
  return {workspace,state,put,copies}
}

test('stray copies move to backups with their content; links, recent files and other places stay', async t => {
  const p = await project(t)
  const strays = [['flows.json.bak','flows.json'],['workflow.json.bak-2','workflow.json'],['board-state.md.bak','board-state.md'],
    ['agents/developer.md.bak','agents/developer.md'],['knowledge/notes.md.bak1','knowledge/notes.md']]
  for (const [path] of strays) await p.put(path)
  await p.put('agents/fresh.md.bak','fresh',1000)
  await p.put('other.bak')
  await p.put('flows/app-1.json.bak-retry')
  await p.put('kept','kept')
  await symlink(join(p.state,'kept'),join(p.state,'agents','link.md.bak'))
  assert.equal(await collectBackups(p.state),strays.length)
  for (const [path,original] of strays) {
    const [copy,...more] = await p.copies(original)
    assert.equal(more.length,0,original)
    assert.equal(await readFile(join(p.state,'backups',original,copy),'utf8'),path)
    await assert.rejects(readFile(join(p.state,path)),{code:'ENOENT'})
  }
  for (const path of ['agents/fresh.md.bak','other.bak','flows/app-1.json.bak-retry','agents/link.md.bak'])
    await readFile(join(p.state,path))
})

test('a backup is a private copy of a regular file of .crew/', async t => {
  const p = await project(t)
  await p.put('flows.json','one')
  const copy = await backupFile(p.state,join(p.state,'flows.json'))
  assert.equal(await readFile(copy,'utf8'),'one')
  assert.equal(copy.startsWith(join(p.state,'backups','flows.json') + '/'),true)
  await writeFile(join(p.workspace,'outside'),'private')
  await symlink(join(p.workspace,'outside'),join(p.state,'link'))
  for (const path of [join(p.state,'link'),join(p.workspace,'outside'),copy])
    await assert.rejects(backupFile(p.state,path),/Only a/)
})

test('retention keeps the newest copies of each file and every young one', async t => {
  const p = await project(t)
  await p.put('flows.json')
  await p.put('workflow.json')
  const now = Date.now()
  for (const original of ['flows.json','workflow.json'])
    for (const age of [90,80,70,1]) await backupFile(p.state,join(p.state,original),{now:() => now - age * day})
  assert.equal(await pruneBackups(p.state,{backupCopies:2,backupDays:30}),4)
  for (const original of ['flows.json','workflow.json']) assert.equal((await p.copies(original)).length,2)
  assert.equal(await pruneBackups(p.state,{backupCopies:1,backupDays:100}),0)
})

test('saving a template leaves its previous version in backups', async t => {
  const p = await project(t)
  const before = JSON.stringify({delivery:[{status:'dev',agent:'developer'}]})
  await p.put('flows.json',before)
  await setFlowAfter({state:p.state,flow:'delivery',after:[]})
  const [copy] = await p.copies('flows.json')
  assert.equal(await readFile(join(p.state,'backups','flows.json',copy),'utf8'),before)
})

test('crew backup copies a file and prints the path of the copy', async t => {
  const p = await project(t)
  const crew = (...args) => spawnSync(process.execPath,[cli,...args],{cwd:p.workspace,encoding:'utf8',
    env:{PATH:process.env.PATH,HOME:p.workspace}})
  assert.equal(crew('init').status,0)
  await p.put('flows.json','one')
  const result = crew('backup','.crew/flows.json')
  assert.equal(result.status,0,result.stderr)
  assert.equal(await readFile(result.stdout.trim(),'utf8'),'one')
})

test('a retention pass collects stray copies', async t => {
  const p = await project(t)
  await p.put('flows.json.bak')
  await applyRetention(p.state)
  assert.equal((await p.copies('flows.json')).length,1)
})
