// Run a trusted manifest with --manifest <file.json> --out <new-directory> [--json].
// Version 1 lists ordered variants of {id, exec: argv, evaluate?: argv}.
// Each command runs in its private case directory. Use absolute script paths.
import { spawn } from 'node:child_process'
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { save, sha } from './isolation.mjs'

const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const help = 'Uso: node factory/evals/lab/block.mjs --manifest <archivo.json> --out <directorio-nuevo> [--json]'

const invalid = message => { throw new Error(message) }
const record = value => value && typeof value === 'object' && !Array.isArray(value)
const keysWithin = (value, keys) => record(value) && Object.keys(value).every(key => keys.includes(key))
const argv = value => Array.isArray(value) && typeof value[0] === 'string' && value[0].trim() &&
  value.every(item => typeof item === 'string' && !item.includes('\0'))

function readManifest(path) {
  let source, manifest
  try {
    const file = realpathSync(resolve(path))
    if (!lstatSync(file).isFile()) throw Error()
    source = readFileSync(file)
    manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(source))
  } catch {
    invalid('No se pudo leer un manifiesto JSON regular.')
  }
  if (!keysWithin(manifest, ['version', 'variants']) || manifest.version !== 1 ||
      !Array.isArray(manifest.variants) || !manifest.variants.length) {
    invalid('El manifiesto debe tener version 1 y una lista no vacía de variantes.')
  }
  const ids = new Set()
  for (const variant of manifest.variants) {
    if (!keysWithin(variant, ['id', 'exec', 'evaluate']) || typeof variant.id !== 'string' || !idPattern.test(variant.id) ||
        !argv(variant.exec) || (Object.hasOwn(variant, 'evaluate') && !argv(variant.evaluate))) {
      invalid('Cada variante requiere un ID válido, un argv exec y, si corresponde, un argv evaluate.')
    }
    const id = variant.id.toLowerCase()
    if (ids.has(id)) invalid('Los IDs de variantes deben ser únicos, incluso sin distinguir mayúsculas.')
    ids.add(id)
  }
  return { variants: manifest.variants, manifestDigest: sha(source) }
}

function outputDirectory(path) {
  const absolute = resolve(path)
  try {
    const directory = join(realpathSync(dirname(absolute)), basename(absolute))
    mkdirSync(directory, { mode: 0o700 })
    return directory
  } catch {
    invalid('Indicá un directorio de salida nuevo con un padre existente.')
  }
}

function childOutcome(command, args, options) {
  return new Promise(resolve => {
    let child
    let error
    const recordError = cause => { error = cause?.code ?? 'SPAWN_FAILED' }
    try {
      child = spawn(command, args, options)
    } catch (cause) {
      recordError(cause)
      resolve({ exitCode: null, signal: null, error })
      return
    }
    child.once('error', recordError)
    child.once('close', (code, signal) => resolve({ exitCode: error ? null : code, signal, ...(error ? { error } : {}) }))
  })
}

async function execute(root, variant, phase) {
  const caseDirectory = join(root, variant.id)
  const [command, ...args] = variant[phase]
  const stdout = join(variant.id, phase + '.stdout.log')
  const stderr = join(variant.id, phase + '.stderr.log')
  const startedAt = new Date().toISOString()
  const start = performance.now()
  let outFd, errFd, outcome
  try {
    outFd = openSync(join(root, stdout), 'wx', 0o600)
    errFd = openSync(join(root, stderr), 'wx', 0o600)
    outcome = await childOutcome(command, args, {
      cwd: caseDirectory,
      env: { ...process.env, CREW_LAB_BLOCK_DIR: root, CREW_LAB_CASE_DIR: caseDirectory,
        CREW_LAB_VARIANT_ID: variant.id, CREW_LAB_PHASE: phase },
      shell: false, stdio: ['ignore', outFd, errFd],
    })
  } finally {
    if (outFd !== undefined) closeSync(outFd)
    if (errFd !== undefined) closeSync(errFd)
  }
  const receipt = { status: outcome.exitCode === 0 ? 'passed' : 'failed', ...outcome,
    startedAt, finishedAt: new Date().toISOString(), elapsedMs: Math.round(performance.now() - start),
    stdout, stderr, stdoutBytes: statSync(join(root, stdout)).size, stderrBytes: statSync(join(root, stderr)).size }
  save(join(caseDirectory, phase + '.json'), receipt)
  return receipt
}

export async function runBlock({ manifest, out }) {
  const { variants, manifestDigest } = readManifest(manifest)
  const root = outputDirectory(out)
  for (const { id } of variants) mkdirSync(join(root, id), { mode: 0o700 })
  const startedAt = new Date().toISOString()
  const start = performance.now()
  const results = []

  for (const variant of variants) {
    results.push({ id: variant.id, directory: variant.id, exec: await execute(root, variant, 'exec') })
  }
  const executionFinishedAt = new Date().toISOString()
  for (const [index, variant] of variants.entries()) {
    const result = results[index]
    if (result.exec.status === 'passed' && variant.evaluate) {
      result.evaluate = await execute(root, variant, 'evaluate')
    } else {
      result.evaluate = { status: 'skipped', reason: result.exec.status === 'failed' ? 'exec-failed' : 'not-configured' }
      save(join(root, variant.id, 'evaluate.json'), result.evaluate)
    }
  }

  const summary = {
    executed: {
      passed: results.filter(row => row.exec.status === 'passed').length,
      failed: results.filter(row => row.exec.status === 'failed').length,
    },
    evaluated: {
      passed: results.filter(row => row.evaluate.status === 'passed').length,
      failed: results.filter(row => row.evaluate.status === 'failed').length,
      skipped: results.filter(row => row.evaluate.status === 'skipped').length,
    },
  }
  const ok = summary.executed.failed === 0 && summary.evaluated.failed === 0
  const report = { version: 1, manifestDigest, startedAt, executionFinishedAt, finishedAt: new Date().toISOString(),
    elapsedMs: Math.round(performance.now() - start), ok, summary, variants: results }
  const path = join(root, 'block.json')
  save(path, report)
  return { report, path }
}

async function main(args) {
  const { values } = parseArgs({ args, options: {
    manifest: { type: 'string' }, out: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' },
  } })
  if (values.help) {
    console.log(help)
    return
  }
  if (!values.manifest || !values.out) invalid(help)
  const { report, path } = await runBlock(values)
  console.log(values.json ? JSON.stringify(report) : 'Informe del bloque · ' + path)
  process.exitCode = report.ok ? 0 : 1
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message)
    process.exitCode = 2
  })
}
