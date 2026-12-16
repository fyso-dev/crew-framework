#!/usr/bin/env node
// board-cache: una sola lectura del board compartida por el crew, y cambios de status sin releerlo.
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const HELP = `board-cache — caché del GitHub Project (.crew/cache/board.json)

  list [--status S | --no-status] [--json] [--max-age MIN]   lee la caché (refresca si venció)
  refresh                                                    fuerza una lectura
  set <repo>#<n> <Status> [<repo>#<n> <Status> ...] [--apply]  cambia statuses (dry-run sin --apply)
  quota                                                      cuota GraphQL real (cuesta 1)

  --max-age MIN   antigüedad máxima de la caché (default 15)
  --state-root R  raíz del proyecto
  --gh S.sh, --board-clean S.sh   reemplazos, solo para pruebas
No incluye items finalizados (igual que board-clean list).
Salida: 0 ok · 1 error · 2 uso · 3 sin caché y sin cuota.`

const MIN_QUOTA = 200
const fail = (message, code = 1) => { const error = Error(message); error.code = code; throw error }

const args = process.argv.slice(2)
let root = path.resolve(process.env.CREW_BOARD_ROOT || process.cwd()), ghStub, boardStub, maxAge = 15, apply = false, json = false, status, noStatus = false
const rest = []
function parse() {
  while (args.length) {
    const arg = args.shift()
    const value = () => args.length ? args.shift() : fail(`${arg} necesita un valor`, 2)
    if (arg === '--state-root') root = path.resolve(value())
    else if (arg === '--gh') ghStub = path.resolve(value())
    else if (arg === '--board-clean') boardStub = path.resolve(value())
    else if (arg === '--max-age') maxAge = Number(value())
    else if (arg === '--status') status = value()
    else if (arg === '--no-status') noStatus = true
    else if (arg === '--apply') apply = true
    else if (arg === '--json') json = true
    else if (arg === '--help' || arg === '-h') rest.unshift('help')
    else if (arg.startsWith('--')) fail(`Opción desconocida: ${arg}`, 2)
    else rest.push(arg)
  }
  if (!(maxAge >= 0)) fail('--max-age debe ser un número de minutos', 2)
}

