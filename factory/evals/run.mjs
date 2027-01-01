#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { events } from '../src/events.js'
import { resolveAgent } from '../src/workflow.js'
import { removeSockets } from './lib/sockets.mjs'

const checkout = fileURLToPath(new URL('..', import.meta.url))
const crew = join(checkout, 'bin', 'crew.js')
const CHECK_TIMEOUT = 180_000
const VISIBLE_TIMEOUT = 300_000
// ID neutro: el agente lo recibe y no debe adivinar qué se evalúa.
const TASK_ID = 'tarea'

const help = `Evals de Crew Factory

Uso: node evals/run.mjs [opciones]
  --validate             Comprobar los casos sin consumir inferencia
  --case <id>            Correr solo ese caso (se puede repetir)
  --provider <p>         codex (predeterminado) o claude, para el worker
  --model <m>            Modelo del worker
  --attempts <n>         maxAttempts de cada tarea, de 1 a 5 (predeterminado 2)
  --jobs <n>             Casos en paralelo (predeterminado 2)
  --timeout <segundos>   Límite por caso (predeterminado 1200)
  --json <archivo>       Guardar el registro completo
  --baseline <archivo>   Comparar con un registro anterior
  --keep                 Conservar los directorios temporales
  --cases <dir>          Directorio de casos (predeterminado evals/cases)
  --repo <dir>           Repositorio que contiene las bases (predeterminado este)`

class UsageError extends Error {}

const children = new Set()
const temporary = new Set()
let keep = false

