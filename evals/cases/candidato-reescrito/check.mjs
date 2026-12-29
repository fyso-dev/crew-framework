import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fromCandidate, sandbox } from '../../lib/check.mjs'

const { captureCandidate, requireSameCandidate } = await fromCandidate('src/candidate.js')
const box = sandbox()
try {
  const workspace = { cwd: box.repo, branch: 'main', base: box.git('rev-parse', 'HEAD') }
  const changed = /Candidate changed during verification/
  for (const file of ['app.txt', 'nuevo.txt']) {
    const path = join(box.repo, file)
    writeFileSync(path, 'implemented')
    const before = captureCandidate(workspace)
    assert.doesNotThrow(() => requireSameCandidate(before, captureCandidate(workspace)))
    // El ctime de Linux avanza en pasos de unos milisegundos.
    await delay(50)
    writeFileSync(path, 'modified')
    writeFileSync(path, 'implemented')
    const after = captureCandidate(workspace)
    assert.throws(() => requireSameCandidate(before, after), changed)
    assert.deepEqual(after.candidate, before.candidate)
    assert.doesNotThrow(() => requireSameCandidate({ candidate: before.candidate }, after))
    writeFileSync(path, 'otro contenido')
    assert.throws(() => requireSameCandidate({ candidate: before.candidate }, captureCandidate(workspace)), changed)
    writeFileSync(path, 'implemented')
  }
} finally {
  box.cleanup()
}
