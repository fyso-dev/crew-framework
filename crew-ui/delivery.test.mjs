import assert from 'node:assert/strict'
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {inspectDelivery} from './delivery.mjs'

const head = 'a'.repeat(40), baseOid = 'b'.repeat(40), moved = 'c'.repeat(40)
const forge = 'etendo-ai/etendo_schema_forge', go = 'etendo-ai/com.etendoerp.go'
const url = (repo, number = 1) => `https://github.com/${repo}/pull/${number}`

function remotePull(repo, number, overrides = {}) {
  const pr = {number, url:url(repo,number), repository:{nameWithOwner:repo}, state:'OPEN', headRefName:'feature/ETP-17',
    headRefOid:head, baseRefName:'develop', baseRef:{target:{oid:baseOid}}, mergeable:'MERGEABLE', mergeStateStatus:'CLEAN',
    reviewDecision:null, updatedAt:'2026-12-22T16:00:00Z', mergedAt:null, isDraft:false, mergeCommit:null, ...overrides}
  return {...pr, commits:pr.commits ?? {nodes:[{commit:{oid:pr.headRefOid, committedDate:pr.updatedAt,
    statusCheckRollup:{state:'SUCCESS'}}}]}}
}

async function fixture(t, etendo = false) {
  const workspace = await mkdtemp(join(tmpdir(),'crew-delivery-'))
  t.after(() => rm(workspace,{recursive:true,force:true}))
  const state = join(workspace,'.crew'), task = etendo ? 'ETP-17' : 'TASK-17'
  const handoffDir = join(workspace,'worktrees',task,'.crew-ticket')
  await mkdir(join(state,'delivery'),{recursive:true})
  await mkdir(handoffDir,{recursive:true})
  const policies = [{repo:forge,path:'schema-forge',base:'develop',requireCurrentBase:true},
    {repo:go,path:'modules/com.etendoerp.go',base:'develop',requireCurrentBase:true}]
  const calls = [], compareCalls = []
  const mocks = new Map()
  const config = () => writeFile(join(state,'repositories.json'),JSON.stringify({repositories:policies}))
  await config()
  function inspect(urls, options = {}) {
    return inspectDelivery({workspace,state,task,etendo,urls,
      runGraphql:({variables,timeout}) => {
        assert.ok(timeout > 0 && timeout <= 5000)
        const {owner0,name0,number0} = variables
        const repo = `${owner0.toLowerCase()}/${name0.toLowerCase()}`
        calls.push([repo,number0])
        const mock = mocks.get(repo + '#' + number0)
        return mock ? mock() : {data:{r0:{pullRequest:remotePull(repo,number0)}}}
      },
      runCompare:args => {
        compareCalls.push(args)
        assert.equal(args.baseOid,baseOid)
        assert.equal(args.head,head)
        return {base:baseOid,mergeBase:baseOid,status:'ahead',behindBy:0}
      }, ...options})
  }
  const putEvidence = pulls => writeFile(join(state,'delivery',task+'.json'),JSON.stringify({version:1,task,pulls}))
  const handoff = source => writeFile(join(handoffDir,'handoff.md'),source)
  return {inspect, calls, compareCalls, mocks, putEvidence, handoff, config, policies}
}

const passed = (repo, number = 1, sha = head) => ({repo,number,review:{verdict:'approved',sha},qa:{verdict:'passed',sha}})
const stage = (name, verdict, body) => `## [crew:${name}] ${verdict} — 2026-12-22T15:23:16.789Z\n\n${body}\n\n`

test('uses exact head evidence, canonicalizes duplicates, and isolates inaccessible PRs',async t => {
  const f = await fixture(t)
  await f.putEvidence([passed(forge),passed(go,1,moved)])
  f.mocks.set(forge+'#9',() => ({data:{r0:null},errors:[{message:'private stderr'}]}))
  const report = await f.inspect([url(forge),url(forge.toUpperCase())+'/?foo=1',url(forge,9),url(go)])
  assert.equal(report.task,'TASK-17')
  assert.deepEqual(report.pulls.map(row => row.level),['ready','unknown','blocked'])
  assert.equal(report.pulls[0].upToDate,true)
  assert.equal(report.pulls[1].head,null)
  assert.doesNotMatch(JSON.stringify(report),/private stderr/)
  assert.match(report.pulls[2].reasons.join(' '),/otro SHA/)
  assert.equal(f.calls.filter(([name,number]) => name === forge && number === 1).length,2)
})

