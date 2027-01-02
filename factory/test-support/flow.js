import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { writeFakeCli } from './fake-cli.js'

const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))

export const example = () => ({
  name: 'codigo-y-docs',
  stages: [
    { id: 'plan', type: 'plan' },
    { id: 'codigo', type: 'work', instruction: 'Keep the public API.' },
    { id: 'docs', type: 'work', instruction: 'Update only the affected documentation.', worker: { provider: 'claude', model: 'haiku' } },
    { id: 'controles', type: 'checks', onRejected: 'codigo', maxReturns: 2 },
    { id: 'revision', type: 'review', onRejected: 'arreglo' },
    { id: 'arreglo', type: 'work', instruction: 'Fix only the findings.', when: 'rejected', next: 'controles' },
  ],
})

// The flow of the specification that validates an existing pull request.
export const validation = () => ({
  name: 'validar-pr',
  stages: [
    { id: 'controles', type: 'checks', onRejected: 'plan-arreglo', maxReturns: 2 },
    { id: 'revision', type: 'review', onRejected: 'plan-arreglo', maxReturns: 2 },
    { id: 'plan-arreglo', type: 'plan', when: 'rejected', next: 'arreglo' },
    { id: 'arreglo', type: 'work', when: 'rejected', next: 'controles' },
  ],
})

export const pullRequestPolicy = () => ({
  repository: 'owner/repo', push: true, commitTitle: 'Feature {ticket}: Address review findings',
  criteria: ['The change does what the pull request describes.'],
})

export const stage = (flow, id) => flow.stages.find(item => item.id === id)

// What each simulated agent does is read from script.json:
// work[stage] lists what each visit writes to app.txt (null writes nothing),
// or [file, content]; say[stage] lists the last message of each work visit;
// review lists the verdicts; failures[stage] lists the provider
// error of each read-only visit (null answers). The last value repeats.
export const agent = String.raw`
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs')
const dir = process.env.FLOW_TEST
const args = process.argv.slice(2)
const claude = process.argv[1].endsWith('claude')
const emit = event => console.log(JSON.stringify(event))
if (args.includes('auth')) {
  emit({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' })
  process.exit(0)
}
let prompt = ''
process.stdin.setEncoding('utf8').on('data', text => { prompt += text })
process.stdin.on('end', async () => {
  const role = prompt.startsWith('Review this checked candidate') ? 'review'
    : args.includes('read-only') ? 'plan' : 'work'
  const stage = /This is stage "([a-z0-9-]+)"/.exec(prompt)?.[1] ?? role
  const log = dir + '/agents.log'
  const visit = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(line => line.includes('"stage":"' + stage + '"')).length : 0
  appendFileSync(log, JSON.stringify({ role, stage, prompt, args, provider: claude ? 'claude' : 'codex', app: readFileSync('app.txt', 'utf8') }) + '\n')
  const script = JSON.parse(readFileSync(dir + '/script.json', 'utf8'))
  const pick = list => list?.[Math.min(visit, list.length - 1)]
  if (!claude && !args.includes('--ephemeral')) {
    emit({ type: 'thread.started', thread_id: '0000000' + (stage.length % 10) + '-0000-4000-8000-000000000000' })
  }
  if (role === 'work') {
    const action = pick(script.work?.[stage])
    if (Array.isArray(action)) writeFileSync(action[0], action[1])
    else if (action != null) writeFileSync('app.txt', action)
    const message = pick(script.say?.[stage])
    if (message) emit({ type: 'item.completed', item: { type: 'agent_message', text: message } })
  }
  while (existsSync(dir + '/hold-' + stage)) await new Promise(done => setTimeout(done, 20))
  const failure = role !== 'work' && pick(script.failures?.[stage])
  if (failure) {
    emit({ type: 'turn.failed', error: { message: failure } })
    process.exitCode = 1
    return
  }
  if (role !== 'work') {
    const verdict = pick(script.review) ?? 'approved'
    const findings = verdict === 'approved' ? [] : [{ path: 'app.txt', line: 1, message: 'Finding number ' + (visit + 1) }]
    const text = role === 'plan' ? 'Split the work between the stages.' : JSON.stringify({ verdict, findings })
    emit({ type: 'item.completed', item: { type: 'agent_message', text } })
  }
  emit(claude ? { type: 'result', subtype: 'success', is_error: false } : { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } })
})
`

