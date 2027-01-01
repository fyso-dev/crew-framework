import { createHash } from 'node:crypto'
import { existsSync, linkSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { captureCandidate, requireSameCandidate } from './candidate.js'
import { events } from './events.js'
import { verifyWorkspace } from './git.js'
import { createPR, findPR, git, PushHookError, pushCandidate, remoteRefs, verifyRepository } from './github.js'
import { runState } from './run-state.js'

export function captureDeliveryCandidate(root, workspace) {
  verifyWorkspace(root, workspace)
  return captureCandidate(workspace)
}

export function assertUnchanged(root, workspace, expected) {
  requireSameCandidate(expected, captureDeliveryCandidate(root, workspace))
}

export function validateDelivery(value) {
  const { repository, base, title, requiredChecks } = value ?? {}
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['repository', 'base', 'title', 'requiredChecks'].includes(key)) ||
      (Object.hasOwn(value, 'requiredChecks') && (!Array.isArray(requiredChecks) ||
        [...requiredChecks].some(name => typeof name !== 'string' || !name.trim() ||
          /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name)))) ||
      !['repository', 'base', 'title'].every(key => Object.hasOwn(value, key)) ||
      typeof repository !== 'string' || /\s/.test(repository) ||
      !/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/i.test(repository) ||
      ['/..', '/.'].some(suffix => repository.endsWith(suffix)) ||
      typeof base !== 'string' || base.startsWith('-') ||
      /[\x00-\x20\x7f~^:?*\[\\]/.test(base) || base.includes('@{') ||
      base.includes('..') || base.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock')) ||
      base.endsWith('.') || typeof title !== 'string' || !title.trim() ||
      title.length > 256 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(title)) {
    throw new Error('Invalid delivery configuration')
  }
  return { repository, base, title, ...(requiredChecks && { requiredChecks: [...requiredChecks] }) }
}

function objectId(value) {
  return typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
}

