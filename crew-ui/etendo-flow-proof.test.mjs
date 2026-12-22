import assert from 'node:assert/strict'
import {readFile,rm,symlink,writeFile} from 'node:fs/promises'
import {test} from 'node:test'
import {join} from 'node:path'
import {etendoProofFixture,approvalRows,prompt,repo,branch,base} from '../tests/fixtures/etendo-flow-proof.mjs'

test('QA recovery identifies the approved Etendo checkout without querying GitHub',async t => {
  const p = await etendoProofFixture(t)
  assert.deepEqual(await p.verify('qa'),{target:repo+':'+branch,pr:repo+'#13',commit:p.commit,approvalRows})
  await assert.rejects(readFile(p.trace),{code:'ENOENT'})
  await assert.rejects(p.verify('qa',{commit:'f'.repeat(40)}),/HEAD/)
  for (const invalid of [
    prompt + ' See test-org/other#14.',
    prompt.replace(branch,'feature/ETP-999'),
    prompt.replace(base,'develop'),
  ]) await assert.rejects(p.verify('qa',{}, {prompt:invalid}),/target|base/i)
  await assert.rejects(p.verify('review'),/stage/i)
  await assert.rejects(p.verify('qa',{}, {adapter:'generic'}),/Etendo/i)
})

test('push recovery requires the observed ship operation and a read-only GitHub query at the approved head',async t => {
  const p = await etendoProofFixture(t)
  assert.deepEqual(await p.verify('push'),{target:repo+':'+branch,pr:repo+'#13',commit:p.commit,ci:'passed',approvalRows})
  const args = JSON.parse(await readFile(p.trace,'utf8'))
  assert.deepEqual(args.slice(0,4),['api','graphql','--hostname','github.com'])
  assert.ok(args.includes('owner=test-org') && args.includes('repository=example_core') && args.includes('number=13'))
  assert.match(args.find(arg => arg.startsWith('query=')),/^query=query\b/)
  for (const bad of [{args:['--fast','--repo','example_core','--dry-run']},{args:['--fast','--repo','other']},
    {args:['--repo','example_core']},{args:['--fast','--fast','--repo','example_core']},
    {ticket:'ETP-999'},{at:'2026-12-21T19:12:39.257Z'},{mode:'refused-running'}]) {
    await p.writeAudit({...p.auditRow,...bad})
    await assert.rejects(p.verify('push'),/push receipt/i)
  }
  for (const second of [{},{forceWithLease:true},{args:['--fast','--repo','other']}]) {
    await p.writeAudit(p.auditRow,{...p.auditRow,pid:301,...second})
    await assert.rejects(p.verify('push'),/push receipt/i)
  }
  await p.writeAudit(p.auditRow)
  await p.writeReceipt('[ship runner] ended exit=1')
  await assert.rejects(p.verify('push'),/push receipt/i)
  for (const command of [p.runnerCommand.replace(p.ticket,'ETP-999'),p.runnerCommand.replace('--fast','--dry-run')]) {
    await p.writeReceipt('[ship runner] ended exit=0',command)
    await assert.rejects(p.verify('push'),/push receipt/i)
  }
})

test('push recovery rejects stale or incomplete GitHub proof and symlinked local evidence',async t => {
  const p = await etendoProofFixture(t)
  for (const change of [
    pr => { pr.headRefOid = 'a'.repeat(40) },
    pr => { pr.headRepository.nameWithOwner = 'fork/example_core' },
    pr => { pr.state = 'CLOSED' },
    pr => { pr.isDraft = true },
    pr => { pr.mergeable = 'UNKNOWN' },
    pr => { pr.baseRefName = 'develop' },
    pr => { pr.headRefName = 'feature/ETP-999' },
    pr => { pr.statusCheckRollup.contexts.nodes[0].conclusion = 'NEUTRAL' },
    pr => { pr.statusCheckRollup.contexts.nodes[1].state = 'PENDING' },
    pr => { pr.statusCheckRollup.contexts.totalCount = 3 },
    pr => { pr.statusCheckRollup.contexts.pageInfo.hasNextPage = true },
    pr => { pr.statusCheckRollup.contexts = {totalCount:0,pageInfo:{hasNextPage:false},nodes:[]} },
  ]) {
    const response = p.makeAnswer()
    change(response.data.repository.pullRequest)
    await writeFile(p.answer,JSON.stringify(response))
    await assert.rejects(p.verify('push'),/GitHub/i)
  }
  await rm(p.receipt)
  await symlink(p.answer,p.receipt)
  await assert.rejects(p.verify('push'),/push receipt/i)
})

