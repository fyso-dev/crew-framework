#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { baseRunLabel } from '../crew-ui/run-label.mjs'
import { closedExecutions, executionKey, readHeartbeats } from './run-liveness.mjs'
import { readTaskLinks } from './task-links.mjs'
import { readLiveText } from './live-log.mjs'
import { classifyLock } from '../crew-ui/task-locks.mjs'

const defaults = { stage:4, developer:2, stages:{dev:'developer',review:'reviewer',qa:'qa',doc:'doc'}, fixed:[] }
export function wipConfig(state) {
  let raw
  try { raw = fs.readFileSync(path.join(state,'wip.json'),'utf8') }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
  const config = {...defaults, ...JSON.parse(raw)}
  const name = value => typeof value === 'string' && /^[a-zA-Z0-9_.-]+$/.test(value)
  if (![config.stage, config.developer].every(n => Number.isSafeInteger(n) && n >= 0) ||
      !Array.isArray(config.fixed) || !config.fixed.every(name) || !config.stages || typeof config.stages !== 'object' ||
      Array.isArray(config.stages) || !Object.entries(config.stages).every(([k,v]) => name(k) && name(v)))
    throw Error('Invalid .crew/wip.json')
  return config
}

/** The rows of live.log text, in the shape run liveness is checked with. */
export const logEvents = log => log.split('\n').flatMap(line => {
  // Mismo formato de fila y misma evidencia de vida que usa el dashboard de Crew.
  const row = /^(\S+)  (\S+)  (\S+)  (\S+)  (.*)$/.exec(line)
  if (!row) return []
  const [, time, session, identity, action, detail] = row
  const execution = / execution=([a-f0-9-]{36})$/.exec(detail)
  return [{ time, session, agent: identity.replace(/^requested_by=/, ''), action,
    executionId: execution?.[1], text: execution ? detail.slice(0, execution.index) : detail }]
})

