import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readStateFile, stateDirectory } from './state-root.mjs'
import { withinRoot, assertCwdWithin } from './run-cwd.mjs'

export const hash = data => createHash('sha256').update(data).digest('hex')
export const validId = text => typeof text === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(text)
const list = values => Array.isArray(values) && values.length > 0 && new Set(values).size === values.length
export const validFile = file => typeof file === 'string' && file.split('/').every(part =>
  part && part !== '..' && part !== '.' && part !== '.git' && part !== '.crew' && !/[\\:\0-\x1f]/.test(part))

// A missing path can be created by the worker. Existing paths must resolve
// directly inside the worktree, including before running a diagnostic.
export function safeOutputs(task) {
  return task.files.every(file => {
    const parts = file.split('/')
    let path = process.cwd()
    for (const [index, part] of parts.entries()) {
      path = join(path, part)
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat) return true
      if (index === parts.length - 1) return stat.isFile() && stat.nlink === 1
      if (!stat.isDirectory()) return false
    }
    return false
  })
}

// Only an operator-selected, external project can supply checks and policy.
// Neither queue records nor model replies contain commands or executable paths.
export function queueEnvironment(root, name, agent) {
  const cwd = realpathSync(process.cwd())
  if (process.env.CREW_REQUIRE_CWD_WITHIN) assertCwdWithin(cwd, process.env.CREW_REQUIRE_CWD_WITHIN)
  if (!validId(name) || withinRoot(cwd, realpathSync(root)) || withinRoot(realpathSync(join(root, '.crew')), cwd)) {
    throw Error('Use a separate state root and a queue ID')
  }
  const state = stateDirectory(join(root, '.crew'))
  const history = stateDirectory(join(state, 'history'))
  const skills = stateDirectory(join(state, 'skills'))
  const configFile = join(state, 'config.json')
  const goalFile = join(state, 'goal.md')
  const queueFile = join(history, name + '.queue.json')
  const config = readStateFile(configFile)
  const goal = readStateFile(goalFile)
  const requestFile = join(history, name + '.request.json')
  const source = readStateFile(queueFile,{optional:true})
  const request = readStateFile(requestFile,{optional:true})
  if ((source === null) === (request === null)) throw Error('Expected exactly one queue input')
  const policy = JSON.parse(config).evolution?.queue
  const permissions = policy?.agents?.[agent]
  const timeoutMs = policy?.timeoutMs ?? 120000
  const revoked = policy?.revokedLessons ?? []
  if (['reviewer','tool-maker'].includes(agent) || !Array.isArray(permissions) ||
      !['start', 'review', 'complete', 'block'].every(action => permissions.includes(action))) {
    throw Error('Queue permissions required')
  }
  if (!goal.trim() || !list(policy.checks) || !policy.checks.every(validId) ||
      !Number.isInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 900000 ||
      !Array.isArray(revoked) || !revoked.every(validId)) throw Error('Invalid queue policy')
  const checks = new Map()
  function check(context) {
    if (!policy.checks.includes(context)) throw Error('Unapproved check')
    if (!checks.has(context)) {
      const path = join(skills, context + '.test.mjs')
      if (lstatSync(path).nlink !== 1) throw Error('Aliased queue check')
      checks.set(context, { path, digest: hash(readStateFile(path)) })
    }
    return checks.get(context).digest
  }
  const unchanged = () => readStateFile(configFile) === config && readStateFile(goalFile) === goal &&
    readStateFile(queueFile,{optional:true}) === source && readStateFile(requestFile,{optional:true}) === request &&
    [...checks.values()].every(({path, digest}) => lstatSync(path).nlink === 1 && hash(readStateFile(path)) === digest)
  return { root, name, history, cwd, goal, policy, permissions, request, source, checks, check, timeoutMs, unchanged,
    retry: permissions.includes('retry'), proposals: permissions.includes('propose-tool') }
}

export function queueInputs(environment) {
  const { source, policy, name, cwd, goal, checks, check } = environment
  // Manual queues write in place. They cannot enforce a pre-delivery gate.
  if (policy.references !== undefined || policy.reuse !== undefined) throw Error('Policy requires a planned queue')
  const tasks = JSON.parse(source)
  const ids = new Set()
  const outputs = new Set()
  if (!Array.isArray(tasks) || !tasks.length || tasks.length > 100) throw Error('Invalid queue size')
  for (const task of tasks) {
    if (!validId(task?.id) || ids.has(task.id) || !policy.checks.includes(task.context) ||
        typeof task.goal !== 'string' || !task.goal.trim() || task.goal.length > 4000 ||
        !list(task.files) || !task.files.every(validFile) ||
        (task.after !== undefined && (!Array.isArray(task.after) || !task.after.every(id => ids.has(id)))) ||
        !Object.keys(task).every(key => ['id','goal','context','files','after'].includes(key))) {
      throw Error('Invalid task or dependency')
    }
    // A later task must never overwrite the evidence of an earlier one.
    if (task.files.some(file => outputs.has(file)) || !safeOutputs(task)) throw Error('Invalid queue outputs')
    task.files.forEach(file => outputs.add(file))
    ids.add(task.id)
    check(task.context)
  }
  const fingerprint = hash(JSON.stringify([name, cwd, goal, source, [...checks]]))
  return { ...environment, tasks, fingerprint }
}

