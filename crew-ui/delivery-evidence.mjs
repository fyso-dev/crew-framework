import {constants} from 'node:fs'
import {lstat, open, realpath} from 'node:fs/promises'
import {join} from 'node:path'
import {pullReference} from './board-source.mjs'

const maxBytes = 256 * 1024
const shaPattern = /^[a-f\d]{40}$/i
const attemptPattern = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i
const verdicts = {review:['approved','changes-requested'], qa:['passed','failed']}
const requiredField = {review:'verdict',qa:'tests'}
const legacyVerdicts = {review:{APPROVE:'approved', CHANGES:'changes-requested'}, qa:{PASS:'passed', FAIL:'failed'}}
const etendoAliases = new Map(Object.entries({
  sf:'etendo_schema_forge', forge:'etendo_schema_forge', etendo_schema_forge:'etendo_schema_forge',
  go:'com.etendoerp.go', 'com.etendoerp.go':'com.etendoerp.go', core:'etendo_core', etendo_core:'etendo_core',
  sfcore:'schema_forge_core', schema_forge_core:'schema_forge_core',
  flags:'etendo-feature-flags', 'etendo-feature-flags':'etendo-feature-flags'
}))

export async function readEvidenceFile(root, parts, limit = maxBytes) {
  let handle
  try {
    let parent = await realpath(root)
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part)
      if (!(await lstat(parent)).isDirectory()) throw Error('Aliased evidence directory')
    }
    const path = join(parent, parts.at(-1))
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const before = await handle.stat()
    if (!before.isFile() || before.nlink !== 1 || before.mode & 0o022 || before.size > limit)
      throw Error('Unsafe evidence file')
    const buffer = Buffer.alloc(before.size + 1)
    let length = 0
    while (length < buffer.length) {
      const {bytesRead} = await handle.read(buffer, length, buffer.length - length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    const after = await handle.stat()
    const current = await lstat(path)
    if (length !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs ||
        current.ino !== after.ino || current.dev !== after.dev || await realpath(parent) !== parent)
      throw Error('Evidence changed during read')
    return new TextDecoder('utf-8', {fatal:true}).decode(buffer.subarray(0, length))
  } catch (error) {
    if (!handle && error.code === 'ENOENT') return null
    throw error
  } finally {
    await handle?.close()
  }
}

function normalizeStage(stage, record) {
  if (record == null) return null
  if (!verdicts[stage].includes(record.verdict) || typeof record.sha !== 'string' || !shaPattern.test(record.sha))
    throw Error('Invalid evidence stage')
  return {verdict:record.verdict, sha:record.sha.toLowerCase()}
}

function jsonEvidence(source, task) {
  const evidence = new Map()
  if (source === null) return evidence
  const data = JSON.parse(source)
  if (data?.version !== 1 || data.task !== task || !Array.isArray(data.pulls) || data.pulls.length > 100)
    throw Error('Invalid evidence format')
  for (const row of data.pulls) {
    const ref = typeof row?.repo === 'string' && Number.isInteger(row.number) &&
      pullReference(`https://github.com/${row.repo}/pull/${row.number}`)
    if (!ref || ref.repo !== row.repo || ref.number !== row.number) throw Error('Invalid evidence identity')
    if (evidence.has(ref.key)) {
      evidence.set(ref.key, {invalid:true})
      continue
    }
    try {
      evidence.set(ref.key, {review:normalizeStage('review', row.review), qa:normalizeStage('qa', row.qa)})
    } catch {
      evidence.set(ref.key, {invalid:true})
    }
  }
  return evidence
}

function flowStageProof(stage, evidence, head, accepted) {
  if (!Object.hasOwn(requiredField, stage) || !shaPattern.test(head ?? '') || evidence?.head !== head) return null
  if (stage === 'review' && evidence.verdict === (accepted ? 'approved' : 'rejected'))
    return {verdict:accepted ? 'approved' : 'changes-requested',sha:head}
  if (stage === 'qa' && (evidence.tests === 'passed' || !accepted && evidence.tests === 'failed'))
    return {verdict:accepted ? 'passed' : 'failed',sha:head}
  return null
}

// Called only after the existing strict exit verifier validates the board item and head.
export function rememberFlowDelivery(run, evidence, accepted) {
  if (!run.policy?.strict || run.board?.type !== 'PullRequest') return
  const stage = run.steps[run.step-1].status
  const proof = flowStageProof(stage, evidence, run.board.head, accepted)
  if (proof) run.deliveryProofs = {...run.deliveryProofs, [stage]:{...proof,attemptId:run.jobId}}
}