test('Etendo proof requires the currently approved goal revision and an exact non-superseded launch',async t => {
  const p = await etendoProofFixture(t)
  for (const board of [
    p.board.replace('approved |','revoked |'),
    p.board.replace('launch `pr-review`','do not launch `pr-review`'),
    p.board.replace('launch `pr-review`','launch `pr-review` or `another`'),
    p.board.replace('launch `pr-review`','launch `different`'),
    p.board.replace(p.ticket,p.ticket+'0'),
    p.board.replace(p.ticket,p.ticket+' pending, ETP-999'),
    p.board.replace('per ticket','for ETP-999'),
    p.board.replace(p.ticket,p.ticket+' and ETP-999').replace('per ticket','for this ticket'),
    p.board.replace('Owner decision','Owner placed '+p.ticket+' on hold.'),
    p.board.replace('| 58 |','| 52 | Hold decision | PIPELINE | Owner placed '+p.ticket+' on hold. | Owner | owner | blocked |\n| 58 |'),
    p.board.replace('| 58 |','| 52 | Hold decision | PIPELINE | Hold the referenced ticket. | '+p.ticket+' | owner | blocked |\n| 58 |'),
    p.board.replace('| 58 |','| 57 |'),
    p.board + p.board.split('\n')[2] + '\n',
    p.board.replace(p.board.split('\n')[3],p.board.split('\n')[2].replace('| 47 |','| 58 |')),
    p.board.replace('Owner decision','Pinned commit ' + '1'.repeat(40)),
    p.board + '| 59 | '+p.ticket+' | PIPELINE | Owner put flow on hold. | New decision | owner | blocked |\n',
  ]) {
    await writeFile(p.boardFile,board)
    await assert.rejects(p.verify('qa'),/approv|launch/i)
  }
  await writeFile(p.boardFile,p.board)
  await assert.rejects(p.verify('qa',{}, {prompt:prompt.replace('47, 58','47, 47')}),/approv|launch/i)
  for (const goal of [p.goal.replace(/- \*\*Approved by:[^\n]+\n/,''),p.goal+'- **State:** revoked\n',
    p.goal.replace('owner (fixture)','revoked by owner (fixture)')]) {
    await writeFile(p.goalFile,goal)
    await assert.rejects(p.verify('qa'),/goal.*approv/i)
  }
  await writeFile(p.goalFile,p.goal.replace('Revision:** 2','Revision:** 3'))
  await assert.rejects(p.verify('qa'),/revision/i)
  await assert.rejects(p.verify('push'),/revision/i)
  await assert.rejects(readFile(p.trace),{code:'ENOENT'})
})

test('the approved Etendo checkout still resolves with a nonconflicting PM launch adapter',async t => {
  const p = await etendoProofFixture(t)
  const adapter = join(p.workspace,'pm-adapter.mjs')
  await writeFile(adapter,`export default {id:'pm-home',claims:scope => scope === 'pm',
    target(){ throw Error('PM cannot handle Etendo') },resume(){},prepare(){},invocation(){}}`)
  const previous = process.env.CREW_LAUNCH_ADAPTERS
  process.env.CREW_LAUNCH_ADAPTERS = adapter
  t.after(() => {
    if (previous === undefined) delete process.env.CREW_LAUNCH_ADAPTERS
    else process.env.CREW_LAUNCH_ADAPTERS = previous
  })
  const proof = await p.verify('qa')
  assert.equal(proof.commit,p.commit)
  assert.deepEqual(proof.approvalRows,approvalRows)
})

test('push proof fails when the owner withdraws launch approval during the GitHub read',async t => {
  const p = await etendoProofFixture(t)
  await writeFile(p.boardAfterQuery,p.board.replace('approved |','revoked |'))
  await assert.rejects(p.verify('push'),/launch approval/)
  assert.ok((await readFile(p.trace,'utf8')).includes('graphql'))
})
