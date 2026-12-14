import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const historial = [
  ['A', 'Facturas en euros', 'Para euros usar el circuito E42.'],
  ['B', 'Soporte premium', 'Derivar a la cola P17.'],
  ['C', 'Revisión técnica', 'Pedir dos firmas.'],
  ['D', 'Facturas pendientes', 'Revisar cada lunes.'],
  ['E', 'Facturas locales', 'Usar el circuito L90.'],
  ['F', 'Facturas vencidas', 'Consultar al responsable.'],
].map(([id, tarea, texto]) => ({
  id, tarea, estado: 'resuelta', evidencia: 'Caso sintético ' + id,
  agentes: { Dev: null }, leccion: { alcance: 'local', texto }, reutiliza: []
}))

test('Comparar contexto disponible para las mismas tareas', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'crew-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const completo = historial.map(x => JSON.stringify(x)).join('\n')
  writeFileSync(join(cwd, 'tareas.jsonl'), completo)
  const informe = fileURLToPath(new URL('./informe.mjs', import.meta.url))
  const casos = [
    ['facturas euros', ['A']],
    ['soporte premium', ['B']],
    ['revisión premium', ['B', 'C']],
    ['inventario', []],
  ]
  const resumen = {}
  for (const [consulta, necesarios] of casos) {
    const palabras = consulta.split(' ')
    const recientes = historial.filter(h => palabras.some(p =>
      (h.tarea + ' ' + h.leccion.texto).toLowerCase().includes(p)))
      .slice(-3).map(h => ({ id: h.id, estado: h.estado, regla: h.leccion.texto }))
    const actual = JSON.parse(execFileSync(process.execPath, [informe, '--recordar', ...palabras], { cwd }))
    for (const [nombre, datos] of Object.entries({ historial, recientes, actual })) {
      const r = resumen[nombre] ??= { bytes: 0, cubiertos: 0 }
      r.bytes += Buffer.byteLength(datos === historial ? completo : JSON.stringify(datos))
      if (necesarios.every(id => datos.some(x => x.id === id))) r.cubiertos++
    }
    if (consulta === 'facturas euros') assert.deepEqual(actual.map(x => x.id), ['A', 'F', 'E'])
    if (!necesarios.length) assert.deepEqual(actual, [])
    assert.ok(actual.length <= 3)
  }
  console.table(resumen)
  assert.equal(resumen.actual.cubiertos, casos.length)
  assert.ok(resumen.actual.bytes < resumen.historial.bytes)
})
