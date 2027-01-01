import { isDeepStrictEqual } from 'node:util'
import { UsageError } from '../lib/harness.mjs'
import { budgetFor, digest, learningProof, limits, requestFor, stages } from './chat/policy.mjs'
import { assignment, registration, registrationHash, studyMemory } from './chat/study.mjs'
import { claudeModels, claudeEffort } from './provider.mjs'

const invalid = () => { throw new UsageError('Par de aprendizaje incompatible') }
const sha = value => /^[a-f0-9]{64}$/.test(value)
const checks = ['replay-after-sale', 'opaque-pairs', 'instance-isolation', 'failure-does-not-bind',
  'invalid-input', 'regression', 'documentation']
const all = data => Object.values(data).every(Boolean)
const exact = (data, ids) => data && Object.keys(data).length === ids.length &&
  ids.every(id => typeof data[id] === 'boolean')

// A separate offline protocol. Reuse the registered inputs, never the Groq
// capacity declaration, transport, planner receipts or inference authority.
export const claudeSettings = Object.freeze({
  protocol: 'claude-planner-rehearsal/1', models: claudeModels,
  effort: Object.freeze(Object.fromEntries(stages.map(role => [role, claudeEffort(role)]))),
  attemptsPerArm: 1, secondsPerArm: 180, maxTurnsPerRole: 1, escalation: false, inference: false,
})
const plans = {
  off: 'e9a7003bc3951728a9b7821b9afe74978fe6c051c914309dd1cb046d6e82a3ef',
  on: '6bd87f3247905de8eb12d42d62d6816946169e99ef372a464fb20eff53247538',
}
export function claudeMemory(pair) {
  const registration = digest({ source: registrationHash, settings: claudeSettings, plans })
  return { ...studyMemory(pair), mode: 'claude-learning', registration }
}

function verifyClaude(config, slots, study) {
  const pair = config.memory?.pair
  if (config.provider !== 'fixture' || config.model !== null || config.case !== 'reservas' ||
      ['capacityDeclaredAt', 'reservationTokens', 'image', 'run', 'limits', 'binary'].some(key => key in config) ||
      !['reference', 'holdout-miss', 'false-positive'].includes(config.scenario) ||
      !Number.isInteger(pair) || pair < 1 || pair > study.order.length ||
      !isDeepStrictEqual(config.memory, claudeMemory(pair)) || !isDeepStrictEqual(config.settings, claudeSettings) ||
      config.seed !== study.seed || config.task !== study.task || config.criteria !== study.criteria ||
      config.rubric !== study.rubric || !sha(config.harness) || config.maxCalls !== stages.length ||
      config.maxAttempts !== claudeSettings.attemptsPerArm || config.timeoutSeconds !== claudeSettings.secondsPerArm ||
      slots.length !== 2 || slots.some((s, i) => s.arm !== ['baseline', 'candidate'][i] || s.repeat !== pair ||
        s.commit !== study.engine.commit || s.engine !== study.engine.sha256 || s.condition !== assignment(pair, s.arm))) invalid()
}

// Check the same registration before any claim and on readback. Slots are
// positions in the exchange, not permanent aliases for treatment or control.
export function verifyStudy(config, slots) {
  const pair = config.memory?.pair
  const study = registration()
  if (config.exercise === 'claude-learning') return verifyClaude(config, slots, study)
  const { settings } = study
  const live = config.provider === settings.provider
  if (config.exercise !== 'learning' || config.case !== 'reservas' || !Number.isInteger(pair) ||
      pair < 1 || pair > study.order.length || !isDeepStrictEqual(config.memory, learningProof(pair)) ||
      config.seed !== study.seed || config.task !== study.task || config.criteria !== study.criteria ||
      config.rubric !== study.rubric || config.maxAttempts !== settings.attemptsPerArm ||
      config.maxCalls !== stages.length || config.timeoutSeconds !== settings.secondsPerArm ||
      config.model !== settings.model || digest(config.limits ?? {}) !== settings.limits ||
      config.reservationTokens !== settings.reservationTokens || !sha(config.harness) ||
      !/^sha256:[a-f0-9]{64}$/.test(config.image?.id) ||
      (live ? config.scenario !== null || config.image.resources !== true || !/^[a-f0-9]{40}$/.test(config.harnessCommit) ||
        !/^[1-9]\d*$/.test(config.run) || config.run === study.sourceRun || config.actionAttempt !== '1' ||
        !Number.isFinite(Date.parse(config.capacityDeclaredAt))
        : config.provider !== 'chat-fixture' || config.capacityDeclaredAt != null ||
          !['reference', 'holdout-miss', 'false-positive'].includes(config.scenario)) ||
      slots.length !== 2 || slots.some((s, i) => s.arm !== ['baseline', 'candidate'][i] || s.repeat !== pair ||
        s.commit !== study.engine.commit || s.engine !== study.engine.sha256 ||
        s.condition !== assignment(pair, s.arm))) invalid()
}