test('re-checks the base around ancestry and preserves configured and GitHub protection requirements',async t => {
  const f = await fixture(t)
  await f.putEvidence([passed(forge),passed(go)])
  let reads = 0
  f.mocks.set(forge+'#1',() => ({data:{r0:{pullRequest:remotePull(forge,1,
    reads++ === 0 ? {} : {baseRef:{target:{oid:moved}}})}}}))
  const movedBase = (await f.inspect([url(forge)])).pulls[0]
  assert.equal(movedBase.baseOid,moved)
  assert.equal(movedBase.level,'unknown')
  assert.match(movedBase.reasons[0],/cambió/)

  f.mocks.delete(forge+'#1')
  const runCompare = () => ({base:baseOid,mergeBase:moved,status:'diverged',behindBy:1})
  const behind = (await f.inspect([url(forge)],{runCompare})).pulls[0]
  assert.equal(behind.upToDate,false)
  assert.equal(behind.level,'blocked')

  f.policies[0].requireCurrentBase = false
  await f.config()
  const ready = (await f.inspect([url(forge)],{runCompare:assert.fail})).pulls[0]
  assert.equal(ready.upToDate,null)
  assert.equal(ready.level,'ready')
  reads = 0
  f.mocks.set(forge+'#1',() => ({data:{r0:{pullRequest:remotePull(forge,1,
    reads++ === 0 ? {} : {baseRef:{target:{oid:moved}}})}}}))
  const movedOptionalBase = (await f.inspect([url(forge)],{runCompare:assert.fail})).pulls[0]
  assert.equal(movedOptionalBase.level,'unknown')
  assert.equal(movedOptionalBase.baseOid,moved)
  f.mocks.set(forge+'#1',() => ({data:{r0:{pullRequest:remotePull(forge,1,{mergeStateStatus:'BLOCKED'})}}}))
  f.mocks.set(go+'#1',() => ({data:{r0:{pullRequest:remotePull(go,1,{commits:{nodes:[{commit:{oid:head,
    committedDate:'2026-12-22T16:00:00Z',statusCheckRollup:null}}]}})}}}))
  assert.deepEqual((await f.inspect([url(forge),url(go)])).pulls.map(row => row.level),['blocked','unknown'])
})

test('binds real legacy forms per repo and lets a later ambiguous stage supersede older positives',async t => {
  const f = await fixture(t,true)
  const legacy = [stage('review','APPROVE',`ETP-17 review APPROVE - SF#1, SHA ${head}\nDiff: origin/develop (${baseOid})...SHA.`),
    stage('qa','PASS',`QA PASS - SF#1 (${forge}), SHA ${head}`),
    stage('review','APPROVE',`Reviewer report ETP-17 (alex), review after develop sync\n\nVERDICT: APPROVE\n\nHead reviewed: ${head} (modules/com.etendoerp.go, feature/ETP-17). Effort: high.`),
    stage('qa','PASS',`QA PASS go#1 (${go}, dir modules/com.etendoerp.go, base develop).\nQA'd SHA: ${head} (local; previous remote head ${moved}).`)].join('')
  await f.handoff(legacy)
  assert.deepEqual((await f.inspect([url(forge),url(go)])).pulls.map(row => row.level),['ready','ready'])
  await f.putEvidence([passed(forge),passed(go)])
  await f.handoff(legacy+stage('qa','FAIL',`QA FAIL core#1 and go#1, SHA ${head}`))
  const ambiguous = await f.inspect([url(forge),url(go)])
  assert.deepEqual(ambiguous.pulls.map(row => row.level),['ready','unknown'])
  assert.equal(ambiguous.pulls[1].qa,null)
})

test('does not borrow a SHA from context or reuse ambiguous generic evidence',async t => {
  const f = await fixture(t,true)
  await f.putEvidence([passed(forge),passed(forge)])
  await f.handoff(stage('review','APPROVE',`Review SF#1. Base SHA: ${head}.`) +
    stage('qa','PASS',`QA PASS SF#1, SHA ${moved}.\nCurrent GitHub head: ${head}.`))
  const first = (await f.inspect([url(forge)])).pulls[0]
  assert.equal(first.level,'unknown')
  assert.equal(first.review,null)
  await f.putEvidence([])
  const second = (await f.inspect([url(forge)])).pulls[0]
  assert.equal(second.level,'blocked')
  assert.equal(second.review,null)
  assert.equal(second.qa.sha,moved)
})
