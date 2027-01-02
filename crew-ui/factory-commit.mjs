import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { checkDeliveryFlow, operatorDelivery } from './operator-delivery.mjs'
import { templateVersion } from './flows.mjs'
import { buildCommit, captureDeliveryCandidate, originalChecks, verifyCommit } from '../factory/src/delivery.js'
import { git } from '../factory/src/github.js'
import { commitWithHooks } from '../factory/src/hook-commit.js'
import { controlCommands } from '../factory/src/engine.js'
import { resolveFiles } from '../factory/src/issue-scope.js'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const repositoryVariables = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR', 'GIT_NAMESPACE']
const equalFiles = (a, b) => Array.isArray(a) && Array.isArray(b) &&
  isDeepStrictEqual([...a].sort(), [...b].sort())

function trusted(stat) {
  return stat.isFile() && (!process.getuid || stat.uid === process.getuid()) && !(stat.mode & 0o022) && stat.nlink === 1
}

function readPrivateJson(file, max = 2 * 1024 * 1024) {
  let descriptor
  try {
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(descriptor)
    if (!trusted(info) || info.size > max) throw new Error('Unsafe private evidence file')
    const bytes = readFileSync(descriptor)
    if (bytes.length !== info.size) throw new Error('Private evidence changed while reading')
    return { value: JSON.parse(bytes.toString('utf8')), digest: createHash('sha256').update(bytes).digest('hex') }
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}

function assertPrivateDirectory(path) {
  const info = lstatSync(path)
  if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid()) || (info.mode & 0o022)) {
    throw new Error('Unsafe private Crew directory')
  }
}

function safeFiles(files) {
  if (!Array.isArray(files) || !files.length || files.length > 200 || files.some(file =>
    typeof file !== 'string' || !file || file.length > 1024 || file.startsWith('/') || file.includes('\\') ||
    file.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git') ||
    /[\0\r\n]/.test(file))) throw new Error('Invalid approved file list')
  return [...new Set(files)].sort()
}

function gitValue(root, ...args) {
  return git(root, args, { env: cleanGitEnvironment() })
}

function cleanGitEnvironment(extra = {}) {
  const env = { ...process.env }
  for (const name of repositoryVariables) delete env[name]
  return { ...env, ...extra }
}

