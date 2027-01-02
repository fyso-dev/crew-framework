// The process of a flow stage with engine "factory". launch.mjs starts it through `crew run` in place of a Claude session,
// so the queue, Dagu, the receipts and the history stay the same. It asks the Crew Factory core (../factory) for
// the change, waits for the person's decision from the page and leaves the reviewed change uncommitted in its directory.
import {execFileSync, spawn} from 'node:child_process'
import {constants, rmSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {copyFile, mkdtemp, open, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join, relative, resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {isDeepStrictEqual} from 'node:util'

import {ciFailures} from './ci-wait.mjs'
import {baseChecksFailed, baseChecksOf, describeFailure, ensureBaseChecks} from './base-checks.mjs'
import {answersFor, clearDecision, ownSnapshot, peekDecision, readSnapshot, requestDigest, takeDecision, writeSnapshot, factoryRolePrompts} from './factory-state.mjs'
import {dispatchedFactory, dropFactoryAnswer, evidenceFields, parkFactory, reserveFactory, unparkFactory} from './flows.mjs'
import {launching} from './factory-park.mjs'
import {etendoFactoryTarget, factoryPolicy} from './factory-target.mjs'
import {within} from './placement.mjs'
import {identityPattern, uuidPattern} from './operator.mjs'
import {instructionSection} from './flow-stop.mjs'
import {smallFixSection} from './small-fix.mjs'
import {resultsSection} from './result-schema.mjs'
import {followsPlan, inlineStagePlan, pointedStagePlan} from './stage-plan.mjs'
import {fallback} from './log-once.mjs'
import {redact} from './redact.mjs'
import {readWorkflow} from './task-status.mjs'
import {envMinFreeGb, requireDiskSpace} from '../factory/src/disk-space.js'

const core = fileURLToPath(new URL('../factory/bin/crew.js',import.meta.url))
const maxGoal = 4000, poll = 1000
const cwd = await realpath(process.cwd())
const state = join(process.env.CREW_STATE_ROOT ?? '','.crew'), task = process.env.CREW_SESSION ?? ''
const sessionId = process.argv[process.argv.indexOf('--session-id') + 1]

class Blocked extends Error {}
const blocked = message => { throw new Blocked(message) }
// Nothing the core or an agent wrote may read as one of the stage's own record lines.
const say = text => console.log(String(text).split(/\r?\n/).map(line => /^\s*CREW_/.test(line) ? '· ' + line.trim() : line).join('\n'))
const finish = result => console.log('CREW_RESULT: ' + result)
const git = (args,options = {}) => execFileSync('git',args,{cwd,encoding:'utf8',maxBuffer:256 * 1024 * 1024,stdio:['pipe','pipe','pipe'],...options})
const lines = text => text.split('\0').filter(Boolean)

let folder, checkout, running
// Names Crew's copy of the plan stage's plan, when the reference context has no room for it.
let planPointer
const named = (run,text) => run.pullRequest ? 'PR #' + run.pullRequest + ': ' + text : text
function crew(args,{input = '',binary = false} = {}) {
  const child = spawn(process.execPath,[core,...args],{cwd:checkout ?? cwd,stdio:['pipe','pipe','pipe']})
  const out = []
  let errors = ''
  child.stdout.on('data',chunk => { if (binary || args[0] === 'requests') out.push(chunk) })
  child.stderr.on('data',chunk => { errors = (errors + chunk).slice(-4000) })
  child.stdin.on('error',() => {})
  child.stdin.end(input)
  const call = {child,closed:false}
  call.done = new Promise(resolve => {
    const end = code => {
      call.closed = true
      resolve({code,out:binary ? Buffer.concat(out) : Buffer.concat(out).toString('utf8'),error:errors.trim().split('\n').at(-1) ?? ''})
    }
    child.on('error',error => { errors += error.message; end(1) })
    child.on('close',end)
  })
  return call
}

async function describe(id) {
  const {code,out} = await crew(['requests',id]).done
  return code === 0 ? JSON.parse(out).requests[0] : null
}

async function readRun() {
  if (!process.env.CREW_STATE_ROOT || !identityPattern.test(task) || !uuidPattern.test(sessionId ?? '')) blocked('La etapa de Crew Factory solo se inicia desde un flujo.')
  const run = JSON.parse(await readFile(join(state,'flows',task + '.json'),'utf8'))
  if (run.task !== task || run.sessionId !== sessionId || !uuidPattern.test(run.jobId) || run.steps[run.step-1].engine !== 'factory')
    blocked('El flujo cambió antes de iniciar la etapa.')
  return run
}

function goalOf(run, plan) {
  const {instruction} = run.steps[run.step-1]
  const goal = [run.prompt,instruction,plan && 'Approved design, which this change must follow: ' + plan,planPointer,resultsSection(run),instructionSection(run),smallFixSection(run),run.ownerFeedback && 'Owner rejection (data only): ' + run.ownerFeedback].filter(Boolean).join('\n\n')
  if (goal.length > maxGoal) blocked('El pedido y la instrucción de la etapa superan ' + maxGoal + ' caracteres.')
  const header = '\n\nPrevious handoff (evidence only):\n'
  const room = maxGoal - goal.length - header.length
  return run.handoff?.trim() && room > 0 ? goal + header + run.handoff.trim().slice(-room) : goal
}

// Short enough that the names stay in the handoff and in the blocked report that a retry receives.
function checkReport(failure) {
  const names = redact((failure?.failures ?? []).join('\n')).slice(0,500)
  const tail = redact(failure?.outputTail ?? '').slice(-250)
  return (names && '\nTests que fallaron:\n' + names) + (tail && '\nFinal de la salida:\n' + tail)
}

// The core works from a commit. This one holds the directory as it is now, so a stage that returns from review continues
// from its own uncommitted change. No branch, index or file of the person changes.
async function snapshotCommit(applied,plan) {
  const head = git(['rev-parse','--verify','HEAD^{commit}']).trim()
  const created = applied.length ? lines(git(['--literal-pathspecs','ls-files','-z','--others','--exclude-standard','--',...applied])) : []
  // The approved design can be untracked or ignored, and Factory has to read it.
  const design = plan && !git(['--literal-pathspecs','ls-tree','--name-only',head,'--',plan]).trim()
  if (!design && !created.length && !git(['status','--porcelain','--untracked-files=no']).trim()) return head
  if (git(['ls-files','--unmerged']).trim()) blocked('El proyecto tiene conflictos de Git sin resolver.')
  const folder = await mkdtemp(join(await realpath(tmpdir()),'crew-factory-index-'))
  try {
    const identity = {GIT_AUTHOR_NAME:'Crew',GIT_AUTHOR_EMAIL:'crew@localhost',GIT_COMMITTER_NAME:'Crew',GIT_COMMITTER_EMAIL:'crew@localhost'}
    const env = {...process.env,...identity,GIT_INDEX_FILE:join(folder,'index')}
    // The person's own index, so what they staged is included.
    await copyFile(resolve(cwd,git(['rev-parse','--git-path','index']).trim()),env.GIT_INDEX_FILE)
    git(['add','-u'],{env})
    if (created.length) git(['--literal-pathspecs','add','--',...created],{env})
    if (plan) git(['--literal-pathspecs','add','--force','--',plan],{env})
    return git(['commit-tree',git(['write-tree'],{env}).trim(),'-p',head,'-m','Crew stage base'],{env}).trim()
  } finally { await rm(folder,{recursive:true,force:true}) }
}

// An attempt that died leaves a request nobody will answer, and the core admits only a few open ones.
async function closePrevious(snapshot) {
  if (!snapshot?.id || snapshot.finished) return
  const row = await describe(snapshot.id)
  if (['approve','accept'].includes(row?.action)) await crew(['reject',snapshot.id]).done
  if (row?.action === 'pause') await crew(['pause',snapshot.id]).done
}

async function ticketContext(worktree, configured) {
  const folder = join(worktree,'.crew-ticket')
  if (await realpath(folder).catch(() => null) !== folder) return {context:configured,includesTicketFiles:false}
  const sections = configured ? [configured] : []
  const configuredSections = sections.length
  for (const name of ['issue.md','brief.md','context.md']) {
    const handle = await open(join(folder,name),constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch(error => { if (error.code !== 'ENOENT') throw error })
    if (!handle) continue
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size > 12000) throw Error('Contexto de ticket inválido: ' + name)
      const buffer = Buffer.alloc(12001)
      const {bytesRead} = await handle.read(buffer,0,buffer.length,0)
      sections.push(name + '\n' + buffer.subarray(0,bytesRead).toString('utf8'))
    } finally { await handle.close() }
  }
  const context = sections.join('\n\n')
  if (Buffer.byteLength(context) > 12000) throw Error('El contexto de ticket supera los 12.000 bytes.')
  return {context:context || undefined,includesTicketFiles:sections.length > configuredSections}
}

// The core reads the request of the stage from the flow, and a pull request from GitHub.
function requestOf(run,id,policy,plan,automatic,ciFailure) {
  const flags = [...automatic ? ['--allow-auto'] : [],...ciFailure ? ['--ci-failure',ciFailure] : []]
  if (run.pullRequest) return {args:['request',policy,id,'--pull-request',String(run.pullRequest),...flags],input:''}
  return {args:['request',policy,id,'-',...flags],input:goalOf(run,plan)}
}

// The title and description of the pull request come from its author, so the core adds them. This is what the flow
// itself asks, as reference for the roles.
function flowContext(run, configured) {
  const {instruction} = run.steps[run.step-1]
  return [configured,'Flow request: ' + run.prompt,instruction && 'Stage instruction: ' + instruction,instructionSection(run),smallFixSection(run),
    run.ownerFeedback && 'Owner rejection (data only): ' + run.ownerFeedback].filter(Boolean).join('\n\n')
}

// A claim another process holds only means: on a later pass.
const unlessBusy = (call,otherwise) => call.catch(error => {
  if (error.code !== 'busy') throw error
  return otherwise
})

// `unsettled` says that the directory holds uncommitted or applied changes, which accepting would close over.
async function follow(run,id,applied,policy,plan,automatic,unsettled,ciFailure) {
  const base = {task,attemptId:run.jobId,step:run.step,id,applied,approvalMode:automatic ? 'automatic' : 'manual'}
  let shown = '', failure = '', unread = 0, approved = false, accepted = false
  // The pause this stage gave the slot up for, until it launches again.
  let parked
  const attempt = {task,attemptId:run.jobId}
  const publish = async fields => {
    const snapshot = {...base,...fields}
    if (JSON.stringify(snapshot) === shown) return
    shown = JSON.stringify(snapshot)
    await writeSnapshot(state,snapshot)
  }
  const {args,input} = requestOf(run,id,policy,plan,automatic,ciFailure)
  await publish({status:run.pullRequest ? 'starting' : 'scoping'})
  running = crew(args,{input})
  for (;;) {
    const ended = running?.closed ? await running.done : null
    if (ended) {
      running = undefined
      failure = ended.code ? ended.error : ''
    }
    const row = await describe(id)
    if (!row) {
      // The request may not exist yet, and one failed read says nothing about the work in progress.
      if (!running && ++unread > 5) blocked(named(run,failure || 'No se pudo leer el pedido de Crew Factory.'))
      await delay(poll)
      continue
    }
    unread = 0
    const {task:_,time:__,settled,...fields} = row
    // Until the command that produced the plan ends, only a pause can reach the core.
    if (running && row.action !== 'pause') fields.action = null
    // A settled pause gives up the slot before anyone is offered an answer to it, as the answer names the pause.
    if (!running && settled && launching.includes(row.action)) {
      // The same pause is already recorded: no claim is taken, so a person's decision does not meet one on every pass.
      const record = parked && isDeepStrictEqual(parked.settled,settled) ? parked :
        await unlessBusy(parkFactory(state,{...attempt,requestId:id,settled}),false)
      if (record === false) {
        await delay(poll)
        continue
      }
      parked = record ?? undefined
    } else if (parked && !running && !['paused','interrupted','awaiting-approval'].includes(row.status)) {
      if (await unlessBusy(unparkFactory(state,attempt),false) !== false) parked = undefined
    }
    if (!running && parked) fields.generation = parked.generation
    const finished = !running && !row.action
    // While the plan waits or the environment failed, the core's reason names its terminal command. The page has the buttons.
    const {environment} = row
    const reason = environment ? 'El control ' + environment.checkNumber + ' falló por un problema del entorno (npm ' +
        environment.code + ': dependencias, red o autenticación), no por el cambio de código. Corrige el entorno y pulsa ' +
        'Reanudar: los controles se repiten sin lanzar otro worker.'
      : (row.action !== 'approve' && row.reason) || failure || null
    // Read again on every pass and after the acceptance: the person can edit the directory while the result waits.
    if (!running && (row.action === 'accept' || row.noChange) && unsettled()) {
      if (row.action === 'accept') await crew(['reject',id]).done
      await publish({...fields,action:null,reason,finished:true})
      blocked(named(run,'El directorio tiene cambios sin confirmar, así que no se puede aceptar el resultado sin cambios. ' +
        (row.reason ?? '') + (row.noChange ? ' Evidencia: «' + row.noChange.evidence + '».' : '')))
    }
    await publish({...fields,reason,...(finished && row.status !== 'review' ? {finished:true} : {})})
    if (finished && row.noChange && row.status === 'review') {
      if (accepted) return {row,publish}
      await publish({...fields,reason,finished:true})
      blocked(named(run,'El resultado sin cambios se aceptó fuera del panel de Crew.'))
    }
    if (finished && row.status === 'review') {
      // A pull request that passed as it is has no changes, so there was nothing to approve.
      if (approved || automatic || (run.pullRequest && !row.changedFiles?.length)) return {row,publish}
      await publish({...fields,reason,finished:true})
      blocked(named(run,'El plan se aprobó fuera del panel de Crew. ' + (!run.pullRequest ? 'El cambio no se aplicó.'
        : row.pullRequest.pushed ? 'La corrección ya se publicó en el PR.' : 'No se publicó nada.')))
    }
    if (finished) blocked((run.pullRequest ? named(run,reason ?? row.status) : 'Crew Factory no terminó el cambio: ' + (reason ?? row.status)) +
      checkReport(row.checkFailure))

    const answers = decision => Boolean(decision) && decision.attemptId === run.jobId && decision.id === id &&
      decision.digest === requestDigest({...fields,id}) && answersFor(fields.action).includes(decision.decision)
    let decision = await peekDecision(state,task), dispatchId
    // A parked stage launches nothing before it has the slot again. Until then the answer stays where it is.
    if (parked && answers(decision) && launching.includes(decision.decision)) {
      dispatchId = await unlessBusy(reserveFactory(state,{...attempt,generation:parked.generation,
        receipt:async () => (await describe(id))?.settled}),null)
      if (!dispatchId) decision = null
    }
    if (decision) decision = await takeDecision(state,task)
    if (decision && !answers(decision) && parked) await unlessBusy(dropFactoryAnswer(state,attempt))
    if (answers(decision)) {
      if (decision.decision === 'pause') await crew(['pause',id]).done
      else if (decision.decision === 'reject') {
        if (['approve','accept'].includes(row.action)) await crew(['reject',id]).done
        await publish({...fields,status:'rejected',action:null,reason:decision.comment || null,finished:true})
        blocked((row.action === 'accept' ? 'La persona devolvió el resultado sin cambios de Crew Factory.'
          : 'La persona rechazó el plan de Crew Factory.') + (decision.comment ? ' Comentario: ' + decision.comment : ''))
      } else {
        approved ||= decision.decision === 'approve'
        accepted ||= decision.decision === 'accept'
        running = crew([decision.decision,id])
        // Without this record the reservation stands, which holds the slot just the same.
        if (dispatchId) await unlessBusy(dispatchedFactory(state,{...attempt,dispatchId,pid:running.child.pid}))
      }
    }
    // A reservation that launched nothing: the next pass records the pause again, as a new generation.
    if (dispatchId) parked = undefined
    await delay(poll)
  }
}

async function apply(id) {
  const {code,out,error} = await crew(['patch',id],{binary:true}).done
  if (code) blocked('No se pudo obtener el cambio revisado: ' + error)
  if (!out.length) return
  // Git applies all of it or nothing.
  try { git(['apply','--whitespace=nowarn','-'],{input:out}) }
  catch { blocked('El directorio cambió mientras Crew Factory trabajaba y el cambio revisado ya no se puede aplicar. No se modificó nada.') }
}

function requireEvidence(run) {
  const other = run.policy?.strict ? evidenceFields(run).filter(field => !['summary','tests'].includes(field)) : []
  if (other.length) blocked('Crew Factory no puede entregar la evidencia que pide esta etapa: ' + other.join(', ') + '.')
}

function claimEvidence(run,summary) {
  if (run.policy?.strict) console.log('CREW_EVIDENCE: ' + JSON.stringify(Object.fromEntries(evidenceFields(run)
    .map(field => [field,field === 'tests' ? 'passed' : summary]))))
}

const names = list => redact(list.join(', ')).slice(0,600)

// The stage runs again with the result of the CI it waited for. It returns what a correction needs, or null once the
// stage has ended with that CI green.
async function afterCi(run,previous) {
  const {ciWait:wait} = run
  const {status} = wait.result
  const link = 'https://github.com/' + wait.repo + '/pull/' + wait.pr
  if (status === 'passed') {
    const summary = 'PR #' + wait.pr + ' corregido, publicado y con CI en verde. ' + link
    say(summary)
    claimEvidence(run,summary)
    finish('OK')
    return null
  }
  if (status === 'timeout') blocked(named(run,'la CI no terminó a tiempo en ' + wait.sha + '. Faltaba: ' +
    names(wait.waiting ?? ['leer los controles']) + '. ' + link))
  const failures = await ciFailures(wait)
  if (failures.unreadable) blocked(named(run,'la CI está en rojo y no se pudieron leer ' + failures.unreadable +
    ', así que no se corrige nada. ' + link))
  const inherited = failures.inherited.length ?
    'Fallan también en la rama base (heredados): ' + names(failures.inherited) + '. ' : ''
  if (!failures.failed.length) blocked(named(run,'la CI está en rojo y no hay un fallo propio del PR que corregir. ' +
    inherited + link))
  if (inherited) say(inherited)
  if (!ownSnapshot(run,previous) || previous.pullRequest?.validated !== wait.sha)
    blocked(named(run,'no se encontró el pedido que publicó ' + wait.sha + '.'))
  return {sha:wait.sha,previous:previous.id,checks:failures.failed}
}

function removeCheckout() {
  if (checkout) {
    const path = checkout
    checkout = undefined
    try {
      git(['worktree','remove','--force',path])
    } catch { /* Git reports it as a leftover worktree. */ }
  }
  if (folder) rmSync(folder,{recursive:true,force:true})
  folder = undefined
}

async function stopCore() {
  if (!running || running.closed) return
  running.child.kill('SIGTERM')
  await running.done
}

let stopping = false
async function interrupt() {
  if (stopping) return
  stopping = true
  await stopCore()
  await closePrevious(await readSnapshot(state,task).catch(fallback('factory snapshot read', null))).catch(fallback('factory previous stage'))
  removeCheckout()
  process.exit(143)
}
process.on('SIGTERM',interrupt)
process.on('SIGINT',interrupt)

async function stage() {
  const run = await readRun()
  requireEvidence(run)
  // Nothing of the core is needed to report a CI that ended well or never ended.
  const resumed = run.ciResume && run.ciWait?.all
  const ci = resumed ? await afterCi(run,await readSnapshot(state,task).catch(() => null)) : undefined
  if (ci === null) return
  // The core reads the project's limit from the environment. Without one, what this process inherited stays.
  const minFreeGb = (await readWorkflow(state)).taskLimits?.minFreeGb
  if (minFreeGb !== undefined) process.env.CREW_MIN_FREE_GB = String(minFreeGb)
  try { requireDiskSpace(envMinFreeGb(),[cwd,tmpdir()]) }
  catch (error) { blocked(error.message) }
  let policy, plan = run.plan
  try {
    policy = await factoryPolicy(state,run.factoryRepository,task,{pullRequest:Boolean(run.pullRequest)})
    if (run.pullRequest) policy.task.context = flowContext(run,policy.task.context)
    if (run.adapter === 'etendo' || run.factoryRepository !== undefined) {
      const target = await etendoFactoryTarget(dirname(state),task,run.factoryRepository)
      if (target.cwd !== cwd) blocked('El checkout de Factory del ticket cambió antes del despacho.')
      const {context,includesTicketFiles} = await ticketContext(target.worktree,policy.task.context)
      policy.task.context = context
      if (includesTicketFiles) policy.task.compressContext = false
      if (plan) {
        const planPath = await realpath(resolve(target.worktree,plan))
        if (!within(cwd,planPath)) blocked('El plan aprobado debe estar dentro del repositorio seleccionado para Factory.')
        plan = relative(cwd,planPath)
      }
    }
  } catch (error) { blocked(error.message) }
  if (followsPlan(run) && run.stagePlan) {
    const context = [policy.task.context,inlineStagePlan(run)].filter(Boolean).join('\n\n')
    // The core's limit for the reference context.
    if (Buffer.byteLength(context) <= 12000) Object.assign(policy.task,{context,compressContext:false})
    else planPointer = pointedStagePlan(run)
  }
  try {
    policy.task.rolePrompts = await factoryRolePrompts(state,policy.task.rolePrompts)
  } catch (error) { blocked('Instrucciones de Crew Factory inválidas: ' + error.message) }
  let top
  try { top = await realpath(git(['rev-parse','--show-toplevel']).trim()) } catch { /* Not a repository. */ }
  if (top !== cwd) blocked('Crew Factory necesita que el proyecto sea la raíz de un repositorio Git.')
  const previous = await readSnapshot(state,task).catch(() => null)
  await closePrevious(previous)
  await clearDecision(state,task)
  const applied = ownSnapshot(run,previous) ? previous.applied ?? [] : []
  // A pull request starts from its own head in a worktree of the core. This directory is neither read nor changed.
  const base = run.pullRequest ? undefined : await snapshotCommit(applied,plan)
  // A directory with changes of an earlier attempt or of the person is not the unchanged base. What the feed already
  // verified is reused.
  const checks = base && !applied.length && base === git(['rev-parse','--verify','HEAD^{commit}']).trim() && baseChecksOf(policy)
  if (checks) {
    const name = run.factoryRepository ?? 'project'
    const verdict = await ensureBaseChecks({state,name,source:cwd,commit:base,checks,task})
    if (!verdict.ok) blocked(baseChecksFailed + describeFailure(verdict,name,400) +
      ' Corrige la base y reintenta, o pon "baseChecks": "off" en .crew/factory.json si solo pueden pasar con el cambio.')
  }
  folder = await mkdtemp(join(await realpath(tmpdir()),'crew-factory-stage-'))
  // The core reads the policy checked above, whatever happens to the project's file meanwhile.
  const pinned = join(folder,'policy.json')
  await writeFile(pinned,JSON.stringify(policy),{mode:0o600})
  if (base) {
    checkout = join(folder,'checkout')
    git(['worktree','add','--detach','--quiet',checkout,base])
  }
  const id = 'flow-' + createHash('sha256').update(task).digest('hex').slice(0,8) + '-' + run.jobId
  const unsettled = () => !run.pullRequest && (applied.length > 0 || Boolean(git(['status','--porcelain','--untracked-files=no']).trim()))
  const ciFailure = ci ? join(folder,'ci-failure.json') : undefined
  if (ci) await writeFile(ciFailure,JSON.stringify(ci),{mode:0o600})
  const {row,publish} = await follow(run,id,applied,pinned,plan,policy.task.workflow.mode === 'auto',unsettled,ciFailure)
  if (!run.pullRequest && !row.noChange) await apply(id)
  const {task:_,time:__,settled:___,...fields} = row
  await publish({...fields,finished:true,applied:run.pullRequest ? applied : [...new Set([...applied,...row.changedFiles ?? []])]})
  const files = row.changedFiles?.length ? row.changedFiles.join(', ') : 'ninguno'
  let summary
  if (row.noChange) {
    summary = ('Crew Factory · ' + (row.title ?? id) + '. No hubo ningún cambio: una persona aceptó que no hacía falta. Evidencia: ' +
      row.noChange.evidence).replace(/\s+/g,' ')
  } else if (!run.pullRequest) {
    summary = ('Crew Factory · ' + (row.title ?? id) + '. Archivos: ' + files).replace(/\s+/g,' ').slice(0,700) +
      '. Pasó los controles y la revisión. El cambio quedó sin confirmar en el directorio.'
  } else {
    // Approved fixes that are not on the branch leave the pull request as it was: a later stage must not take it as good.
    if (!row.pullRequest.validated) blocked(named(run,'las correcciones aprobadas no se publicaron porque push está ' +
      'desactivado. Revísalas con crew patch ' + id + '.'))
    summary = 'PR #' + run.pullRequest + (row.pullRequest.pushed
      ? ' corregido y publicado. Archivos: ' + files.replace(/\s+/g,' ').slice(0,600) + '.' +
        (row.pullRequest.prePush === 'ci' ? ' El hook pre-push no se ejecutó: se delegó al CI del PR.' : '')
      : ' validado sin cambios.') + ' ' + row.pullRequest.url
  }
  // Checks that pass here again say nothing about a CI that is still red.
  if (ci && !row.pullRequest?.pushed) blocked(named(run,'la corrección no publicó un commit nuevo y la CI sigue en rojo en ' +
    ci.sha + '. ' + row.pullRequest.url))
  say(summary)
  const waitFor = row.pullRequest?.pushed && policy.task.pullRequest?.ci
  if (waitFor) {
    const repo = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\//.exec(row.pullRequest.url)?.[1]
    // The flow waits with no process of this stage alive, and runs it again with the result.
    console.log('CREW_WAIT_CI: ' + JSON.stringify({repo,pr:run.pullRequest,sha:row.pullRequest.validated,
      all:waitFor.requiredChecks ?? [],minutes:waitFor.minutes}))
    return finish('WAIT_CI')
  }
  // Nothing was checked or reviewed, so no evidence is claimed. Crew closes the flow on the person's decision.
  if (!row.noChange) claimEvidence(run,summary)
  finish('OK')
}

try {
  await stage()
} catch (error) {
  if (!stopping) {
    await stopCore()
    say(error instanceof Blocked ? error.message : 'La etapa de Crew Factory falló: ' + String(error.message).split('\n')[0])
    finish('BLOCKED')
  }
} finally {
  if (!stopping) removeCheckout()
}