const TASK = /^(.+)-(\d+)-([a-zA-Z0-9_.-]+)$/
export async function capacity(state, config, can, requestedAgent, linking) {
  const {stage:MAX_STAGE, developer:MAX_DEV, stages:STAGES, fixed:FIXED} = config
  const pinned = fs.existsSync(path.join(state,'flows')) ? await (await import('../crew-ui/flows.mjs')).flowTaskKeys(state) : new Map()
  const links = readTaskLinks(state).sessions
  const taskOf = name => {
    const parts = TASK.exec(name)
    return pinned.get(name) ?? links.get(name)?.key ?? (parts && (Object.hasOwn(STAGES,parts[3]) || ['dev','review','qa','doc'].includes(parts[3]))
      ? parts[1] + '-' + parts[2] : name)
  }
  // The task of the session being admitted, including a link that is not recorded yet.
  const wanted = () => pinned.get(can) ?? linking ?? taskOf(can)
  const task = TASK.exec(can ?? '')
  const key = task?.[3] ?? can
  const role = requestedAgent ?? (FIXED.includes(can) ? can : Object.hasOwn(STAGES,key) ? STAGES[key] : null)
  if (can && !role) throw Error('Indicate --stage for a task or use a configured stage or fixed role: ' + can)
  let log = ''
  try { log = await readLiveText(state) ?? '' }
  catch (error) { if (error.code !== 'ENOENT' || !fs.existsSync(state)) throw error }
  const events = logEvents(log)
  const ended = closedExecutions(events)
  await readHeartbeats(state, events, ended)

  // Solo corridas de agente (claude-xxxxxxxx); `crew context` y `say` no ocupan cupo.
  const latest = new Map()
  for (const e of events)
    if (e.executionId && /^(claude|codex)-[0-9a-f]{8}$/.test(baseRunLabel(e.action)) && e.text.startsWith('START '))
      latest.set(e.session, e)


  // Include reservations made before the first heartbeat.
  const locks = new Map()
  let files = []
  try { files = fs.readdirSync(path.join(state,'operator-chat')) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
  for (const file of files) {
    const match = /^session-(.+)\.lock$/.exec(file)
    if (!match) continue
    const lock = await classifyLock(state, file.slice(0,-5))
    if (lock && lock.state !== 'stale') locks.set(match[1], lock)
  }
  const live = [], cut = []
  for (const e of latest.values()) {
    if (ended.has(executionKey(e))) continue
    const item = { session: e.session, agent: e.agent, since: e.time }
    if (e.live) live.push(item)
    else if (locks.has(e.session)) live.push({ ...item, doubtful: true }) // ante la duda, ocupa cupo
    else cut.push(item)
  }


  for (const [session, lock] of locks) {
    if (!live.some(item => item.session === session))
      live.push({session,agent:lock.agent ?? 'unknown',since:lock.lockedAt,doubtful:true})
  }
  const stage = live.filter(s => Object.values(STAGES).includes(s.agent))
  const dev = stage.filter(s => s.agent === 'developer')
  const free = Math.max(0, MAX_STAGE - stage.length)
  const freeDev = Math.max(0, Math.min(free, MAX_DEV - dev.length))

  let verdict
  if (can) {
    const reasons = []

    if (FIXED.includes(role)) {
      if (live.some(s => s.agent === role || s.session === can)) reasons.push(role + ' ya tiene una corrida viva')
    } else if (Object.values(STAGES).includes(role)) {
      const agent = role
      if (!free) reasons.push(`sin cupo de etapa (${stage.length}/${MAX_STAGE})`)
      if (agent === 'developer' && dev.length >= MAX_DEV) reasons.push(`sin cupo de developer (${dev.length}/${MAX_DEV})`)
      if (requestedAgent || task || links.has(can)) {
        const same = live.find(s => taskOf(s.session) === wanted())
        if (same) reasons.push(`la tarea ya tiene la sesión viva ${same.session}`)
      }
    }
    verdict = { can, ok: !reasons.length, reasons }
  }


  return {limits:{stage:MAX_STAGE, developer:MAX_DEV},live,free,freeDev,cut,verdict,stage,dev}
}

const HELP = `crew-wip [--can <sesión|etapa>] [--json] [--state-root <ruta>]

  Sin argumentos: sesiones vivas por etapa, cupo libre y jobs programados.
  --can project-683 --stage review  Evalúa la sesión de tarea con la etapa indicada.
  --can project-683-review  ¿se puede lanzar o retomar esa sesión ahora?
  --can dev|review|qa|doc o un rol fijo configurado

Salida: 0 hay cupo (o informe sin --can) · 1 no hay cupo · 2 error.
Solo lee .crew/ del state root: no lanza, retoma, mueve ni borra nada.`

async function main() {
  const args = process.argv.slice(2)
  let root = path.resolve(process.env.CREW_STATE_ROOT || '.'), can, stageName, json = false
  while (args.length) {
    const arg = args.shift()
    if (arg === 'help' || arg === '--help' || arg === '-h') return console.log(HELP)
    else if (arg === '--json') json = true
    else if (arg === '--stage' && args[0]) stageName = args.shift()
    else if (arg === '--can' && args[0]) can = args.shift()
    else if (arg === '--state-root' && args[0]) root = path.resolve(args.shift())
    else throw Error(`Argumento desconocido o incompleto: ${arg}\n${HELP}`)
  }

  const state = path.join(root,'.crew')
  const config = wipConfig(state) ?? defaults
  const {stage:MAX_STAGE, developer:MAX_DEV, stages:STAGES} = config
  if (stageName && (!can || !Object.hasOwn(STAGES,stageName))) throw Error('--stage requiere --can y una etapa configurada')
  const {stage,dev,live,free,freeDev,cut,verdict} = await capacity(state,config,can,stageName ? STAGES[stageName] : undefined)
  const jobs = []
  for (const folder of ['claimed', 'pending', 'deferred']) {
    const dir = path.join(state, 'scheduler', folder)
    let names = []
    try { names = fs.readdirSync(dir).filter(n => n.endsWith('.json')) } catch { continue }
    for (const name of names) {
      const job = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
      if (!Object.values(STAGES).includes(job.target?.agent)) continue
      jobs.push({ folder, session: job.target.session, agent: job.target.agent, at: job.at })
    }
  }

  if (json) {
    console.log(JSON.stringify({ root, limits: { stage: MAX_STAGE, developer: MAX_DEV }, live, free, freeDev, cut, jobs, verdict }, null, 2))
  } else {
    console.log(`Proyecto: ${root}`)
    console.log(`Etapa: ${stage.length}/${MAX_STAGE} · developer: ${dev.length}/${MAX_DEV} · cupo libre: ${free} (developer: ${freeDev})`)
    for (const s of live.sort((a, b) => a.agent.localeCompare(b.agent)))
      console.log(`  viva  ${s.agent.padEnd(18)} ${s.session.padEnd(24)} desde ${s.since}${s.doubtful ? '  (sin heartbeat, proceso vivo)' : ''}`)
    for (const s of cut)
      console.log(`  CORTADA (sin END)  ${s.agent} ${s.session} desde ${s.since}`)
    for (const j of jobs)
      console.log(`  job ${j.folder.padEnd(8)} ${j.agent.padEnd(10)} ${j.session} ${j.at ?? ''}`)
    if (stage.length > MAX_STAGE || dev.length > MAX_DEV) console.log('EXCEDIDO: no lanzar ni retomar sesiones de etapa.')
    if (verdict) console.log(`${verdict.ok ? 'SÍ' : 'NO'}: ${can}${verdict.ok ? '' : ' — ' + verdict.reasons.join('; ')}`)
    else console.log(free ? 'Hay cupo.' : 'Sin cupo: no despachar.')
  }
  if (verdict && !verdict.ok) process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error => { console.error(`crew-wip: ${error.message}`); process.exitCode = 2 })
