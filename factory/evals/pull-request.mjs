#!/usr/bin/env node
// Repite la validación de un PR ya mergeado desde una revisión anterior, con
// proveedores reales. Solo se simulan las respuestas de GitHub y el remoto.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { events } from '../src/events.js'
import { readOnlyRole, resolveAgent } from '../src/workflow.js'
import { children, execute, killTree, positive, readJson, tokensByRole, UsageError } from './lib/harness.mjs'
import { removeSockets } from './lib/sockets.mjs'

const checkout = fileURLToPath(new URL('..', import.meta.url))
const crew = join(checkout, 'bin', 'crew.js')
const TASK_ID = 'validacion'
// Pausas que no dicen nada sobre las rondas de revisión.
const unjudged = new Set(['operator', 'provider-error', 'setup-failed', 'check-environment',
  'worker-launch-unconfirmed', 'candidate-changed', 'pr-worktree-changed', 'pr-changed'])

const help = `Validación de un PR de la historia, con proveedores reales

Uso: node evals/pull-request.mjs --number <n> --base <sha> --head <sha> --branch <rama>
       --repository <propietario/repo> --metadata <archivo> --check <archivo> [opciones]
  --metadata <archivo>   JSON con title y body del PR
  --check <archivo>      Control, corre con node --test (se puede repetir)
  --provider <p>         codex (predeterminado) o claude, para el worker
  --model <m>            Modelo del worker
  --timeout <segundos>   Límite de la ejecución (predeterminado 3600)
  --json <archivo>       Guardar el registro
  --keep                 Conservar el directorio temporal
  --repo <dir>           Repositorio que contiene base y head (predeterminado este)`

// GitHub simulado: solo las lecturas del repositorio y del PR.
const gh = pr => `#!${process.execPath}
const { execFileSync } = require('node:child_process')
const pr = ${JSON.stringify(pr)}
const args = process.argv.slice(2)
const repo = { full_name: pr.repository }
if (args[0] !== 'api' || !args.includes('GET')) process.exit(1)
if (args.at(-1) === 'repos/' + pr.repository) {
  console.log(JSON.stringify({ ...repo, default_branch: 'main' }))
} else if (args.at(-1) === 'repos/' + pr.repository + '/pulls/' + pr.number) {
  const sha = execFileSync('git', ['-C', pr.remote, 'rev-parse', 'refs/heads/' + pr.branch], { encoding: 'utf8' }).trim()
  console.log(JSON.stringify({
    number: pr.number, html_url: 'https://github.com/' + pr.repository + '/pull/' + pr.number,
    state: 'open', mergeable: true, title: pr.title, body: pr.body,
    base: { ref: 'main', repo }, head: { ref: pr.branch, repo, sha },
  }))
} else process.exit(1)
`

// SSH simulado: sirve lecturas desde el remoto local y rechaza todo envío.
const ssh = ({ repository, remote, pushes }) => `#!${process.execPath}
const { spawnSync } = require('node:child_process')
const { appendFileSync } = require('node:fs')
const command = process.argv.at(-1)
const path = ${JSON.stringify(repository + '.git')}
if (command.startsWith('git-receive-pack')) appendFileSync(${JSON.stringify(pushes)}, 'push\\n')
if (command.replace("'/", "'") !== "git-upload-pack '" + path + "'") process.exit(1)
process.exit(spawnSync('git-upload-pack', [${JSON.stringify(remote)}], { stdio: 'inherit' }).status ?? 1)
`

