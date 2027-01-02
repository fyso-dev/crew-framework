// The check of the unchanged base, with a real repository and a check that counts its runs.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {existsSync} from 'node:fs'
import {mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {baseChecksOf, describeFailure,ensureBaseChecks, forgetBaseChecks, knownBaseChecks, originCommit} from './base-checks.mjs'

async function project(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(),'crew-base-checks-test-')))
  t.after(() => rm(root,{recursive:true,force:true}))
  const source = join(root,'source'), state = join(root,'.crew'), log = join(root,'runs.log')
  await mkdir(source)
  const git = (...args) => execFileSync('git',['-C',source,'-c','user.name=Test','-c','user.email=test@example.invalid',...args],
    {encoding:'utf8'}).trim()
  git('init','-q','-b','main')
  const commit = async (file,content) => {
    await writeFile(join(source,file),content)
    git('add','.')
    git('commit','-qm',file)
    return git('rev-parse','HEAD')
  }
  // Notes where it ran, then ends as the file of the commit says.
  const check = [process.execPath,'-e','const fs = require("node:fs")\n' +
    'fs.appendFileSync(' + JSON.stringify(log) + ',process.cwd() + "\\n")\n' +
    'const code = Number(fs.readFileSync("code.txt","utf8"))\n' +
    'if (code) console.error("missing dependency token=abcdefghijklmnop1234567890")\n' +
    'process.exit(code)']
  const runs = async () => (await readFile(log,'utf8').catch(() => '')).split('\n').filter(Boolean)
  const ensure = (input) => ensureBaseChecks({state,name:'modules/app',source,checks:[check],...input})
  return {root,source,state,git,commit,check,runs,ensure}
}

test('a passing and a failing base are each checked once per commit and check list', async t => {
  const {state,commit,check,runs,ensure} = await project(t)
  const good = await commit('code.txt','0')
  assert.deepEqual(await ensure({commit:good}),{ok:true})
  assert.deepEqual(await ensure({commit:good}),{ok:true})
  assert.equal((await runs()).length,1)
  assert.deepEqual(await ensure({commit:good,checks:[check,check]}),{ok:true})
  assert.equal((await runs()).length,3,'another check list runs again')

  const bad = await commit('code.txt','3')
  assert.deepEqual((await knownBaseChecks({state,name:'modules/app',commit:bad,checks:[check]})),{status:'unchecked'})
  const failed = await ensure({commit:bad,task:'one'})
  assert.equal(failed.ok,false)
  assert.equal(failed.exitCode,3)
  assert.match(failed.status,/salió con código 3/)
  assert.match(failed.output,/missing dependency/)
  assert.doesNotMatch(failed.output + failed.command,/abcdefghijklmnop1234567890/)
  assert.equal((await ensure({commit:bad,task:'two'})).ok,false)
  assert.equal((await runs()).length,4,'another task reuses the failure')
  assert.equal((await ensure({commit:bad,task:'one'})).ok,false)
  assert.equal((await ensure({commit:bad,task:'two'})).ok,false)
  assert.equal((await runs()).length,6,'a retry repeats it')
  assert.equal((await ensure({commit:bad})).ok,false)
  assert.equal((await runs()).length,6,'a pass without a task does not')
  assert.equal((await ensure({commit:bad,recheck:true})).ok,false)
  assert.equal((await runs()).length,7)
  assert.equal((await knownBaseChecks({state,name:'modules/app',commit:bad,checks:[check]})).status,'failing')
  assert.equal((await stat(join(state,'base-checks','modules_app.json'))).mode & 0o777,0o600)
  assert.match(describeFailure(failed,'modules/app'),/salió con código 3.*\.crew\/base-checks\/modules_app\.json/)

  for (const path of await runs()) assert.equal(existsSync(path),false,'every worktree is gone')
})

test('the setup runs before the checks on the unchanged base', async t => {
  const {commit,ensure} = await project(t)
  const head = await commit('code.txt','0')
  const node = script => [process.execPath,'-e',script]
  const checks = baseChecksOf({task:{setup:[node('require("node:fs").writeFileSync("installed","")')],
    checks:[node('process.exit(require("node:fs").existsSync("installed") ? 0 : 1)')]}})
  assert.deepEqual(await ensure({commit:head,checks}),{ok:true})
})

test('a later command does not run after a failure, and a dropped pass is checked again', async t => {
  const {source,state,git,commit,check,runs,ensure} = await project(t)
  const good = await commit('code.txt','0')
  const stopped = await ensure({commit:good,checks:[[process.execPath,'-e','process.exit(2)'],check]})
  assert.equal(stopped.ok,false)
  assert.equal((await runs()).length,0)
  assert.equal((await ensure({commit:good,checks:[['crew-no-such-program']]})).ok,false)

  await forgetBaseChecks(state,'modules/app')
  assert.equal((await knownBaseChecks({state,name:'modules/app',commit:good,checks:[['crew-no-such-program']]})).status,
    'failing','a failure is kept')
  assert.deepEqual(await ensure({commit:good}),{ok:true})
  await forgetBaseChecks(state,'modules/app')
  assert.deepEqual(await ensure({commit:good}),{ok:true})
  assert.equal((await runs()).length,2)
  assert.equal(git('worktree','list').split('\n').length,1)
  await assert.rejects(ensure({commit:'0'.repeat(40)}),/Command failed/,'no worktree is not a result of the checks')
  assert.equal(existsSync(join(source,'.git')),true)
})

test('the time limit stops the checks and removes the worktree', async t => {
  const {git,commit,ensure} = await project(t)
  const head = await commit('code.txt','0')
  const slow = await ensure({commit:head,checks:[[process.execPath,'-e','setTimeout(() => {},60000)']],timeoutMs:300})
  assert.equal(slow.ok,false)
  assert.equal(slow.exitCode,null)
  assert.match(slow.status,/límite/)
  assert.equal(git('worktree','list').split('\n').length,1)
})

test('a record that is a link is refused', async t => {
  const {root,state,commit,ensure} = await project(t)
  const head = await commit('code.txt','0')
  await mkdir(join(state,'base-checks'),{recursive:true})
  await symlink(join(root,'elsewhere'),join(state,'base-checks','modules_app.json'))
  await assert.rejects(ensure({commit:head}),/enlace simbólico/)
})

test('the base is read from origin without writing a ref', async t => {
  const {root,source,git,commit} = await project(t)
  await commit('code.txt','0')
  const clone = join(root,'clone')
  execFileSync('git',['clone','-q',source,clone])
  const old = execFileSync('git',['-C',clone,'rev-parse','refs/remotes/origin/main'],{encoding:'utf8'})
  const newer = await commit('code.txt','1')
  assert.equal(await originCommit(join(clone,'.git'),'main'),newer)
  execFileSync('git',['-C',clone,'cat-file','-e',newer])
  assert.equal(execFileSync('git',['-C',clone,'rev-parse','refs/remotes/origin/main'],{encoding:'utf8'}),old)
  await assert.rejects(originCommit(clone,'gone'),/No se pudo consultar la rama gone/)
  git('branch','-m','other')
  await assert.rejects(originCommit(clone,'main'),/No se pudo consultar/)
})
