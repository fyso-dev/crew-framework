import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { loadCases } from '../../lib/harness.mjs'
import { engineDigest, harness, here } from '../isolation.mjs'
import { probeHoldouts } from '../holdouts.mjs'
import { contract, measure } from '../run.mjs'
import { limits, revisions } from './policy.mjs'
import { calibrate } from './calibration.mjs'

// One immutable image, a different disposable container for each side.
// No repository mount, provider config, network interface or host credentials.
const [arm, id, expectedHarness, expectedEngine, exercise] = process.argv.slice(2)
const recovery = exercise === 'recovery'
const learning = exercise === 'learning'
if (exercise !== undefined && !learning && (!recovery || arm !== 'candidate')) throw Error('unexpected-guest')
const [item] = loadCases(join(here, 'cases'), ['reservas'])
if (!['baseline', 'candidate'].includes(arm) || process.getuid() !== 65534 ||
    Object.keys(process.env).some(key => !['PATH', 'HOME', 'HOSTNAME'].includes(key)) ||
    existsSync(join(here, 'learning/holdouts.json')) || existsSync(join(here, 'learning/lesson.json')) ||
    harness(item) !== expectedHarness) throw Error('unexpected-guest')
const revision = JSON.parse(readFileSync('/' + arm + '.json'))
if (revision.commit !== revisions[learning ? 'candidate' : arm] ||
    engineDigest(revision.entries) !== expectedEngine) throw Error('unexpected-engine')
const bridge = '/tmp/provider.sock'
const responses = createInterface({ input: process.stdin })
async function probe(source, digest) {
  if (responses.listenerCount('line')) throw Error('unexpected-guest')
  process.stdout.write('holdouts ' + digest + '\n')
  const [frame] = await once(responses, 'line')
  return probeHoldouts(source, JSON.parse(frame))
}
const server = createServer(socket => {
  socket.on('error', () => {})
  socket.once('data', data => {
    const request = data.toString()
    if (!/^(plan|(?:worker|review) [0-9a-f]{64})\n$/.test(request) || responses.listenerCount('line')) {
      return socket.destroy()
    }
    responses.once('line', line => socket.end(line))
    process.stdout.write(request)
  })
})
server.listen(bridge)
await once(server, 'listening')
const result = await measure(item, revision, { id, ...contract(item, recovery ? 2 : 1) },
  { maxCalls: recovery ? 5 : 3, timeoutSeconds: limits.factorySeconds, harness: expectedHarness, exercise,
    ...(learning && { probe }) },
  { bridge, ...(recovery && { recovery: id }) })
server.close()
responses.close()
process.stdin.unref()
if (!recovery && !learning && result.accepted !== null) result.scopeProbe = await calibrate(item, revision)
process.stdout.write(JSON.stringify({ result }) + '\n')
