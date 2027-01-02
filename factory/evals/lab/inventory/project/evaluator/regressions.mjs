import { closeSync, constants, fstatSync, mkdtempSync, openSync, readSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { regressionPass, start, validRegressions } from './regression-runtime.mjs'

const limit = 64 * 1024

function candidateText(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o111) throw Error()
    if (stat.size > limit) throw Error('inventory-file-limit')
    const bytes = Buffer.alloc(limit + 1)
    let length = 0
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null)
      if (!count) break
      length += count
    }
    if (length > limit) throw Error('inventory-file-limit')
    if (length !== stat.size) throw Error()
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length))
  } finally { closeSync(fd) }
}

// Scan only structural tokens to locate an actual entry in the candidate JSON.
// Nesting depth does not affect the size of a stack frame.
function location(text, scenario, step) {
  if (scenario === undefined) return '1:1'
  const stack = []
  let offset
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:,]|[^\s{}\[\]:,"]+/g
  for (const match of text.matchAll(tokens)) {
    const [token] = match
    const parent = stack.at(-1)
    if (token === ']' || token === '}') { stack.pop(); continue }
    if (token === ':') continue
    if (token === ',') {
      if (!parent) break
      if (parent.array) parent.index++
      else parent.key = undefined
      continue
    }
    if (parent && !parent.array && parent.key === undefined) {
      try { parent.key = JSON.parse(token) } catch { break }
      continue
    }
    const scenarioMatch = parent?.kind === 'suites' && parent.index === scenario
    const stepMatch = parent?.kind === 'steps' && parent.index === step
    if ((scenarioMatch && step === undefined) || stepMatch) offset = match.index
    if (token === '[' || token === '{') {
      const kind = !parent ? 'suites' : scenarioMatch ? 'scenario' :
        parent.kind === 'scenario' && parent.key === 'steps' ? 'steps' : undefined
      stack.push({ kind, array: token === '[', index: 0 })
    }
  }
  if (offset === undefined) return '1:1'
  const prefix = text.slice(0, offset)
  return prefix.split('\n').length + ':' + (offset - prefix.lastIndexOf('\n'))
}

const reasons = {
  'suite-invalid': 'El escenario no cumple el contrato de regresiones públicas.',
  'reset-failed': 'No se pudo reiniciar el estado en SQLite.',
  'request-failed': 'No se recibió una respuesta HTTP válida.',
  'status-mismatch': 'La respuesta tiene un estado HTTP diferente del esperado.',
  'body-mismatch': 'El cuerpo JSON difiere del esperado.',
}

function diagnose(text, { reason, scenario, step }) {
  const index = scenario === undefined ? '' :
    'Escenario ' + (scenario + 1) + (step === undefined ? '' : ', paso ' + (step + 1)) + '. '
  console.error('AssertionError: ' + index + reasons[reason])
  // Factory retains only an allowlisted candidate file and these numeric coordinates.
  console.error('test at regression.json:' + location(text, scenario, step))
}

function readCandidateFile(name) {
  try {
    return candidateText(name)
  } catch (error) {
    const reason = error.message === 'inventory-file-limit' ? 'excede el límite de 64 KiB.' :
      'debe ser un archivo de texto regular y no ejecutable.'
    console.error('TypeError: ' + name + ' ' + reason)
    console.error('test at ' + name + ':1:1')
    return null
  }
}

async function main() {
  const source = readCandidateFile('service.mjs')
  if (source === null) return 1
  if (readCandidateFile('README.md') === null) return 1
  const text = readCandidateFile('regression.json')
  if (text === null) return 1
  const tests = validRegressions(text, 'T05', failure => diagnose(text, failure))
  if (!tests) return 1
  const directory = mkdtempSync(join(tmpdir(), 'crew-inventory-regressions-'))
  let server
  try {
    const signal = AbortSignal.timeout(60_000)
    server = await start(source, join(directory, 'state.sqlite'), directory)
    if (server.candidateRejected) {
      console.error('SyntaxError: no se pudo cargar service.mjs como módulo de inventario sin imports.')
      console.error('test at service.mjs:1:1')
      return 1
    }
    const result = await regressionPass(server, tests, { signal, failed: failure => diagnose(text, failure) })
    console.log('Regresiones públicas · Escenarios con estado reiniciado ' + result.scenarioCount +
      ' · Respuestas HTTP observadas ' + result.stepCount)
    return result.passed ? 0 : 1
  } finally {
    try { await server?.close?.() } finally {
      rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  }
}

try {
  process.exitCode = await main()
} catch {
  console.error('No se pudo ejecutar el verificador público de inventario dentro de su presupuesto.')
  process.exitCode = 2
}
