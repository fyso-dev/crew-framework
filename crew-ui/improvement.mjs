import { open, readFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { bindRuns } from './links.mjs'
import { phase, progress } from './progress.mjs'
import { readLiveText } from '../tools/live-log.mjs'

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
function projectOperation(action, session) {
  // Strip task identifiers at label boundaries while preserving the actual operation.
  const issue = /(?:^|[-_.])([a-z][a-z0-9]*[-_.]\d+)$/i.exec(session)?.[1]
  const number = /(?:^|[-_.])(\d+)$/.exec(session)?.[1]
  const identifiers = [...new Set([session,issue,number].filter(Boolean))]
    .map(value=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'))
  const withoutTask = action.replace(new RegExp('(^|[-_.])(?:' + identifiers.join('|') + ')(?=$|[-_.])','gi'),'$1')
  if (withoutTask === action) return action
  return withoutTask.replace(/[-_.]{2,}/g,'-').replace(/^[-_.]+|[-_.]+$/g,'') || action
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
      const key = [step.agent,step.model ?? 'unknown',
        etendo ? family(step.action) : projectOperation(step.action,ticket.session)].join('/')
      if (!groups.has(key)) groups.set(key,[])
      groups.get(key).push({...step,ticket:ticket.session})
    }
  }
  const plans = []
  for (const old of previous) {
    const key = old.key
    // Earlier delivery experiments inferred contention from the action label alone.
    if (etendo && old.kind === 'overlap' && /(?:\/delivery$|ci-watch)/.test(key)) {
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
    const closed = status === 'trial' ? undefined : !etendo && status === 'expired' ? old.created+windowMs : now
    plans.push({...old,after,status,closed})
  }
  for (const [key,rows] of groups) {
    const earlier = plans.filter(plan=>plan.key === key)
    if (earlier.some(plan=>plan.status === 'trial')) continue
    const last = Math.max(0,...earlier.map(plan=>plan.closed ?? plan.created))
    const sample = rows.filter(s=>!s.experiment && s.end > last && s.end >= now-windowMs).sort((a,b)=>b.end-a.end).slice(0,12)
    const rule = rules.find(([kind])=>sample.filter(s=>signal(s,kind,etendo)).length >= 2)
    if (!rule) continue
    const [kind,title,action] = rule
    const hits = sample.filter(s=>signal(s,kind,etendo))
    const created = etendo ? now : sample[0].end
    const id = createHash('sha256').update(key+kind+created).digest('hex').slice(0,16)
    plans.push({id,key,kind,title,action,created,status:etendo ? 'trial' : 'candidate',
      before:stats(sample,kind,etendo),after:stats([],kind,etendo),
      tickets:[...new Set(hits.map(s=>s.ticket))],
      ...(!etendo ? {evidence:hits.slice(0,5).map(s=>({session:s.ticket,action:s.action,
        time:new Date(s.end).toISOString(),elapsedMs:s.end-s.start,exit:s.exit})),
      check:'En las próximas 3 ejecuciones comparables, registra cuántas veces se repite el patrón y comprueba que los resultados y la tasa de fallos se mantengan.'} : {}),
    })
  }
  return plans.sort((a,b)=>b.before.hits-a.before.hits)
}

const largeOutputBytes = 16 * 1024
const handoffMinutes = 15
const identifier = /^[a-z0-9][a-z0-9_.-]{0,79}$/i
const contextId = /^[a-f0-9]{24}$/
const operations = {
  diff:'crew context diff git diff',
  history:'crew context history git log -p -5',
  search:'crew context search rg -n TODO README.md',
  tests:'crew context tests node --test',
  log:'crew context build-log npm run build',
}

export function projectContextMetrics(rows) {
  const runs = new Map()
  const reads = []
  const isBytes = value => Number.isSafeInteger(value) && value >= 0
  for (const row of rows) {
    if (typeof row?.id !== 'string' || !contextId.test(row.id) || !isBytes(row.sent)) continue
    if (row.kind === 'read') reads.push({kind:'read',id:row.id,sent:row.sent,session:row.ticket})
    if (row.kind !== 'run' || !isBytes(row.raw) || row.sent > row.raw || runs.has(row.id) ||
        typeof row.filter !== 'string' || !/^(?:full|rtk-(?:log|diff)|crew-[a-z]+)$/.test(row.filter)) continue
    runs.set(row.id,{
      kind:'run', id:row.id, raw:row.raw, sent:row.sent, filter:row.filter,
      agent:typeof row.agent === 'string' && identifier.test(row.agent) ? row.agent : undefined,
      operation:Object.hasOwn(operations,row.operation) ? row.operation : undefined,
      session:typeof row.ticket === 'string' && identifier.test(row.ticket) ? row.ticket : undefined,
      time:typeof row.time === 'string' && Number.isFinite(Date.parse(row.time)) ? new Date(row.time).toISOString() : undefined,
    })
  }
  const measured = [...runs.values()]
  const matchedReads = reads.filter(read=>{
    const run = runs.get(read.id)
    return run && (!read.session || !run.session || read.session === run.session)
  })
  const recovery = new Map()
  for (const read of matchedReads) {
    recovery.set(read.id,(recovery.get(read.id) ?? 0) + read.sent)
  }
  const advice = new Map()
  for (const run of measured) {
    run.recovered = recovery.get(run.id) ?? 0
    if (!run.operation) continue
    advice.set(run.operation,(advice.get(run.operation) ?? 0) + Number(run.raw >= largeOutputBytes))
  }
  const operation = [...advice].sort((a,b)=>b[1]-a[1])[0]?.[0] ?? 'diff'
  const example = measured.findLast(run=>run.session && run.filter !== 'full')
  return {
    runs:measured, reads:matchedReads, command:operations[operation], operation,
    ...(example ? {show:{session:example.session,command:'crew show ' + example.id}} : {}),
  }
}

function observedHandoffs(events) {
  const pending = new Map()
  const handoffs = []
  for (const event of [...events].sort((a,b)=>Date.parse(a.time)-Date.parse(b.time))) {
    const {session,agent,action,type,text} = event
    const time = Date.parse(event.time)
    if (!Number.isFinite(time)) continue
    const worker = /^(?:developer|dev|implementer|reviewer|review|qa)(?:[-_.][a-z0-9]+)*$/i.test(agent)
    const supervisor = /^(?:supervisor|coordinator)(?:[-_.][a-z0-9]+)*$/i.test(agent)
    const turnCompleted = action === 'listen' && /^USAGE input=\d+ output=\d+$/.test(text)
    const completed = type === 'activity' && (event.requested && /^END exit=0\b/.test(text) || turnCompleted)
    if (worker && completed) pending.set(session,{agent,action,time})
    const next = supervisor && (type === 'message' ||
      type === 'activity' && (event.requested && /^START\b/.test(text) ||
        /^(?:COMMIT|PUBLISHED)\b/.test(text) || turnCompleted))
    if (!next || !pending.has(session)) continue
    const completion = pending.get(session)
    pending.delete(session)
    if (time < completion.time) continue
    handoffs.push({session,agent:completion.agent,completion:completion.action,
      action,from:new Date(completion.time).toISOString(),to:new Date(time).toISOString(),
      elapsedMs:time-completion.time,supervisorAgent:agent})
  }
  return {handoffs, pending:pending.size}
}

export function projectImprovements(tickets, events, runs, previous = [], now = Date.now()) {
  const plans = optimize(tickets,previous,now,{etendo:false})
  const outputGroups = new Map()
  for (const run of runs) {
    if (!run.agent || !run.operation) continue
    const key = run.agent + '/' + run.operation
    if (!outputGroups.has(key)) outputGroups.set(key,[])
    outputGroups.get(key).push(run)
  }
  const {handoffs,pending} = observedHandoffs(events)
  const handoffGroups = new Map()
  for (const handoff of handoffs) {
    const key = handoff.agent + '/' + handoff.supervisorAgent
    if (!handoffGroups.has(key)) handoffGroups.set(key,[])
    handoffGroups.get(key).push(handoff)
  }
  function add(key, kind, rows, hits, details) {
    if (hits.length < 2 || plans.some(plan=>plan.key === key && plan.kind === kind &&
        ['trial','review','verified'].includes(plan.status))) return
    plans.push({id:kind+'/'+key,key,kind,status:'candidate',before:{hits:hits.length,runs:rows.length},
      tickets:[...new Set(hits.map(row=>row.session).filter(Boolean))].slice(-8),...details})
  }
  for (const [key,rows] of outputGroups) {
    const hits = rows.filter(run=>run.raw >= largeOutputBytes)
    add(key,'large-output',rows,hits,{
      title:'Salidas grandes repetidas',
      action:'Acota la misma operación por archivo, rango o prueba. Usa el resumen de Crew y recupera el original cuando necesites más detalle.',
      command:operations[rows[0].operation],
      check:'En las próximas 3 ejecuciones comparables, registra los bytes originales, entregados y recuperados. Confirma que disminuya el volumen leído y que sigan visibles los resultados y errores necesarios.',
      evidence:hits.slice(-5).map(({session,time,filter,raw,sent,recovered})=>({session,time,filter,raw,sent,recovered})),
    })
  }
  for (const [key,rows] of handoffGroups) {
    const hits = rows.filter(row=>row.elapsedMs >= handoffMinutes*60000)
    add(key,'handoff',rows,hits,{
      title:'Demoras entre el cierre y la siguiente acción de supervisión',
      action:'Al cerrar la ejecución o revisión, deja el resultado, la comprobación y la decisión pendiente en la misma sesión. Pide a supervisión que registre el próximo paso ahí.',
      check:'En los próximos 3 traspasos comparables, mide el tiempo hasta la primera acción registrada de supervisión y confirma que se mantengan las revisiones y aprobaciones requeridas.',
      evidence:hits.slice(-5).map(({session,completion,action,from,to,elapsedMs})=>({session,completion,action,from,to,elapsedMs})),
    })
  }
  return {plans:plans.sort((a,b)=>b.before.hits-a.before.hits),coverage:{
    events:events.length, sessions:new Set(events.map(event=>event.session)).size,
    completed:tickets.reduce((total,ticket)=>total+ticket.steps.filter(step=>step.end).length,0),
    contextRuns:runs.length, groupedRuns:[...outputGroups.values()].reduce((total,rows)=>total+rows.length,0),
    largeOutputs:runs.filter(run=>run.raw >= largeOutputBytes).length, largeOutputBytes,
    handoffs:handoffs.length, pendingHandoffs:pending, handoffMinutes,
  }}
}

const insightKind = plan => typeof plan?.kind === 'string' && plan.kind.startsWith('insight-')

export async function improvements(crew, {insights, now = Date.now()} = {}) {
  const all = await readFile(join(crew,'optimization','improvements.json'),'utf8').then(JSON.parse).catch(error=>{
    if (error.code !== 'ENOENT') throw error
    return []
  })
  const prior = all.filter(plan=>!insightKind(plan))
  const stored = insights ?? await readFile(join(crew,'optimization','insights.json'),'utf8').then(JSON.parse).catch(error=>{
    if (error.code !== 'ENOENT') throw error
    return null
  })
  // Loaded on demand: the ticket entry point imports this module for `family` and must not need the insights code.
  const insightPrior = all.filter(insightKind)
  let extra = insightPrior
  if (stored) {
    try {
      const [{loadRules},{insightPlans}] = await Promise.all([import('./insights.mjs'),import('./insight-plans.mjs')])
      extra = insightPlans(stored.recommendations ?? [],stored.attempts ?? [],insightPrior,now,loadRules())
    } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
    }
  }
  const log = await readLiveText(crew) ?? ''
  const events = log.split('\n').flatMap(line=>{
    const [time,session,actor,action,text] = line.split('  ')
    if (!text || !actor.startsWith('requested_by=') || !/^ETP-\d+$/.test(session)) return []
    return [{time,session,agent:actor.slice(13),action,text,type:'activity'}]
  })
  return [...optimize(progress(await bindRuns(events,crew)),prior),...extra]
}
