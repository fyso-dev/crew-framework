#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { loadCases, UsageError } from './lib/harness.mjs'
import { executable, fingerprint, harness, here, revision, rubric } from './lab/isolation.mjs'
import { apiRecorder, createPair, executePair, summary } from './lab/report.mjs'
import { contract } from './lab/run.mjs'
import { controlHash, learningProof, limits, model, recoveryLimits, recoveryMode, recoveryTokens, repairProof, reservationTokens,
  revisions, seedCommit, synthetic } from './lab/chat/policy.mjs'
import { heldOutCases, learningPair, requireCapacity } from './lab/chat/study.mjs'
import { broker as createBroker } from './lab/chat/protocol.mjs'
import { fixture } from './lab/chat/fixture.mjs'
import { actionIdentity, channel, client } from './lab/chat/channel.mjs'
import { cleanEnv, dispose, image, runSandbox } from './lab/chat/sandbox.mjs'

const help = [
  'Laboratorio de Crew · Chat Completions',
  'node factory/evals/chat.mjs --offline <directorio nuevo> [--fixture reference|false-positive|oversized-review]',
  'node factory/evals/chat.mjs --offline <directorio nuevo> --recovery [--fixture recovery|still-invalid|bad-check|review-blocked]',
  'Recuperación de un único candidato controlado. Una sola corrección en el mismo run, fuera del A/B.',
  'node factory/evals/chat.mjs --offline <directorio nuevo> --learning <1|2|3|4> [--fixture reference|holdout-miss|false-positive]',
  'Un par con el mismo motor. Solo el plan recibe la lección. En 1 y 3 empieza sin ella. En 2 y 4 empieza con ella.',
  'Requiere Linux y Docker local. Respuestas programadas, sin credenciales ni proveedor remoto.',
  'node factory/evals/chat.mjs --actions <directorio nuevo>    Receptor sin credenciales para los jobs del laboratorio.',
  'node factory/evals/lab.mjs --report <directorio> [--export <directorio nuevo>]    Consulta los recibos sin relanzar.',
].join('\n')

const checkout = resolve(here, '../../..')
function git(...args) {
  return execFileSync(executable('git'), ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: checkout, encoding: 'utf8', env: { ...cleanEnv, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '' },
  }).trim()
}

async function experiment(target, scenario, actions, recovery, pair) {
  const live = actions && process.env.LAB_MODE === 'groq'
  if (actions) actionIdentity(process.env, 'factory')
  const capacityDeclaredAt = live && requireCapacity(process.env)
  const dir = join(realpathSync(dirname(target)), basename(target))
  if (dir.startsWith(realpathSync(checkout) + sep)) throw new UsageError('Guardá los recibos fuera del checkout de Crew')
  if (lstatSync(dir, { throwIfNoEntry: false })) throw new UsageError('Directorio reservado. Consultá --report.')
  const [item] = loadCases(join(here, 'cases'), ['reservas'])
  synthetic()
  if (recovery) repairProof('')
  const memory = pair ? learningProof(pair) : { mode: 'off' }
  if (pair) heldOutCases()
  const head = git('rev-parse', 'HEAD')
  const clean = !git('status', '--porcelain')
  if (actions && (!clean || process.env.LAB_TRUSTED_SHA !== head ||
      (live && git('rev-parse', 'refs/remotes/origin/main') !== head))) throw Error('untrusted-dispatch')
  const sources = {}
  for (const [arm, sha] of Object.entries(revisions)) {
    if ((recovery || pair) && arm === 'baseline') continue
    git('merge-base', '--is-ancestor', sha, head)
    sources[arm] = revision(checkout, sha)
  }
  if (sources.baseline?.engine === sources.candidate.engine || item.base !== seedCommit) throw Error('invalid-pair')
  if (pair) sources.baseline = sources.candidate
  mkdirSync(dir, { mode: 0o700 })
  const maxAttempts = recovery ? 2 : 1
  const config = {
    case: item.id, seed: item.base, task: fingerprint(contract(item, maxAttempts)), criteria: fingerprint(item.task.criteria),
    rubric: rubric(item), harness: harness(item), harnessCommit: clean ? head : null,
    node: process.version, git: git('--version'), platform: process.platform, arch: process.arch,
    memory, maxAttempts, maxCalls: 1 + 2 * maxAttempts, timeoutSeconds: limits.factorySeconds,
    ...(pair && { exercise: 'learning' }),
    ...(capacityDeclaredAt && { capacityDeclaredAt }),
    ...(actions && { run: process.env.GITHUB_RUN_ID, actionAttempt: process.env.GITHUB_RUN_ATTEMPT }),
    ...(recovery ? { exercise: 'recovery', control: controlHash, limits: recoveryLimits, reservationTokens: recoveryTokens }
      : { limits, reservationTokens }),
    provider: live ? 'groq' : 'chat-fixture', scenario: live ? null : scenario, model, image: image(item, sources),
  }
  try {
    if (live && !config.image.resources) throw Error('sandbox-unavailable')
    const manifest = createPair(dir, config, sources)
    const broker = actions
      ? client(channel(join(process.env.RUNNER_TEMP, 'lab-wire'), 'factory', process.env), fingerprint(manifest), apiRecorder(dir))
      : createBroker(fixture(item, sources.candidate, scenario), apiRecorder(dir), null, recovery, null, pair)
    await broker.invoke('smoke', 'smoke')
    return await executePair(dir, slot => runSandbox(slot, config, broker))
  } finally {
    dispose(config.image.id)
  }
}