function managedStage(run, stage, step) {
  if (!Array.isArray(run.policy.requiredEvidence?.[stage]) ||
      !run.policy.requiredEvidence[stage].includes(requiredField[stage])) return undefined
  const queue = run.timeline.findLastIndex(event => event?.event === 'queued' && event.step <= step)
  const attempt = run.timeline[queue]
  const {agent} = run.steps[step-1]
  if (attempt?.step !== step || attempt.status !== stage || attempt.agent !== agent || attempt.session !== run.task ||
      !attemptPattern.test(attempt.jobId ?? '') || !attemptPattern.test(attempt.sessionId ?? '') || attempt.attemptId !== attempt.jobId) return null
  const events = run.timeline.slice(queue+1).filter(event => event?.jobId === attempt.jobId &&
    ['succeeded','rejected','blocked','approval-rejected'].includes(event.event))
  if (events.some(event => event.step !== step || event.status !== stage || event.agent !== agent ||
      event.session !== attempt.session || event.sessionId !== attempt.sessionId || event.attemptId !== attempt.jobId)) return null
  const terminals = events.filter(event => event.event === 'succeeded' || event.event === 'rejected')
  if (terminals.length !== 1) return null
  const accepted = terminals[0].event === 'succeeded'
  if (accepted && events.length !== 1) return null
  if (Object.hasOwn(run.deliveryProofs ?? {}, stage)) {
    const proof = run.deliveryProofs[stage]
    if (proof?.attemptId !== attempt.jobId) return null
    try {
      const normalized = normalizeStage(stage,proof)
      return (normalized.verdict === verdicts[stage][0]) === accepted ? normalized : null
    } catch { return null }
  }
  if (run.step === step && run.jobId === attempt.jobId && Object.hasOwn(run,'evidence'))
    return flowStageProof(stage,run.evidence,run.board.head,accepted)
  // Historical successful stages may have lost their structured receipt to later stages.
  // A proved success permits explicit manual evidence, but an unfinished or rejected stage does not.
  return accepted ? undefined : null
}

export function flowEvidence(source, task) {
  if (source === null) return null
  const run = JSON.parse(source)
  if (run?.task !== task) throw Error('Invalid flow identity')
  if (run.policy?.strict !== true || run.board?.type !== 'PullRequest') return null
  const ref = pullReference(run.board.url)
  if (!ref) throw Error('Invalid flow binding')
  if (typeof run.board.ref !== 'string' || ref.key !== run.board.ref.toLowerCase() || !/^PVTI_[\w-]{1,160}$/.test(run.board.itemId ?? '') ||
      !Array.isArray(run.steps) || !Array.isArray(run.timeline)) return {key:ref.key,invalid:true}
  const stages = {}
  for (const stage of ['review','qa']) {
    const step = run.steps.findIndex(item => item?.status === stage) + 1
    if (!step) continue
    const result = managedStage(run,stage,step)
    if (result !== undefined) stages[stage] = result
  }
  return {key:ref.key, stages}
}

