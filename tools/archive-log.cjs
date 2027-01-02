#!/usr/bin/env node
// archive-log: mueve la parte vieja del Log de board-state.md a knowledge/log-archivo/.
const fs = require('node:fs')
const path = require('node:path')

async function main({root = process.cwd(), audit} = {}) {
  const HELP = `archive-log [--apply] [--keep <líneas>] [--top <n>] [--file <board-state.md>]

    Sin --apply: solo muestra qué movería.
    --keep  líneas mínimas a conservar al final (por defecto 120)
    --top   entradas "- " a conservar justo debajo de "## Log" (por defecto 6)

  Conserva todo lo anterior a "## Log" y los dos extremos del Log (hay roles que agregan
  arriba y otros al final). El medio va a log-archivo/log-<fecha>.md, al lado del archivo.
  Salida: 0 ok o nada que mover · 2 error, incluido que el archivo haya cambiado mientras corría.`

  function fail(message) {
    console.error(`archive-log: ${message}`)
    process.exit(2)
  }

  let apply = false, keep = 120, top = 6
  let file = path.resolve(root, '.crew/knowledge/board-state.md')
  const args = process.argv.slice(2)
  const number = value => /^\d+$/.test(value ?? '') ? Number(value) : fail(`número inválido: ${value}`)
  while (args.length) {
    const arg = args.shift()
    if (['help', '--help', '-h'].includes(arg)) { console.log(HELP); process.exit(0) }
    else if (arg === '--apply') apply = true
    else if (arg === '--keep') keep = number(args.shift())
    else if (arg === '--top') top = number(args.shift())
    else if (arg === '--file' && args[0]) file = path.resolve(args.shift())
    else fail(`opción desconocida: ${arg}\n${HELP}`)
  }

  const original = fs.readFileSync(file, 'utf8')
  const lines = original.split('\n')
  if (lines.at(-1) === '') lines.pop()
  const log = lines.findIndex(line => line === '## Log')
  if (log < 0) fail('no encuentro la línea "## Log"')

  const POINTER = '> Entradas anteriores: `log-archivo/`'
  const isBullet = line => /^- \d{4}-\d{2}-\d{2} /.test(line)
  const startsEntry = line => /^##/.test(line) || isBullet(line)

  // Extremo de arriba: la corrida de entradas "- " pegada a "## Log".
  let head = log + 1
  while (head < lines.length && (lines[head] === '' || lines[head].startsWith(POINTER))) head++
  const first = head
  let kept = 0
  while (head < lines.length && isBullet(lines[head]) && kept < top) { head++; kept++ }

  // Extremo de abajo: desde el primer inicio de entrada dentro de las últimas `keep` líneas,
  // buscando hacia atrás para no partir una sección ni quedarse con menos de lo pedido.
  let tail = Math.max(head, lines.length - keep)
  while (tail > head && !startsEntry(lines[tail])) tail--

  const moved = lines.slice(head, tail)
  const size = block => Buffer.byteLength(block.join('\n'))
  if (!moved.some(line => line.trim())) {
    console.log('Nada que archivar.')
    process.exit(0)
  }

  const day = new Date().toLocaleDateString('sv-SE')
  const directory = path.join(path.dirname(file), 'log-archivo')
  const archive = path.join(directory, `log-${day}.md`)
  const next = [
    ...lines.slice(0, log + 1), '',
    `${POINTER} (último: \`${path.basename(archive)}\`). Buscá ahí con grep, no lo leas entero.`, '',
    ...lines.slice(first, head), '',
    ...lines.slice(tail),
  ].join('\n') + '\n'

  console.log(`Se mueven las líneas ${head + 1}-${tail} (${moved.length} líneas, ${size(moved)} bytes) a ${archive}`)
  console.log(`board-state: ${lines.length} -> ${next.split('\n').length - 1} líneas, ${Buffer.byteLength(original)} -> ${Buffer.byteLength(next)} bytes`)
  console.log(`Primera línea movida:  ${moved.find(line => line.trim()).slice(0, 100)}`)
  console.log(`Primera que queda abajo: ${(lines[tail] ?? '').slice(0, 100)}`)
  if (!apply) {
    console.log('Simulación: no cambié nada. Repetí con --apply.')
    process.exit(0)
  }

  // The file as it was stays in .crew/backups/. A file outside .crew/ is not project configuration.
  const parts = file.split(path.sep)
  const crew = parts.lastIndexOf('.crew')
  if (crew >= 0) {
    const {backupFile} = await import('./backups.mjs')
    await backupFile(parts.slice(0, crew + 1).join(path.sep), file)
  }

  fs.mkdirSync(directory, { recursive: true })
  const temporary = `${file}.tmp-${process.pid}`
  fs.writeFileSync(temporary, next, { flag:'wx', mode: fs.statSync(file).mode })
  // Otros roles escriben este archivo: si cambió desde que lo leí, no lo piso.
  if (fs.readFileSync(file, 'utf8') !== original) {
    fs.rmSync(temporary)
    fail('el archivo cambió mientras corría; volvé a intentar')
  }
  const header = `\n<!-- archivado ${new Date().toISOString()}: líneas ${head + 1}-${tail} -->\n\n`
  fs.appendFileSync(archive, header + moved.join('\n') + '\n')
  fs.renameSync(temporary, file)
  fs.appendFileSync(audit ?? path.join(path.dirname(file), 'archive-log.log'),
    `${new Date().toISOString()} ${file} movidas=${moved.length} destino=${archive}\n`)
  console.log('Aplicado.')
}
module.exports = main
if (require.main === module) main()
