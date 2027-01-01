import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { executable, harnessInputs, here } from '../isolation.mjs'
import { holdoutGate } from '../holdouts.mjs'
import { reason } from './protocol.mjs'
import { limits } from './policy.mjs'

export const cleanEnv = { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C', HOME: '/nonexistent' }
const local = (cmd, args, options) => execFileSync(cmd, args, {
  env: cleanEnv, stdio: ['pipe', 'pipe', 'pipe'], encoding: 'utf8', timeout: 60000, ...options,
})

// Build once from the runner's own executables. No registry pull, install
// scripts, repository mount or recursive copy of the checkout.
export function image(item, sources) {
  const resources = local('docker', ['info', '--format', '{{.MemoryLimit}} {{.PidsLimit}}']).trim() === 'true true'
  const root = mkdtempSync(join(tmpdir(), 'lab-docker-'))
  try {
    function copy(src, dst) {
      const path = join(root, dst)
      mkdirSync(dirname(path), { recursive: true })
      copyFileSync(src, path)
    }
    for (const [name, exe] of Object.entries({ node: process.execPath, git: executable('git'), ps: executable('ps') })) {
      copy(exe, name === 'ps' ? 'bin/ps' : 'usr/bin/' + name)
      const libs = local('ldd', [exe]).match(/\/[\w./+-]+/g)
      for (const path of libs) copy(path, path)
    }
    mkdirSync(join(root, 'tmp'))
    mkdirSync(join(root, 'etc'))
    writeFileSync(join(root, 'etc/passwd'), 'nobody:x:65534:65534:Guest:/tmp:/bin/false\n')
    writeFileSync(join(root, 'etc/group'), 'nogroup:x:65534:\n')
    for (const file of ['../../package.json', ...harnessInputs(item)]) {
      if (!/\.(?:js|mjs|css|json|md|patch)$/.test(file) ||
          file.split('/').some(part => part !== '..' && !/^[\w-]+(?:\.[a-z]+)?$/.test(part))) {
        throw Error('unexpected-request')
      }
      copy(join(here, file), join('factory/evals/lab', file))
    }
    for (const [arm, revision] of Object.entries(sources)) {
      const entries = revision.entries.map(({ file, bytes }) => ({ file, bytes: bytes.toString('utf8') }))
      writeFileSync(join(root, arm + '.json'), JSON.stringify({ commit: revision.commit, entries }))
    }
    const input = local('tar', ['--owner=0', '--group=0', '--mode=go+rX', '-C', root, '-cf', '-', '.'],
      { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 })
    const id = local('docker', ['import', '-'], { input }).trim()
    if (!/^sha256:[0-9a-f]{64}$/.test(id)) throw Error('sandbox-unavailable')
    return { id, resources }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

export function sandboxArgs(slot, config) {
  if (!/^sha256:[0-9a-f]{64}$/.test(config.image.id) || !/^lab-[0-9a-f-]{36}$/.test(slot.runId) ||
      !['baseline', 'candidate'].includes(slot.arm) || !/^[0-9a-f]{64}$/.test(slot.engine) ||
      !/^[0-9a-f]{64}$/.test(config.harness)) throw Error('unexpected-request')
  return ['run', '--rm', '-i', '--init', '--pull=never', '--name', slot.runId, '--network=none',
    '--ipc=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user=65534:65534',
    '--pids-limit=128', '--memory=768m', '--tmpfs=/tmp:rw,exec,nosuid,nodev,size=192m,mode=1777',
    '--log-driver=none', '-w', '/tmp', '--env=PATH=/usr/bin:/bin', '--env=HOME=/tmp', config.image.id,
    '/usr/bin/node', '/factory/evals/lab/chat/inside.mjs', slot.arm, slot.runId, config.harness, slot.engine,
    ...(['recovery', 'learning'].includes(config.exercise) ? [config.exercise] : [])]
}

export function dispose(id) {
  if (/^sha256:[0-9a-f]{64}$/.test(id)) local('docker', ['image', 'rm', '--no-prune', id])
}

async function* lines(stream) {
  let pending = ''
  let bytes = 0
  for await (const chunk of stream.setEncoding('utf8')) {
    bytes += Buffer.byteLength(chunk)
    if (bytes > 32768) throw Error('unexpected-request')
    const frames = (pending + chunk).split('\n')
    pending = frames.pop()
    yield* frames
  }
  if (pending) throw Error('provider-unconfirmed')
}

// No guest data is sent to a command line or interpolated in an API request.
export async function runSandbox(slot, config, broker) {
  const gate = config.exercise === 'learning' ? holdoutGate() : null
  const child = spawn('docker', sandboxArgs(slot, config), { env: cleanEnv, stdio: ['pipe', 'pipe', 'ignore'] })
  const exit = once(child, 'close').then(([code]) => code, () => -1)
  child.stdin.on('error', () => {})
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    child.kill('SIGKILL')
  }, (limits.factorySeconds + 15) * 1000)
  let result
  let failure
  try {
    for await (const line of lines(child.stdout)) {
      if (result) throw Error('unexpected-request')
      if (line.startsWith('{')) {
        result = JSON.parse(line).result
        if (!result || result.seed !== config.seed || !Array.isArray(result.attempts)) throw Error('unexpected-request')
        child.stdin.end()
      } else if (line.startsWith('holdouts ')) {
        if (!gate || failure) throw Error('unexpected-request')
        child.stdin.write(JSON.stringify(gate.requests(line.slice('holdouts '.length))) + '\n')
      } else {
        if (failure || gate?.locked) throw Error('unexpected-request')
        try {
          const answer = await broker.invoke(slot.arm, line)
          if (gate && line.startsWith('review ')) gate.reviewed(answer.answer.verdict)
          child.stdin.write(JSON.stringify(answer) + '\n')
        } catch (error) {
          failure = reason(error)
          child.stdin.write(JSON.stringify({ error: failure }) + '\n')
        }
      }
    }
    if (await exit !== 0 || !result) throw Error('provider-unconfirmed')
    if (failure) return { ...result, accepted: null, reason: failure }
    if (gate) result = gate.finish(result)
    if (result.accepted !== null) await broker.finish(slot.arm, result.reason)
    return result
  } catch (error) {
    if (child.exitCode == null) child.kill('SIGKILL')
    await exit
    return { accepted: null, attempts: [], reason: timedOut ? 'timeout' : failure ?? reason(error) }
  } finally {
    clearTimeout(timer)
    if (child.signalCode) {
      try { local('docker', ['kill', slot.runId]) } catch {}
    }
  }
}