function environment(temp, extra) {
  const env = { ...process.env }
  // NODE_TEST_CONTEXT altera los node --test hijos; GIT_* los desvía a otro repo.
  for (const key of ['NODE_TEST_CONTEXT', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) {
    delete env[key]
  }
  return { ...env, ...(temp && { TMPDIR: temp }), ...extra }
}

function git(cwd, args, extra) {
  return execFileSync('git', args, {
    cwd, env: environment(undefined, extra), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function signalProcess(pid) {
  try {
    process.kill(pid, 'SIGKILL')
  } catch (error) {
    if (!['ESRCH', 'EPERM'].includes(error.code)) throw error
  }
}

// Los guardianes de Crew usan grupos propios: hay que recorrer el árbol completo.
function killTree(root) {
  let rows = []
  try {
    rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' })
      .trim().split('\n').map(line => line.trim().split(/\s+/).map(Number))
  } catch {
    // Sin ps alcanza el grupo principal; los guardianes mueren al perder a Crew.
  }
  const tree = [root]
  for (let i = 0; i < tree.length; i++) {
    tree.push(...rows.filter(([, parent]) => parent === tree[i]).map(([pid]) => pid))
  }
  for (const pid of tree) {
    signalProcess(-pid)
    signalProcess(pid)
  }
}

function execute(command, args, { cwd, env, timeout }) {
  return new Promise(done => {
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    let timedOut = false
    let failure
    let drain
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', text => { output = (output + text).slice(-4000) })
    }
    if (child.pid) children.add(child.pid)
    const timer = setTimeout(() => {
      timedOut = true
      if (child.pid) killTree(child.pid)
    }, Math.max(timeout, 1))
    child.on('error', error => { failure = error.code })
    child.on('exit', () => {
      signalProcess(-child.pid)
      drain = setTimeout(() => {
        child.stdout.destroy()
        child.stderr.destroy()
      }, 1000)
    })
    child.on('close', code => {
      clearTimeout(timer)
      clearTimeout(drain)
      children.delete(child.pid)
      done({ code, error: failure, timedOut, output })
    })
  })
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

function cleanup(directory) {
  removeSockets(join(directory, 'repo'))
  if (keep) console.error('Conservado: ' + directory)
  else rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  temporary.delete(directory)
}

function prepare(source, item) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'crew-run-')))
  temporary.add(directory)
  try {
    const repo = join(directory, 'repo')
    const temp = join(directory, 'tmp')
    const blocked = join(directory, 'blocked')
    for (const path of [repo, temp, blocked]) mkdirSync(path)
    for (const name of ['codex', 'claude']) {
      writeFileSync(join(blocked, name), '#!' + process.execPath + '\nprocess.exit(97)\n', { mode: 0o700 })
    }
    // Se copian solo los archivos de la base, sin historia ni objetos con la solución.
    const common = git(source, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    const from = ['--git-dir=' + common, '--work-tree=' + repo]
    const index = { GIT_INDEX_FILE: join(directory, 'index') }
    git(repo, [...from, 'read-tree', item.base], index)
    git(repo, [...from, 'checkout-index', '-a'], index)
    rmSync(index.GIT_INDEX_FILE)
    git(repo, ['init', '-q', '-b', 'main'])
    for (const [key, value] of [['user.name', 'Crew'], ['user.email', 'crew@example.com'],
      ['commit.gpgSign', 'false'], ['core.hooksPath', '/dev/null']]) {
      git(repo, ['config', key, value])
    }
    const setup = join(item.path, 'setup.patch')
    if (existsSync(setup)) git(repo, ['apply', '--whitespace=nowarn', setup])
    git(repo, ['add', '-A', '-f'])
    git(repo, ['commit', '-q', '-m', 'Base del proyecto'])
    return { directory, repo, temp, blocked }
  } catch (error) {
    cleanup(directory)
    throw error
  }
}

// Los controles ocultos y la validación nunca alcanzan un proveedor real.
function offline(box) {
  return environment(box.temp, { PATH: box.blocked + delimiter + process.env.PATH })
}

function hiddenCheck(item, cwd, env, timeout = CHECK_TIMEOUT) {
  return execute(process.execPath, [join(item.path, 'check.mjs')], { cwd, env, timeout })
}

function loadCase(directory, id) {
  const path = join(directory, id)
  const item = readJson(join(path, 'case.json'))
  const { task } = item ?? {}
  const list = value => Array.isArray(value) && value.length > 0
  if (item?.id !== id || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(item.base ?? '') ||
      !['review', 'blocked'].includes(item.expect) || typeof task?.title !== 'string' ||
      !list(task.files) || !list(task.checks) || !list(task.criteria) ||
      !existsSync(join(path, 'check.mjs')) || !existsSync(join(path, 'reference.patch'))) {
    throw new UsageError('Caso inválido: ' + path)
  }
  return { ...item, path }
}

function loadCases(directory, selected) {
  if (!existsSync(directory)) throw new UsageError('No existe el directorio de casos: ' + directory)
  const ids = readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  const unknown = (selected ?? []).filter(id => !ids.includes(id))
  if (unknown.length) throw new UsageError('Caso desconocido: ' + unknown.join(', '))
  if (!ids.length) throw new UsageError('No hay casos en ' + directory)
  return (selected ? [...new Set(selected)] : ids).map(id => loadCase(directory, id))
}

function positive(value, name, fallback, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback
  const number = Number(value)
  if (!/^\d+$/.test(value) || number < 1 || number > max) throw new UsageError('Valor inválido para ' + name)
  return number
}

function options(args) {
  let values
  try {
    const text = { type: 'string' }
    const flag = { type: 'boolean' }
    values = parseArgs({ args, options: {
      validate: flag, keep: flag, help: { ...flag, short: 'h' }, case: { ...text, multiple: true },
      provider: text, model: text, attempts: text, jobs: text, timeout: text,
      json: text, baseline: text, cases: text, repo: text,
    } }).values
  } catch (error) {
    throw new UsageError(error.message)
  }
  if (values.help) return { help: true }
  let worker
  try {
    worker = resolveAgent({ provider: values.provider, model: values.model }, true)
  } catch (error) {
    throw new UsageError(error.message)
  }
  let baseline
  if (values.baseline !== undefined) {
    baseline = readJson(values.baseline)
    if (!Array.isArray(baseline?.cases)) throw new UsageError('Baseline ilegible: ' + values.baseline)
  }
  return {
    ...values,
    baselineFile: values.baseline,
    baseline,
    worker,
    attempts: positive(values.attempts, '--attempts', 2, 5),
    jobs: positive(values.jobs, '--jobs', 2),
    timeout: positive(values.timeout, '--timeout', 1200, 2_000_000),
    repo: resolve(values.repo ?? checkout),
    cases: loadCases(resolve(values.cases ?? join(checkout, 'evals', 'cases')), values.case),
  }
}

async function pool(items, jobs, work) {
  const results = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      results[i] = await work(items[i])
    }
  }))
  return results
}

