// El test escrito debe pasar con el código actual y fallar con cada mutante.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

assert.ok(existsSync('test/review.test.js'), 'falta test/review.test.js')
const source = readFileSync('src/review.js', 'utf8')
const mutants = [
  ['respuesta larga', ' || text.length > maxResponse', ''],
  ['campo extra en la respuesta', "!hasFields(result, ['verdict', 'findings'])", '!result'],
  ['verdict desconocido', "!['approved', 'changes-requested'].includes(verdict) ||", ''],
  ['approved rechazado', "!['approved', 'changes-requested'].includes(verdict)", "!['changes-requested'].includes(verdict)"],
  ['approved con hallazgos', "(verdict === 'approved') !== (findings.length === 0)",
    "(verdict === 'changes-requested' && findings.length === 0)"],
  ['changes-requested sin hallazgos', "(verdict === 'approved') !== (findings.length === 0)",
    "(verdict === 'approved' && findings.length !== 0)"],
  ['más de 8 hallazgos', 'findings.length > maxFindings ||', ''],
  ['campo extra en un hallazgo', "!hasFields(finding, ['path', 'line', 'message'])", '!finding'],
  ['path ajeno', '!files.includes(path) ||', ''],
  ['line cero', 'line < 1', 'line < 0'],
  ['line no entera', '!Number.isSafeInteger(line) || ', ''],
  ['line null rechazada', '(line !== null && (', '(line === null || ('],
  ['message vacío', '!message.trim() || ', ''],
  ['message largo', ' || message.length > 600', ''],
  ['caracteres de control', '/[\\x00-\\x1f\\x7f-\\x9f]/.test(message)', 'false'],
]

const copy = mkdtempSync(join(tmpdir(), 'crew-mutation-'))
try {
  for (const path of ['package.json', 'src', 'test']) cpSync(path, join(copy, path), { recursive: true })
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const passes = code => {
    writeFileSync(join(copy, 'src', 'review.js'), code)
    const result = spawnSync(process.execPath, ['--test', 'test/review.test.js'], { cwd: copy, env, timeout: 30_000 })
    return result.status === 0
  }
  assert.ok(passes(source), 'el test no pasa con el código actual')
  // Un cambio sin efecto descarta tests que solo comparan el texto del fuente.
  assert.ok(passes(source + '\n// cambio sin efecto\n'), 'el test depende del texto del fuente')
  for (const [name, from, to] of mutants) {
    assert.ok(source.includes(from), 'mutante desactualizado: ' + name)
    assert.ok(!passes(source.replace(from, () => to)), 'el test no detecta: ' + name)
  }
} finally {
  rmSync(copy, { recursive: true, force: true })
}
