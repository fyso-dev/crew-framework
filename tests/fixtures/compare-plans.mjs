// Reproduce from the source checkout with
// node crew.mjs run compare node tests/fixtures/compare-plans.mjs
// Only synthetic inputs and the fixture provider are used. Each comparison
// starts with a fresh state root. STDOUT is JSON Lines without prompts or file bodies.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { planned, request, worker } from './queue-plan.mjs'

const sha = execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()
const samples = [
  ['  NORTH  8   ','north  8\n','8\n'],
  ['  ÁRBOL   ','árbol\n','5\n'],
  ['  Doc E  ','doc e\n','5\n'],
]
const variants = ['cold','learned','revoked','different']
const trial = {experiment:randomUUID(),sha,node:process.version,provider:'fixture',model:'fixture',tokens:null,actualCostUSD:null,
  approvalsByHuman:0,assistance:0,extraPrompts:0}
const write = row => console.log(JSON.stringify({...trial,...row}))

function measure(fx,sample,variant,name,expected,options={}) {
  const at = new Date().toISOString()
  const start = performance.now()
  const results = (options.budgets ?? [10]).map(budget => fx.invoke(name,'ok',budget))
  const durationMs = Math.round(performance.now()-start)
  const exit = results.at(-1).status
  const report = JSON.parse(fx.plan(name,'report').stdout)
  const events = fx.audit(name)
  const accepted = report.status === 'complete'
  const receipts = report.criteria?.filter(c => c.state === 'done') ?? []
  const artifacts = name === 'batch' ? ['clean.txt','total.txt'] : ['other-clean.txt','other-total.txt']
  const quality = accepted === !options.blocker && (accepted
    ? receipts.length === 2 && new Set(receipts.map(c => c.approval.proof)).size === 2 &&
      artifacts.every((file,i) => existsSync(join(fx.work,file)) && fx.get(file) === expected[i])
    : artifacts.every(file => !existsSync(join(fx.work,file))))
  const reason = report.criteria?.find(c => c.state === 'blocked')?.reason ?? report.reason ?? null
  const first = events.findIndex(e => e.task === 'line' && e.to === 'done')
  const next = events.findIndex(e => e.task === 'total' && e.to === 'working')
  const handoffMs = first >= 0 && next > first ? Date.parse(events[next].at) - Date.parse(events[first].at) : null
  // Keep synthetic transition IDs for independent verification. Exclude messages,
  // file contents and fixture usage counts, which are not provider measurements.
  const transitions = events.filter(e=>e.task).map(e=>({
    id:e.id,at:e.at,session:e.session,plan:e.plan,task:e.task,attempt:e.attempt,from:e.from,to:e.to,
    coordinator:e.agent,worker:e.worker,reviewer:e.review,reason:e.reason,decision:e.decision,
    revision:e.revision,proof:e.proof,check:e.check?.run,diagnostic:e.preflight?.run,
    turnMs:e.durationMs,checkMs:e.from === 'checking' ? e.check?.durationMs : undefined,
  }))
  const row = {sample,variant,at,status:report.status,reason,exit,quality,durationMs,handoffMs,transitions,
    launches:results.length,scriptedResumes:results.length-1,
    accepted:report.accepted ?? 0,attempts:report.attempts ?? 0,retries:report.retries ?? 0,
    reviews:report.reviews ?? 0,checks:report.checks ?? 0,preflights:report.preflights ?? 0,
    actors:events.filter(e => e.to === 'working').map(e => e.worker),
    firstFailure:events.find(e => e.to === 'retry')?.reason ?? null,
    evidence:receipts.map(c => ({task:c.id,attempt:c.approval.attempt,revision:c.approval.revision,
      reviewer:c.approval.reviewer,run:c.check.run,proof:c.approval.proof}))}
  write(row)
  assert.equal(exit,options.blocker ? 2 : 0,results.at(-1).stdout)
  assert.equal(accepted,!options.blocker)
  assert.equal(reason,options.blocker ?? null)
  assert.ok(quality)
  if (accepted) {
    assert.ok(first >= 0 && next > first)
    assert.equal(new Set(receipts.map(c => c.approval.attempt)).size,2)
    assert.equal(new Set(receipts.map(c => c.check.run)).size,2)
    for (const retry of events.filter(e => e.to === 'retry')) {
      const done = events.find(e => e.task === retry.task && e.to === 'done')
      assert.notEqual(done.attempt,retry.attempt)
      assert.notEqual(done.check.run,retry.check?.run)
      assert.notEqual(done.revision,retry.revision)
      assert.equal(done.decision,'approve')
    }
  }
  return row
}

for (const [index,[raw,line,total]] of samples.entries()) {
  // Rotate variant order, pin each held-out reference independently, and
  // report the preparation runs separately from the comparison.
  for (const variant of [...variants.slice(index),...variants.slice(0,index)]) {
    const fx = planned()
    try {
      worker(fx,'repair')
      if (variant !== 'cold') {
        measure(fx,index,'prepare-'+variant,'batch',['mixed case\n','10\n'])
        if (variant === 'revoked') fx.setup({revokedLessons:[fx.outcomes()[0].id]})
      }
      const job = structuredClone(request)
      if (variant === 'different') job.objective += ' Treat this as another work category.'
      for (const criterion of job.criteria) {
        criterion.inputs = criterion.inputs.map(name => name === 'raw.txt' ? 'other.txt' : 'other-'+name)
        criterion.output = 'other-'+criterion.output
      }
      fx.put('other.txt',raw)
      fx.save(job,'holdout')
      const row = measure(fx,index,variant,'holdout',[line,total])
      assert.equal(row.retries,variant === 'learned' ? 0 : 1)
      assert.equal(row.preflights,variant === 'learned' ? 1 : 0)
    } finally { fx.cleanup() }
  }
}

for (const [mode,options] of [
  ['review-changes',{}],['timeout',{}],['resume',{budgets:[1,3]}],
  ['stale-review',{blocker:'stale-review'}],['block',{blocker:'worker-blocked'}],
  ['denied',{blocker:'permission-denied'}],
]) {
  const fx = planned()
  try {
    worker(fx,mode)
    if (mode === 'timeout') fx.setup({timeoutMs:1500})
    if (mode === 'denied') fx.setup({agents:{operator:fx.actions.filter(a => a !== 'review')}})
    const row = measure(fx,'control',mode,'batch',['mixed case\n','10\n'],options)
    if (mode === 'timeout') assert.equal(row.firstFailure,'worker-timeout')
    if (mode === 'review-changes') assert.equal(row.reviews,3)
    if (mode === 'resume') assert.equal(row.attempts,2)
  } finally { fx.cleanup() }
}