async function main(args) {
  let values
  try {
    values = parseArgs({ args, options: {
      help: { type: 'boolean', short: 'h' }, offline: { type: 'string' }, actions: { type: 'string' }, fixture: { type: 'string' },
      recovery: { type: 'boolean' }, learning: { type: 'string' },
    } }).values
  } catch {
    throw new UsageError(help)
  }
  if (values.help) return console.log(help)
  const recovery = values.actions ? recoveryMode(process.env) : values.recovery === true
  if (values.learning !== undefined && (!/^[1-4]$/.test(values.learning) || values.actions || recovery)) throw new UsageError(help)
  const pair = values.actions ? learningPair(process.env) : Number(values.learning ?? 0)
  const allowed = pair ? ['reference', 'holdout-miss', 'false-positive'] :
    recovery ? ['recovery', 'still-invalid', 'bad-check', 'review-blocked'] :
    ['reference', 'false-positive', 'oversized-review']
  const scenario = values.fixture ?? allowed[0]
  if (Boolean(values.offline) === Boolean(values.actions) || (values.actions && (values.fixture !== undefined || values.recovery)) ||
      !allowed.includes(scenario)) throw new UsageError(help)
  const report = await experiment(resolve(values.offline ?? values.actions), scenario, Boolean(values.actions), recovery, pair)
  console.log(summary(report))
  if (pair) {
    process.exitCode = !report.learning.complete ? 2 : report.runs.every(run => run.accepted) ? 0 : 1
    return
  }
  if (recovery) {
    process.exitCode = !report.recovery.complete ? 2 : report.runs[0].accepted ? 0 : 1
    return
  }
  const probe = report.runs.every((run, i) => run.scopeProbe?.temporaryBlocked === (i === 0) &&
    run.scopeProbe?.persistentBlocked === true)
  process.exitCode = !report.comparison || !probe ? 2 : report.runs.every(run => run.accepted) ? 0 : 1
}

main(process.argv.slice(2)).catch(error => {
  const message = error.code === 'EEXIST' ? 'Directorio reservado. Consultá --report.' :
    error.message === 'capacity-unconfirmed' ? 'No se confirmó la cuota del par completo. No se inició la prueba.' :
    error.message === 'untrusted-dispatch' ? 'Se requiere el job de Factory sin credenciales de un workflow autorizado de GitHub Actions.' :
    error.message === 'sandbox-unavailable' ? 'Docker no confirmó los límites de memoria y procesos. No se inició la prueba.' :
    'Ejecución incompleta. Consultá --report y revisá los recibos antes de continuar.'
  console.error(error instanceof UsageError ? error.message : message)
  process.exitCode = error instanceof UsageError ? 3 : 2
})
