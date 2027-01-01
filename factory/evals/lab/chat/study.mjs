import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'

// A change of lesson, order, threshold or held-out sequence is a new study.
// Neither command line input nor messages from the guest supply any text.
export const registrationHash = 'b591006fa7c11f7292b57604390435c614e4ed0805ceadcf3eff9f54cb58eae1'
export const snapshotHash = '20f9cdb5d2545c5f2cfd28ea1b8f4730e9fdfc82aa7c2bfc6a28d17cdc259979'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const invalid = () => { throw Error('unexpected-request') }

function read(name) {
  const file = new URL('../learning/' + name + '.json', import.meta.url)
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.size > 16384) invalid()
  return readFileSync(file)
}

function verified(bytes, expected) {
  if (sha(bytes) !== expected) invalid()
  return JSON.parse(bytes)
}

export const registration = () => verified(read('registration'), registrationHash)
// Only the Factory host needs the hidden examples. Neither the provider
// nor the isolated guest reads the answers.
export function heldOutCases() {
  const study = registration()
  const cases = verified(read('holdouts'), study.holdouts)
  if (JSON.stringify(cases.map(c => c.id)) !== JSON.stringify(study.ids)) invalid()
  return cases
}

// The immutable image does not contain lesson.json. Only the trusted host
// validates the approval, and only the provider constructs the treated plan.
export function lessonText(bytes = read('lesson')) {
  const study = registration()
  const snapshot = verified(bytes, snapshotHash)
  if (snapshot.approved !== true || snapshot.revoked !== false || snapshot.production !== false ||
      !snapshot.approvedBy || !snapshot.evidence || snapshot.scope !== study.scope ||
      snapshot.registration !== registrationHash || snapshot.sourceRun !== study.sourceRun ||
      sha(snapshot.lesson) !== study.lessonText) invalid()
  return snapshot.lesson
}

export function studyMemory(pair) {
  const study = registration()
  const order = study.order[pair - 1]
  if (!Number.isInteger(pair) || !order) invalid()
  return { mode: 'learning', pair, order, digest: snapshotHash, registration: registrationHash,
    lessonText: study.lessonText, holdouts: study.holdouts }
}

export function assignment(pair, arm) {
  const index = ['baseline', 'candidate'].indexOf(arm)
  if (index === -1) invalid()
  return studyMemory(pair).order.split('-')[index]
}

export function learningPair(env) {
  if (env.LAB_EXERCISE !== 'learning') {
    if (!['', '-', undefined].includes(env.LAB_LEARNING_PAIR) || env.LAB_CAPACITY) throw Error('untrusted-dispatch')
    return 0
  }
  if (!/^[1-4]$/.test(env.LAB_LEARNING_PAIR)) throw Error('untrusted-dispatch')
  return Number(env.LAB_LEARNING_PAIR)
}

// This is a declaration, never an inferred balance. The provider headers
// describe TPM, not TPD. Check freshness only at launch, never mid-pair.
export function requireCapacity(env, now = Date.now()) {
  if (!learningPair(env)) return
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\dZ)\/([1-9]\d{0,5})\/([1-9]\d{0,2})$/.exec(env.LAB_CAPACITY)
  const at = Date.parse(match?.[1])
  const { reservationTokens, maxCalls } = registration().settings
  if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 16) + 'Z' !== match[1] ||
      at > now || now - at > 30 * 60000 || Number(match[2]) !== reservationTokens ||
      Number(match[3]) !== maxCalls) throw Error('capacity-unconfirmed')
  return new Date(at).toISOString()
}
