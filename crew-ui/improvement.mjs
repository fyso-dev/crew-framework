import { open, readFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { bindRuns } from './links.mjs'
import { phase, progress } from './progress.mjs'

const windowMs = 30*86400000
const emptyDeliveryCounts = () => ({started:0,passed:0,failed:0,incomplete:0,blocked:0})

export async function deliveryEvidence(crew, now = Date.now()) {
  const report = {days:30,before:null,after:emptyDeliveryCounts(),scopes:[],truncated:false}
  const file = await open(join(crew,'optimization','delivery-events.jsonl'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error=>{
    if (error.code !== 'ENOENT') throw error
    return null
  })
  if (!file) return report
  const attempts = new Map()
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink !== 1) throw Error('Expected a regular delivery evidence file')
    const offset = Math.max(0,stat.size-512*1024)
    report.truncated = offset > 0
    const buffer = Buffer.alloc(stat.size-offset)
    const {bytesRead} = await file.read(buffer,0,buffer.length,offset)
    const lines = buffer.subarray(0,bytesRead).toString('utf8').split('\n')
    if (offset) lines.shift()
    lines.pop()
    for (const line of lines) {
      let row
      try { row = JSON.parse(line) } catch { continue }
      if (row?.version !== 1 || !/^ETP-\d+$/.test(row.ticket) || !/^[a-f0-9]{64}$/.test(row.repo) ||
          !/^[a-f0-9]{32}$/.test(row.run) || !['ci','publish'].includes(row.operation) ||
          !Number.isSafeInteger(row.time) || row.time < now-windowMs || row.time > now) continue
      const key = [row.ticket,row.repo,row.operation,row.run].join('/')
      const start = attempts.get(key)
      if (!start && ['start','blocked'].includes(row.event)) attempts.set(key,row)
      if (start?.event === 'start' && start.exit === undefined && row.event === 'end' &&
          row.time >= start.time && Number.isInteger(row.exit) && row.exit >= 0 && row.exit <= 255) {
        start.exit = row.exit
      }
    }
  } finally { await file.close() }

  const scopes = new Map()
  for (const {ticket,repo,operation,event,time,exit} of attempts.values()) {
    const key = [ticket,repo,operation].join('/')
    const scope = scopes.get(key) ?? {ticket,repo:repo.slice(0,12),operation,last:0,after:emptyDeliveryCounts()}
    scope.last = Math.max(scope.last,time)
    scopes.set(key,scope)
    const outcome = event === 'blocked' ? 'blocked' : exit === undefined ? 'incomplete' : exit === 0 ? 'passed' : 'failed'
    for (const counts of [scope.after,report.after]) {
      counts[outcome]++
      if (event === 'start') counts.started++
    }
  }
  report.scopes = [...scopes.values()].filter(scope=>scope.after.blocked)
    .sort((a,b)=>b.last-a.last).slice(0,30)
  return report
}