function environment(extra) {
  const env = { ...process.env }
  // NODE_TEST_CONTEXT altera los node --test hijos; GIT_* los desvía a otro repo.
  for (const key of ['NODE_TEST_CONTEXT', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) {
    delete env[key]
  }
  return { ...env, ...extra }
}

function git(cwd, args, extra) {
  return execFileSync('git', args, {
    cwd, env: environment(extra), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function options(args) {
  let values
  try {
    const text = { type: 'string' }
    const flag = { type: 'boolean' }
    values = parseArgs({ args, options: {
      number: text, base: text, head: text, branch: text, repository: text, metadata: text,
      check: { ...text, multiple: true }, provider: text, model: text, timeout: text, json: text, repo: text,
      keep: flag, help: { ...flag, short: 'h' },
    } }).values
  } catch (error) {
    throw new UsageError(error.message)
  }
  if (values.help) return { help: true }
  const required = ['number', 'base', 'head', 'branch', 'repository', 'metadata', 'check']
  const missing = required.filter(name => values[name] === undefined)
  if (missing.length) throw new UsageError('Faltan opciones: ' + missing.map(name => '--' + name).join(', '))
  for (const name of ['base', 'head']) {
    if (!/^[0-9a-f]{40}$/.test(values[name])) throw new UsageError('--' + name + ' debe ser un SHA completo')
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(values.repository)) throw new UsageError('--repository debe ser propietario/repo')
  const metadata = readJson(values.metadata)
  if (typeof metadata?.title !== 'string') throw new UsageError('Metadatos ilegibles: ' + values.metadata)
  let worker
  try {
    worker = resolveAgent({ provider: values.provider, model: values.model }, true)
  } catch (error) {
    throw new UsageError(error.message)
  }
  return {
    ...values,
    worker,
    title: metadata.title,
    body: typeof metadata.body === 'string' ? metadata.body : '',
    number: positive(values.number, '--number'),
    timeout: positive(values.timeout, '--timeout', 3600, 2_000_000),
    repo: resolve(values.repo ?? checkout),
  }
}

// El remoto solo tiene la base y el head: lo que vino después no se alcanza.
function prepare(config, directory) {
  const remote = join(directory, 'remote')
  const repo = join(directory, 'repo')
  const bin = join(directory, 'bin')
  const temp = join(directory, 'tmp')
  for (const path of [bin, temp]) mkdirSync(path)
  const global = join(directory, 'gitconfig')
  writeFileSync(global, '[user]\n\tname = Crew\n\temail = crew@example.com\n' +
    '[commit]\n\tgpgSign = false\n[core]\n\thooksPath = /dev/null\n')
  const env = { GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1' }
  const source = git(config.repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  git(directory, ['init', '-q', '--bare', '-b', 'main', remote], env)
  git(remote, ['fetch', '-q', '--no-tags', '--upload-pack',
    'git -c uploadpack.allowAnySHA1InWant=true upload-pack', source,
    config.base + ':refs/heads/main', config.head + ':refs/heads/' + config.branch], env)
  git(directory, ['clone', '-q', '--single-branch', '--branch', 'main', '--no-local', remote, repo], env)
  git(repo, ['remote', 'set-url', 'origin', 'git@github.com:' + config.repository + '.git'], env)

  const { repository, number, branch, title, body } = config
  const pushes = join(directory, 'pushes')
  writeFileSync(join(bin, 'gh'), gh({ repository, number, branch, title, body, remote }), { mode: 0o700 })
  writeFileSync(join(bin, 'ssh'), ssh({ repository, remote, pushes }), { mode: 0o700 })

  const policy = join(directory, 'policy.json')
  writeFileSync(policy, JSON.stringify({ task: {
    scope: { allow: ['factory/**', 'crew-ui/**', 'docs/**', 'changes/**'], protected: ['.github/**'] },
    checks: config.check.map(file => [process.execPath, '--test', '--test-concurrency=2', file]),
    pullRequest: {
      repository, push: false,
      criteria: ['El cambio cumple lo que describe el PR sin romper lo existente.'],
    },
    workflow: {
      mode: 'auto', maxAttempts: 3, worker: { ...config.worker, network: false },
      flow: {
        name: 'validar-pr',
        stages: [
          { id: 'controles', type: 'checks', onRejected: 'plan-arreglo', maxReturns: 2 },
          { id: 'revision', type: 'review', onRejected: 'plan-arreglo', maxReturns: 2 },
          { id: 'plan-arreglo', type: 'plan', when: 'rejected', next: 'arreglo' },
          { id: 'arreglo', type: 'work', when: 'rejected', next: 'controles' },
        ],
      },
    },
  } }))
  return {
    remote, repo, policy, pushes,
    env: environment({ ...env, TMPDIR: temp, PATH: bin + delimiter + process.env.PATH }),
  }
}

function judge(run, state, record) {
  if (run.timedOut) return [2, 'Se agotó el tiempo de la ejecución']
  if (!state) return [2, run.output.trim().split('\n').at(-1) || 'Crew no registró la ejecución']
  const requested = record.rounds.some(round => round.verdict === 'changes-requested')
  if (state.phase === 'review') {
    return requested && record.workerLaunches ? [0, null] : [2, 'Aprobado sin correcciones de la revisión']
  }
  // El mensaje completo: es lo único que queda de la causa al borrar el temporal.
  const reason = state.outcome?.message ?? 'Crew quedó en la fase ' + state.phase
  return [state.phase === 'paused' && requested && !unjudged.has(record.pauseReason) ? 1 : 2, reason]
}

function crewVersion() {
  try {
    return { commit: git(checkout, ['rev-parse', 'HEAD']), dirty: git(checkout, ['status', '--porcelain']) !== '' }
  } catch {
    return { commit: null, dirty: null }
  }
}

async function validate(config, directory) {
  const started = Date.now()
  const version = crewVersion()
  const box = prepare(config, directory)
  const run = await execute(process.execPath,
    [crew, 'request', box.policy, TASK_ID, '--pull-request', String(config.number), '--allow-auto'],
    { cwd: box.repo, env: box.env, timeout: config.timeout * 1000 })
  const runs = join(box.repo, '.git', 'crew-runs')
  const history = events(runs, TASK_ID)
  const state = readJson(join(runs, TASK_ID, 'state.json'))
  const record = {
    date: new Date(started).toISOString(), crew: version,
    pullRequest: { repository: config.repository, number: config.number, base: config.base, head: config.head },
    models: { worker: config.worker, planner: readOnlyRole.model, reviewer: readOnlyRole.model },
    rounds: history.filter(event => event.type === 'review-verdict')
      .map(({ verdict, findings }) => ({ verdict, findings })),
    workerLaunches: history.filter(event => event.type === 'attempt').length,
    phase: state?.phase ?? null,
    pauseReason: state?.outcome?.type === 'paused' ? state.outcome.reason : null,
    durationMs: Date.now() - started,
    tokens: tokensByRole(history),
    remoteHead: git(box.remote, ['rev-parse', 'refs/heads/' + config.branch]),
    pushAttempted: existsSync(box.pushes),
  }
  const [code, reason] = judge(run, state, record)
  record.converged = code === 0
  // Los mensajes de Crew y de Git pueden nombrar el directorio temporal.
  record.reason = reason?.replaceAll(directory, '<temporal>') ?? null
  return { code, record }
}

async function main(args) {
  const config = options(args)
  if (config.help) {
    console.log(help)
    return 0
  }
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'crew-pr-run-')))
  const cleanup = () => {
    removeSockets(join(directory, 'repo'))
    if (config.keep) console.error('Conservado: ' + directory)
    else rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      for (const pid of children) killTree(pid)
      cleanup()
      process.exit(130)
    })
  }
  try {
    const { code, record } = await validate(config, directory)
    const text = JSON.stringify(record, null, 2) + '\n'
    if (config.json) writeFileSync(config.json, text)
    process.stdout.write(text)
    return code
  } finally {
    cleanup()
  }
}

main(process.argv.slice(2)).then(code => {
  process.exitCode = code
}, error => {
  console.error(error.message)
  process.exitCode = error instanceof UsageError ? 3 : 2
})
