import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { UsageError } from '../../lib/harness.mjs'
import { claudeModel } from '../provider.mjs'
import { verifyTrace } from './validation.mjs'

export const sourceNames = Object.freeze(['README.md', 'regression.json', 'service.mjs'])
export const fixedNames = Object.freeze(['AGENTS.md', 'verify.mjs'])
export const visibleCommand = Object.freeze(['node', 'verify.mjs'])
const allowedTools = ['Node.js', 'HTTP', 'SQLite', 'VM']
const fail = () => { throw new UsageError('La evidencia de código no coincide con la entrega verificada') }
const gitId = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)
const exact = (value, keys) => value && typeof value === 'object' &&
  isDeepStrictEqual(Object.keys(value).sort(), keys.toSorted())
const gitObject = (type, bytes) => createHash('sha1').update(type + ' ' + bytes.length + '\0').update(bytes).digest('hex')

function textBlobs(files, names) {
  if (!exact(files, names) || names.some(name => typeof files[name] !== 'string' || Buffer.byteLength(files[name]) > 64 * 1024)) fail()
  return Object.fromEntries(names.map(name => [name, gitObject('blob', Buffer.from(files[name]))]))
}

function sourceTree(blobs) {
  const tree = Object.keys(blobs).sort().map(name =>
    Buffer.concat([Buffer.from('100644 ' + name + '\0'), Buffer.from(blobs[name], 'hex')]))
  return gitObject('tree', Buffer.concat(tree))
}

export function sourceManifest(fixedFiles) {
  return { version: 1, fixed: textBlobs(fixedFiles, fixedNames) }
}

export function verifySourceManifest(config) {
  const { sourceEvidence: binding, seedTree } = config
  if (!binding) return
  if (!exact(binding, ['version', 'fixed']) || binding.version !== 1 || !exact(binding.fixed, fixedNames) ||
      Object.values(binding.fixed).some(blob => !gitId(blob)) || sourceTree(binding.fixed) !== seedTree) fail()
}

export function verifyCandidateSources(config, candidate, files) {
  verifySourceManifest(config)
  if (!config.sourceEvidence || !gitId(candidate?.tree) ||
      sourceTree({ ...config.sourceEvidence.fixed, ...textBlobs(files, sourceNames) }) !== candidate.tree) fail()
}

function agentTools(config, run) {
  const confirmed = config.provider === 'claude' && run.attempts?.length >= 2 &&
    run.attempts.every(attempt => attempt.finishedAt && !attempt.error && attempt.provider?.exitCode === 0 &&
      attempt.provider.turn === 'completed' && claudeModel(attempt.provider.model))
  return confirmed ? [] : null
}

function visibleValidation(run) {
  const status = run.visible === true ? 'passed' :
    ['check-exhausted', 'check-repeated', 'worker-no-changes', 'no-change-needed'].includes(run.reason) ? 'failed' : 'not-run'
  return { id: 'factory-visible', tools: status === 'not-run' ? [] : ['Node.js'], status,
    ...(status !== 'not-run' && { command: [...visibleCommand] }) }
}

const externalStatus = checks => checks ? Object.values(checks).every(Boolean) ? 'passed' : 'failed' : 'not-run'

export function makeSourceEvidence(config, run, files, { origin = 'captured', trace = [], checks = run.checks, visible } = {}) {
  verifyCandidateSources(config, run.candidate, files)
  if (!checks && trace.length) fail()
  const verified = checks ? verifyTrace(run.ticket, checks, trace, origin === 'captured' ? 'live' : 'revalidation') : []
  const tools = checks ? new Set(['Node.js']) : new Set()
  if (verified.some(row => ['http', 'sqlite-restart'].includes(row.channel))) {
    // The observed endpoints are served by the fixed SQLite driver and its VM.
    for (const tool of ['HTTP', 'SQLite', 'VM']) tools.add(tool)
  }
  return {
    origin, files, agentTools: agentTools(config, run),
    validations: [
      visible ?? visibleValidation(run),
      { id: 'external', tools: allowedTools.filter(tool => tools.has(tool)), status: externalStatus(checks), trace: verified,
        ...(origin !== 'captured' && { checks }) },
    ],
  }
}

export function verifySourceEvidence(config, run) {
  if (run.evidence === undefined) return
  const evidence = run.evidence
  if (!exact(evidence, ['origin', 'files', 'agentTools', 'validations']) || evidence.origin !== 'captured' ||
      !Array.isArray(evidence.validations) || evidence.validations.length !== 2 ||
      run.accepted === null || run.candidate?.base !== run.seed ||
      !isDeepStrictEqual(evidence.agentTools, agentTools(config, run)) ||
      !isDeepStrictEqual(evidence.validations[0], visibleValidation(run))) fail()
  verifyCandidateSources(config, run.candidate, evidence.files)
  const external = evidence.validations[1]
  if (!exact(external, ['id', 'status', 'tools', 'trace']) || external.id !== 'external' ||
      external.status !== externalStatus(run.checks) || !Array.isArray(external.trace) ||
      external.trace.length > 300 || Buffer.byteLength(JSON.stringify(evidence)) > 512 * 1024 ||
      (!run.checks && external.trace.length)) fail()
  const recomputed = makeSourceEvidence(config, run, evidence.files, { trace: external.trace })
  if (!isDeepStrictEqual(external, recomputed.validations[1])) fail()
}

// Headless JSON is a receipt summary. Code and detailed traces are only
// exposed in the requested report export, never through an events feed.
export function withoutSourceFiles(report) {
  return { ...report, runs: report.runs.map(run => {
    if (!run.evidence) return run
    const { files, validations, ...index } = run.evidence
    return { ...run, evidence: { ...index, available: true,
      validations: validations.map(({ trace, ...summary }) => summary) } }
  }) }
}
