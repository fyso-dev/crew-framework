import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {delimiter, dirname, join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'

import {pullRequestPolicy, validation} from '../factory/test-support/flow.js'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('../crew.mjs',import.meta.url))
const repo = 'etendo-ai/etendo_schema_forge'
const at = '2026-12-01T12:00:00Z', head = 'a'.repeat(40)
const done = {pageInfo:{hasNextPage:false,endCursor:null}}

const row = {id:'PVTI_1',isArchived:false,updatedAt:at,linked:null,
  status:{__typename:'ProjectV2ItemFieldSingleSelectValue',name:'Completado'},
  content:{__typename:'Issue',id:'I_1',state:'CLOSED',number:4,url:`https://github.com/${repo}/issues/4`,
    repository:{nameWithOwner:repo},title:'Card',body:'',createdAt:at,
    comments:{pageInfo:{hasPreviousPage:false,startCursor:null},nodes:[]},
    assignees:{...done,nodes:[{login:'owner'}]},
    closedByPullRequestsReferences:{...done,nodes:[{url:`https://github.com/${repo}/pull/7`}]}}}
const board = {data:{repositoryOwner:{login:'etendo-ai',projectV2:{id:'PVT_1',number:3,closed:false,
  statusDefinition:{__typename:'ProjectV2SingleSelectField'},items:{...done,totalCount:1,nodes:[row]}}}}}
const pulls = {data:{r0:{pullRequest:{number:7,url:`https://github.com/${repo}/pull/7`,repository:{nameWithOwner:repo},
  state:'OPEN',headRefOid:head,headRefName:'feature/ETP-9',title:'Change "$(x)"\u001b[2J',isCrossRepository:false,
  baseRefName:'develop',baseRef:{target:{oid:head}},mergeable:'MERGEABLE',reviewDecision:null,updatedAt:at,mergedAt:null,
  isDraft:false,mergeCommit:null,commits:{nodes:[{commit:{oid:head,committedDate:at,statusCheckRollup:null}}]}}}}}