function bannerReferences(text) {
  const keys = new Set()
  for (const match of text.matchAll(/(?<![\w./-])([\w.-]+\/[\w.-]+)#([1-9]\d*)\b|https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\b|(?<![\w./-])([\w.-]+)#([1-9]\d*)\b/gi)) {
    const [, explicitRepo, number, urlRepo, urlNumber, alias, aliasNumber] = match
    const etendoRepo = etendoAliases.get(alias?.toLowerCase())
    const repo = explicitRepo ?? urlRepo ?? (etendoRepo && `etendo-ai/${etendoRepo}`)
    if (!repo) continue
    const ref = pullReference(`https://github.com/${repo}/pull/${number ?? urlNumber ?? aliasNumber}`)
    if (ref) keys.add(ref.key)
  }
  return keys
}

function subjectSha(banner, details) {
  // Only the stage subject banner or a dedicated SHA field immediately below it binds a SHA.
  const inline = [...banner.matchAll(/(?:,\s*SHA\s*[:=]?\s+|\bon\s+SHA\s+|[)\d.]\s+SHA\s*[:=]?\s+|#\d+\s+@\s+)([a-f\d]{40})(?!\w)/gi)]
  const labelled = details.map(line => /^(?:[-*]\s+)?(?:SHA(?: reviewed)?|Reviewed SHA|QA['’]d SHA)\s*[:=]?\s+([a-f\d]{40})(?!\w)/i.exec(line)).filter(Boolean)
  const found = new Set([...inline, ...labelled].map(match => match[1].toLowerCase()))
  if ([...inline, ...labelled].some(match => /^\s+(?:was\s+)?not\s+(?:reviewed|tested|verified|checked|QA['’]d)\b/i.test(match.input.slice(match.index + match[0].length)))) return null
  return found.size === 1 ? found.values().next().value : null
}

function localSubject(details, stage, task, references, repos) {
  const field = stage === 'review' ? /^Head reviewed:/i : /^Head tested:/i
  const lines = details.filter(line => field.test(line))
  if (lines.length !== 1) return null
  const match = /^Head (?:reviewed|tested):\s*([a-f\d]{40})\s+\(([^,]+), ([^\s,)]+)\)(?:\.|$)/i.exec(lines[0])
  if (!match || match[3] !== `feature/${task}`) return null
  const [, sha, path, branch] = match
  const candidates = references.filter(ref => repos.get(ref.repo.toLowerCase())?.path === path)
  return candidates.length === 1 ? {key:candidates[0].key, branch, sha:sha.toLowerCase()} : null
}

function legacyEvidence(source, task, references, repos) {
  const evidence = new Map(references.map(ref => [ref.key, {}]))
  if (source === null) return evidence
  const sections = source.split(/^## \[crew:(\w+)\](.*)$/gm)
  for (let index = 1; index < sections.length; index += 3) {
    const [stage, heading, body] = sections.slice(index, index + 3)
    if (stage !== 'review' && stage !== 'qa') continue
    const normalized = body.replaceAll('`', '')
    const preamble = normalized.split(/^#{1,6} /m)
    // Keep the initial banner, which may itself be a Markdown heading.
    const content = preamble[0].trim() ? preamble[0] : preamble[1] ?? ''
    const [banner = '', ...details] = content.split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(0, 4)
    const subjects = bannerReferences(banner)
    const all = bannerReferences(normalized)
    const headingVerdict = /^ (APPROVE|CHANGES|PASS|FAIL)(?: — [^\r\n]+)?\s*$/.exec(heading)?.[1]
    const verdict = legacyVerdicts[stage][headingVerdict]
    const subjectVerdict = stage === 'review' ? /\breview\s+(APPROVE|CHANGES)\b/i : /\bqa\s+(PASS|FAIL)\b/i
    const declared = [subjectVerdict.exec(banner)?.[1], ...details.map(line => /^VERDICT:\s*(APPROVE|CHANGES|PASS|FAIL)\b/i.exec(line)?.[1])]
    const conflictingVerdict = declared.some(value => value && value.toUpperCase() !== headingVerdict)
    const subjectName = stage === 'review' ? /\breview\b/i : /\bqa\b/i
    const sha = subjectSha(banner, details)
    const local = !all.size && localSubject(details, stage, task, references, repos)
    const key = subjects.size === 1 && all.size === 1 && subjectName.test(banner) ? subjects.values().next().value : local?.key
    if (key) {
      const entry = evidence.get(key)
      if (entry) entry[stage] = verdict && !conflictingVerdict && (sha || local)
        ? {verdict, sha:local?.sha ?? sha, branch:local?.branch} : null
    } else {
      // A later unscoped stage can supersede earlier or generic evidence.
      for (const target of subjects.size ? all : evidence.keys()) {
        const entry = evidence.get(target)
        if (entry) entry[stage] = null
      }
    }
  }
  return evidence
}

export async function deliveryEvidence({workspace, state, task, etendo, references, repos}) {
  const json = readEvidenceFile(state, ['delivery', task + '.json']).then(source => jsonEvidence(source, task))
  const flow = readEvidenceFile(state, ['flows',task + '.json'], 2 * 1024 * 1024).then(source => flowEvidence(source,task))
  const handoff = etendo && /^ETP-[0-9]+$/.test(task)
    ? readEvidenceFile(workspace, ['worktrees', task, '.crew-ticket', 'handoff.md'])
        .then(source => legacyEvidence(source, task, references, repos))
    : Promise.resolve(new Map())
  const [generic, legacy, native] = await Promise.allSettled([json, handoff, flow])
  return (ref, pr) => {
    if (legacy.status === 'rejected' || native.status === 'rejected') return {invalid:true}
    const nativeRun = native.value?.key === ref.key ? native.value : null
    if (nativeRun?.invalid) return {invalid:true}
    const prior = legacy.value.get(ref.key) ?? {}
    const verified = nativeRun?.stages ?? {}
    const row = generic.status === 'rejected' ? {invalid:true} : generic.value.get(ref.key) ?? {}
    if (row.invalid && ['review','qa'].some(stage => !Object.hasOwn(verified,stage))) return row
    const result = row.invalid ? {} : {...row}
    for (const stage of ['review','qa']) {
      const legacyRecorded = Object.hasOwn(prior, stage)
      if (legacyRecorded) {
        const recorded = prior[stage]
        result[stage] = recorded && (!recorded.branch || recorded.branch === pr?.headBranch)
          ? {verdict:recorded.verdict, sha:recorded.sha} : null
      }
      if (Object.hasOwn(verified, stage)) {
        const proof = verified[stage]
        const conflict = legacyRecorded && proof && (result[stage]?.verdict !== proof.verdict || result[stage]?.sha !== proof.sha)
        result[stage] = conflict ? null : proof
      }
    }
    return result
  }
}