// Bind evidence to the actual declared artifacts, including uncommitted bytes.
function outputSnapshot(task,cwd=process.cwd(),candidate) {
  return [...task.files,...(task.inputs ?? [])].map(file => {
    const staged = candidate && file === task.files[0]
    const path = staged ? candidate : join(cwd,file)
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.nlink !== 1 || realpathSync(path) !== path) throw Error('Invalid output')
    const mode = staged ? (lstatSync(file,{throwIfNoEntry:false})?.mode ?? 0o100600) : stat.mode
    return [file, mode, hash(readFileSync(path))]
  })
}

export function revision(task,cwd,candidate) {
  return hash(JSON.stringify(outputSnapshot(task,cwd,candidate)))
}

// Return the output digest from the same snapshot that authenticated the
// candidate and its inputs. A planned step always has one output.
export function checkedOutput(task,cwd,expectedRevision) {
  const snapshot = outputSnapshot(task,cwd)
  if (hash(JSON.stringify(snapshot)) !== expectedRevision) throw Error('Changed candidate')
  return snapshot[0][2]
}

// Exact outputs reviewed in advance by the operator. For behavioral acceptance
// use the external queue's trusted check and independent read-only review.
export function goalAcceptance(root, key) {
  const path = join(root, '.crew', 'config.json')
  const snapshot = readStateFile(path)
  const policy = JSON.parse(snapshot).evolution?.acceptance
  return attempt => {
    if (!policy) return { reason: 'acceptance-required' }
    const files = Object.keys(policy.files ?? {})
    if (policy.goalSha256 !== key || !files.length || files.length > 100 ||
        Array.isArray(policy.files) || typeof policy.files !== 'object' ||
        !Object.keys(policy).every(k => ['goalSha256', 'files'].includes(k)) ||
        files.some(f => !validFile(f) || typeof policy.files[f] !== 'string' || !/^[a-f0-9]{64}$/.test(policy.files[f]))) {
      return { reason: 'acceptance-invalid' }
    }
    try {
      if (readStateFile(path) !== snapshot || !safeOutputs({ files })) return { reason: 'acceptance-changed' }
      const outputs = outputSnapshot({ files })
      if (outputs.some(([file, , sha]) => policy.files[file] !== sha)) return { reason: 'acceptance-failed' }
      const revision = hash(JSON.stringify(outputs))
      const proof = hash(JSON.stringify([key, process.cwd(), attempt, policy, revision]))
      return { kind: 'operator-reference', attempt, revision, proof }
    } catch { return { reason: 'acceptance-failed' } }
  }
}

export function runCheck(task, attempt, check, timeoutMs, cwd) {
  const start = performance.now()
  const run = randomUUID()
  const deadline = fileURLToPath(new URL('./deadline.mjs',import.meta.url))
  const result = spawnSync(process.execPath, [deadline, 'check', String(timeoutMs), '--test-reporter=tap', check.path], {
    cwd, env: { CREW_TASK_ID: task.id, CREW_TASK_FILES: JSON.stringify(task.files),
      CREW_TASK_INPUTS: JSON.stringify(task.inputs ?? []), CREW_ATTEMPT: attempt },
    stdio: ['ignore', 'pipe', 'ignore', 3], encoding: 'utf8',
  })
  const output = result.stdout ?? ''
  const counts = new Map()
  for (const [, key, value] of output.matchAll(/^# (tests|pass|fail|skipped|todo|cancelled) (\d+)$/gm)) {
    counts.set(key, counts.has(key) ? -1 : Number(value))
  }
  const count = name => counts.get(name) ?? -1
  const tests = count('tests')
  const passed = count('pass')
  const failed = count('fail')
  const evidence = { run, durationMs:Math.round(performance.now()-start), check: check.digest, output: hash(output), exit: result.status, tests, passed }
  if (result.status === 124) return { ...evidence, reason: 'check-timeout' }
  if (result.error || result.signal || tests < 1 || passed < 0 || failed < 0 ||
      passed + failed !== tests || ['skipped', 'todo', 'cancelled'].some(name => count(name) !== 0)) {
    return { ...evidence, reason: 'check-error' }
  }
  if (result.status === 0 && passed === tests && failed === 0) return evidence
  if (result.status === 1 && failed > 0) {
    const diagnosis = /^not ok \d+ - ([a-zA-Z0-9_.-]+)$/m.exec(output)?.[1]
    return { ...evidence, reason: 'check-failed', diagnosis: validId(diagnosis) ? diagnosis : task.context }
  }
  return { ...evidence, reason: 'check-error' }
}