function verifyRun(run, study) {
  if (run.accepted === null) return
  const { candidate, attempts, reviews } = run
  const skipped = run.reason === 'check-exhausted'
  const rejected = run.reason === 'review-exhausted'
  const times = [run.startedAt, ...attempts.flatMap(a => [a.startedAt, a.finishedAt]),
    ...(!skipped && !rejected ? [run.gradedAt] : []), run.finishedAt].map(Date.parse)
  if (run.seed !== study.seed || candidate?.base !== study.seed || !sha(candidate.digest) ||
      !sha(run.worktree) || run.retries !== 0 || run.duplicates !== 0 || run.operatorEvents !== 0 ||
      attempts.length !== (skipped ? 2 : 3) || reviews?.length !== (skipped ? 0 : 1) ||
      attempts.some((a, i) => a.role !== stages[i] || a.attempt !== 1 || !sha(a.session) || a.error) ||
      times.some((at, i) => !Number.isFinite(at) || (i && at < times[i - 1]))) invalid()
  if (!skipped && (run.visible !== true || reviews[0].candidate !== candidate.digest || reviews[0].attempt !== 1 ||
      reviews[0].verdict !== (rejected ? 'changes-requested' : 'approved'))) invalid()
  if (skipped || rejected) {
    if (run.accepted || run.phase !== 'paused' || run.checks !== null || run.holdouts != null) invalid()
    return
  }
  if (run.phase !== 'review' || run.exitCode !== 0 || !/^[a-f0-9]{40}$/.test(candidate.tree) ||
      !exact(run.checks, checks) || !exact(run.holdouts, study.ids) ||
      run.accepted !== (all(run.checks) && all(run.holdouts)) ||
      run.reason !== (run.accepted ? 'accepted' : 'acceptance-failed')) invalid()
}

// Only call this on validated slots. Treatment follows the registration,
// not the position of the run or the amount of usage observed.
export function transferSignal(runs, complete, live) {
  if (!complete) return 'incomplete'
  if (!live) return 'scripted'
  if (!runs.every(run => run.checks && all(run.checks))) return 'original-not-passed'
  if (runs[0].accepted === runs[1].accepted) return 'tie'
  return runs.find(run => run.accepted).condition + '-only'
}

// A single pair can show a direction within this case. It never satisfies
// the replication or all-channel evidence threshold for adopting a lesson.
export function learningResult({ config, runs, api }) {
  verifyStudy(config, runs)
  const study = registration()
  const live = config.provider === 'groq'
  for (const run of runs) verifyRun(run, study)
  if (config.exercise === 'claude-learning') {
    if (api || (runs[0].accepted === null && runs[1].reason !== 'not-started')) invalid()
    for (const run of runs) {
      if (run.accepted === null) continue
      if (run.attempts[0].request !== plans[run.condition] ||
        run.attempts.some(a => !sha(a.request) || a.provider !== null ||
        [a.input, a.output, a.cached, a.usd].some(n => n !== null) ||
        a.lesson !== (a.role === 'plan' && run.condition === 'on' ? study.lessonText : null))) invalid()
    }
    const complete = runs.every(run => run.accepted !== null)
    // Identical scripted plans and edits must produce identical downstream inputs.
    if (complete && (runs[0].attempts.length !== runs[1].attempts.length ||
        runs[0].candidate.digest !== runs[1].candidate.digest ||
        runs[0].attempts.slice(1).some((a, i) => runs[1].attempts[i + 1].request !== a.request))) invalid()
    return { complete, signal: transferSignal(runs, complete, false), sourceRun: study.sourceRun,
      allChannelsObserved: complete && runs.every(run => run.interventions !== null),
      interventionReduction: null, automaticAdoption: false }
  }
  if (runs[0].accepted === null && (runs[1].reason !== 'not-started' || api.some(r => r.arm === 'candidate'))) invalid()
  let budget = 0
  for (const row of api) {
    if (row.outcome !== 'ok') continue
    const slot = runs.find(run => run.arm === row.arm)
    if (row.stage === 'smoke') {
      if (row.index !== 1 || row.request !== digest(requestFor('smoke'))) invalid()
    } else if (!slot || !stages.includes(row.stage)) invalid()
    if (row.stage === 'plan') {
      const plan = requestFor('plan', {}, false, slot.condition === 'on')
      if (row.request !== study.plans[slot.condition] ||
          row.inputBytes !== Buffer.byteLength(plan.messages[0].content)) invalid()
    }
    if (!Number.isSafeInteger(row.inputBytes) || row.inputBytes <= 0 || row.inputBytes > limits.inputBytes[row.stage] ||
        row.budgetTokens !== budgetFor(row.stage, row.inputBytes)) invalid()
    budget += row.budgetTokens
    if (budget > config.reservationTokens) invalid()
  }
  const complete = runs.every(run => run.accepted !== null) && api.length > 0 && api.every(row => row.outcome === 'ok')
  const signal = transferSignal(runs, complete, live)
  return { complete, signal, sourceRun: study.sourceRun, pairsRequired: study.reviewAfter.completeLivePairs,
    allChannelsObserved: complete && runs.every(run => run.interventions !== null),
    interventionReduction: null, automaticAdoption: false, target: study.reviewAfter.minimumRelativeReductionInAvoidableInterventionsPerAcceptance }
}