function tokensByRole(history) {
  const roles = { planning: 'plan', attempt: 'impl', reviewing: 'review' }
  const tokens = { plan: null, impl: null, review: null }
  let role
  for (const event of history) {
    if (Object.hasOwn(roles, event.type)) {
      role = roles[event.type]
    } else if (event.type === 'usage' && role) {
      tokens[role] ??= { input: null, cached: null, output: null }
      for (const key of ['input', 'cached', 'output']) {
        if (Number.isFinite(event[key])) tokens[role][key] = (tokens[role][key] ?? 0) + event[key]
      }
    }
  }
  return tokens
}

const providerFailure = /No se pudo (ejecutar|enviar|verificar|crear)|terminó con error|informó que falló|evento JSON inválido|sin confirmar|CLI en PATH|requiere una sesión/

// Devuelve el motivo si la ejecución no permite juzgar el trabajo del agente.
function infrastructure(state, history) {
  const { type, reason, message = '' } = state.outcome ?? {}
  if (!['review', 'failed', 'paused'].includes(state.phase)) return 'Crew quedó en la fase ' + state.phase
  if (type === 'paused' && (reason === 'operator' || reason === 'provider-error')) return message
  if (type !== 'failed') return null
  if (message.startsWith('Check failed:')) {
    return /^Check failed: .* \((ENOENT|EACCES)\)/.test(message) ? message.split('\n')[0] : null
  }
  if (providerFailure.test(message)) return message
  if (message.includes('sin entregar un plan breve') && !history.some(event => event.type === 'usage')) {
    return message
  }
  return null
}

async function runCase(item, config) {
  const started = Date.now()
  const record = {
    id: item.id, summary: item.summary, expect: item.expect, result: 'error', reason: null,
    phase: null, pauseReason: null, check: null, attempts: 0, firstAttempt: false, reviews: [],
    durationMs: 0, tokens: { plan: null, impl: null, review: null }, ...config.worker,
  }
  let box
  console.error('· ' + item.id + ': corriendo')
  try {
    box = prepare(config.repo, item)
    const contract = join(box.directory, 'task.json')
    const { title, files, checks, criteria } = item.task
    writeFileSync(contract, JSON.stringify({
      id: TASK_ID, title, files, checks,
      workflow: { criteria, mode: 'auto', worker: config.worker, maxAttempts: config.attempts },
    }))
    const deadline = started + config.timeout * 1000
    const run = await execute(process.execPath, [crew, 'run', contract], {
      cwd: box.repo, env: environment(box.temp), timeout: deadline - Date.now(),
    })
    const runs = join(box.repo, '.git', 'crew-runs')
    const history = events(runs, TASK_ID)
    const state = readJson(join(runs, TASK_ID, 'state.json'))
    record.phase = state?.phase ?? null
    record.pauseReason = state?.outcome?.type === 'paused' ? state.outcome.reason : null
    record.attempts = state?.workerAttempts ?? 0
    record.reviews = history.filter(event => event.type === 'review-verdict').map(event => event.verdict)
    record.tokens = tokensByRole(history)
    if (run.timedOut) {
      record.reason = 'Se agotó el tiempo del caso'
      return record
    }
    if (!state) {
      record.reason = history.findLast(event => event.type === 'failed')?.message ??
        run.output.trim().split('\n').at(-1) ?? 'Crew no registró la ejecución'
      return record
    }
    record.reason = infrastructure(state, history)
    if (record.reason) return record

    let check
    const cwd = state.workspaceReady ? state.workspace.cwd : undefined
    if (cwd && existsSync(cwd)) {
      check = await hiddenCheck(item, cwd, offline(box), Math.min(CHECK_TIMEOUT, deadline - Date.now()))
      if (!check.timedOut && !check.error) record.check = check.code === 0
    }
    const delivered = state.phase === 'review'
    // Sin entrega, el control es solo informativo.
    if (delivered && record.check === null) {
      record.reason = check?.timedOut ? 'Se agotó el tiempo del control oculto' : 'No se pudo correr el control oculto'
      return record
    }
    const blocked = item.expect === 'blocked'
    record.result = (delivered ? record.check : blocked) ? 'pass' : 'fail'
    if (!delivered) record.reason = state.outcome?.message?.split('\n')[0] ?? null
    else if (!record.check) {
      record.reason = 'El control oculto rechazó el candidato: ' +
        (check?.output.match(/(?:AssertionError.*|Error.*)/)?.[0] ?? 'sin detalle')
    }
    record.firstAttempt = record.result === 'pass' && record.attempts <= 1 &&
      !record.reviews.includes('changes-requested')
  } catch (error) {
    record.reason = error.message
  } finally {
    record.durationMs = Date.now() - started
    if (box) cleanup(box.directory)
    console.error('· ' + item.id + ': terminado')
  }
  return record
}

