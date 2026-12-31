#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { children, killTree, loadCases, positive, readJson, UsageError } from './lib/harness.mjs'
import { exportEvidence } from './lab/export.mjs'
import { executable, fingerprint, harness, here, revision, rubric, save, sha } from './lab/isolation.mjs'
import { liveProvider, model } from './lab/provider.mjs'
import { compare, seal, summary } from './lab/report.mjs'
import { contract, interrupt, measure } from './lab/run.mjs'

const help = 'Laboratorio de Crew Factory\n' + [
  'node factory/evals/lab.mjs --baseline <SHA> --candidate <SHA> --out <directorio nuevo>',
  'node factory/evals/lab.mjs --report <directorio> [--observations <archivo>] [--export <directorio nuevo>]',
  '  --repo <directorio>    Checkout de Crew con los dos commits locales confiables',
  '  --case <id>            Requerimiento versionado (reservas)',
  '  --fixture <escenario>  reference (predeterminado), false-positive o repair. Sin inferencia',
  '  --repeat <n>           De 1 a 10 pares simulados, alternando el orden',
  '  --live                 Consume inferencia con Codex. Un par, por defecto hasta 3 llamadas por lado',
  '  --attempts <n>         1 o 2 intentos por lado (1 real, 2 simulados). Con 2 hay hasta 5 llamadas',
  '  --timeout <segundos>   Límite de Factory por lado (180, máximo 300)',
  '  --approved-memory <archivo> --memory-sha256 <digest>    Lección aprobada para ambos lados',
  '  --json                 Imprimir el informe completo',
  '  --export <directorio>  Guardar HTML autónomo, resumen Markdown y evidencia JSON para compartir',
].join('\n')

function memory(values) {
  const file = values['approved-memory']
  const digest = values['memory-sha256']
  if (file === undefined && digest === undefined) return { mode: 'off' }
  try {
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.size > 16000) throw Error()
    const bytes = readFileSync(file)
    if (sha(bytes) !== digest) throw Error()
    const { approved, approvedBy, evidence, lesson } = JSON.parse(bytes)
    if (approved !== true || ![approvedBy, evidence, lesson].every(text =>
      typeof text === 'string' && text.trim() && !text.includes('\0')) || Buffer.byteLength(lesson) > 12000) throw Error()
    return { mode: 'approved', digest, lesson }
  } catch {
    throw new UsageError('Se requiere una lección aprobada con evidencia y SHA-256 exacto')
  }
}

function options(args) {
  const text = { type: 'string' }
  const flag = { type: 'boolean' }
  let values
  try {
    values = parseArgs({ args, options: {
      help: { ...flag, short: 'h' }, baseline: text, candidate: text, out: text, case: text, repo: text,
      repeat: text, attempts: text, live: flag, fixture: text, timeout: text, json: flag, report: text, observations: text,
      export: text,
      'approved-memory': text, 'memory-sha256': text,
    } }).values
  } catch {
    throw new UsageError(help)
  }
  if (values.help) return values
  if (values.report && Object.keys(values).every(key => ['report', 'observations', 'json', 'export'].includes(key))) return values
  if (!values.baseline || !values.candidate || !values.out || values.observations !== undefined || values.export !== undefined ||
      values.report !== undefined || !['reference', 'false-positive', 'repair'].includes(values.fixture ?? 'reference')) {
    throw new UsageError(help)
  }
  if (values.live && (process.env.CI || process.env.GITHUB_ACTIONS || values.fixture !== undefined || values.repeat !== undefined)) {
    throw new UsageError('La ejecución real requiere una sola pareja fuera de CI, sin fixtures ni repeticiones')
  }
  return { ...values, repeat: positive(values.repeat, '--repeat', 1, 10),
    attempts: positive(values.attempts, '--attempts', values.live ? 1 : 2, 2),
    timeout: positive(values.timeout, '--timeout', 180, 300) }
}