// A check fails while app.txt says broken, and waits while hold-check exists.
export const check = String.raw`
const { appendFileSync, existsSync, readFileSync } = require('node:fs')
const dir = process.env.FLOW_TEST
appendFileSync(dir + '/checks.log', 'x')
const wait = () => {
  if (existsSync(dir + '/hold-check')) return setTimeout(wait, 20)
  const broken = readFileSync('app.txt', 'utf8').includes('broken')
  if (broken) console.log('not ok 1 - app.txt works')
  process.exitCode = broken ? 1 : 0
}
wait()
`

export function flowFixture(t) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'crew-flow-test-')))
  const root = join(temp, 'repo')
  const bin = join(temp, 'bin')
  mkdirSync(root)
  mkdirSync(bin)
  const env = { ...process.env, PATH: bin + delimiter + process.env.PATH, FLOW_TEST: temp, TMPDIR: temp }
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' })
  git('init', '-q', '-b', 'main')
  for (const name of ['app.txt', 'docs.txt', 'protected.txt']) writeFileSync(join(root, name), 'baseline')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Baseline')
  for (const name of ['codex', 'claude']) writeFakeCli(join(bin, name), agent)
  writeFileSync(join(temp, 'check.js'), check)
  const children = []
  t.after(async () => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    rmSync(temp, { recursive: true, force: true, maxRetries: 5 })
  })
  const options = { cwd: root, env, encoding: 'utf8', timeout: 60_000 }
  const runs = join(root, '.git', 'crew-runs')
  const lines = file => existsSync(file)
    ? readFileSync(file, 'utf8').split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line)) : []
  const f = {
    temp, root, env, git, runs,
    crew: (...args) => spawnSync(process.execPath, [cli, ...args], options),
    // Kills the supervisor right after it saves the transition to a stage.
    killedAt(stageId, ...args) {
      const preload = join(temp, 'kill.cjs')
      writeFileSync(preload, `
        const fs = require('node:fs')
        const rename = fs.renameSync
        fs.renameSync = (source, target) => {
          rename(source, target)
          if (!target.endsWith('/state.json')) return
          const state = JSON.parse(fs.readFileSync(target))
          if (state.phase === 'active' && state.flow?.stage === '${stageId}') process.kill(process.pid, 'SIGKILL')
        }
        require('node:module').syncBuiltinESMExports()
      `)
      return spawnSync(process.execPath, ['--require', preload, cli, ...args], options)
    },
    script: value => writeFileSync(join(temp, 'script.json'), JSON.stringify(value)),
    contract(flow, { workflow, ...task } = {}) {
      const file = join(temp, 'task.json')
      writeFileSync(file, JSON.stringify({
        id: 'flow', title: 'Implement', files: ['app.txt', 'docs.txt'], checks: [[process.execPath, join(temp, 'check.js')]],
        workflow: { criteria: ['Done'], mode: 'auto', maxAttempts: 4, flow, ...workflow }, ...task,
      }))
      return file
    },
    start(...args) {
      const child = spawn(process.execPath, [cli, ...args], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
      child.output = ''
      for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', text => { child.output += text })
      child.exited = once(child, 'exit')
      children.push(child)
      return child
    },
    state: () => JSON.parse(readFileSync(join(runs, 'flow', 'state.json'), 'utf8')),
    tamper(change) {
      const state = f.state()
      change(state)
      writeFileSync(join(runs, 'flow', 'state.json'), JSON.stringify(state))
    },
    events: () => lines(join(runs, 'flow.jsonl')),
    agents: () => lines(join(temp, 'agents.log')),
    route: () => f.agents().map(item => item.stage),
    launches: () => f.events().filter(event => event.type === 'attempt').map(event => event.stageId),
    checksRun: () => existsSync(join(temp, 'checks.log')) ? readFileSync(join(temp, 'checks.log'), 'utf8').length : 0,
    file: name => join(f.state().workspace.cwd, name),
    mark: name => writeFileSync(join(temp, name), ''),
    unmark: name => rmSync(join(temp, name), { force: true }),
    async until(ready, child) {
      const deadline = Date.now() + 30_000
      while (Date.now() < deadline) {
        if (await ready()) return
        await delay(20)
      }
      assert.fail('Timed out ' + (child?.output ?? ''))
    },
  }
  return f
}