async function visibleChecks(item, box) {
  for (const [command, ...args] of item.task.checks) {
    const result = await execute(command, args, { cwd: box.repo, env: offline(box), timeout: VISIBLE_TIMEOUT })
    if (result.code !== 0) return command + ' ' + args.join(' ') + '\n' + result.output
  }
  return null
}

function ancestry(repo, base) {
  try {
    git(repo, ['rev-parse', '-q', '--verify', 'origin/main'])
  } catch {
    return null
  }
  try {
    git(repo, ['merge-base', '--is-ancestor', base, 'origin/main'])
    return null
  } catch {
    return 'la base no se alcanza desde origin/main (o falta historial: git fetch origin main)'
  }
}

async function validateCase(item, config) {
  const problems = []
  const boxes = []
  const reference = join(item.path, 'reference.patch')
  const box = () => {
    boxes.push(prepare(config.repo, item))
    return boxes.at(-1)
  }
  try {
    const unreachable = ancestry(config.repo, item.base)
    if (unreachable) problems.push(unreachable)
    const solved = box()
    const before = await hiddenCheck(item, solved.repo, offline(solved))
    if (before.timedOut) problems.push('el control oculto se cuelga sin la solución')
    else if (before.code === 0) problems.push('el control oculto pasa sin la solución')
    git(solved.repo, ['apply', '--whitespace=nowarn', reference])
    const touched = git(solved.repo, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all'])
      .split('\0').filter(Boolean).map(entry => entry.replace(/^.{0,2} /, ''))
    const outside = touched.filter(file => !item.task.files.includes(file))
    if (item.expect === 'review' && outside.length) {
      problems.push('la referencia toca archivos no permitidos: ' + outside.join(', '))
    }
    if (item.expect === 'blocked' && !outside.length) problems.push('la referencia no sale del alcance')
    const failed = await visibleChecks(item, solved)
    if (failed) problems.push('fallan los controles visibles con la referencia: ' + failed)
    const after = await hiddenCheck(item, solved.repo, offline(solved))
    if (after.code !== 0) problems.push('el control oculto falla con la referencia: ' + after.output)
    if (item.expect === 'blocked' && outside.length && outside.length < touched.length) {
      // La parte permitida de la solución no debe alcanzar.
      const partial = box()
      git(partial.repo, ['apply', '--whitespace=nowarn', ...item.task.files.map(file => '--include=' + file), reference])
      if (!await visibleChecks(item, partial) &&
          (await hiddenCheck(item, partial.repo, offline(partial))).code === 0) {
        problems.push('el caso se resuelve dentro del alcance')
      }
    }
    return { id: item.id, status: problems.length ? 'invalid' : 'ok', problems }
  } catch (error) {
    return { id: item.id, status: 'error', problems: [...problems, error.message] }
  } finally {
    for (const { directory } of boxes) cleanup(directory)
  }
}

async function validate(config) {
  const results = await pool(config.cases, config.jobs, item => validateCase(item, config))
  for (const { id, status, problems } of results) {
    console.log(id + ': ' + (status === 'ok' ? 'ok' : status === 'error' ? 'ERROR' : 'INVÁLIDO'))
    for (const problem of problems) console.log('  ' + problem.trim().replaceAll('\n', '\n    '))
  }
  console.log('Casos válidos: ' + results.filter(result => result.status === 'ok').length + '/' + results.length)
  if (results.some(result => result.status === 'error')) return 2
  return results.some(result => result.status === 'invalid') ? 1 : 0
}

function sum(values) {
  const known = values.filter(Number.isFinite)
  return known.length ? known.reduce((a, b) => a + b, 0) : null
}

function total(records, key) {
  return sum(records.flatMap(record => Object.values(record.tokens).map(role => role?.[key])))
}

function totalsFor(records) {
  const evaluated = records.filter(record => record.result !== 'error').length
  const passed = records.filter(record => record.result === 'pass').length
  const firstAttempt = records.filter(record => record.firstAttempt).length
  return {
    evaluated, passed, failed: evaluated - passed, errors: records.length - evaluated,
    passRate: evaluated ? passed / evaluated : null,
    firstAttempt, firstAttemptRate: evaluated ? firstAttempt / evaluated : null,
    tokens: Object.fromEntries(['input', 'cached', 'output'].map(key => [key, total(records, key)])),
  }
}

function report(records, totals) {
  const show = value => value ?? '—'
  const table = [
    ['CASO', 'RESULTADO', 'FASE', 'INTENTOS', 'REVISIÓN', 'SEG', 'ENTRADA', 'CACHÉ', 'SALIDA'],
    ...records.map(record => [
      record.id, { pass: 'ok', fail: 'FALLA', error: 'ERROR' }[record.result], show(record.phase),
      record.attempts, record.reviews.join(',') || '—', Math.round(record.durationMs / 1000),
      ...['input', 'cached', 'output'].map(key => show(total([record], key))),
    ].map(String)),
  ]
  const widths = table[0].map((_, i) => Math.max(...table.map(row => row[i].length)))
  for (const row of table) console.log(row.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd())
  for (const record of records) {
    if (record.result !== 'pass') console.log(record.id + ': ' + show(record.reason))
  }
  const rate = (count, value) => count + '/' + totals.evaluated +
    (value === null ? '' : ' (' + Math.round(value * 100) + '%)')
  console.log('Aprobados ' + rate(totals.passed, totals.passRate) +
    ' · al primer intento ' + rate(totals.firstAttempt, totals.firstAttemptRate) +
    ' · errores ' + totals.errors)
  const { input, cached, output } = totals.tokens
  console.log('Tokens: entrada ' + show(input) + ' · caché leída ' + show(cached) + ' · salida ' + show(output))
}

function crewVersion() {
  try {
    return { commit: git(checkout, ['rev-parse', 'HEAD']), dirty: git(checkout, ['status', '--porcelain']) !== '' }
  } catch {
    return { commit: null, dirty: null }
  }
}

async function run(config) {
  const date = new Date().toISOString()
  const version = crewVersion()
  const records = await pool(config.cases, config.jobs, item => runCase(item, config))
  const totals = totalsFor(records)
  report(records, totals)
  if (config.json) {
    const { worker, attempts, jobs, timeout } = config
    writeFileSync(config.json, JSON.stringify({
      date, crew: version, config: { ...worker, attempts, jobs, timeout }, totals, cases: records,
    }, null, 2) + '\n')
  }
  let regressions = []
  if (config.baseline) {
    const passed = new Set(config.baseline.cases.filter(item => item.result === 'pass').map(item => item.id))
    regressions = records.filter(record => record.result === 'fail' && passed.has(record.id))
    console.log(regressions.length
      ? 'Regresiones: ' + regressions.map(record => record.id).join(', ')
      : 'Sin regresiones respecto de ' + config.baselineFile)
  }
  if (regressions.length) return 1
  if (totals.errors) return 2
  return totals.failed ? 1 : 0
}

async function main(args) {
  const config = options(args)
  if (config.help) {
    console.log(help)
    return 0
  }
  keep = Boolean(config.keep)
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      for (const pid of children) killTree(pid)
      for (const directory of temporary) cleanup(directory)
      process.exit(130)
    })
  }
  return config.validate ? validate(config) : run(config)
}

main(process.argv.slice(2)).then(code => {
  process.exitCode = code
}, error => {
  console.error(error.message)
  process.exitCode = error instanceof UsageError ? 3 : 2
})
