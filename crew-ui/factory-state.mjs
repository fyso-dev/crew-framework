// What a Crew Factory stage and the page exchange: the stage writes a private snapshot of its request, and a person's
// decision travels back in a file the stage consumes once. Neither of them runs the core here.
import {execFile} from 'node:child_process'
import {constants} from 'node:fs'
import {promisify} from 'node:util'
import {createHash} from 'node:crypto'
import {link, open, readFile, readdir, rm, stat} from 'node:fs/promises'
import {dirname, join} from 'node:path'

import {rolePromptNames, taskPrompt, validateRolePrompts} from '../factory/src/agent-process.js'
import {planningPrompt, scopePrompt} from '../factory/src/codex.js'
import {reviewPrompt} from '../factory/src/review.js'
import {etendoFactoryTarget, factoryRepositories} from './factory-target.mjs'
import {requestedRun, requestUsage} from '../factory/src/request.js'
import {usageAttempts} from '../factory/src/usage.js'

import {answered} from './factory-park.mjs'
import {writeJson} from './operator.mjs'
import {redact} from './redact.mjs'

const folder = state => join(state,'flows','factory')
const snapshotFile = (state,task) => join(folder(state),task + '.json')
const decisionFile = (state,task) => join(folder(state),task + '.decision')

async function readOptional(path) {
  try { return JSON.parse(await readFile(path,'utf8')) }
  catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

// What the core offers now decides what a person can answer.
const answers = {approve:['approve','reject'],accept:['accept','reject'],pause:['pause'],resume:['resume','reject']}
export const answersFor = action => Object.hasOwn(answers,action) ? answers[action] : []

/** Binds a decision to what the person saw: another plan, scope or state needs another decision. */
// `generation` counts the parked pauses of an attempt: two equal pauses need two decisions.
export const requestDigest = ({id,action,title,files,criteria,plan,noChange,generation}) => createHash('sha256')
  .update(JSON.stringify([id,action ?? null,title ?? null,files ?? null,criteria ?? null,plan ?? null,
    ...(noChange ? [noChange.evidence] : []),...(generation ? [generation] : [])])).digest('hex')

export const readSnapshot = (state,task) => readOptional(snapshotFile(state,task))
export const writeSnapshot = (state,snapshot) => writeJson(snapshotFile(state,snapshot.task),snapshot)

/** One pending decision per task. A second one waits until the stage consumes the first. */
export async function saveDecision(state,task,decision) {
  const path = decisionFile(state,task), temporary = path + '.' + decision.attemptId
  await writeJson(temporary,decision)
  try { await link(temporary,path) } finally { await rm(temporary,{force:true}) }
}

export const clearDecision = (state,task) => rm(decisionFile(state,task),{force:true})

/** The pending decision, left where it is. An unreadable one reads as `{}`, for takeDecision to remove. */
export const peekDecision = (state,task) => readOptional(decisionFile(state,task)).catch(() => ({}))

export async function takeDecision(state,task) {
  const path = decisionFile(state,task)
  let decision = null
  try {
    decision = await readOptional(path)
    // Nothing to remove. A decision saved after this read stays for the next one.
    if (!decision) return null
  } catch { /* An unreadable file never blocks the next decision. */ }
  await rm(path,{force:true})
  return decision
}

/** Whether a snapshot belongs to this run and not to an older one of the same task. */
export const ownSnapshot = (run,snapshot) => snapshot?.task === run.task &&
  Boolean(run.timeline?.some(event => event.jobId === snapshot.attemptId))

const exec = promisify(execFile)
const journalLimit = 256 * 1024

const factoryRequestId = /^flow-[a-f0-9]{8}-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const displayText = value => typeof value === 'string' ? redact(value) : null
const displayList = value => Array.isArray(value) ? value.map(displayText) : null
// The output of a failed check, redacted again before the page or the autopilot's unblock job gets it.
export const checkOutputView = value => ({
  ...(Array.isArray(value?.failures) && {failures:value.failures.slice(0,10).map(line => redact(String(line).slice(0,200)))}),
  ...(typeof value?.outputTail === 'string' && {outputTail:redact(value.outputTail.slice(-1500))}),
})

export async function factoryDirectory(state,run) {
  const workspace = dirname(state)
  const cwd = run.factoryRepository === undefined ? workspace : (await etendoFactoryTarget(workspace,run.task,run.factoryRepository)).cwd
  const {stdout} = await exec('git',['rev-parse','--path-format=absolute','--git-common-dir'],
    {cwd,timeout:2000,maxBuffer:8192})
  return join(stdout.trim(),'crew-runs')
}

/** When Factory last wrote about this run, or 0 without a record. An agent at work keeps appending to the journal. */
export async function factoryActivity(state, run) {
  const snapshot = await readSnapshot(state,run.task).catch(() => null)
  if (!ownSnapshot(run,snapshot)) return 0
  const directory = factoryRequestId.test(snapshot.id) && await factoryDirectory(state,run).catch(() => null)
  const written = [snapshotFile(state,run.task),...(directory ? [join(directory,snapshot.id + '.jsonl')] : [])]
  return Math.max(...await Promise.all(written.map(path => stat(path).then(info => info.mtimeMs,() => 0))))
}

async function factoryJournal(directory, id) {
  let handle
  const evidence = [], history = []
  if (!directory || !factoryRequestId.test(id)) return {evidence,history}
  try {
    handle = await open(join(directory,id + '.jsonl'),constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const {size} = await handle.stat()
    const offset = Math.max(0,size - journalLimit)
    const buffer = Buffer.alloc(size - offset)
    const {bytesRead} = await handle.read(buffer,0,buffer.length,offset)
    const lines = buffer.subarray(0,bytesRead).toString('utf8').split('\n').slice(offset ? 1 : 0)
    let stage = 'file', attempt, control
    const text = value => typeof value === 'string' ? redact(value.slice(0,1200)) : ''
    for (const line of lines) {
      let event
      try { event = JSON.parse(line) } catch { continue }
      if (event?.id !== id) continue
      history.push(event)
      const add = (kind,label,detail) => evidence.push({kind,label,detail,attempt,time:text(event.time)})
      switch (event.type) {
        case 'planning': stage = 'plan'; break
        case 'attempt': stage = 'file'; attempt = event.attempt; control = undefined; add(stage,'Implementación iniciada'); break
        case 'verifying': stage = 'check'; break
        case 'reviewing': stage = 'review'; break
        case 'plan-approved': add('approval','Plan aprobado'); break
        case 'no-change-accepted': add('approval','Resultado sin cambios aceptado'); break
        case 'scope':
          if (Array.isArray(event.files)) add('file','Archivos detectados',event.files.map(text).filter(Boolean).slice(0,30).join(', '))
          break
        case 'context-compression': {
          if (!['compressed','fallback'].includes(event.status) || !Number.isSafeInteger(event.inputBytes) || event.inputBytes < 1) break
          evidence.push({kind:'system',label:'Compresión de contexto',status:event.status,time:text(event.time),inputBytes:event.inputBytes,
            ...(event.status === 'compressed' && Number.isSafeInteger(event.outputBytes) && event.outputBytes > 0 ? {outputBytes:event.outputBytes} : {})})
          break
        }
        case 'activity': add(stage,'Actividad',text(event.message)); break
        case 'check':
          if (Array.isArray(event.command) && event.command.every(arg => typeof arg === 'string')) {
            control = {kind:'check',label:'Control iniciado',checkStatus:'running',attempt,
              time:text(event.time),command:text(event.command.join(' ')),detail:text(event.command.join(' '))}
            evidence.push(control)
          }
          break
        case 'checked':
          if (control) {
            Object.assign(control,{label:'Control aprobado',checkStatus:'passed',end:text(event.time)})
            control = undefined
          } else add('check','Control aprobado',text([event.command].flat().join(' ')))
          break
        case 'check-failed':
          if (control) {
            Object.assign(control,{label:'Control fallido',checkStatus:'failed',end:text(event.time),
              exitCode:Number.isInteger(event.exitCode) ? event.exitCode : undefined,...checkOutputView(event)})
            control = undefined
          } else add('check','Control fallido','Control ' + event.checkNumber + ' · código ' + event.exitCode)
          break
        case 'review-verdict': {
          const verdict = event.verdict === 'changes-requested' ? 'Cambios solicitados' : event.verdict === 'approved' ? 'Aprobado' : text(event.verdict)
          add('review',verdict)
          for (const finding of Array.isArray(event.findings) ? event.findings.slice(0,30) : [])
            add('review','Hallazgo',[text(finding?.path) + (Number.isInteger(finding?.line) ? ':' + finding.line : ''),text(finding?.message)].filter(Boolean).join(' · '))
          break
        }
      }
    }
    return {evidence:evidence.slice(-160),history}
  } catch { return {evidence:[],history:[]} } finally { await handle?.close().catch(() => { /* Closing a read handle is best effort. */ }) }
}

const sessionRoles = {scope:'Agente de alcance',plan:'Planificador',worker:'Desarrollador',review:'Revisor'}
const sessionPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

function factoryRequestDetails(request, history) {
  const sessions = [], timing = []
  let stage, attempt = 1
  const begin = (kind, time) => {
    if (!Number.isFinite(Date.parse(time))) return
    end(time)
    stage = {kind,start:time}
    timing.push(stage)
  }
  const end = (time, result = 'succeeded') => {
    if (!stage || Date.parse(time) < Date.parse(stage.start)) return
    Object.assign(stage,{end:time,result})
    stage = undefined
  }
  const recordSession = (event, at) => {
    if (!event || !sessionPattern.test(event.sessionId ?? '') || !Object.hasOwn(sessionRoles,event.role) ||
        typeof event.cwd !== 'string' || !event.cwd.startsWith('/')) return
    sessions.push({id:event.sessionId,cwd:event.cwd,role:event.role,agent:sessionRoles[event.role],
      attempt:event.role === 'scope' || event.role === 'plan' ? 1 : attempt,at})
  }
  if (request?.time) begin('scope',request.time)
  recordSession(request?.session,request?.time)
  for (const event of history) {
    switch (event.type) {
      case 'planning': begin('plan',event.time); break
      case 'workflow-plan': end(event.time); break
      case 'awaiting-approval': begin('approval',event.time); break
      case 'plan-approved': end(event.time); break
      case 'attempt': attempt = event.attempt ?? attempt; begin('file',event.time); break
      case 'verifying': begin('check',event.time); break
      case 'reviewing': begin('review',event.time); break
      case 'review-verdict': end(event.time,event.verdict === 'changes-requested' ? 'rejected' : 'succeeded'); break
      case 'check-failed': end(event.time,'blocked'); break
      case 'paused':
      case 'failed': end(event.time,'blocked'); break
      case 'interrupted': end(event.time,'interrupted'); break
      case 'review': end(event.time); break
      case 'agent-session': recordSession(event,event.time); break
    }
  }
  return {sessions,timing}
}

const readFactoryRequest = (directory,id) => directory && factoryRequestId.test(id)
  ? readFactoryReservation(join(dirname(directory),'crew-requests',id,'state.json')) : null

// Ticket membership comes from the reserved flow and Factory's recorded request identity, not a page or a provider transcript.
export async function ticketFactoryRequests(state,ticket) {
  if (!/^ETP-[0-9]+$/.test(ticket ?? '')) return []
  const paths = [join(state,'flows',ticket + '.json')]
  for (const archive of ['discarded','completed']) {
    const directory = join(state,'flows',archive)
    paths.push(...(await readdir(directory,{withFileTypes:true}).catch(() => []))
      .filter(entry => entry.isFile() && entry.name.startsWith(ticket + '-') && sessionPattern.test(entry.name.slice(ticket.length + 1,-5)) && entry.name.endsWith('.json'))
      .map(entry => join(directory,entry.name)))
  }
  const runs = await Promise.all(paths.map(readFactoryReservation))
  const prefix = 'flow-' + createHash('sha256').update(ticket).digest('hex').slice(0,8) + '-'
  const requests = new Map()
  for (const run of runs.filter(run => run?.task === ticket && run.adapter === 'etendo' && Object.hasOwn(factoryRepositories,run.factoryRepository) &&
      Array.isArray(run.steps) && Array.isArray(run.timeline))) {
    const directory = await factoryDirectory(state,run).catch(() => null)
    for (const event of [...run.timeline].reverse()) {
      if (!run.steps[event?.step - 1] || run.steps[event.step - 1].engine !== 'factory' ||
          !sessionPattern.test(event.jobId ?? '') || !sessionPattern.test(event.sessionId ?? '')) continue
      const id = prefix + event.jobId
      if (requests.has(id)) continue
      const lastFailure = run.timeline.findLast(item => item?.jobId === event.jobId && typeof item.reason === 'string' && ['blocked','rejected'].includes(item.event))
      const fallback = {id,wrapperId:event.sessionId,stageStatus:event.event,reason:displayText(lastFailure?.reason)}
      requests.set(id,fallback)
      try {
        const request = await readFactoryRequest(directory,id)
        if (!request || request.id !== id) continue
        const stored = requestedRun(directory,id)
        const {evidence,history} = await factoryJournal(directory,id)
        const usage = [...requestUsage(directory,id),...(stored ? usageAttempts(directory,id,history) : [])]
          .map(({kind,attempt,model,status}) => ({kind,attempt,model,status}))
        requests.set(id,{...fallback,status:stored?.phase ?? request.phase,
          reason:displayText(stored?.outcome?.reason ?? request.reason ?? lastFailure?.reason),evidence,usage,...factoryRequestDetails(request,history)})
      } catch { /* A recorded wrapper can still be diagnosed if its Factory request cannot be read. */ }
    }
  }
  return [...requests.values()]
}

async function readFactoryReservation(path) {
  let handle
  try {
    handle = await open(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return null
    const buffer = Buffer.alloc(stat.size)
    const {bytesRead} = await handle.read(buffer,0,buffer.length,0)
    return JSON.parse(buffer.subarray(0,bytesRead).toString('utf8'))
  } catch { return null } finally { await handle?.close().catch(() => { /* Closing a read handle is best effort. */ }) }
}

async function previousFactoryRequests(directory, run, current) {
  if (!directory) return []
  const prefix = 'flow-' + createHash('sha256').update(run.task).digest('hex').slice(0,8) + '-'
  const ids = new Set(run.timeline.filter(event => run.steps[event.step-1]?.engine === 'factory' && event.jobId)
    .map(event => prefix + event.jobId).filter(id => id !== current && factoryRequestId.test(id)))
  const previous = []
  for (const id of ids) {
    try {
      const request = await readFactoryRequest(directory,id)
      if (!request) continue
      const stored = requestedRun(directory,id)
      const {evidence,history} = await factoryJournal(directory,id)
      const usage = [...requestUsage(directory,id),...(stored ? usageAttempts(directory,id,history) : [])]
        .map(({kind,attempt,model,status}) => ({kind,attempt,model,status}))
      previous.push({id,files:displayList(request.files),criteria:displayList(request.criteria),
        plan:displayText(stored?.plan),usage,evidence,...factoryRequestDetails(request,history)})
    } catch { /* One unreadable previous request does not hide the rest. */ }
  }
  return previous
}

/** The request of a run as the page shows it. A finished or abandoned attempt offers no decision. */
export async function factoryView(state,run) {
  if (!run.steps.some(step => step.engine === 'factory')) return null
  const snapshot = await readSnapshot(state,run.task).catch(() => null)
  if (!ownSnapshot(run,snapshot)) return null
  const live = !snapshot.finished && ['queued','running'].includes(run.status) && snapshot.attemptId === run.jobId
  const pending = live && await readOptional(decisionFile(state,run.task)).catch(() => null)
  const {id,attemptId,step,status,stage,attempt,blocks,usage} = snapshot
  const directory = await factoryDirectory(state,run).catch(() => null)
  const [{evidence,history},previous,request] = await Promise.all([
    factoryJournal(directory,id),previousFactoryRequests(directory,run,id),readFactoryRequest(directory,id),
  ])
  const pullRequest = snapshot.pullRequest?.url
    ? {pullRequest:{number:snapshot.pullRequest.number,url:snapshot.pullRequest.url}} : {}
  const checkFailure = snapshot.checkFailure
    ? {checkFailure:{checkNumber:snapshot.checkFailure.checkNumber,...checkOutputView(snapshot.checkFailure)}} : {}
  const noChange = snapshot.noChange
    ? {noChange:{evidence:displayText(snapshot.noChange.evidence),accepted:Boolean(snapshot.noChange.accepted)}} : {}
  return {id,attemptId,step,status,live,stage,attempt,approvalMode:snapshot.approvalMode,...pullRequest,...checkFailure,...noChange,title:displayText(snapshot.title),reason:displayText(snapshot.reason),
    files:displayList(snapshot.files),criteria:displayList(snapshot.criteria),plan:displayText(snapshot.plan),changedFiles:displayList(snapshot.changedFiles),
    blocks:(blocks ?? []).map(({kind,label,state}) => ({kind,label:displayText(label),state})),usage:usage ?? [],evidence,previous,...factoryRequestDetails(request,history),
    digest:requestDigest(snapshot),decisions:live && !pending ? answersFor(snapshot.action) : [],deciding:Boolean(pending),
    // Answered, and refused the agent slot: it still does not work.
    ...(pending && answered(run)?.waiting ? {queued:true} : {})}
}

/**
 * What a live request waits for from a person: `approval` for a plan or a result without changes, `paused` for a pause
 * they can resume, or nothing. The stage process is alive and its record says running, but only a person can move it.
 */
export function factoryWait(view) {
  if (!view?.live) return undefined
  if (view.queued) return 'paused'
  if (view.decisions.includes('approve') || view.decisions.includes('accept')) return 'approval'
  return view.decisions.includes('resume') ? 'paused' : undefined
}


const projectPromptPath = kind => 'factory-prompts/' + kind + '.md'

export async function factoryRolePrompts(state, configured) {
  const entries = await Promise.all(rolePromptNames.map(async kind => {
    let handle
    try {
      handle = await open(join(state,projectPromptPath(kind)),constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const metadata = await handle.stat()
      if (!metadata.isFile() || metadata.size > 32_000) throw Error('Archivo de prompt inválido: ' + projectPromptPath(kind))
      return [kind,await handle.readFile('utf8')]
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return [kind,undefined]
    } finally { await handle?.close() }
  }))
  return validateRolePrompts({...validateRolePrompts(configured),...Object.fromEntries(entries.filter(([,text]) => text?.trim()))})
}

function factoryPromptPreview(kind, custom) {
  const task = {id:'{{id}}',title:'{{pedido}}',files:['{{archivos autorizados}}'],checks:[['{{controles}}']],
    workflow:{criteria:['{{criterios de aceptación}}'],maxAttempts:'{{máximo de intentos}}'},rolePrompts:{[kind]:custom}}
  switch (kind) {
    case 'scope': return scopePrompt({goal:task.title,scope:{allow:'{{permitidos}}',deny:'{{excluidos}}',protected:'{{protegidos}}'},instructions:custom})
    case 'plan': return planningPrompt(task)
    case 'worker': return taskPrompt({...task,plan:'{{plan aprobado}}'})
    case 'review': return reviewPrompt(task,{candidate:'{{candidato verificado}}',files:['{{archivos cambiados}}']})
  }
}

/** Factory roles are runtime participants, independent of the project's Markdown profiles. */
export function factoryCatalogRoles(templates, runs, prompts = {}, promptError) {
  if (!Object.values(templates).some(steps => steps.some(step => step.engine === 'factory')) &&
      !runs.some(run => run.factory)) return []
  const roles = [
    ['scope','Agente de alcance','Identifica los archivos y criterios del pedido.'],
    ['plan','Planificador','Prepara el plan para aprobación.'],
    ['worker','Desarrollador','Implementa el cambio aprobado.'],
    ['review','Revisor','Revisa el candidato y registra sus hallazgos.'],
  ]
  return roles.map(([kind,name,description]) => {
    const executions = runs.flatMap(run => {
      const rows = (run.factory?.usage ?? []).filter(row => row.kind === kind)
      return rows.length ? [{task:run.task,at:run.updatedAt ?? run.createdAt,rows}] : []
    }).sort((a,b) => String(b.at).localeCompare(String(a.at)))
    const attempts = executions.flatMap(run => run.rows)
    return {group:'agents',name,path:'factory/' + kind,text:'',factory:{
      description,promptPath:projectPromptPath(kind),customPrompt:prompts[kind] ?? '',promptError,
      promptPreview:factoryPromptPreview(kind,prompts[kind]),attempts:attempts.length,models:[...new Set(attempts.map(row => row.model).filter(Boolean))],
      latest:executions.length ? {task:executions[0].task,at:executions[0].at} : null,
    },lifecycle:{status:'specialist'}}
  })
}
