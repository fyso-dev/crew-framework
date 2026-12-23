import { createHash } from 'node:crypto'
import { metricOver } from './insights.mjs'

const startOf = row => Date.parse(row.queuedAt ?? row.runningAt ?? row.endedAt)
const maxNewInsightPlans = 3

/** Attempts a trial is judged on: those queued after it started, in its scope. First-pass yield needs tickets that entered the stage after the trial began. */
function trialSample(plan, attempts) {
  const {stage,metric} = plan.criterion
  const scoped = attempts.filter(row=>(stage === 'all' || row.stage === stage) && startOf(row) >= plan.created)
  if (metric !== 'fpy') return scoped
  const entered = new Set(scoped.filter(row=>row.tryIndex === 0).map(row=>row.ticket))
  return scoped.filter(row=>entered.has(row.ticket))
}
const passes = ({comparator,target},value) => comparator === 'gte' ? value >= target : value <= target

/**
 * Feeds the insight detectors into the same lifecycle as the other rules: a recommendation with a success criterion opens a trial,
 * and the trial is closed by comparing the metric on at least `minN` later samples with the target fixed when it opened.
 */
export function insightPlans(recommendations, attempts, previous = [], now = Date.now(), rules = {}) {
  const {trial = {windowDays:30,cooldownDays:7}} = rules
  const trialMs = trial.windowDays*86400000
  const cooldownMs = trial.cooldownDays*86400000
  const plans = previous.map(old=>{
    if (old.status !== 'trial') return old
    // A trial compares metrics defined by one rules version; once the rules change, its baseline and target no longer mean the same thing.
    if (old.criterion.rulesVersion !== rules.version) return {...old,status:'expired',closed:now,closeReason:'rules-version-changed',after:old.after}
    const {metric,minN,stage,cause,cap} = old.criterion
    const sample = metricOver(metric,trialSample(old,attempts),{stage,cause,cap})
    const after = {runs:sample.n,hits:0,value:sample.value === null ? null : Math.round(sample.value*10000)/10000}
    let status = old.status
    if (now-old.created >= trialMs) status = 'expired'
    if (sample.n >= minN && sample.value !== null) status = passes(old.criterion,sample.value) ? 'review' : 'withdrawn'
    return {...old,after,status,closed:status === 'trial' ? undefined : now}
  })
  const opened = new Set()
  for (const rec of recommendations) {
    // At most one new trial per detector in a pass, so one noisy detector cannot take every slot.
    // An unclassified residue has no cause to fix: it asks for labeling, which a trial cannot verify.
    if (!rec.lifecycle || !rec.success || rec.cause === 'unclassified' || opened.size >= maxNewInsightPlans || opened.has(rec.detector)) continue
    const key = rec.id
    const earlier = plans.filter(plan=>plan.key === key)
    if (earlier.some(plan=>['trial','review'].includes(plan.status))) continue
    if (earlier.some(plan=>now-(plan.closed ?? plan.created) < cooldownMs)) continue
    const {metric,comparator,minN,target,targetRatio} = rec.success
    // The cause detector ranks by share of blocks, but the trial is judged on the cause rate within the stage.
    const baseline = metric === 'causeRate' ? rec.stageRate : rec.value
    const goal = target ?? Math.round(baseline*targetRatio*10000)/10000
    const criterion = {metric,comparator,target:goal,minN:Math.max(3,minN),baseline,stage:rec.stage,cause:rec.cause,rulesVersion:rules.version,
      ...(metric === 'overCapShare' ? {cap:rec.cap} : {})}
    const hits = metric === 'fpy' ? Math.round((1-baseline)*rec.n) : Math.round(baseline*rec.n)
    plans.push({id:createHash('sha256').update(key+now).digest('hex').slice(0,16),key,kind:'insight-'+rec.detector,
      title:rec.title,action:rec.action,created:now,status:'trial',criterion,
      before:{runs:rec.n,hits,failures:0,value:baseline},after:{runs:0,hits:0,failures:0,value:null},
      tickets:rec.tickets,evidence:rec.evidence})
    opened.add(rec.detector)
  }
  return plans
}
