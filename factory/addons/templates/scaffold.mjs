import { readFile, writeFile } from 'node:fs/promises'
import { extname } from 'node:path'

const help = `Uso: node addons/templates/scaffold.mjs <design.json> <salida.mjs>

Generá una función desde un diseño JSON con template "adapter" o "counter".
Indicá name y, para counter, una lista de buckets. Elegí una salida .mjs nueva.
Completá la función privada decode o classify para definir las reglas de cada fila.`

const reserved = new Set(`
  arguments await break case catch class const continue debugger default delete do else enum eval
  export extends false finally for function if implements import in instanceof interface let new
  null package private protected public return static super switch this throw true try typeof
  undefined var void while with yield
`.trim().split(/\s+/))

function isName(value) {
  return typeof value === 'string' && /^[a-z][a-zA-Z0-9]{0,63}$/.test(value)
    && !reserved.has(value) && !Object.hasOwn(Object.prototype, value)
}

function adapter(name) {
  return `export function ${name}(rows) {
  if (!Array.isArray(rows)) return []

  const tickets = []
  const seen = new Set()
  for (const row of rows) {
    const ticket = decode(row)
    if (ticket === null || seen.has(ticket.id)) continue
    seen.add(ticket.id)
    tickets.push({ id: ticket.id, title: ticket.title })
  }
  return tickets
}

function decode(row) {
  // Devolvé { id, title } para una fila válida, o null.
  throw new Error('TODO: decode')
}
`
}

function counter(name, buckets) {
  return `export function ${name}(rows) {
  const counts = {
${buckets.map(bucket => `    ${bucket}: 0,`).join('\n')}
  }
  if (!Array.isArray(rows)) return counts

  for (const row of rows) {
    const bucket = classify(row)
    if (typeof bucket === 'string' && Object.hasOwn(counts, bucket)) counts[bucket]++
  }
  return counts
}

function classify(row) {
  // Devolvé la clave que corresponde a la fila, o null.
  throw new Error('TODO: classify')
}
`
}

function render(design) {
  if (!design || !['adapter', 'counter'].includes(design.template)) {
    throw new Error('Elegí la plantilla adapter o counter en el campo template.')
  }
  const { template, name, buckets } = design
  const fields = template === 'adapter' ? ['template', 'name'] : ['template', 'name', 'buckets']
  if (Object.keys(design).some(key => !fields.includes(key))) {
    throw new Error('El diseño contiene campos desconocidos para esta plantilla.')
  }
  if (!isName(name) || ['decode', 'classify', 'then'].includes(name)) {
    throw new Error('Indicá un nombre lowerCamelCase ASCII de hasta 64 caracteres, sin palabras reservadas ni colisiones.')
  }
  if (template === 'adapter') return adapter(name)

  if (!Array.isArray(buckets) || buckets.length < 1 || buckets.length > 32
    || !buckets.every(isName) || new Set(buckets).size !== buckets.length) {
    throw new Error('Indicá entre 1 y 32 buckets lowerCamelCase ASCII, sin nombres reservados ni duplicados.')
  }
  return counter(name, buckets)
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(help)
    return
  }
  if (args.length !== 2 || extname(args[1]) !== '.mjs') {
    throw new Error('Indicá el archivo de diseño y una salida .mjs. Consultá --help.')
  }
  const [input, output] = args
  const json = await readFile(input, 'utf8')
  let design
  try {
    design = JSON.parse(json)
  } catch {
    throw new Error('El archivo de diseño tiene que contener JSON válido.')
  }

  const source = render(design)
  try {
    await writeFile(output, source, { flag: 'wx' })
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`La salida ya existe: ${output}`)
    throw error
  }
  console.log(`Generado: ${output}`)
}

try {
  await main(process.argv.slice(2))
} catch (error) {
  console.error(`Error: ${error.message}`)
  process.exitCode = 1
}