test('crew pr-feed reads GitHub through gh, notifies a repeated failure once and prints a DAG Dagu keeps intact', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(),'crew-pr-feed-cli-')))
  t.after(() => rm(root,{recursive:true,force:true}))
  const workspace = join(root,'my "work" space'), bin = join(root,'bin')
  await mkdir(workspace)
  await mkdir(bin)
  const env = {...process.env,PATH:[bin,dirname(process.execPath),'/usr/bin','/bin'].join(delimiter)}
  const crew = (...args) => exec(process.execPath,[cli,...args],{cwd:workspace,env})
  const failed = async (...args) => crew(...args).then(() => assert.fail('it should fail'),error => error)
  const gh = body => writeFile(join(bin,'gh'),'#!/usr/bin/env node\n' + body,{mode:0o700})
  const answer = `const query = process.argv.find(value => value.startsWith('query='))
console.log(query.includes('CrewOpenPulls') ? process.env.OPEN_PULLS ?? '{"data":{"repository":{"pullRequests":' +
  '{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}'
  : query.includes('CrewBoardPage') ? ${JSON.stringify(JSON.stringify(board))} : ${JSON.stringify(JSON.stringify(pulls))})`
  await gh(answer)
  const osascript = body => writeFile(join(bin,'osascript'),'#!/usr/bin/env node\n' + body,{mode:0o700})
  const shown = 'require("fs").appendFileSync(' + JSON.stringify(join(root,'notified')) +
    ',JSON.stringify(process.argv.slice(2))+"\\n")'
  await osascript(shown)
  await crew('init')
  const state = join(workspace,'.crew')
  await writeFile(join(state,'agents','developer.md'),'# Developer')
  await writeFile(join(state,'flows.json'),JSON.stringify({validate:{steps:[{status:'dev',agent:'developer',
    engine:'factory'}],after:[]}}))
  await writeFile(join(state,'factory.json'),JSON.stringify({repositories:{'schema-forge':{pullRequest:{task:{
    scope:{allow:['src/**'],protected:['package.json']},checks:[['true']],
    pullRequest:{...pullRequestPolicy(),repository:repo},workflow:{flow:validation()}}}}}}))
  await writeFile(join(workspace,'.crew','pr-feed.json'),JSON.stringify({project:{owner:'etendo-ai',number:3},
    statuses:['Completado'],assignee:'owner',flow:'validate',repositories:{[repo]:'schema-forge'}}))

  for (const args of [['--nope'],['--print-dag','--json'],['--json','--json']])
    assert.match((await failed('pr-feed',...args)).stderr,/Usage: crew pr-feed/,args.join(' '))
  // The queue finds its card with the real board reader, where only an ETP key names a ticket.
  const settings = join(state,'pr-feed.json')
  const plain = await readFile(settings,'utf8')
  const keyed = {data:structuredClone(board.data)}
  Object.assign(keyed.data.repositoryOwner.projectV2.items.nodes[0].content,
    {state:'OPEN',title:'ETP-12: read UTF-8 files',closedByPullRequestsReferences:{...done,nodes:[]}})
  await writeFile(join(state,'brief.md'),'Read UTF-8 files')
  await writeFile(join(state,'factory.json'),JSON.stringify({repositories:{'schema-forge':{
    ...JSON.parse(await readFile(join(state,'factory.json'),'utf8')).repositories['schema-forge'],
    task:{scope:{allow:['src/**'],protected:['package.json']},checks:[['true']]}}}}))
  await writeFile(settings,JSON.stringify({...JSON.parse(plain),
    tickets:{flow:'validate',minFreeGb:0.001,queue:[{ticket:'ETP-12',repository:'schema-forge',brief:'.crew/brief.md'}]}}))
  await gh(answer.replace(JSON.stringify(JSON.stringify(board)),JSON.stringify(JSON.stringify(keyed))))
  const paths = ['.','schema-forge','schema_forge_core','modules/com.etendoerp.go']
  await writeFile(join(state,'repositories.json'),JSON.stringify({repositories:paths.map(path =>
    ({repo:path === 'schema-forge' ? repo : 'etendo-ai/' + (path === '.' ? 'etendo_core' : path.split('/').at(-1)),
      path,base:'main'}))}))
  // Another ticket's worktree says which checkout a branch would be resumed from.
  const origin = join(root,'origin'), source = join(root,'source')
  await mkdir(origin)
  for (const args of [['init','-q','-b','main'],['-c','user.name=Test','-c','user.email=test@example.invalid',
    'commit','--allow-empty','-qm','Baseline']]) await exec('git',['-C',origin,...args])
  await exec('git',['clone','-q',origin,source])
  for (const path of paths)
    await exec('git',['-C',source,'worktree','add','-q','--detach',join(workspace,'worktrees','ETP-1',path)])
  assert.equal((await crew('pr-feed','--dry-run')).stdout,'Se iniciaría la tarea ETP-12. La base aún no está comprobada.\n')
  // An open pull request that no card links is asked to GitHub.
  env.OPEN_PULLS = JSON.stringify({data:{repository:{pullRequests:{pageInfo:{hasNextPage:false},
    nodes:[{number:8,url:`https://github.com/${repo}/pull/8`,title:'Change',headRefName:'feature/ETP-12'}]}}}})
  assert.match((await crew('pr-feed','--dry-run')).stdout,/Omitido ETP-12: ya tiene el PR abierto .*pull\/8\./)
  delete env.OPEN_PULLS
  // The free space is read from the real volume.
  await writeFile(settings,(await readFile(settings,'utf8')).replace('0.001','1000000000'))
  assert.match((await crew('pr-feed','--dry-run')).stdout,/menos de 1000000000 GB libres/)
  await writeFile(settings,plain)
  await gh(answer)
  const preview = await crew('pr-feed','--dry-run')
  assert.equal(preview.stdout,'Se iniciaría la validación de PR ' + repo + '#7 (ETP-9).\n')
  assert.equal(JSON.parse((await crew('pr-feed','--dry-run','--json')).stdout).pullRequest.number,7)

  const notified = async () => (await readFile(join(root,'notified'),'utf8').catch(() => '')).split('\n').filter(Boolean)
  // A worktree that cannot be created ends the pass as a failure, with the reason and the ticket.
  await mkdir(join(workspace,'bin'))
  await writeFile(join(workspace,'bin','worktree'),'#!/bin/sh\nexit 1\n',{mode:0o700})
  const broken = await failed('pr-feed','--notify')
  assert.equal(broken.code,1)
  assert.match(broken.stderr,/La pasada falló: no se pudo iniciar la validación de PR .*ETP-9\): bin\/worktree failed/)
  await rm(join(root,'notified'))

  await gh('process.exit(1)')
  // Neither a manual pass nor a notification macOS refuses uses the notice up.
  await failed('pr-feed')
  await osascript('process.exit(1)')
  assert.match((await failed('pr-feed','--notify')).stderr,/No se pudo mostrar la notificación/)
  await osascript(shown)
  for (let pass = 0; pass < 2; pass++)
    assert.match((await failed('pr-feed','--notify')).stderr,/La pasada falló: no se pudo leer GitHub/)
  assert.equal((await notified()).length,1)
  // The text is an argument of the script, never part of its source.
  const sent = JSON.parse((await notified())[0])
  assert.match(sent.at(-1),/^La pasada falló/)
  assert.ok(!sent.slice(0,-1).join(' ').includes('GitHub'))
  // gh exits 1 on a refused field and prints the answer: the failure names the pull request to unlink.
  await gh(`const query = process.argv.find(value => value.startsWith('query='))
if (query.includes('CrewBoardPage')) console.log(${JSON.stringify(JSON.stringify(board))})
else { console.log('{"data":{"r0":null},"errors":[{"path":["r0"]}]}'); process.exit(1) }`)
  assert.match((await failed('pr-feed')).stderr,
    new RegExp('no se pudo leer GitHub .*pull request ' + repo + '#7, linked from https://github.com/' + repo + '/issues/4'))
  await rm(join(workspace,'.crew','pr-feed.json'))
  assert.match((await failed('pr-feed','--notify')).stderr,/Falta \.crew\/pr-feed\.json/)
  assert.equal((await notified()).length,2)

  await writeFile(join(bin,'git'),'#!/bin/sh\n',{mode:0o700})
  const dag = (await crew('pr-feed','--print-dag')).stdout
  const values = [...dag.matchAll(/^(?:        - |      command: |  - PATH: )(".*")$/gm)].map(match => JSON.parse(match[1]))
  assert.deepEqual(values.slice(1),[process.execPath,cli,'pr-feed','--state-root',workspace,'--notify'])
  assert.ok([bin,dirname(process.execPath)].every(directory => values[0].split(delimiter).includes(directory)))
  assert.match(dag,/^schedule: "\*\/10 \* \* \* \*"\noverlap_policy: skip$/m)
})
