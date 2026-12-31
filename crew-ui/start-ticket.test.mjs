import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {mockDagu} from '../tests/fixtures/dagu.mjs'
import {startEtendoTicket} from './start-ticket.mjs'

test('native Factory start creates the ticket worktree once and pins the repository', async t => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-etendo-factory-start-')))
  t.after(() => rm(workspace,{recursive:true,force:true}))
  const state = join(workspace,'.crew')
  const ticket = 'ETP-1234'
  await mkdir(join(state,'agents'),{recursive:true})
  await mkdir(join(workspace,'bin'))
  await mockDagu(t,state)
  await writeFile(join(state,'agents','developer.md'),'# Developer')
  await writeFile(join(state,'flows.json'),JSON.stringify({bugfix:{steps:[{status:'dev',agent:'developer',engine:'factory'}],after:[]}}))
  await writeFile(join(state,'factory.json'),JSON.stringify({repositories:{'schema-forge':{
    task:{scope:{allow:['src/**'],protected:['package.json']},checks:[['true']]},
  }}}))
  await writeFile(join(workspace,'bin','worktree'), '#!/bin/sh\nset -eu\n' +
    'printf "%s\\n" "$1" >> invocations\n' +
    'mkdir -p "worktrees/$1/schema-forge"\n' +
    'for repo in "worktrees/$1" "worktrees/$1/schema-forge"; do\n' +
    '  git -C "$repo" init -q\n' +
    '  git -C "$repo" -c user.name=Test -c user.email=test@example.invalid commit --allow-empty -qm Baseline\n' +
    'done\n', {mode:0o700})
  const options = {workspace,state,ticket,prompt:'Fix the behavior with a focused regression.'}
  const started = await startEtendoTicket(options)
  assert.equal(started.task,ticket)
  assert.equal(started.factoryRepository,'schema-forge')
  assert.equal(started.existing,false)
  assert.match(started.url,/#ticket=ETP-1234$/)
  assert.equal(started.repository,join(workspace,'worktrees',ticket,'schema-forge'))
  const repeated = await startEtendoTicket(options)
  assert.equal(repeated.existing,true)
  assert.equal(repeated.dagu.runId,started.dagu.runId)
  assert.equal(await readFile(join(workspace,'invocations'),'utf8'),ticket + '\n')
})