function preflight() {
  const home = mkdtempSync(join(tmpdir(), 'crew-preflight-'))
  try {
    return liveProvider(home)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

async function experiment(options) {
  const [item] = loadCases(join(here, 'cases'), [options.case ?? 'reservas'])
  const repo = resolve(options.repo ?? join(here, '../../..'))
  const revisions = { baseline: revision(repo, options.baseline), candidate: revision(repo, options.candidate) }
  const { lesson, ...snapshot } = memory(options)
  const target = resolve(options.out)
  if (!lstatSync(dirname(target), { throwIfNoEntry: false })) throw new UsageError('El directorio padre debe existir')
  const dir = join(realpathSync(dirname(target)), basename(target))
  if ([repo, join(here, '../../..')].some(root => dir.startsWith(realpathSync(root) + sep))) {
    throw new UsageError('Guardá los recibos fuera de los checkouts de Crew')
  }
  if (lstatSync(dir, { throwIfNoEntry: false })) throw new UsageError('Ya existe la reserva. Consultá --report.')
  const live = options.live && preflight()
  try {
    mkdirSync(dir, { mode: 0o700 })
  } catch {
    throw new UsageError('Usá un directorio nuevo con padre existente. Ante una reserva previa consultá --report.')
  }
  const maxAttempts = options.attempts
  const task = contract(item, maxAttempts, lesson)
  const git = executable('git')
  // Only affects this CLI process and its verification helpers.
  process.env = { PATH: dirname(git) + ':/usr/bin:/bin', TMPDIR: tmpdir(), LANG: 'C',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '' }
  const config = {
    case: item.id, seed: item.base, task: fingerprint(task), criteria: fingerprint(item.task.criteria),
    rubric: rubric(item), harness: harness(item), node: process.version,
    git: execFileSync(git, ['--version'], { encoding: 'utf8' }).trim(),
    platform: process.platform, arch: process.arch,
    memory: snapshot, maxAttempts, maxCalls: 1 + 2 * maxAttempts, timeoutSeconds: options.timeout,
    ...(live ? { provider: 'codex', model, interface: 'text-only', version: live.version, binary: live.binary }
      : { provider: 'fixture', model: null, scenario: options.fixture ?? 'reference' }),
  }
  const slots = []
  for (let repeat = 1; repeat <= options.repeat; repeat++) {
    for (const arm of repeat % 2 ? ['baseline', 'candidate'] : ['candidate', 'baseline']) {
      const { commit, engine } = revisions[arm]
      slots.push({ runId: 'lab-' + randomUUID(), arm, repeat, commit, engine })
    }
  }
  const plan = { version: 1, experiment: randomUUID(), createdAt: new Date().toISOString(), config, slots }
  seal(join(dir, 'manifest.json'), plan)
  const manifest = fingerprint(plan)
  for (const slot of slots) {
    const prefix = join(dir, slot.runId)
    seal(prefix + '.claim.json', { runId: slot.runId, manifest })
    const result = await measure(item, revisions[slot.arm], { id: slot.runId, ...task }, config, live)
    seal(prefix + '.json', { manifest, ...slot, ...result })
    compare(dir) // Detect reused sessions or worktrees before authorizing another slot.
    if (result.accepted === null || result.duplicates !== 0) break
  }
  const report = compare(dir)
  save(join(dir, 'comparison.json'), report)
  return report
}

async function main(args) {
  const config = options(args)
  if (config.help) return console.log(help)
  const observations = config.observations === undefined ? [] : readJson(config.observations)
  if (!Array.isArray(observations)) throw new UsageError('Observaciones ilegibles')
  const report = config.report ? compare(config.report, observations) : await experiment(config)
  if (config.export !== undefined) exportEvidence(report, config.export)
  console.log(config.json ? JSON.stringify(report, null, 2) : summary(report))
  process.exitCode = !report.comparison ? 2 : report.runs.every(run => run.accepted) ? 0 : 1
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.once(signal, () => {
    for (const pid of children) killTree(pid)
    interrupt()
    process.exit(130)
  })
}
main(process.argv.slice(2)).catch(error => {
  console.error(error instanceof UsageError ? error.message : 'Falló el laboratorio. Verificá los recibos con --report.')
  process.exitCode = error instanceof UsageError ? 3 : 2
})
