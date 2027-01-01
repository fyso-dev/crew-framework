import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fingerprint } from './isolation.mjs'
import { heldOutCases } from './chat/study.mjs'

const invalid = () => { throw Error('unexpected-request') }
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

// Compare exact, flat JSON responses independently of key order. Bind the
// entire ordered sequence including any missing or additional responses.
function proof(rows) {
  if (!Array.isArray(rows)) invalid()
  return fingerprint(rows.map(row => row && typeof row === 'object' && !Array.isArray(row)
    ? Object.keys(row).sort().map(key => [key, row[key]]) : null))
}

// Guest only. The restricted subprocess receives the captured service and
// requests. Neither this image nor the candidate has the expected responses.
export function probeHoldouts(source, scenarios) {
  const driver = readFileSync(new URL('./cases/reservas/probe.mjs', import.meta.url), 'utf8')
  const actual = JSON.parse(execFileSync(process.execPath, [
    process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission',
    '--experimental-vm-modules', '--max-old-space-size=64', '--no-warnings', '--input-type=module', '-e', driver,
  ], {
    env: {}, input: JSON.stringify({ source, scenarios }),
    stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 256 * 1024, timeout: 4000, killSignal: 'SIGKILL',
  }))
  if (!Array.isArray(actual) || actual.length !== scenarios.length) invalid()
  return actual.map(proof)
}

// Credential-free host only. Release inputs exactly once after the review.
// The host never executes candidate code or returns a grade to the guest.
export function holdoutGate() {
  const cases = heldOutCases()
  let verdict
  let candidate
  function reviewed(value) {
    if (verdict || !['approved', 'changes-requested'].includes(value)) invalid()
    verdict = value
  }
  function requests(digest) {
    if (verdict !== 'approved' || candidate || !hash(digest)) invalid()
    candidate = digest
    return cases.map(({ stock, steps }) => ({
      stocks: [stock], calls: steps.map(([request]) => [0, request]),
    }))
  }
  function finish(result) {
    if (result.holdouts != null) invalid()
    if (!candidate) {
      if (result.holdoutProof != null || result.reason === 'holdouts-pending' ||
          (result.accepted !== null && (result.accepted !== false || verdict === 'approved' ||
            result.reason !== (verdict ? 'review-exhausted' : 'check-exhausted')))) invalid()
      return result
    }
    const { holdoutProof, ...run } = result
    const review = run.reviews?.[0]
    if (!Array.isArray(holdoutProof) || holdoutProof.length !== cases.length || !holdoutProof.every(hash) ||
        run.reason !== 'holdouts-pending' || run.accepted !== null || !run.checks || run.visible !== true ||
        run.candidate?.digest !== candidate || run.reviews?.length !== 1 || review?.candidate !== candidate ||
        review.attempt !== 1 || review.verdict !== 'approved') invalid()
    const holdouts = Object.fromEntries(cases.map(({ id, steps }, i) =>
      [id, holdoutProof[i] === proof(steps.map(step => step[1]))]))
    const accepted = [...Object.values(run.checks), ...Object.values(holdouts)].every(pass => pass === true)
    const now = new Date().toISOString()
    const elapsedMs = run.elapsedMs + Math.max(0, Date.parse(now) - Date.parse(run.finishedAt))
    return { ...run, holdouts, accepted, reason: accepted ? 'accepted' : 'acceptance-failed',
      gradedAt: now, finishedAt: now, elapsedMs }
  }
  return { reviewed, requests, finish, get locked() { return Boolean(candidate) } }
}