function main() {
  parse()
  const command = rest.shift() ?? 'help'
  if (command === 'help') return console.log(HELP)
  const {owner:OWNER, number, projectId:PROJECT_ID, statuses} = require('./config.cjs')(root)
  const PROJECT = String(number)
  const folder = path.join(root, '.crew', 'cache')
  const file = path.join(folder, 'board.json')

  const run = (program, argv) => {
    const out = spawnSync(program, argv, { env: {...process.env, CREW_BOARD_ROOT:root}, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
    if (out.status !== 0) fail((out.stderr || out.stdout || out.error?.message || 'falló').trim().slice(0, 600))
    return out.stdout
  }
  const gh = argv => ghStub ? run('bash', [ghStub, ...argv]) : run('gh', argv)
  // La cuota que informa GraphQL: `gh api rate_limit` puede mostrar saldo cuando ya no queda.
  const quota = () => JSON.parse(gh(['api', 'graphql', '-f', 'query={rateLimit{remaining resetAt}}'])).data.rateLimit

  const read = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } }
  const write = cache => {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
    const temp = `${file}.${process.pid}`
    fs.writeFileSync(temp, JSON.stringify(cache), { mode: 0o600 })
    fs.renameSync(temp, file)
  }
  const age = cache => Math.round((Date.now() - Date.parse(cache.fetchedAt)) / 60000)

  // Devuelve la caché; refresca solo si venció, hay cuota y nadie más está refrescando.
  const load = (force = false, allowStale = false) => {
    const cache = read()
    if (cache && !force && (allowStale || Date.now() - Date.parse(cache.fetchedAt) <= maxAge * 60000)) return cache
    const stale = reason => {
      if (!cache || force) fail(`No se pudo leer el board: ${reason}`, 3)
      console.error(`board-cache: AVISO caché de hace ${age(cache)} min (${reason})`)
      return cache
    }
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
    const lock = path.join(folder, 'refresh.lock')
    try { if (Date.now() - fs.statSync(lock).mtimeMs > 5 * 60000) fs.unlinkSync(lock) } catch { /* sin lock */ }
    try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx' }) } catch { return stale('otra sesión está leyendo el board') }
    try {
      const before = quota()
      if (before.remaining < MIN_QUOTA) return stale(`quedan ${before.remaining} puntos GraphQL, reset ${before.resetAt}`)
      const items = JSON.parse(run('bash', [boardStub ?? path.join(__dirname, 'board-clean'), 'list', '--json']))
      let cost = null
      try { cost = before.remaining - quota().remaining } catch { /* solo informativo */ }
      const next = { fetchedAt: new Date().toISOString(), cost, fields: cache?.fields, items }
      write(next)
      return next
    } catch (error) {
      if (error.code === 3) throw error
      return stale(error.message.split('\n')[0])
    } finally {
      fs.unlinkSync(lock)
    }
  }

  const ref = item => `${String(item.repo).split('/').pop()}#${item.number}`

  if (command === 'quota') {
    const q = quota()
    return console.log(`GraphQL: quedan ${q.remaining} · reset ${q.resetAt}`)
  }
  if (command === 'refresh' || command === 'list') {
    const cache = load(command === 'refresh')
    let items = cache.items
    if (status) items = items.filter(i => String(i.status).toLowerCase() === status.toLowerCase())
    if (noStatus) items = items.filter(i => !i.status)
    if (json) return console.log(JSON.stringify(items, null, 2))
    for (const i of items) console.log([i.status ?? '(none)', ref(i), i.type, i.real, String(i.title).slice(0, 60)].join('\t'))
    return console.log(`(${items.length} items · leído hace ${age(cache)} min${cache.cost == null ? '' : ` · costó ${cache.cost} puntos`})`)
  }
  if (command !== 'set') fail(`Comando desconocido: ${command}\n${HELP}`, 2)
  if (!rest.length || rest.length % 2) fail('set espera pares <repo>#<n> <Status>', 2)

  // Los IDs de item no cambian, así que para escribir alcanza una caché vencida.
  const cache = load(false, true)
  const fieldList = () => {
    const all = JSON.parse(gh(['project', 'field-list', PROJECT, '--owner', OWNER, '--format', 'json'])).fields
    const field = all.find(f => f.name === 'Status') ?? fail('No encontré el campo Status')
    return { id: field.id, options: field.options.map(({ id, name }) => ({ id, name })) }
  }
  if (apply) {
    const q = quota()
    if (q.remaining < rest.length) fail(`Sin cuota GraphQL (quedan ${q.remaining}, reset ${q.resetAt}). No se aplicó nada.`, 3)
    if (!cache.fields) { cache.fields = fieldList(); write(cache) }
  }

  // Resolver todo antes de escribir: un par inválido no deja el lote a medias.
  const moves = []
  for (let n = 0; n < rest.length; n += 2) {
    const [target, wanted] = [rest[n], rest[n + 1]]
    const matches = cache.items.filter(i => ref(i) === target.replace(/^.*\//, ''))
    if (matches.length !== 1) fail(`${target}: no está en la caché (¿finalizado o nuevo? probá refresh)`)
    const known = cache.fields?.options.map(o => o.name) ?? statuses
    const name = known.find(o => o.toLowerCase() === wanted.toLowerCase())
    if (!name) fail(`Status desconocido "${wanted}". Válidos: ${known.join(', ')}`, 2)
    moves.push({ item: matches[0], name })
  }

  if (!apply) console.log(`# DRY-RUN: usá --apply para ejecutar (estado "de" según caché de hace ${age(cache)} min)`)
  for (const { item, name } of moves) {
    const from = item.status ?? '(none)'
    if (apply) {
      const option = cache.fields.options.find(o => o.name === name)
      fs.mkdirSync(path.join(root, '.crew', 'tools'), {recursive:true})
      gh(['project', 'item-edit', '--id', item.id, '--project-id', PROJECT_ID,
        '--field-id', cache.fields.id, '--single-select-option-id', option.id])
      fs.appendFileSync(path.join(root, '.crew', 'tools', 'board-cache.log'), JSON.stringify({
        ts: new Date().toISOString(), session: process.env.CREW_SESSION ?? null, item: item.id, ref: ref(item), from, to: name }) + '\n')
      item.status = name
      write(cache)
    }
    console.log(`${apply ? 'APPLIED' : 'DRY-RUN'}  ${ref(item)}  [${from}] -> ${name}`)
  }
}

try { main() } catch (error) {
  console.error(`board-cache: ${error.message}`)
  process.exitCode = typeof error.code === 'number' ? error.code : 1
}