function gitStatus(root) {
  return execFileSync('git', ['--no-replace-objects', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'],
    { cwd: root, env: cleanGitEnvironment(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function assertTaskKey(task) {
  if (typeof task !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(task)) throw new Error('Invalid flow task')
}

function rootPaths(root) {
  const common = gitValue(root, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  return {
    common,
    flow: join(root, '.crew', 'flows'),
    factoryFlow: join(root, '.crew', 'flows', 'factory'),
    runs: join(common, 'crew-runs'),
  }
}

function expectedCommit(run, snapshot, history) {
  const { outcome } = run
  const candidate = outcome?.candidate
  const files = safeFiles(snapshot.applied)
  if (!candidate || candidate.version !== 1 || typeof candidate.base !== 'string' ||
      !/^[a-f0-9]{40,64}$/.test(candidate.base) || typeof candidate.tree !== 'string' ||
      !/^[a-f0-9]{40,64}$/.test(candidate.tree) || !/^[a-f0-9]{64}$/.test(candidate.digest) ||
      !equalFiles(outcome.files, files) || !equalFiles(snapshot.changedFiles, files) ||
      snapshot.base !== candidate.base || run.workspace?.base !== candidate.base) {
    throw new Error('Approved candidate does not match the applied files')
  }
  if (!Array.isArray(run.task.files) || files.some(file => !run.task.files.includes(file))) {
    throw new Error('Applied files exceed the Factory task scope')
  }
  const checks = originalChecks(history, run.workerAttempts, candidate, run.task.checks)
  const last = run.lastReview
  const terminal = history.at(-1)
  if (terminal.type !== 'review' || terminal.attempt !== run.workerAttempts || outcome.attempt !== run.workerAttempts ||
      !isDeepStrictEqual(terminal.candidate, candidate) || !equalFiles(terminal.files, files) ||
      outcome.type !== 'review' || last?.verdict !== 'approved' ||
      last.attempt !== run.workerAttempts || !isDeepStrictEqual(last.candidate, candidate)) {
    throw new Error('Factory review is not approved for this candidate')
  }
  return { candidate, files, verification: { review: last.verdict, checksPassed: checks.length } }
}

function assertCurrentTaskPolicy(root, policy, run, expected) {
  const current = policy.value?.task
  if (!current || !Array.isArray(current.checks) || !isDeepStrictEqual(current.checks, run.task.checks)) {
    throw new Error('Factory checks changed since the approved run')
  }
  resolveFiles({ root, base: expected.candidate.base, scope: current.scope, checks: controlCommands(current), files: expected.files })
}

function assertRequestIdentity(request, run, snapshot, expected) {
  if (request.id !== snapshot.id || request.base !== expected.candidate.base ||
      !equalFiles(request.files, run.task.files) || !['starting', 'running', 'completed'].includes(request.phase)) {
    throw new Error('Factory request does not match the approved delivery')
  }
}

function readJournal(directory, id) {
  const file = join(directory, id + '.jsonl')
  const descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(descriptor)
    if (!trusted(info) || info.size > 8 * 1024 * 1024) throw new Error('Unsafe private run journal')
    const text = readFileSync(descriptor, 'utf8')
    if (!text.endsWith('\n')) throw new Error('Incomplete private run journal')
    const history = text.split('\n').slice(0, -1).map(line => {
      const item = JSON.parse(line)
      if (item?.id !== id || typeof item.type !== 'string' || !item.type) throw new Error('Invalid private run journal')
      return item
    })
    if (history.at(-1)?.type !== 'review') throw new Error('Factory run journal is not terminal')
    return history
  } finally {
    closeSync(descriptor)
  }
}

// The first local integration step may commit only once Crew has observed its launch.
function firstLocalStep(flow, snapshot) {
  const current = flow.timeline?.at(-1)
  return flow.step === 2 && snapshot.step === 1 && flow.steps?.[1]?.engine === 'local' &&
    flow.dagu?.status === 'waiting' && flow.dagu.stepId === 'stage_2' && !flow.dagu.pending &&
    !flow.adapter && !flow.source && !flow.pullRequest && flow.session === flow.task &&
    flow.status === 'running' && uuid.test(flow.jobId) && uuid.test(flow.sessionId) &&
    flow.jobId !== snapshot.attemptId && current?.step === 2 && current.event === flow.status &&
    current.jobId === flow.jobId && current.attemptId === flow.jobId && current.sessionId === flow.sessionId &&
    current.status === flow.steps[1].status && current.agent === flow.steps[1].agent && current.session === flow.task
}

function assertRunBinding(task, runId, flow, snapshot, run, stage) {
  const expectedId = 'flow-' + createHash('sha256').update(task).digest('hex').slice(0, 8) + '-' + snapshot.attemptId
  const factorySteps = flow.steps?.map((step, index) => step?.engine === 'factory' ? index + 1 : 0).filter(Boolean) ?? []
  const lastFactoryStep = factorySteps.at(-1)
  const lastFactorySuccess = flow.timeline?.findLast(event => event?.event === 'succeeded' && factorySteps.includes(event.step))
  const ready = stage ? firstLocalStep(flow, snapshot) : flow.status === 'completed' &&
    flow.dagu?.status === 'succeeded' && !flow.dagu.pending && flow.dagu.stepId === null &&
    flow.timeline?.some(event => event?.event === 'completed')
  if (!ready || flow.task !== task || flow.engine !== 'dagu' || flow.mergedOutside || flow.noChange?.closed ||
      flow.version !== templateVersion(flow.steps, flow.after, flow.plan) ||
      flow.dagu.runId !== runId || flow.dagu.name !== 'crew-' + runId.replaceAll('-', '') ||
      !Array.isArray(flow.timeline) ||
      snapshot.task !== task || snapshot.finished !== true || snapshot.status !== 'review' || snapshot.pr ||
      snapshot.step !== lastFactoryStep || !uuid.test(snapshot.attemptId ?? '') ||
      !idPattern.test(snapshot.id ?? '') || snapshot.id !== expectedId || run.task?.id !== snapshot.id ||
      run.phase !== 'review' || !lastFactoryStep || lastFactorySuccess?.step !== lastFactoryStep ||
      lastFactorySuccess?.jobId !== snapshot.attemptId) {
    throw new Error('Flow is not the exact completed Factory delivery run')
  }
}

function verifyAppliedCandidate(root, expected) {
  const branch = gitValue(root, 'symbolic-ref', '-q', 'HEAD')
  const head = gitValue(root, 'rev-parse', '--verify', 'HEAD')
  const name = branch.slice('refs/heads/'.length)
  if (head !== expected.candidate.base || !branch.startsWith('refs/heads/') ||
      gitValue(root, 'check-ref-format', '--branch', name) !== name) {
    throw new Error('Project branch moved from the approved Factory base')
  }
  const index = gitValue(root, 'rev-parse', '--path-format=absolute', '--git-path', 'index')
  if (gitValue(root, 'write-tree') !== gitValue(root, 'rev-parse', expected.candidate.base + '^{tree}')) {
    throw new Error('Project index is not clean at the approved base')
  }
  const indexBytes = readFileSync(index)
  const current = captureDeliveryCandidate(root, { cwd: root, branch: name, base: head })
  if (current.candidate.base !== expected.candidate.base || current.candidate.tree !== expected.candidate.tree ||
      !equalFiles(current.files, expected.files)) {
    throw new Error('Applied project tree does not match the approved Factory candidate')
  }
  return { branch, head, index, indexBytes, appliedCandidate: current }
}

function commitHooksConfigured(root) {
  const hooks = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit']
  const paths = hooks.map(name => gitValue(root, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks/' + name))
  return paths.some(path => {
    try {
      const info = lstatSync(path)
      if (info.isSymbolicLink()) return true
      return info.isFile() && (info.mode & 0o111) !== 0
    } catch (error) {
      if (error.code === 'ENOENT') return false
      throw error
    }
  })
}

function writeIndexForCommit(root, indexPath, initialBytes, sha, ref, base) {
  const lock = indexPath + '.lock'
  let lockFd
  let lockOwned = false
  const actualDir = mkdtempSync(join(tmpdir(), 'crew-commit-index-'))
  try {
    const alternate = join(actualDir, 'index')
    execFileSync('git', ['--no-replace-objects', 'read-tree', sha], {
      cwd: root, env: cleanGitEnvironment({ GIT_INDEX_FILE: alternate }), stdio: ['ignore', 'ignore', 'pipe'],
    })
    const nextBytes = readFileSync(alternate)
    lockFd = openSync(lock, 'wx', 0o600)
    lockOwned = true
    const currentBytes = readFileSync(indexPath)
    if (!currentBytes.equals(initialBytes)) throw new Error('Project index changed during commit')
    writeFileSync(lockFd, nextBytes)
    fsyncSync(lockFd)
    closeSync(lockFd)
    lockFd = undefined
    gitValue(root, 'update-ref', '-m', 'Crew Factory local delivery', ref, sha, base)
    renameSync(lock, indexPath)
    lockOwned = false
    if (gitStatus(root).length) throw new Error('Git worktree is not clean after local commit')
  } finally {
    if (lockFd !== undefined) closeSync(lockFd)
    if (lockOwned) rmSync(lock, { force: true })
    rmSync(actualDir, { recursive: true, force: true })
  }
}

function writeReceipt(root, task, runId, { commit, tree, files, verification }) {
  const directory = join(rootPaths(root).common, 'crew-commit-receipts')
  try { assertPrivateDirectory(directory) } catch (error) {
    if (error.code !== 'ENOENT') throw error
    // The common directory is private and owned by this user's local repository.
    mkdirSync(directory, { mode: 0o700 })
    assertPrivateDirectory(directory)
  }
  const key = createHash('sha256').update(task + '\0' + runId).digest('hex')
  const file = join(directory, key + '.json')
  const payload = { version: 1, task, runId, commit, tree, files, verification, completedAt: new Date().toISOString() }
  const temp = join(directory, '.' + key + '.' + randomUUID() + '.tmp')
  try {
    writeFileSync(temp, JSON.stringify(payload) + '\n', { flag: 'wx', mode: 0o600 })
    renameSync(temp, file)
  } finally {
    rmSync(temp, { force: true })
  }
}


function existingCommit(root, expected, task) {
  const head = gitValue(root, 'rev-parse', '--verify', 'HEAD')
  if (head === expected.candidate.base) return null
  const raw = gitValue(root, 'cat-file', 'commit', head)
  const [headers, message] = raw.split('\n\n')
  const headerLines = headers.split('\n')
  if (headerLines.includes('tree ' + expected.candidate.tree) &&
      headerLines.includes('parent ' + expected.candidate.base) &&
      message === 'Crew Factory delivery: ' + task) {
    verifyCommit(root, head, expected.candidate, expected.candidate.base)
    if (gitStatus(root).length) throw new Error('Existing local delivery commit has a dirty worktree')
    return head
  }
  throw new Error('Project branch moved after the approved Factory base')
}

const active = new Map()

export async function commitFactoryFlow({ workspace, state, task, runId, authorize, stage = false }) {
  if (typeof workspace !== 'string' || !workspace || typeof state !== 'string' || !state ||
      !uuid.test(runId ?? '')) throw new Error('Invalid local Factory delivery request')
  assertTaskKey(task)
  for (const key of repositoryVariables) if (process.env[key]) throw new Error('Git environment override is not allowed')
  const root = realpathSync(workspace)
  const crew = realpathSync(state)
  if (crew !== join(root, '.crew')) throw new Error('Crew state is outside the project')
  assertPrivateDirectory(crew)
  if (typeof stage !== 'boolean' || (stage && typeof authorize !== 'function') ||
      (authorize && await authorize() !== true)) throw new Error('Factory delivery is no longer authorized')
  const policy = await operatorDelivery(crew)
  if (!policy || stage !== Boolean(policy.integration)) throw new Error('Factory delivery stage does not match owner policy')
  const operationKey = root + '\0' + task + '\0' + runId
  const prior = active.get(operationKey)
  if (prior) return prior
  const work = performCommit({ root, crew, task, runId, authorize, stage })
  active.set(operationKey, work)
  try { return await work } finally { if (active.get(operationKey) === work) active.delete(operationKey) }
}

async function performCommit({ root, crew, task, runId, authorize, stage }) {
  const policy = readPrivateJson(join(crew, 'factory.json'), 1024 * 1024)
  const configured = await operatorDelivery(crew)
  if (!configured || stage !== Boolean(configured.integration)) {
    throw new Error('Project owner has not authorized local Factory delivery')
  }
  const paths = rootPaths(root)
  assertPrivateDirectory(paths.flow)
  assertPrivateDirectory(paths.factoryFlow)
  assertPrivateDirectory(paths.runs)
  const flowFile = join(paths.flow, task + '.json')
  const snapshotFile = join(paths.factoryFlow, task + '.json')
  const flowRecord = readPrivateJson(flowFile)
  const snapshotRecord = readPrivateJson(snapshotFile)
  const flow = flowRecord.value
  const snapshot = snapshotRecord.value
  if (!snapshot || typeof snapshot.id !== 'string' || !idPattern.test(snapshot.id)) throw new Error('Invalid Factory snapshot')
  const runFile = join(paths.runs, snapshot.id, 'state.json')
  assertPrivateDirectory(dirname(runFile))
  const runRecord = readPrivateJson(runFile)
  const run = runRecord.value
  const requests = join(paths.common, 'crew-requests')
  assertPrivateDirectory(requests)
  const requestDirectory = join(requests, snapshot.id)
  assertPrivateDirectory(requestDirectory)
  const requestFile = join(requestDirectory, 'state.json')
  const requestRecord = readPrivateJson(requestFile)
  const request = requestRecord.value
  assertRunBinding(task, runId, flow, snapshot, run, stage)
  await checkDeliveryFlow(crew, flow, flow.localStages ?? {})
  const history = readJournal(paths.runs, snapshot.id)
  const expected = expectedCommit(run, snapshot, history)
  assertCurrentTaskPolicy(root, policy, run, expected)
  assertRequestIdentity(request, run, snapshot, expected)
  const current = existingCommit(root, expected, task)
  const title = 'Crew Factory delivery: ' + task
  const receipt = (commit, alreadyCommitted) => {
    const { candidate: { tree }, files, verification } = expected
    const result = { commit, tree, files, verification, alreadyCommitted }
    writeReceipt(root, task, runId, result)
    return result
  }
  if (current) return receipt(current, true)

  const start = verifyAppliedCandidate(root, expected)
  const projectWorkspace = { cwd: root, branch: start.branch.slice('refs/heads/'.length), base: start.head }
  let sha
  if (commitHooksConfigured(root)) {
    let committed
    try {
      committed = await commitWithHooks({
        root,
        workspace: projectWorkspace,
        head: start.head,
        title,
        run: snapshot.id,
        localDelivery: true,
        expected: start.appliedCandidate,
        control: { signal: new AbortController().signal, setGroup() {} },
      })
    } catch {
      throw new Error('Repository commit hooks rejected local delivery')
    }
    sha = committed.sha
  } else {
    sha = buildCommit(root, projectWorkspace, expected.candidate, expected.files, title, start.head)
  }
  verifyCommit(root, sha, expected.candidate, start.head)
  if (authorize && await authorize() !== true) throw new Error('Factory delivery is no longer authorized')
  const policyAfter = readPrivateJson(join(crew, 'factory.json'), 1024 * 1024)
  const flowAfter = readPrivateJson(flowFile)
  const snapshotAfter = readPrivateJson(snapshotFile)
  const runAfter = readPrivateJson(runFile)
  const requestAfter = readPrivateJson(requestFile)
  const historyAfter = readJournal(paths.runs, snapshot.id)
  if (policyAfter.digest !== policy.digest || flowAfter.digest !== flowRecord.digest ||
      snapshotAfter.digest !== snapshotRecord.digest || runAfter.digest !== runRecord.digest ||
      requestAfter.digest !== requestRecord.digest ||
      !isDeepStrictEqual(historyAfter, history) || await operatorDelivery(crew) === null) {
    throw new Error('Factory approval or owner policy changed during local delivery')
  }
  if (stage) await checkDeliveryFlow(crew, flow, flow.localStages ?? {})
  const afterPrepare = captureDeliveryCandidate(root, projectWorkspace)
  if (gitValue(root, 'rev-parse', '--verify', 'HEAD') !== start.head ||
      afterPrepare.candidate.tree !== expected.candidate.tree || !equalFiles(afterPrepare.files, expected.files)) {
    throw new Error('Project changed while the local commit was being prepared')
  }
  const branch = start.branch
  writeIndexForCommit(root, start.index, start.indexBytes, sha, branch, start.head)
  verifyCommit(root, sha, expected.candidate, start.head)
  if (gitValue(root, 'rev-parse', '--verify', 'HEAD') !== sha || gitStatus(root).length) {
    throw new Error('Local Factory commit did not leave a clean project')
  }
  return receipt(sha, false)
}