const rules = [
  ['overlap','Ejecuciones superpuestas','Confirmar quién está a cargo y reutilizar el trabajo en curso.'],
  ['retry','Reintentos tras un fallo','Identificar qué cambió y repetir primero la comprobación que falló.'],
  ['interrupted','Ejecuciones interrumpidas','Guardar un punto de control verificable antes de operaciones largas.'],
  ['slow','Etapas de más de 15 minutos','Separar las esperas mecánicas de las decisiones del agente.'],
  ['failed','Fallos recurrentes','Verificar requisitos y aislar el primer error antes de repetir la operación.'],
]
export function family(action) {
  if (/review|approval/.test(action)) return 'review'
  if (/push|publish|delivery|release|pin-and-hook|refresh-base/.test(action)) return 'delivery'
  if (/tests?|sonar|check|verify|e2e/.test(action)) return 'checks'
  if (/fix|implementation|edit/.test(action)) return 'development'
  return action
}
function signal(step,kind,etendo) {
  if (kind === 'overlap') return step.overlap.length > 0 && (!etendo ||
    !/:(?:publish|ci)$/.test(phase(step.action)) && family(step.action) !== 'delivery')
  if (kind === 'retry') return step.retry
  if (kind === 'interrupted') return step.exit === '143'
  if (kind === 'slow') return step.end-step.start >= 900000
  return step.failed
}
function stats(steps,kind,etendo) {
  return {runs:steps.length,hits:steps.filter(s=>signal(s,kind,etendo)).length,
    failures:steps.filter(s=>s.failed).length,
    seconds:steps.length ? Math.round(steps.reduce((sum,s)=>sum+s.end-s.start,0)/steps.length/1000) : null}
}
export function optimize(tickets, previous = [], now = Date.now(), {etendo = true} = {}) {
  const groups = new Map()
  for (const ticket of tickets) {
    for (const step of ticket.steps) {
      if (!step.end || (etendo && (step.local || !step.model || step.model === 'unknown'))) continue
      const key = [step.agent,step.model ?? 'unknown',etendo ? family(step.action) : step.action].join('/')
      if (!groups.has(key)) groups.set(key,[])
      groups.get(key).push({...step,ticket:ticket.session})
    }
  }
  const plans = []
  for (const old of previous) {
    const key = old.key
    // Earlier delivery experiments inferred contention from the action label alone.
    if (old.kind === 'overlap' && /(?:\/delivery$|ci-watch)/.test(key)) {
      plans.push({...old,status:'unverified'})
      continue
    }
    if (old.status !== 'trial') { plans.push(old); continue }
    const rows = groups.get(key) ?? []
    const trials = [...new Map(rows.filter(step=>step.run && step.experiment === old.id && step.start >= old.created)
      .map(step=>[step.run,step])).values()]
    const after = stats(trials,old.kind,etendo)
    const before = old.before
    let status = old.status
    if (now-old.created >= windowMs) status = 'expired'
    if (after.runs >= 3) {
      const better = after.hits/after.runs < before.hits/before.runs &&
        after.failures/after.runs <= before.failures/before.runs
      status = better ? 'review' : 'withdrawn'
    }
    plans.push({...old,after,status,closed:status === 'trial' ? undefined : now})
  }
  for (const [key,rows] of groups) {
    const earlier = plans.filter(plan=>plan.key === key)
    if (earlier.some(plan=>plan.status === 'trial')) continue
    const last = Math.max(0,...earlier.map(plan=>plan.closed ?? plan.created))
    const sample = rows.filter(s=>!s.experiment && s.end > last && s.end >= now-windowMs).sort((a,b)=>b.end-a.end).slice(0,12)
    const rule = rules.find(([kind])=>sample.filter(s=>signal(s,kind,etendo)).length >= 2)
    if (!rule) continue
    const [kind,title,action] = rule
    const created = etendo ? now : sample[0].end
    const id = createHash('sha256').update(key+kind+created).digest('hex').slice(0,16)
    plans.push({id,key,kind,title,action,created,status:etendo ? 'trial' : 'candidate',
      before:stats(sample,kind,etendo),after:stats([],kind,etendo),
      tickets:[...new Set(sample.filter(s=>signal(s,kind,etendo)).map(s=>s.ticket))]})
  }
  return plans.sort((a,b)=>b.before.hits-a.before.hits)
}

export async function improvements(crew) {
  const prior = await readFile(join(crew,'optimization','improvements.json'),'utf8').then(JSON.parse).catch(error=>{
    if (error.code !== 'ENOENT') throw error
    return []
  })
  const log = await readFile(join(crew,'live.log'),'utf8')
  const events = log.split('\n').flatMap(line=>{
    const [time,session,actor,action,text] = line.split('  ')
    if (!text || !actor.startsWith('requested_by=') || !/^ETP-\d+$/.test(session)) return []
    return [{time,session,agent:actor.slice(13),action,text,type:'activity'}]
  })
  return optimize(progress(await bindRuns(events,crew)),prior)
}
