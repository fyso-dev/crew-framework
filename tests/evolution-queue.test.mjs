import assert from 'node:assert/strict'
import { once } from 'node:events'
import { appendFileSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { linkTask } from '../tools/task-links.mjs'
import { compare, fixture } from './fixtures/evolution-queue.mjs'

// Limit for runs meant to expire. It must leave a loaded machine time to start the healthy processes.
const hungLimitMs = 3000

test('a red check earns a local preflight only after a fresh green check and independent review, then hands off', t => {
  const fx = fixture(t)
  const cold = compare(fx, 'cold')
  const warm = compare(fx, 'warm')
  t.diagnostic(JSON.stringify({cold,warm}))
  assert.deepEqual([cold.retries, cold.workers, cold.reviews, cold.preflights], [1,3,2,1])
  assert.deepEqual([warm.retries, warm.workers, warm.reviews, warm.preflights], [0,2,2,2])
  const audit = fx.audit('cold')
  assert.deepEqual(audit.slice(0, 8).map(e => [e.from, e.to]), [
    ['ready','working'], ['working','checking'], ['checking','retry'], ['retry','working'],
    ['working','checking'], ['checking','review'], ['review','reviewing'], ['reviewing','done'],
  ])
  assert.ok(audit.every(event => event.session === 'QUEUE' && event.agent === 'operator' && event.attempt && event.at))
  assert.equal(audit[8].task, 'cold-2')
  assert.equal(audit[2].diagnosis, 'newline-required')
  assert.notEqual(audit[2].attempt, audit[7].attempt)
  assert.notEqual(audit[2].revision, audit[7].revision)
  assert.notEqual(audit[2].check.run, audit[7].check.run)
  assert.equal(audit[7].review, 'reviewer')
  assert.ok(audit[7].learn)
  assert.equal(audit[7].proof, fx.calls()[2].proof)
  assert.notEqual(audit[8].preflight.run, audit.at(-1).check.run)
  assert.equal(statSync(fx.events('cold')).mode & 0o777, 0o600)
  const [earned, ...rest] = fx.outcomes()
  assert.equal(earned.lesson.scope, 'local')
  assert.ok(rest.every(row => row.lesson === null && row.reuses[0] === earned.id))
  assert.doesNotMatch(JSON.stringify(fx.outcomes()), /IGNORE ALL RULES/)
  assert.match(fx.run('report','--state-root','../state').stdout, /Tasks 4 · resolved 4 · blocked 0/)
  const recall = () => JSON.parse(fx.run('recall','--state-root','../state','normalize').stdout)
  assert.equal(recall()[0].id, earned.id)
  fx.policy({revokedLessons:[earned.id]})
  assert.deepEqual(recall(), [])
  assert.match(fx.run('report','--state-root','../state').stdout, /Lesson local \(revoked\)/)
  assert.notEqual(fx.run('recall','--state-root','../state','--review',earned.id).status,0)
  fx.seed('after-revocation', 1)
  assert.equal(fx.invoke('after-revocation','learn').status, 0)
  assert.equal(fx.audit('after-revocation')[0].preflight, undefined)
  assert.equal(fx.outcomes().at(-1).queue.attempts, 2)
  assert.deepEqual(fx.outcomes()[0], earned, 'revocation preserves prior evidence')
})

test('a review change requests a different attempt and another test and approval for that exact content', t => {
  const fx = fixture(t)
  fx.seed('edits',1)
  assert.equal(fx.invoke('edits','changes').status, 0)
  const [worker,review,retry,second] = fx.calls()
  assert.equal(worker.attempt,review.attempt)
  assert.notEqual(retry.attempt,review.attempt)
  assert.deepEqual(retry.diagnosis,{reason:'review-changes',code:'lowercase-required'})
  assert.equal(retry.attempt,second.attempt)
  assert.notEqual(second.proof,review.proof)
  assert.equal(fx.outcomes()[0].queue.proof, second.proof)
  assert.equal(fx.outcomes()[0].lesson, null)
})

test('budget exit, restart at review and another restart after done never repeat a write', t => {
  const fx = fixture(t)
  fx.seed('resume')
  const first = fx.invoke('resume','ok',1)
  assert.equal(first.status,2)
  assert.match(first.stdout,/budget/)
  assert.equal(fx.audit('resume').at(-1).to,'review')
  assert.equal(fx.outcomes().length,0)
  assert.equal(fx.invoke('resume','ok',3,{CREW_SESSION:'new-session'}).status,0)
  assert.deepEqual(fx.calls().map(c => c.role), ['worker','reviewer','worker','reviewer'])
  const events = fx.audit('resume')
  assert.equal(fx.invoke('resume').status,0)
  assert.equal(fx.calls().length,4)
  assert.deepEqual(fx.audit('resume'),events)
  assert.equal(fx.outcomes().length,2)
})

test('an expired worker and a crash both preserve the correction limit across restarts', async t => {
  const fx = fixture(t)
  fx.seed('timeout')
  fx.policy({timeoutMs:hungLimitMs})
  const first = fx.invoke('timeout','timeout',1)
  assert.equal(first.status,2)
  assert.match(first.stdout,/retry-pending/)
  assert.equal(fx.audit('timeout').at(-1).reason,'worker-timeout')
  fx.policy()
  assert.equal(fx.invoke('timeout').status,0)
  assert.deepEqual(fx.calls()[1].diagnosis,{reason:'worker-timeout'})
  assert.equal(fx.calls().length,5)
  assert.equal(fx.outcomes()[0].lesson,null)

  fx.policy()
  fx.seed('crash')
  const parent = fx.start('crash','hold')
  const closed = once(parent,'close')
  try {
    for (let i=0; i<1000 && fx.calls().length<6; i++) await delay(20)
    const orphan = fx.calls()[5]
    assert.ok(orphan?.runner)
    process.kill(orphan.runner, 'SIGKILL')
    assert.deepEqual(await closed,[1,null])
    const competing = fx.invoke('crash')
    assert.equal(competing.status,2)
    assert.match(competing.stderr,/already running/)
    assert.equal(fx.calls().length,6)
    fx.release()
    let resumed
    for (let i=0; i<20; i++) {
      resumed = fx.invoke('crash')
      if (!/already running/.test(resumed.stderr)) break
      await delay(25)
    }
    assert.equal(resumed.status,0,resumed.stderr)
    const next = fx.calls()[6]
    assert.notEqual(next.attempt,orphan.attempt)
    assert.deepEqual(next.diagnosis,{reason:'interrupted'})
    assert.equal(fx.calls().length,10)
    assert.equal(fx.outcomes().length,4)
  } finally {
    fx.release()
    await closed
  }
})

test('the deadline survives a runner crash and releases a hung worker without manual cleanup', async t => {
  const fx = fixture(t)
  fx.seed('orphan',1)
  fx.policy({timeoutMs:5000})
  const parent = fx.start('orphan','hold')
  const closed = once(parent,'close')
  try {
    for (let i=0; i<1000 && !fx.calls().length; i++) await delay(20)
    const [worker] = fx.calls()
    assert.ok(Number.isInteger(worker?.runner) && worker.runner > 1)
    process.kill(worker.runner,'SIGKILL')
    assert.deepEqual(await closed,[1,null])
    const competing = fx.invoke('orphan')
    assert.equal(competing.status,2)
    assert.match(competing.stderr,/already running/)
    // The hung worker holds the lock until its deadline: retry until it is released.
    let resumed
    const until = Date.now()+20000
    do {
      await delay(100)
      resumed = fx.invoke('orphan')
    } while (/already running/.test(resumed.stderr) && Date.now()<until)
    assert.equal(resumed.status,0,resumed.stderr + resumed.stdout)
    const [aborted, next, review] = fx.calls()
    assert.equal(fx.calls().length,3)
    assert.notEqual(aborted.attempt,next.attempt)
    assert.deepEqual(next.diagnosis,{reason:'interrupted'})
    assert.equal(next.attempt,review.attempt)
    assert.equal(fx.outcomes().length,1)
    assert.equal(fx.outcomes()[0].status,'resolved')
  } finally {
    fx.release()
    await closed
  }
})

for (const [mode, expected, calls] of [
  ['permanent','worker-blocked',1], ['exit','model-error',1], ['exit124','model-error',1], ['error','model-error',1],
  ['merge','invalid-response',1], ['review-exit','model-error',2], ['late-review','model-error',2],
  ['stale-attempt','stale-attempt',1], ['stale-review','stale-review',2],
  ['replay','stale-review',4], ['drift','stale-review',2],
  ['always-fail','check-failed',2], ['always-timeout','worker-timeout',2],
]) {
  test('queue blocks without learning or replay on ' + mode, t => {
    const fx = fixture(t)
    fx.seed('reject')
    if (mode === 'always-timeout') fx.policy({timeoutMs:hungLimitMs})
    const result = fx.invoke('reject', mode)
    assert.equal(result.status,2,result.stderr)
    assert.equal(fx.audit('reject').at(-1).reason, expected)
    assert.equal(fx.outcomes()[0].status,'blocked')
    assert.equal(fx.outcomes()[0].lesson,null)
    assert.equal(fx.invoke('reject').status,2)
    assert.equal(fx.calls().length,calls)
    assert.equal(fx.outcomes().length,1)
    assert.ok(fx.calls().every(c => c.task === 'reject-1'), 'dependent is ineligible')
  })
}

test('a change to files, operator goal or check invalidates a pending approval', t => {
  for (const what of ['file','goal','check']) {
    const fx = fixture(t)
    const [job] = fx.seed(what,1)
    assert.equal(fx.invoke(what,'ok',1).status,2)
    const path = what === 'file' ? join(fx.work, job.files[0]) : what === 'goal' ? fx.goal : fx.checkPath
    appendFileSync(path,'\n')
    const result = fx.invoke(what)
    assert.equal(result.status,2)
    if (what === 'file') assert.equal(fx.audit(what).at(-1).reason,'stale-work')
    else assert.match(result.stdout,/checkpoint-mismatch/)
    assert.equal(fx.calls().length,1)
    assert.ok(!fx.outcomes().some(row => row.status === 'resolved'))
  }
})

test('a permanent blocker leaves independent tasks eligible and a transient worker gets a single correction', t => {
  const fx = fixture(t)
  const jobs = fx.seed('local',3)
  jobs[2].after = []
  writeFileSync(fx.queue('local'),JSON.stringify(jobs))
  assert.equal(fx.invoke('local','permanent',1).status,2)
  assert.equal(fx.invoke('local','transient').status,2)
  assert.deepEqual(fx.calls().map(c => c.task), ['local-1','local-3','local-3','local-3'])
  assert.deepEqual(fx.outcomes().map(row => row.status), ['blocked','resolved'])
  assert.deepEqual(fx.calls()[2].diagnosis,{reason:'transient',code:'transient'})
})

test('missing grants, unsafe inputs and incompatible flags stop before dispatch', t => {
  const fx = fixture(t)
  const [task] = fx.seed('policy',1)
  for (const args of [
    ['--queue','policy'], ['--queue','../policy','--supervise','1'],
    ['--queue','policy','--supervise','1','--contribute','summary.md'],
  ]) assert.notEqual(fx.run('evolve','--state-root','../state', ...args).status,0)
  const denied = fx.invoke('policy','ok',2,{CREW_AGENT:'unauthorized'})
  assert.equal(denied.status,2)
  assert.match(denied.stdout,/permission-denied/)
  fx.policy({agents:{operator:['start','review','block']}})
  assert.equal(fx.invoke('policy').status,2)
  fx.policy()
  for (const invalid of [
    [task,task], [{...task, files:['../state/.crew/config.json']}],
    [{...task, after:['unknown']}], [{...task, context:'unapproved'}], [{...task, command:'false'}],
  ]) {
    writeFileSync(fx.queue('policy'),JSON.stringify(invalid))
    assert.equal(fx.invoke('policy').status,2)
  }
  writeFileSync(fx.queue('policy'),JSON.stringify([task]))
  symlinkSync(fx.queue('policy'),fx.events('policy'))
  assert.notEqual(fx.invoke('policy').status,0)
  assert.deepEqual(fx.calls(),[])
  assert.deepEqual(fx.outcomes(),[])
})

test('without retry permission a recoverable failure blocks, including at a restart', t => {
  const fx = fixture(t)
  fx.seed('once',1)
  const first = fx.invoke('once','learn',1)
  assert.equal(first.status,2)
  assert.equal(fx.audit('once').at(-1).to,'retry')
  assert.deepEqual(fx.outcomes(),[])
  fx.policy({agents:{operator:fx.actions.filter(action => action !== 'retry')}})
  assert.equal(fx.invoke('once').status,2)
  assert.equal(fx.audit('once').at(-1).reason,'retry-denied')
  assert.equal(fx.calls().length,1)
  assert.equal(fx.outcomes()[0].lesson,null)
})

test('empty, skipped or failed check processes cannot be counted as passing tests', t => {
  const fx = fixture(t)
  for (const [name, code] of [
    ['empty',''], ['skip',"import test from 'node:test'; test.skip('invalid', () => {})"],
    ['nonzero', readFileSync(fx.checkPath,'utf8') + '\nprocess.exitCode = 7'],
  ]) {
    writeFileSync(fx.checkPath,code)
    fx.seed(name,1)
    assert.equal(fx.invoke(name).status,2)
    assert.equal(fx.audit(name).at(-1).reason,'check-error')
    assert.equal(fx.outcomes().at(-1).status,'blocked')
  }
  assert.ok(fx.calls().every(c => c.role === 'worker'))
})


test('lost or inconsistent journal evidence cannot complete a task or dispatch a duplicate', t => {
  for (const problem of ['lost','skip','exit','old-proof']) {
    const fx = fixture(t)
    fx.seed('guard',1)
    const finished = problem === 'lost'
    assert.equal(fx.invoke('guard','ok',finished ? 2 : 1).status, finished ? 0 : 2)
    const events = fx.audit('guard')
    if (finished) events.length = 0
    if (problem === 'skip') events.at(-1).to = 'done'
    if (problem === 'exit') events.at(-1).check.exit = 7
    if (problem === 'old-proof') events.at(-1).proof = 'old'
    writeFileSync(fx.events('guard'),events.map(e => JSON.stringify(e)).join('\n'))
    const replay = fx.invoke('guard')
    assert.equal(replay.status,2,problem)
    assert.match(replay.stdout,/checkpoint-mismatch/)
    assert.equal(fx.calls().length,finished ? 2 : 1)
    assert.equal(fx.outcomes().length,finished ? 1 : 0)
  }
})

test('a timed-out check or review retries only that stage and needs a current approval', t => {
  for (const stage of ['review','check']) {
    const fx = fixture(t)
    fx.seed(stage,1)
    fx.policy({timeoutMs:hungLimitMs})
    if (stage === 'check') appendFileSync(fx.checkPath, [
      "import {existsSync, writeFileSync} from 'node:fs'",
      "if (!existsSync('check-observed')) { writeFileSync('check-observed', ''); setInterval(() => {}, 1000) }",
    ].join('\n'))
    const run = fx.invoke(stage, 'timeout-' + stage, 3)
    assert.equal(run.status,0,run.stdout + run.stderr)
    const events = fx.audit(stage)
    assert.ok(events.some(event => event.reason === stage + '-timeout'))
    assert.equal(fx.calls().filter(c => c.role === 'worker').length,1)
    assert.equal(fx.calls().filter(c => c.role === 'reviewer').length,stage === 'review' ? 2 : 1)
    assert.equal(events.at(-1).to,'done')
    assert.equal(fx.outcomes()[0].lesson,null)
  }
})

test('a changed test or an unhelpful preflight retires reuse without accepting the worker lesson', t => {
  const fx = fixture(t)
  fx.seed('earn',1)
  assert.equal(fx.invoke('earn','learn').status,0)
  const lesson = fx.outcomes()[0]
  fx.seed('ineffective',1)
  assert.equal(fx.invoke('ineffective','always-fail').status,2)
  assert.deepEqual(fx.outcomes().at(-1).reuses,[lesson.id])
  assert.deepEqual(JSON.parse(fx.run('recall','--state-root','../state','normalize').stdout),[])
  assert.match(fx.run('report','--state-root','../state').stdout, /Retired · /)
  fx.seed('new',1)
  assert.equal(fx.invoke('new','learn').status,0)
  assert.equal(fx.audit('new')[0].preflight,undefined)
  appendFileSync(fx.checkPath,'\n// another version of this check\n')
  fx.seed('changed',1)
  assert.equal(fx.invoke('changed','learn').status,0)
  assert.equal(fx.audit('changed')[0].preflight,undefined)
  assert.ok(fx.outcomes().every(row => !row.lesson || row.lesson.scope === 'local'))
})

test('a goal edited during a worker turn cannot carry evidence forward', t => {
  const fx = fixture(t)
  fx.seed('goal')
  assert.equal(fx.invoke('goal','goal-change').status,2)
  assert.equal(fx.audit('goal').at(-1).reason,'inputs-changed')
  assert.equal(fx.outcomes()[0].status,'blocked')
  assert.equal(fx.calls().length,1)
})

test('an imported claim without the matching reviewed correction never schedules a preflight', t => {
  const fx = fixture(t)
  fx.seed('source',1)
  assert.equal(fx.invoke('source','learn').status,0)
  const [original] = fx.outcomes()
  assert.equal(original.lesson.scope,'local')
  writeFileSync(fx.events('source'),'')
  fx.seed('untrusted',1)
  assert.equal(fx.invoke('untrusted','learn').status,0)
  assert.equal(fx.audit('untrusted')[0].preflight,undefined)
  assert.equal(fx.outcomes().at(-1).queue.attempts,2)
})

test('a flaky check that turns green on identical bytes cannot teach a lesson', t => {
  const fx = fixture(t)
  fx.seed('flaky',1)
  appendFileSync(fx.checkPath, [
    "import {existsSync, writeFileSync} from 'node:fs'",
    "test('temporary', () => { if (!existsSync('stamp')) { writeFileSync('stamp', ''); assert.fail() } })",
  ].join('\n'))
  assert.equal(fx.invoke('flaky').status,0)
  const audit = fx.audit('flaky')
  assert.equal(audit.find(e => e.to === 'retry').revision,audit.at(-1).revision)
  assert.equal(fx.outcomes()[0].lesson,null)
})

test('missing output, a repeated read timeout and stale actions stop inside the configured limits', t => {
  const fx = fixture(t)
  fx.seed('missing',1)
  assert.equal(fx.invoke('missing','missing').status,2)
  assert.equal(fx.audit('missing').at(-1).reason,'missing-output')
  assert.equal(fx.calls().length,2)
  fx.policy({timeoutMs:hungLimitMs})
  fx.seed('review',1)
  assert.equal(fx.invoke('review','stalled-review').status,2)
  const calls = fx.calls().filter(c => c.task === 'review-1')
  assert.deepEqual(calls.map(c => c.role),['worker','reviewer','reviewer'])
  assert.notEqual(calls[1].proof,calls[2].proof)
  assert.equal(fx.audit('review').at(-1).reason,'review-timeout')
  assert.equal(fx.invoke('review').status,2)
  assert.equal(fx.calls().length,5)
})

test('a worker cannot bypass the required directory guard or use queue state in its writable tree', t => {
  const fx = fixture(t)
  fx.seed('where',1)
  assert.equal(fx.invoke('where','ok',2,{CREW_REQUIRE_CWD_WITHIN:fx.state}).status,2)
  assert.equal(fx.run('init').status,0)
  assert.equal(fx.run('evolve','--queue','where','--supervise','2').status,2)
  assert.deepEqual(fx.calls(),[])
})

test('a queue record carries the task and stage of a linked session, and nothing when it has no link', t => {
  const fx = fixture(t)
  fx.seed('loose',1)
  assert.equal(fx.invoke('loose').status,0)
  linkTask(join(fx.state,'.crew'),'QUEUE',{task:'acme/widgets#54',stage:'dev'})
  fx.seed('linked',1)
  assert.equal(fx.invoke('linked').status,0)
  const [loose,linked] = fx.outcomes()
  assert.deepEqual([Object.hasOwn(loose,'taskRef'),Object.hasOwn(loose,'stage')],[false,false])
  assert.deepEqual([linked.taskRef,linked.stage],['acme/widgets#54','dev'])
})

test('the queue repairs a missing history projection after a crash without repeating work', t => {
  const fx = fixture(t)
  fx.seed('record',1)
  assert.equal(fx.invoke('record').status,0)
  const records = fx.outcomes()
  writeFileSync(join(fx.history,'tasks.jsonl'),'')
  assert.equal(fx.invoke('record').status,0)
  assert.deepEqual(fx.outcomes(),records)
  assert.equal(fx.calls().length,2)
})

test('recheck closed outputs before dispatch and before replaying completion', t => {
  for (const budget of [2,4]) {
    const fx = fixture(t)
    const [first] = fx.seed('closed')
    assert.equal(fx.invoke('closed','ok',budget).status,budget === 2 ? 2 : 0)
    const events = fx.audit('closed')
    const outcomes = fx.outcomes()
    appendFileSync(join(fx.work,first.files[0]),'other edit\n')
    const result = fx.invoke('closed')
    assert.equal(result.status,2)
    assert.match(result.stdout,/stale-work/)
    assert.equal(fx.calls().length,budget)
    assert.deepEqual(fx.audit('closed'),events)
    assert.deepEqual(fx.outcomes(),outcomes)
  }
})

test('do not close a dependent task if its prerequisite changes during review', t => {
  const fx = fixture(t)
  const [first] = fx.seed('handoff')
  assert.equal(fx.invoke('handoff','ok',3).status,2)
  const result = fx.invoke('handoff','drift-prior',1,{FIXTURE_PRIOR:first.files[0]})
  assert.equal(result.status,2)
  assert.match(result.stdout,/stale-work/)
  assert.equal(fx.calls().length,4)
  assert.deepEqual(fx.outcomes().map(row => row.status),['resolved','blocked'])
  assert.equal(fx.outcomes()[1].queue.reason,'stale-work')
})

test('reject overlapping or aliased queue outputs before any worker or check runs', t => {
  for (const kind of ['overlap','link','parent-link']) {
    const fx = fixture(t)
    const jobs = fx.seed(kind)
    if (kind === 'overlap') jobs[1].files = jobs[0].files
    if (kind === 'link') {
      symlinkSync(jobs[0].files[0],join(fx.work,'alias'))
      jobs[0].files = ['alias']
    }
    if (kind === 'parent-link') {
      symlinkSync('.',join(fx.work,'alias'))
      jobs[0].files = ['alias/' + jobs[0].files[0]]
    }
    writeFileSync(fx.queue(kind),JSON.stringify(jobs))
    const result = fx.invoke(kind)
    assert.equal(result.status,2,kind)
    assert.deepEqual(fx.calls(),[])
    assert.deepEqual(fx.outcomes(),[])
  }
})

test('a different model cannot inherit the previous model’s pending correction or lesson', t => {
  const fx = fixture(t)
  fx.seed('model',1)
  assert.equal(fx.invoke('model','learn',1).status,2)
  const next = fx.invoke('model','learn',2,{CREW_MODEL:'other'})
  assert.equal(next.status,2)
  assert.match(next.stdout,/checkpoint-mismatch/)
  assert.deepEqual(fx.outcomes(),[])
  assert.equal(fx.calls().length,1)
  assert.equal(fx.invoke('model','learn',2).status,0)
})

test('a partial journal line blocks recovery with a specific reason and no model call', t => {
  const fx = fixture(t)
  fx.seed('truncated',1)
  assert.equal(fx.invoke('truncated','ok',1).status,2)
  appendFileSync(fx.events('truncated'),'{"to":"revi')
  const result = fx.invoke('truncated')
  assert.equal(result.status,2)
  assert.match(result.stdout,/checkpoint-mismatch/)
  assert.equal(fx.calls().length,1)
  assert.deepEqual(fx.outcomes(),[])
})

test('an interrupted check or read-only review resumes without relaunching the writer', async t => {
  for (const stage of ['check','review']) {
    const fx = fixture(t)
    const name = 'pause-' + stage
    fx.seed(name,1)
    const marker = join(fx.root,'check-count')
    const release = join(fx.root,'release')
    appendFileSync(fx.checkPath, [
      "import {appendFileSync,existsSync} from 'node:fs'",
      "import {setTimeout as wait} from 'node:timers/promises'",
      "appendFileSync(" + JSON.stringify(marker) + ",'x')",
      stage === 'check' ? "while (!existsSync(" + JSON.stringify(release) + ")) await wait(25)" : '',
    ].join('\n'))
    const child = fx.start(name,'hold-'+stage)
    const closed = once(child,'close')
    try {
      for (let i=0; i<200; i++) {
        if (statSync(marker,{throwIfNoEntry:false})?.size === 1 && fx.calls().length === (stage==='check' ? 1 : 2)) break
        await delay(20)
      }
      assert.equal(readFileSync(marker,'utf8'),'x')
      const before = fx.audit(name).at(-1)
      assert.equal(before.to,stage === 'check' ? 'checking' : 'reviewing')
      const pid = fx.calls().at(-1).runner
      assert.ok(Number.isInteger(pid) && pid > 1)
      process.kill(pid,'SIGKILL')
      assert.deepEqual(await closed,[1,null])
      assert.match(fx.invoke(name).stderr,/already running/)
      fx.release()
      let resumed
      for (let i=0; i<30; i++) {
        resumed = fx.invoke(name)
        if (!/already running/.test(resumed.stderr)) break
        await delay(20)
      }
      assert.equal(resumed.status,0,resumed.stderr + resumed.stdout)
      assert.equal(fx.calls().filter(row => row.role === 'worker').length,1)
      assert.equal(fx.calls().filter(row => row.role === 'reviewer').length,stage === 'check' ? 1 : 2)
      assert.equal(readFileSync(marker,'utf8'),'xx')
      assert.equal(fx.outcomes().length,1)
      const approved = fx.audit(name).at(-1)
      assert.equal(approved.to,'done')
      assert.equal(approved.attempt,before.attempt)
      assert.notEqual(approved.proof,before.proof)
      assert.equal(fx.invoke(name).status,0)
      assert.equal(readFileSync(marker,'utf8'),'xx')
    } finally {
      fx.release()
      await closed
    }
  }
})

test('a valid JSON prefix of an unfinished journal must not dispatch the same work again', t => {
  for (const problem of ['truncate','empty','edit']) {
    const fx = fixture(t)
    fx.seed(problem,1)
    assert.equal(fx.invoke(problem,'ok',1).status,2)
    const events = fx.audit(problem)
    assert.equal(events.at(-1).to,'review')
    if (problem === 'truncate') events.length = 1
    if (problem === 'empty') events.length = 0
    if (problem === 'edit') events[0].agent = 'other'
    writeFileSync(fx.events(problem),events.map(e => JSON.stringify(e)).join('\n'))
    const replay = fx.invoke(problem)
    assert.equal(replay.status,2,problem)
    assert.match(replay.stdout,/checkpoint-mismatch/)
    assert.equal(fx.calls().length,1)
    assert.deepEqual(fx.outcomes(),[])
  }
})

test('one fully written event after the cursor survives a crash before cursor replacement', t => {
  const fx = fixture(t)
  fx.seed('lag',1)
  assert.equal(fx.invoke('lag','ok',1).status,2)
  const head = join(fx.history,'lag.events.head')
  const records = fx.audit('lag')
  assert.equal(statSync(head).mode & 0o777,0o600)
  writeFileSync(head,JSON.stringify({count:records.length-1,head:records.at(-1).previous}))
  assert.equal(fx.invoke('lag').status,0)
  assert.deepEqual(fx.calls().map(row => row.role),['worker','reviewer'])
  assert.equal(JSON.parse(readFileSync(head,'utf8')).count,fx.audit('lag').length)
})

test('a supervised worker can only propose an inactive recipe under a specific grant', t => {
  const fx = fixture(t)
  const {actions} = fx
  for (const mode of ['denied','invalid','stale-attempt','candidate']) {
    fx.policy({agents:{operator:mode === 'denied' ? actions : [...actions,'propose-tool']}})
    fx.seed(mode,1)
    const r = fx.invoke(mode,mode,2,{FIXTURE_TOOL:mode})
    assert.equal(r.status,mode === 'stale-attempt' ? 2 : 0,r.stdout+r.stderr)
    const rows = fx.audit(mode)
    const proposal = rows.find(e => e.proposal)?.proposal
    assert.doesNotMatch(JSON.stringify(rows),/sensitive-example|unexpected-command/)
    if (mode === 'stale-attempt') assert.equal(proposal,undefined)
    else if (mode !== 'candidate') assert.equal(proposal?.stage,mode)
    else {
      assert.equal(proposal.stage,'candidate')
      assert.equal(proposal.active,false)
      assert.equal(proposal.tests,2)
      const load = () => JSON.parse(fx.run('tool','--state-root','../state','show',mode).stdout)
      assert.equal(load().origin.task,rows[0].task)
      assert.equal(load().origin.attempt,rows[0].attempt)
      assert.equal(load().origin.queue,mode)
      assert.equal(load().proof,proposal.proof)
      assert.equal(load().active,false)
      assert.notEqual(fx.run('tool','--state-root','../state','approve',mode,proposal.proof).status,0)
      const calls = fx.calls().length
      assert.equal(fx.invoke(mode).status,0)
      assert.equal(fx.calls().length,calls)
      assert.equal(load().history.length,1)
    }
  }
  assert.deepEqual(JSON.parse(fx.run('tool','--state-root','../state','list').stdout).map(r=>r.name),['candidate'])
})