export function buildTree(root, workspace, candidate, files) {
  const directory = mkdtempSync(join(tmpdir(), 'crew-delivery-'))
  const env = { ...process.env, GIT_INDEX_FILE: join(directory, 'index') }
  const index = (args, input) => git(root, args, { env, input })
  try {
    index(['read-tree', candidate.base])
    const removals = []
    const additions = []
    for (const path of files) {
      let full = workspace.cwd
      let entry
      try {
        const parts = path.split('/')
        for (const [i, part] of parts.entries()) {
          full = join(full, part)
          entry = lstatSync(full)
          if (i < parts.length - 1 && !entry.isDirectory()) {
            entry = undefined
            break
          }
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        entry = undefined
      }
      removals.push('0 ' + '0'.repeat(candidate.base.length) + '\t' + path + '\0')
      if (!entry || entry.isDirectory()) continue
      const symlink = entry.isSymbolicLink()
      if (!symlink && !entry.isFile()) throw new Error('Unsupported delivery entry')
      const bytes = symlink ? readlinkSync(full, { encoding: 'buffer' }) : readFileSync(full)
      const mode = symlink ? '120000' : entry.mode & 0o100 ? '100755' : '100644'
      const hash = index(['hash-object', '-w', '--stdin'], bytes)
      additions.push(mode + ' ' + hash + '\t' + path + '\0')
    }
    index(['update-index', '-z', '--index-info'], [...removals, ...additions].join(''))
    const tree = index(['write-tree'])
    if (tree !== candidate.tree) throw new Error('Delivery tree differs from the approved tree')
    return tree
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

export function buildCommit(root, workspace, candidate, files, title, parent = candidate.base) {
  const tree = buildTree(root, workspace, candidate, files)
  return git(root, ['commit-tree', tree, '-p', parent, '--no-gpg-sign', '-m', title])
}

export function verifyCommit(root, sha, candidate, parent = candidate.base) {
  if (!objectId(sha) || git(root, ['cat-file', '-t', sha]) !== 'commit') {
    throw new Error('Invalid saved delivery SHA')
  }
  const headers = git(root, ['cat-file', 'commit', sha]).split('\n\n', 1)[0].split('\n')
  if (headers[0] !== 'tree ' + candidate.tree ||
      !isDeepStrictEqual(headers.filter(line => line.startsWith('parent ')), ['parent ' + parent])) {
    throw new Error('Saved delivery commit differs from the approved candidate')
  }
}

function commonDirectory(root) {
  return git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
}

function readReservation(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

function reservationFilename(identity) {
  const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex')
  return 'crew-delivery-' + key + '.json'
}

export function hasReservation(root, identity) {
  return readReservation(join(commonDirectory(root), reservationFilename(identity))) !== undefined
}

function matchesVerifiedPR(event, pr) {
  return ['url', 'number', 'sha', 'branch', 'base', 'repository'].every(key => event[key] === pr[key])
}

export function reserveCommit(root, workspace, identity, progress, history, build) {
  const metadata = commonDirectory(root)
  const filename = reservationFilename(identity)
  const reservation = join(metadata, filename)
  let existing = readReservation(reservation)
  // Older Crew could rebuild this receipt from mutable saved progress.
  if (existing === undefined && existsSync(join(workspace.cwd, '.git')) &&
      commonDirectory(workspace.cwd) === metadata) {
    existing = readReservation(join(git(workspace.cwd, ['rev-parse', '--absolute-git-dir']), filename))
    if (existing !== undefined && !history.some(event =>
      event.sha === existing?.sha && (
        event.type === 'delivery-commit-saved' ||
        (event.type === 'delivery-pr-verified' &&
          event.repository === identity.target.repository && event.base === identity.target.base &&
          event.branch === identity.target.branch && (!progress?.pr || matchesVerifiedPR(event, progress.pr)))
      ))) {
      throw new Error('Falta evidencia registrada para la reserva de entrega legada')
    }
  }
  if (existing !== undefined) {
    if (!isDeepStrictEqual(existing?.identity, identity) || (progress && progress.sha !== existing.sha)) {
      throw new Error('Saved delivery does not match the commit reservation')
    }
    return existing
  }
  if (progress) throw new Error('Missing saved delivery commit reservation')

  const proposed = build()
  const directory = mkdtempSync(join(metadata, 'crew-delivery-'))
  const temporary = join(directory, 'reservation')
  try {
    writeFileSync(temporary, JSON.stringify(proposed), { mode: 0o600, flush: true })
    // Publish the complete reservation once, even across separate processes.
    try {
      linkSync(temporary, reservation)
      return proposed
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const winner = readReservation(reservation)
      if (!isDeepStrictEqual(winner?.identity, identity)) throw new Error('Delivery commit reservation differs')
      return winner
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function deliveryHistory(root, id) {
  return events(join(commonDirectory(root), 'crew-runs'), id)
}

export function authorizedDelivery(root, task, history = deliveryHistory(root, task.id)) {
  const target = validateDelivery(task.delivery)
  const plan = history.find(event => event.type === 'plan')
  if (!task.workflow || !isDeepStrictEqual(plan?.delivery, target)) {
    throw new Error('Delivery requires the original task delivery authorization')
  }
  return target
}

export function requireOriginalMode(task, history) {
  const plan = history.find(event => event.type === 'plan')
  const workflow = plan?.workflow
  const mode = workflow?.mode
  if (plan?.originalModeUnknown || mode !== task.workflow?.mode ||
      ((workflow || task.workflow) && !['auto', 'supervised'].includes(mode))) {
    throw new Error('El modo del workflow original no coincide con el estado registrado')
  }
  return mode
}

function isOperatorApproval(event) {
  return event?.type === 'plan-approved' ||
    (event?.type === 'starting' && event.message === 'Plan aprobado por el operador')
}

export function hasOperatorApproval(history, plan) {
  if (typeof plan !== 'string' || !plan.trim()) return false
  const planned = history.findIndex(event => event.type === 'workflow-plan')
  return planned !== -1 && history[planned].message === plan &&
    history.slice(planned + 1).some(event =>
      isOperatorApproval(event) && (event.type === 'starting' || event.plan === plan))
}

function requireDeliveryAuthorization(root, state, history) {
  const target = authorizedDelivery(root, state.task, history)
  const mode = requireOriginalMode(state.task, history)
  if (mode === 'supervised' && !hasOperatorApproval(history, state.plan)) {
    throw new Error('Delivery requires recorded operator approval of the supervised plan')
  }
  return target
}

export function recordedPublication(root, state, history = deliveryHistory(root, state.task.id)) {
  const target = requireDeliveryAuthorization(root, state, history)
  const verified = history.findLast(event => event.type === 'delivery-pr-verified')
  const candidate = state.outcome?.candidate
  const { branch, base: parent } = state.workspace
  const approvedIdentity = { candidate, attempt: state.workerAttempts, target: { ...target, branch } }
  const { pr: savedPR, identity, sha } = state.delivery ?? { identity: approvedIdentity, sha: verified?.sha }
  let pr = savedPR
  if (pr === undefined && verified) {
    const { url, number, sha, branch, base, repository } = verified
    pr = { url, number, sha, branch, base, repository }
  }
  if (pr?.repository !== target.repository || pr.base !== target.base || pr.branch !== branch ||
      branch !== 'crew/' + state.task.id || pr.sha !== sha || !objectId(sha) ||
      candidate?.base !== parent || state.lastReview?.verdict !== 'approved' ||
      !isDeepStrictEqual(state.lastReview.candidate, candidate) ||
      state.lastReview.attempt !== state.workerAttempts ||
      !isDeepStrictEqual(identity, approvedIdentity)) {
    throw new Error('El PR registrado no coincide con la entrega aprobada.')
  }

  if (verified) {
    if (!matchesVerifiedPR(verified, pr)) {
      throw new Error('El PR registrado no coincide con el PR verificado por Crew.')
    }
  } else {
    // An interruption can leave a saved PR with only the commit reservation.
    reserveCommit(root, state.workspace, identity, state.delivery, history)
  }
  const missingCommit = verified &&
    git(root, ['cat-file', '--batch-check'], { input: sha + '\n' }) === sha + ' missing'
  if (missingCommit || !verified) {
    const review = history.findLast(event => event.type === 'review-verdict')
    if (candidate.version !== 1 || !objectId(parent) || !objectId(candidate.tree) ||
        typeof candidate.digest !== 'string' || !/^[a-f0-9]{64}$/.test(candidate.digest) ||
        !Number.isSafeInteger(state.workerAttempts) || state.workerAttempts < 1 ||
        review?.verdict !== 'approved' || review.attempt !== state.workerAttempts ||
        !isDeepStrictEqual(review.candidate, candidate) ||
        (verified && history.indexOf(review) >= history.indexOf(verified))) {
      throw new Error('Falta evidencia de la revisión aprobada para verificar el commit de entrega.')
    }
  }
  const repaired = verified?.previous !== undefined
  if (repaired) {
    const before = history.slice(0, history.indexOf(verified))
    const previous = before.findLast(event => event.type === 'delivery-pr-verified')
    const reservation = before.findLast(event => event.type === 'repair-reserved')
    const review = before.findLast(event => event.type === 'review-verdict')
    if (!previous || !matchesVerifiedPR(previous, { ...pr, sha: verified.previous }) ||
        !reservation?.pr || !matchesVerifiedPR(reservation.pr, previous) ||
        reservation.parent !== parent || reservation.attempt !== state.workerAttempts ||
        !objectId(verified.previous) || verified.previous === sha ||
        verified.attempt !== state.workerAttempts || !isDeepStrictEqual(verified.candidate, candidate) ||
        review?.verdict !== 'approved' || review.attempt !== state.workerAttempts ||
        !isDeepStrictEqual(review.candidate, candidate) || before.indexOf(review) <= before.indexOf(reservation)) {
      throw new Error('Falta evidencia de continuidad del PR reparado.')
    }
  }
  if (!missingCommit) verifyCommit(root, sha, candidate, repaired ? verified.previous : candidate.base)
  return {
    pr, parent, requiredChecks: target.requiredChecks, delivery: { pr, identity, sha },
    repaired, needsVerificationReceipt: !verified,
  }
}

export function originalChecks(history, attempt, candidate, checks) {
  const plan = history.find(event => event.type === 'plan')
  const start = history.findLastIndex(event => event.type === 'attempt')
  const review = history.findLastIndex(event => event.type === 'reviewing')
  const verdict = history.findLastIndex(event => event.type === 'review-verdict')
  const matches = event => event?.attempt === attempt && isDeepStrictEqual(event.candidate, candidate)
  // Checks can repeat without a new launch, so only their last round counts.
  const round = history.findLastIndex((event, index) => event.type === 'verifying' && index < review)
  const checked = history.slice(Math.max(start, round) + 1, review).filter(event => event.type === 'checked')
  if (start < 0 || review <= start || verdict <= review || history[start].attempt !== attempt ||
      !matches(history[review]) || !matches(history[verdict]) || history[verdict].verdict !== 'approved' ||
      !isDeepStrictEqual(plan?.checks, checks) ||
      !isDeepStrictEqual(checked.map(event => event.command), checks) ||
      checked.some(event => !isDeepStrictEqual(event.candidate, candidate))) {
    throw new Error('Delivery requires evidence of the original task checks for this approval')
  }
  return structuredClone(checks)
}

async function persist(state, progress, save) {
  const previous = state.delivery
  state.delivery = progress
  try {
    await save()
  } catch (error) {
    if (previous === undefined) delete state.delivery
    else state.delivery = previous
    throw error
  }
}

const deliveries = new WeakMap()

export async function deliver(options) {
  const { state } = options
  const previous = deliveries.get(state)
  const next = (previous ?? Promise.resolve()).catch(() => { /* The caller gets the failure; this only keeps the chain alive. */ }).then(() => deliverCandidate(options))
  deliveries.set(state, next)
  try {
    return await next
  } finally {
    if (deliveries.get(state) === next) deliveries.delete(state)
  }
}

async function deliverCandidate({ root, state, save, log, control }) {
  const { task, workspace, outcome, lastReview, workerAttempts } = state
  if (typeof task.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(task.id)) {
    throw new Error('Invalid delivery task id')
  }
  const history = deliveryHistory(root, task.id)
  const target = requireDeliveryAuthorization(root, state, history)
  const planFiles = history.find(event => event.type === 'plan')?.files
  if (!Array.isArray(planFiles) || !isDeepStrictEqual(planFiles, task.files)) {
    throw new Error('Delivery requires the original task file allowlist')
  }
  const branch = 'crew/' + task.id
  const candidate = outcome?.candidate
  if (!task.workflow || state.phase !== 'review' || outcome?.type !== 'review' ||
      !workspace || workspace.branch !== branch || target.base === branch ||
      outcome.cwd !== workspace.cwd || outcome.branch !== branch ||
      !Number.isSafeInteger(workerAttempts) || workerAttempts < 1 ||
      lastReview?.attempt !== workerAttempts || lastReview.verdict !== 'approved' ||
      !objectId(candidate?.base) || candidate.base !== workspace.base || !objectId(candidate.tree) ||
      !isDeepStrictEqual(lastReview.candidate, candidate)) {
    throw new Error('Delivery requires approval of the current workflow candidate')
  }
  const destination = { ...target, branch }
  const identity = { candidate, attempt: workerAttempts, target: destination }
  let progress = state.delivery
  if (progress !== undefined && !isDeepStrictEqual(progress?.identity, identity)) {
    throw new Error('Saved delivery identity differs')
  }
  const checksForApproval = () => {
    if (!Array.isArray(task.checks) || !task.checks.length || task.checks.some(command =>
      !Array.isArray(command) || !command.length || !command[0]?.trim?.() ||
      command.some(arg => typeof arg !== 'string' || arg.includes('\0')))) {
      throw new Error('Delivery requires the original task checks')
    }
    return originalChecks(history, workerAttempts, candidate, task.checks)
  }
  if (history.some(event => event.type === 'delivery-pr-verified')) {
    checksForApproval()
    const { pr, delivery } = recordedPublication(root, state, history)
    if (!progress?.pr) await persist(state, delivery, save)
    return pr
  }
  if (progress) {
    checksForApproval()
    reserveCommit(root, workspace, identity, progress, history)
    verifyCommit(root, progress.sha, candidate)
    // GitHub may already have created the PR before Crew saved its receipt.
    verifyRepository(root, target.repository)
    const existing = findPR(root, destination, progress.sha)
    if (progress.pr && !isDeepStrictEqual(existing, progress.pr)) throw new Error('Saved GitHub PR differs')
    if (existing) {
      if (!progress.pr) await persist(state, { ...progress, pr: existing }, save)
      log({ type: 'delivery-pr-verified', ...existing })
      return existing
    }
  }
  const original = runState(join(commonDirectory(root), 'crew-runs'), task.id).readInitialPlan()
  const checkout = original === null
    ? history.find(event => event.type === 'workspace') : original.workspace
  if (!checkout || checkout.cwd !== workspace.cwd || checkout.branch !== workspace.branch ||
      checkout.base !== workspace.base) {
    throw new Error('La publicación requiere el worktree original de la ejecución.')
  }
  const expected = captureDeliveryCandidate(root, workspace)
  if (!isDeepStrictEqual(expected.candidate, candidate) ||
      !isDeepStrictEqual(expected.files, outcome.files)) {
    throw new Error('Current candidate differs from the approved candidate')
  }
  if (expected.files.some(path => !planFiles.includes(path))) {
    throw new Error('Delivery candidate contains files outside the task allowlist')
  }
  const checks = checksForApproval()
  await recheckDelivery({ root, task, checks, workspace, expected, control, log })
  const verifyCandidate = () => assertUnchanged(root, workspace, expected)

  const reserved = progress ?? reserveCommit(root, workspace, identity, undefined, history, () => {
    const sha = buildCommit(root, workspace, candidate, expected.files, target.title)
    verifyCandidate()
    return { identity, sha }
  })
  const { sha } = reserved
  verifyCommit(root, sha, candidate)
  const verifyRemote = () => remoteRefs(root, destination, candidate.base, sha)
  verifyRemote()
  if (!progress) verifyRepository(root, target.repository)
  if (!progress) {
    progress = { identity, sha }
    await persist(state, progress, save)
    log({ type: 'delivery-commit-saved', sha: progress.sha })
  }

  let pr = findPR(root, destination, sha)
  if (!verifyRemote()) {
    if (pr) throw new Error('GitHub PR exists without the expected remote head')
    verifyCandidate()
    if (!verifyRemote()) {
      try {
        pushCandidate(root, destination, candidate.base, sha, `
import { assertUnchanged } from ${JSON.stringify(import.meta.url)}
assertUnchanged(...${JSON.stringify([resolve(root), workspace, expected])})
`)
      } catch (error) {
        if (error instanceof PushHookError || !verifyRemote()) throw error
      }
    }
    if (!verifyRemote()) throw new Error('Delivery push did not publish the expected head')
    log({ type: 'delivery-head-verified', sha, branch })
    pr = findPR(root, destination, sha)
  }
  if (!pr) {
    verifyCandidate()
    if (!verifyRemote()) throw new Error('Remote head disappeared before PR creation')
    const body = [
      'Crew verified this candidate before delivery.',
      '',
      '- Pinned parent: `' + candidate.base + '`',
      '- Approved tree: `' + candidate.tree + '`',
      '- Candidate digest: `' + candidate.digest + '`',
      '- Independent approval for worker attempt ' + workerAttempts,
      '- Original checks passed: ' + checks.length,
    ].join('\n')
    pr = createPR(root, destination, sha, body)
  }
  if (!verifyRemote()) throw new Error('Remote head disappeared during PR verification')
  await persist(state, { ...progress, pr }, save)
  log({ type: 'delivery-pr-verified', ...pr })
  return pr
}

export async function recheckDelivery({ root, task, checks, workspace, expected, control, log }) {
  const { environmentMessage, runAttempt } = await import('./engine.js')
  const verifyCandidate = () => assertUnchanged(root, workspace, expected)
  let failure = 'Delivery check failed'
  try {
    let checked = 0
    const result = await runAttempt({
      task: { ...task, checks }, workspace, agent: verifyCandidate, control, repairChecks: true,
      log(event) {
        if (event.type === 'check' || event.type === 'checked') verifyCandidate()
        if (event.type === 'checked') log({ type: 'delivery-check-passed', check: ++checked })
      },
    })
    if (result.checkFailure?.environment) failure = environmentMessage(result.checkFailure)
    if (result.checkFailure || checked !== checks.length) throw new Error(failure)
  } catch {
    verifyCandidate()
    throw new Error(failure)
  }
  verifyCandidate()
}
