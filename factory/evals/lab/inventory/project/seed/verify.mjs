import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

function fail(message) {
  console.error(message)
  process.exitCode = 1
}

let source
let readme
let scenarios
try {
  source = readFileSync('service.mjs', 'utf8')
  readme = readFileSync('README.md', 'utf8')
  scenarios = JSON.parse(readFileSync('regression.json', 'utf8'))
  execFileSync(process.execPath, ['--check', 'service.mjs'], { stdio: 'ignore', timeout: 15_000 })
} catch {
  fail('Faltan archivos del proyecto o service.mjs no tiene sintaxis válida.')
  process.exit()
}

if (!/^\s*export\s+function\s+handle\s*\(/m.test(source) || /^\s*import\b/m.test(source)) {
  fail('service.mjs debe exportar handle de forma síncrona y no puede importar módulos.')
}
if (!readme.trim()) fail('README.md debe describir el servicio.')
if (!Array.isArray(scenarios) || scenarios.length < 1) {
  fail('regression.json debe contener escenarios.')
} else {
  const names = new Set()
  for (const scenario of scenarios) {
    if (typeof scenario?.name !== 'string' || !scenario.name.trim() || names.has(scenario.name) ||
        !Array.isArray(scenario.steps) || scenario.steps.length < 1 || scenario.steps.length > 25) {
      fail('Cada regresión necesita un nombre único y entre 1 y 25 pasos.')
      break
    }
    names.add(scenario.name)
    for (const step of scenario.steps) {
      const [request, expected] = Array.isArray(step) ? step : []
      if (!request || typeof request.method !== 'string' || typeof request.path !== 'string' ||
          !expected || !Number.isInteger(expected.status) || !Object.hasOwn(expected, 'body')) {
        fail('Cada paso debe incluir una solicitud y su respuesta JSON esperada.')
        break
      }
    }
  }
}

if (!process.exitCode) console.log('Interfaz, sintaxis, README y formato de regresiones verificados.')
