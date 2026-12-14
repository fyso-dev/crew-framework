import { existsSync, readFileSync } from 'node:fs'

const consulta = process.argv[2] === '--recordar'
const terminos = [...new Set(process.argv.slice(3).map(t => t.trim().toLowerCase()).filter(Boolean))]
if (consulta && !terminos.length) throw Error('Indicá una o más palabras clave')
const archivo = consulta ? 'tareas.jsonl' : process.argv[2] ?? 'tareas.jsonl'
const recuerdos = []
const lineas = (!consulta && process.argv[2]) || existsSync(archivo) ? readFileSync(archivo, 'utf8') : ''
const ids = new Set()
const gastos = new Map()
const texto = v => typeof v === 'string' && v.trim().length > 0
let resueltas = 0
let total = 0
let faltan = 0
let conocidos = 0
const detalle = []

for (const [i, linea] of lineas.split('\n').entries()) {
  if (!linea.trim()) continue
  try {
    const { id, tarea, estado, evidencia, agentes, leccion, reutiliza } = JSON.parse(linea)
    if (![id, tarea, evidencia].every(texto) || ids.has(id) ||
        !['resuelta', 'bloqueada'].includes(estado) ||
        !Array.isArray(reutiliza) || !reutiliza.every(ref => ids.has(ref)) ||
        !agentes || Array.isArray(agentes) || typeof agentes !== 'object' || !Object.keys(agentes).length ||
        (leccion !== null && (!texto(leccion?.texto) || !['local', 'candidata'].includes(leccion.alcance)))) {
      throw Error()
    }
    if (consulta) {
      ids.add(id)
      if (!leccion) continue
      const contenido = (tarea + ' ' + leccion.texto).toLowerCase()
      const puntos = terminos.filter(t => contenido.includes(t)).length
      if (puntos) recuerdos.push({ puntos, posicion: i, dato: { id, estado, regla: leccion.texto } })
      continue
    }
    for (const [nombre, usd] of Object.entries(agentes)) {
      if (!texto(nombre) || !(usd === null || (Number.isFinite(usd) && usd >= 0))) throw Error()
      const gasto = gastos.get(nombre) ?? { usd: 0, pendientes: 0, medidos: 0 }
      if (usd === null) {
        gasto.pendientes++
        faltan++
      } else {
        gasto.usd += usd
        gasto.medidos++
        total += usd
        conocidos++
      }
      gastos.set(nombre, gasto)
    }
    ids.add(id)
    if (estado === 'resuelta') resueltas++
    detalle.push(id + ' · ' + estado + ' · ' + tarea + ' · ' + Object.keys(agentes).join(', '),
      '  Evidencia · ' + evidencia)
    if (leccion) detalle.push('  Lección ' + leccion.alcance + ' · ' + leccion.texto)
    if (reutiliza.length) detalle.push('  Reutilizó · ' + reutiliza.join(', '))
  } catch {
    throw Error('Registro inválido, ID duplicado o referencia desconocida en línea ' + (i + 1))
  }
}

function costo(usd, medidos, pendientes) {
  const importe = medidos ? 'USD ' + Number(usd.toFixed(8)) : 'sin datos'
  return importe + (pendientes ? ' · sin medir ' + pendientes : '')
}
if (consulta) {
  recuerdos.sort((a, b) => b.puntos - a.puntos || b.posicion - a.posicion)
  console.log(JSON.stringify(recuerdos.slice(0, 3).map(r => r.dato)))
} else {
  console.log('Tareas ' + ids.size + ' · resueltas ' + resueltas + ' · bloqueadas ' + (ids.size - resueltas))
  console.log('Gasto conocido · ' + costo(total, conocidos, faltan))
  for (const [nombre, g] of gastos) console.log(nombre + ' · ' + costo(g.usd, g.medidos, g.pendientes))
  for (const fila of detalle) console.log(fila)
}
