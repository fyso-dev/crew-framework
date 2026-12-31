// One pass of the pull request feed: it takes the owner's board cards and starts at most one validation of an open
// pull request. It judges nothing about the pull request: Factory does, and a person approves and merges.
import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {constants} from 'node:fs'
import {access, lstat, mkdir, open, readdir, realpath} from 'node:fs/promises'
import {delimiter, dirname, isAbsolute, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'

import {fetchBoardItems, fetchDeliveryPullRequest} from './board-source.mjs'
import {designMessage} from './design-messages.mjs'
import {etendoFactoryTarget, factoryPolicy, factoryRepositories} from './factory-target.mjs'
import {factoryActivity, ownSnapshot, readSnapshot} from './factory-state.mjs'
import {flowSpec, flowTemplates, flowViews} from './flows.mjs'
import {writeJson} from './operator.mjs'
import {startEtendoTicket} from './start-ticket.mjs'
import {flowReason} from './ticket-status.mjs'

const loginPattern = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i
const repositoryPattern = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/i
const ticketKeys = /(?<![A-Za-z0-9])ETP-[0-9]+(?![0-9])/gi

const home = state => join(state,'pr-feed')
const statePath = state => join(home(state),'state.json')
const lastPath = state => join(home(state),'last.json')
const noticesPath = state => join(home(state),'notices.json')

// How long a run may show no progress before a person is told that nobody seems to be running it. Only Crew moves it
// out of the first three. A running stage can be quiet for long inside one check.
const stalledAfter = {starting:30,queued:30,advancing:30,running:180}
const failurePrefix = 'failure:'

// Reasons can quote agents and GitHub, and they reach a terminal and a notification.
const inert = text => String(text ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu,' ').trim().slice(0,300)

const record = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const exactly = (value, keys) => record(value) && Object.keys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value,key))
const line = value => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 100 &&
  !/["\x00-\x1f\x7f]/.test(value)

/** The parsed file, or undefined without one. A link or anything that is not a regular file is refused. */
async function readPrivate(path) {
  let file
  try {
    file = await open(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await file.stat()
    if (!info.isFile() || info.size > 4 * 1024 * 1024) throw Error('Archivo no admitido: ' + path)
    return JSON.parse(await file.readFile('utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    if (error.code === 'ELOOP') throw Error('No se admite un enlace simbólico: ' + path)
    if (error instanceof SyntaxError) throw Error('JSON inválido: ' + path)
    throw error
  } finally { await file?.close() }
}

async function refuseLink(path, directory = false) {
  const info = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (info && (directory ? !info.isDirectory() : !info.isFile())) throw Error('No se admite un enlace simbólico: ' + path)
}

async function save(state, path, value) {
  await refuseLink(home(state),true)
  await refuseLink(path)
  await writeJson(path,value)
}

const invalid = what => { throw Error('.crew/pr-feed.json no es válido: ' + what) }

export async function readFeedConfig(state) {
  const config = await readPrivate(join(state,'pr-feed.json'))
  if (config === undefined) throw Error('Falta .crew/pr-feed.json')
  if (!exactly(config,['project','statuses','assignee','flow','repositories']))
    invalid('debe tener exactamente project, statuses, assignee, flow y repositories')
  const {project,statuses,assignee,flow,repositories} = config
  if (!exactly(project,['owner','number']) || !loginPattern.test(project.owner) ||
      !Number.isSafeInteger(project.number) || project.number < 1) invalid('project necesita owner y number')
  if (!Array.isArray(statuses) || !statuses.length || !statuses.every(line) || new Set(statuses).size !== statuses.length)
    invalid('statuses debe listar columnas distintas, sin comillas')
  if (typeof assignee !== 'string' || !loginPattern.test(assignee)) invalid('assignee debe ser un usuario de GitHub')
  if (!line(flow)) invalid('flow debe nombrar un flujo')
  const names = record(repositories) ? Object.keys(repositories) : []
  if (!names.length || new Set(names.map(name => name.toLowerCase())).size !== names.length ||
      !names.every(name => repositoryPattern.test(name) && Object.hasOwn(factoryRepositories,repositories[name])))
    invalid('repositories debe asociar propietario/repo con uno de: ' + Object.keys(factoryRepositories).join(', '))
  return config
}

// Checked against what a start will use. A repository mapped to the policy of another one would validate a different
// pull request, and do it again on every pass.
async function checkSetup(state, {flow,repositories}) {
  if (!Object.hasOwn(await flowTemplates(state),flow)) invalid('el proyecto no tiene el flujo ' + flow)
  const {steps,plan} = await flowSpec(state,flow)
  if (plan || steps.length !== 1 || steps[0].engine !== 'factory')
    invalid('el flujo ' + flow + ' no puede validar un PR: necesita exactamente una etapa con engine factory')
  for (const [repository,name] of Object.entries(repositories)) {
    const {task} = await factoryPolicy(state,name,undefined,{pullRequest:true})
    const target = String(task.pullRequest.repository)
    if (target.toLowerCase() !== repository.toLowerCase())
      invalid(`repositories asocia ${repository} con ${name}, pero su política de pull request en ` +
        `.crew/factory.json es de ${inert(target)}`)
  }
}

async function readState(state) {
  await refuseLink(home(state),true)
  const data = await readPrivate(statePath(state))
  if (data === undefined) return {version:1,active:null,handled:{}}
  const {active,stuck} = record(data) ? data : {}
  const about = value => record(value) && typeof value.repository === 'string' && Number.isSafeInteger(value.number) &&
    typeof value.ticket === 'string'
  if (data?.version !== 1 || !record(data.handled) || (active !== null && !about(active)) ||
      (stuck !== undefined && !about(stuck)) || (data.deferred !== undefined && !Array.isArray(data.deferred)))
    throw Error('.crew/pr-feed/state.json está dañado: revísalo o bórralo')
  return data
}

// A SQLite transaction is released by the system even if the process dies. A held one is not waited for.
async function lockPass(state) {
  const path = join(home(state),'lock.sqlite')
  await refuseLink(home(state),true)
  await mkdir(home(state),{mode:0o700,recursive:true})
  await (await open(path,'wx',0o600).catch(error => { if (error.code !== 'EEXIST') throw error }))?.close()
  await refuseLink(path)
  const {DatabaseSync} = await import('node:sqlite')
  const db = new DatabaseSync(path)
  try { db.exec('BEGIN IMMEDIATE') } catch (error) {
    db.close()
    if (error.errcode === 5 || error.errcode === 6) return null
    throw error
  }
  return () => db.close()
}

// Off only when the switch is absent or says so. One that cannot be read counts as on, and somebody has to repair it.
async function autopilot(state) {
  try {
    const data = await readPrivate(join(state,'autopilot','switch.json'))
    return data !== undefined && data?.enabled !== false ? 'on' : 'off'
  } catch { return 'unreadable' }
}

const identity = run => run.dagu?.runId ?? run.sessionId
const unfinished = run => run.status !== 'completed'
const waitsForPerson = run => ['approval','blocked','waiting-human'].includes(run.status) ||
  Boolean(run.factory?.decisions?.includes('resume'))
const pullUrl = (repository, number) => `https://github.com/${repository}/pull/${number}`

/** What Factory recorded for this run on this pull request, or {} when the record is of another run or another one. */
async function factoryRecord(state, run, repository, number) {
  const snapshot = await readSnapshot(state,run.task).catch(() => null)
  const pull = ownSnapshot(run,snapshot) ? snapshot.pullRequest : undefined
  return pull?.number === number && String(pull.url).toLowerCase() === pullUrl(repository,number).toLowerCase()
    ? pull : {}
}

/** The minutes allowed to a run that has gone longer than that without any progress, or 0. */
async function stalled(state, run, now) {
  const minutes = stalledAfter[run.status]
  const quiet = since => now - since >= minutes * 60_000
  if (!minutes || !quiet(Date.parse(run.updatedAt))) return 0
  return quiet(await factoryActivity(state,run)) ? minutes : 0
}

/** The run an interrupted start left, even one that was discarded or replaced before this pass. */
async function interrupted(state, runs, {repository,number,ticket,previous,startedAt}, factoryRepository) {
  const ended = []
  for (const folder of ['completed','discarded']) {
    const directory = join(state,'flows',folder)
    const files = await readdir(directory).catch(error => { if (error.code !== 'ENOENT') throw error; return [] })
    for (const file of files)
      if (file.startsWith(ticket + '-') && file.endsWith('.json') && !file.endsWith('.design.json'))
        ended.push(await readPrivate(join(directory,file)))
  }
  return [...runs,...ended].find(run => run?.task === ticket && run.pullRequest === number && identity(run) !== previous &&
    run.factoryRepository === factoryRepository && run.createdAt >= startedAt)
}

/**
 * What became of the run the feed started, from the run's own records and never from what an agent wrote:
 * {run} while it is unfinished, {outcome, head} once it ended, or null when nothing is left of it.
 */
async function settle(state, active, runs) {
  let run = runs.find(item => item.task === active.ticket && identity(item) === active.runId)
  if (run && unfinished(run)) return {run}
  let discarded = false
  if (!run) {
    const name = active.ticket + '-' + active.runId + '.json'
    run = await readPrivate(join(state,'flows','completed',name))
    if (!run) {
      run = await readPrivate(join(state,'flows','discarded',name))
      if (!run) return null
      discarded = true
    }
  }
  const pull = await factoryRecord(state,run,active.repository,active.number)
  // A pushed correction is the head now, however the run ended.
  const published = Boolean(pull.pushed && pull.validated)
  const outcome = discarded ? 'rejected' : published ? 'published' : pull.validated ? 'validated' : 'blocked'
  return {outcome,head:pull.validated ?? pull.head ?? active.head}
}

const handledReasons = {
  validated:'este commit ya se validó', published:'este commit es la corrección que publicó Crew',
  blocked:'la validación de este commit quedó bloqueada', rejected:'una persona rechazó la validación de este commit',
}

/**
 * A start that failed on the way holds the whole feed: another pull request would most likely fail the same way and
 * leave one more partial worktree. It is over once the worktree is usable or gone, or the pull request moved on.
 */
async function stillStuck(workspace, stuck, repository, cards) {
  const listed = cards.flatMap(card => card.prs)
    .find(pr => pr.number === stuck.number && pr.repo.toLowerCase() === stuck.repository.toLowerCase())
  if (!repository || listed?.state !== 'OPEN' || listed.head !== stuck.head) return false
  if (!await lstat(join(workspace,'worktrees',stuck.ticket)).catch(() => null)) return false
  return !await etendoFactoryTarget(workspace,stuck.ticket,repository).catch(() => null)
}

async function selectAndStart({config,workspace,state,dryRun,env,readBoard,readPullRequest,start,now},data,runs,skipped) {
  const repositories = new Map(Object.entries(config.repositories).map(([name,target]) => [name.toLowerCase(),target]))
  const assignee = config.assignee.toLowerCase()
  const eligible = card => card?.type === 'Issue' && config.statuses.includes(card.status) && card.assignees.includes(assignee)
  const cards = (await readBoard(config)).filter(eligible)
    .sort((a,b) => config.statuses.indexOf(a.status) - config.statuses.indexOf(b.status) || a.position - b.position)
  if (data.stuck) {
    const {repository,number,ticket,reason} = data.stuck
    if (await stillStuck(workspace,data.stuck,repositories.get(repository.toLowerCase()),cards))
      return {result:'needs-person',pullRequest:{repository,number,url:pullUrl(repository,number)},ticket,reason,stuck:true}
    delete data.stuck
  }
  const seen = new Set(), refused = []
  let second
  // One whose start failed goes after the others, the oldest failure first: its ticket alone may be broken, and a pass
  // makes one start, so it would keep every other one waiting.
  const mark = (pr, head) => `${pr.repo.toLowerCase()}#${pr.number}@${head}`
  const rank = ({pr}) => (data.deferred?.indexOf(mark(pr,pr.head)) ?? -1) + 1
  const candidates = cards.flatMap(card => card.prs.map(pr => ({card,pr}))).sort((a,b) => rank(a) - rank(b))
  for (const {card,pr} of candidates) {
    const key = `${pr.repo.toLowerCase()}#${pr.number}`
    if (seen.has(key)) continue
    seen.add(key)
    const drop = reason => { skipped.push({url:pr.url,reason:inert(reason)}) }
    const handled = head => data.handled[key]?.head === head && handledReasons[data.handled[key].outcome]
    const closed = pull => pull.state === 'MERGED' ? 'ya está fusionado' : pull.state !== 'OPEN' ? 'está cerrado'
      : pull.draft ? 'es un borrador' : pull.crossRepository ? 'viene de un fork' : ''
    const repository = repositories.get(pr.repo.toLowerCase())
    const early = closed(pr) || (!repository && 'su repositorio no está en .crew/pr-feed.json') || handled(pr.head)
    if (early) { drop(early); continue }

    const reference = {repo:pr.repo,number:pr.number,key}
    const found = await readPullRequest(reference)
    const keys = [...new Set([...(found.headBranch ?? '').matchAll(ticketKeys),...(found.title ?? '').matchAll(ticketKeys)]
      .map(match => match[0].toUpperCase()))]
    if (closed(found) || handled(found.head)) { drop(closed(found) || handled(found.head)); continue }
    if (keys.length !== 1) {
      drop(keys.length ? 'la rama y el título nombran varias tareas: ' + keys.join(', ')
        : 'ni la rama ni el título nombran una tarea ETP')
      continue
    }
    const ticket = keys[0]
    const prior = runs.find(run => run.task === ticket)
    if (prior && unfinished(prior)) { drop(ticket + ' ya tiene un flujo sin terminar'); continue }

    // A person may have validated this head with `crew start --pull-request`, and that is not repeated either.
    const byHand = prior ? await factoryRecord(state,prior,pr.repo,pr.number) : {}
    if (byHand.validated === found.head) {
      data.handled[key] = {head:found.head,outcome:byHand.pushed ? 'published' : 'validated',runId:identity(prior),
        at:new Date(now()).toISOString()}
      drop(handled(found.head))
      continue
    }

    // The owner or the author can act while the pass reads, so both are read again. The board costs many requests:
    // it is read once more before the first start, and a refusal is quick enough for later cards to use that read.
    second ??= await readBoard(config)
    const fresh = second.find(item => item.id === card.id)
    if (!eligible(fresh) || fresh.status !== card.status || !fresh.prs.some(item => item.url === pr.url)) {
      drop('la tarjeta cambió mientras se elegía')
      continue
    }
    const again = await readPullRequest(reference)
    if (again.head !== found.head || closed(again)) { drop('el PR cambió mientras se elegía'); continue }

    const pullRequest = {repository:pr.repo,number:pr.number,url:pullUrl(pr.repo,pr.number)}
    if (dryRun) return {result:'started',pullRequest,ticket}
    // The intent comes first: if the process dies during the start, the next pass looks for its run.
    const active = {repository:pr.repo,number:pr.number,head:found.head,ticket,startedAt:new Date(now()).toISOString(),
      ...(prior ? {previous:identity(prior)} : {})}
    await save(state,statePath(state),{...data,active})
    let started, refusal, reached = false
    try {
      started = await start({workspace,state,ticket,flow:config.flow,repository,pullRequest:pr.number,
        replaceCompleted:true,onWorktree:() => { reached = true },env})
      // Without a run, as when the worktree could not be created, nothing started.
      if (!identity(started) || identity(started) === active.previous) refusal = started.reason ?? started.stateLabel
    } catch (error) { refusal = designMessage(error.message,'') || error.message }
    const others = (data.deferred ?? []).filter(item => item !== mark(pr,found.head))
    if (refusal !== undefined && reached) {
      data.stuck = {repository:pr.repo,number:pr.number,head:found.head,ticket,reason:inert(refusal)}
      data.deferred = [...others,mark(pr,found.head)].slice(-50)
      await save(state,statePath(state),{...data,active:null})
      return {result:'failed',pullRequest,ticket,reason:data.stuck.reason,stuck:true}
    }
    if (refusal !== undefined) {
      refused.push({url:pr.url,reason:inert(refusal)})
      drop('Crew no lo inició: ' + refusal)
      await save(state,statePath(state),{...data,active:null})
      continue
    }
    data.active = {...active,runId:identity(started)}
    if (data.deferred) data.deferred = others
    await save(state,statePath(state),data)
    return {result:'started',pullRequest,ticket}
  }
  return refused.length ? {result:'refused',count:refused.length,reason:refused[0].reason,refused} : {result:'nothing'}
}

// One run of the feed at a time: follow it up, and only when none is left start the next.
async function advance(input, data, skipped) {
  const {state,config,now} = input
  const runs = await flowViews(state)
  if (data.active && !data.active.runId) {
    // An intent whose pass died. The run is ours if it appeared for this pull request since then.
    const name = Object.entries(config.repositories)
      .find(([name]) => name.toLowerCase() === data.active.repository.toLowerCase())?.[1]
    const run = await interrupted(state,runs,data.active,name)
    data.active = run ? {...data.active,runId:identity(run)} : null
  }
  if (data.active) {
    const {repository,number,ticket,runId} = data.active
    const pullRequest = {repository,number,url:pullUrl(repository,number)}
    const end = await settle(state,data.active,runs)
    if (end?.run) {
      const {run} = end
      if (!waitsForPerson(run)) {
        const minutes = await stalled(state,run,now())
        if (!minutes) return {result:'in-progress',pullRequest,ticket}
        return {result:'needs-person',pullRequest,ticket,attemptId:run.attemptId,reason:'no avanza desde hace más de ' +
          (minutes < 60 ? minutes + ' minutos' : minutes / 60 + ' horas') + ': comprueba que Crew esté abierto'}
      }
      const reason = run.status === 'approval' ? 'espera la aprobación del plan'
        : run.status === 'waiting-human' ? 'espera una respuesta'
        : inert(run.factory?.reason || flowReason(run.reason ?? '')) || 'está detenido'
      // The attempt and what Factory shows tell a new wait from the one already announced.
      return {result:'needs-person',pullRequest,ticket,reason,attemptId:run.attemptId,digest:run.factory?.digest}
    }
    if (end) {
      data.handled[`${repository.toLowerCase()}#${number}`] =
        {head:end.head,outcome:end.outcome,runId,at:new Date(now()).toISOString()}
      // Kept until a pass gets to its end: a start writes the state before GitHub is read again.
      data.unsaid = {outcome:end.outcome,pullRequest,ticket}
    }
    data.active = null
  }
  return selectAndStart(input,data,runs,skipped)
}

async function pass(input) {
  const {state,dryRun} = input
  const switched = await autopilot(state)
  if (switched !== 'off') return {result:'autopilot-on',
    ...(switched === 'unreadable' ? {reason:'no se puede leer .crew/autopilot/switch.json: corrígelo o bórralo'} : {})}
  const data = await readState(state)
  const stored = JSON.stringify(data)
  const skipped = []
  const done = await advance(input,data,skipped)
  const settled = data.unsaid
  delete data.unsaid
  // Written only after GitHub answered, so a failed read keeps the state as it was.
  if (!dryRun && JSON.stringify(data) !== stored) await save(state,statePath(state),data)
  return {...done,...(settled ? {settled} : {}),skipped}
}

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const lastSaid = async state => {
  await refuseLink(home(state),true)
  return (await readPrivate(lastPath(state)).catch(() => undefined)) ?? {}
}

// What was shown is kept apart from what a pass said: a manual pass shows nothing, and a notification can fail.
async function readNotices(state) {
  await refuseLink(home(state),true)
  const data = await readPrivate(noticesPath(state)).catch(() => undefined)
  return {told:Array.isArray(data?.told) ? data.told : [],pending:Array.isArray(data?.pending) ? data.pending : []}
}

/** The name under which what waits for a person is shown once, or null when nothing waits. */
function situation(pass, stuck) {
  // The failure and the passes that then wait on it are one situation.
  if (stuck) return digest(['stuck',pass.pullRequest.url,pass.ticket,pass.reason])
  if (pass.result === 'needs-person')
    return digest([pass.result,pass.pullRequest.url,pass.ticket,pass.reason,pass.attemptId,pass.digest])
  // Only what was refused: an unrelated draft coming or going changes nothing.
  if (pass.result === 'refused')
    return digest([pass.result,pass.refused.map(({url,reason}) => url + ' ' + reason).sort()])
  return pass.result === 'autopilot-on' && pass.reason ? digest([pass.result,pass.reason]) : null
}

/**
 * The sentences due, and their delivery when `notify` is given; it answers whether one was shown. An ending waits in a
 * queue, as no later pass sees it again. What waits for a person is due on every pass until it was shown, and is
 * forgotten by a pass that finds nothing waiting.
 */
async function deliver(state, pass, stuck, notify) {
  const notices = await readNotices(state)
  const before = JSON.stringify(notices)
  const ending = pass.settled && pass.settled.outcome !== 'rejected' && endings[pass.settled.outcome](pass.settled)
  if (ending && !notices.pending.includes(ending)) notices.pending = [...notices.pending,ending].slice(-20)
  const id = situation(pass,stuck)
  // A pass that completed ended any failure, so the same one is told again if it comes back.
  notices.told = id ? notices.told.filter(item => !item.startsWith(failurePrefix)) : []
  const due = id && !notices.told.includes(id) ? sentences[pass.result](pass) : null
  const news = [...notices.pending,...(due ? [due] : [])]
  // Queued on disk before the first notification.
  if (JSON.stringify(notices) !== before) await save(state,noticesPath(state),notices)
  if (!notify) return news
  for (const text of news) {
    if (!await notify(text)) continue
    if (text === due) notices.told = [...notices.told,id].slice(-50)
    else notices.pending = notices.pending.filter(item => item !== text)
    await save(state,noticesPath(state),notices)
  }
  return news
}

/** Records a failed pass, so that the next good one counts as changed, and shows the failure once. */
export async function noteFailure(state, message, notify) {
  await save(state,lastPath(state),{failure:message})
  if (!notify) return
  const notices = await readNotices(state)
  const id = failurePrefix + digest(message)
  if (!notices.told.includes(id) && await notify(message))
    await save(state,noticesPath(state),{...notices,told:[...notices.told,id].slice(-50)})
}

/**
 * result: busy, autopilot-on, in-progress, needs-person, started, failed, refused or nothing. `settled` says how the
 * previous run of the feed ended, when this pass saw it end. A failure to read GitHub or a setting throws.
 */
export async function runFeed({workspace, state, dryRun = false, env = process.env, readBoard, readPullRequest,
  start = startEtendoTicket, now = Date.now, notify}) {
  workspace = await realpath(workspace)
  if (await realpath(state) !== join(workspace,'.crew')) throw Error('El estado debe ser la carpeta .crew del proyecto')
  state = join(workspace,'.crew')
  const config = await readFeedConfig(state)
  await checkSetup(state,config)
  readBoard ??= ({project,assignee,statuses}) =>
    fetchBoardItems({workspace,config:{...project,assignee},includeClosed:true,statuses})
  readPullRequest ??= reference => fetchDeliveryPullRequest({workspace,reference,timeout:15_000})
  // A dry run creates nothing, not even the lock.
  const release = dryRun ? () => {} : await lockPass(state)
  if (!release) return {result:'busy',needsPerson:false,skipped:[],changed:false,news:[]}
  try {
    const done = await pass({config,workspace,state,dryRun,env,readBoard,readPullRequest,start,now})
    const result = {skipped:[],...done,...(dryRun ? {dryRun} : {}),
      needsPerson:['needs-person','failed','refused'].includes(done.result) || done.settled?.outcome === 'blocked' ||
        (done.result === 'autopilot-on' && Boolean(done.reason))}
    const {stuck} = result
    delete result.stuck
    const said = digest(stuck ? ['stuck',result.pullRequest.url,result.ticket,result.reason]
      : [result.result,result.pullRequest?.url,result.ticket,result.count,result.reason,result.attemptId,result.digest,
        result.skipped,result.settled])
    // A start and an ending are news even when an earlier pass used the same words.
    result.changed = result.result === 'started' || Boolean(result.settled) || (await lastSaid(state)).pass !== said
    if (!dryRun && result.changed) await save(state,lastPath(state),{pass:said})
    result.news = dryRun ? [] : await deliver(state,result,stuck,notify)
    return result
  } finally { release() }
}

const named = ({pullRequest,ticket}) => `PR ${pullRequest.repository}#${pullRequest.number} (${ticket})`
const endings = {
  validated:run => named(run) + ' validado sin cambios.',
  published:run => named(run) + ' corregido y publicado.',
  rejected:run => named(run) + ' descartado: no se vuelve a validar hasta que tenga commits nuevos.',
  blocked:run => named(run) + ' terminó sin un registro de validación de Factory: revisa la ejecución en Crew.',
}
const sentences = {
  busy:() => 'Otra pasada está en curso.',
  'autopilot-on':({reason}) => reason ? 'No se inicia nada: ' + reason + '.'
    : 'El piloto automático está activado: no se inicia nada.',
  'in-progress':pass => 'Validación en curso: ' + named(pass) + '.',
  'needs-person':pass => 'Requiere tu atención: ' + named(pass) + ': ' + pass.reason.replace(/\.?$/,'.'),
  failed:pass => 'La pasada falló: no se pudo iniciar la validación de ' + named(pass) + ': ' +
    pass.reason.replace(/\.?$/,'.'),
  refused:({count,reason}) => (count === 1 ? '1 PR no se pudo iniciar: '
    : count + ' PRs no se pudieron iniciar. El primer motivo: ') + reason.replace(/\.?$/,'.'),
  started:pass => (pass.dryRun ? 'Se iniciaría la validación de ' : 'Validación iniciada: ') + named(pass) + '.',
  nothing:() => 'No hay PRs para validar.',
}

/** One line per relevant change. A pass that repeats the previous one prints one short line. */
export function describeFeed(pass) {
  // A failed pass says why even when it repeats: it ends with an error.
  if (!pass.changed && !pass.dryRun && !['busy','failed'].includes(pass.result))
    return ['Sin cambios desde la pasada anterior.']
  return [
    pass.settled && endings[pass.settled.outcome](pass.settled),
    sentences[pass.result](pass),
    ...pass.skipped.map(({url,reason}) => 'Omitido ' + url + ': ' + reason.replace(/\.?$/,'.')),
  ].filter(Boolean)
}

const usage = 'Usage: crew pr-feed [--state-root <path>] [--dry-run] [--json] [--notify] | ' +
  'crew pr-feed [--state-root <path>] --print-dag'

// Dagu has no name field here: it takes the one of the file.
export async function feedDag({workspace, env = process.env}) {
  const paths = (env.PATH ?? '').split(delimiter).filter(isAbsolute)
  const find = async name => {
    for (const directory of paths) {
      const path = join(directory,name)
      if (await access(path,constants.X_OK).then(() => true,() => false)) return path
    }
    throw Error('No se encontró ' + name + ' en el PATH')
  }
  const node = process.execPath, cli = fileURLToPath(new URL('../crew.mjs',import.meta.url))
  const needed = [dirname(node),dirname(await find('gh')),dirname(await find('git'))]
  workspace = await realpath(workspace)
  // Dagu expands $ and backticks in a definition, and a control character would not survive it.
  const expanded = value => /[$`\x00-\x1f\x7f]/.test(value)
  const unsafe = [node,cli,workspace,...needed].find(expanded)
  if (unsafe) throw Error('Dagu cambiaría esta ruta, que tiene $, comillas invertidas o caracteres de control: ' + inert(unsafe))
  // The rest of the PATH stays for what bin/worktree runs.
  const path = [...new Set([...needed,...paths.filter(entry => !expanded(entry))])].join(delimiter)
  const quoted = JSON.stringify
  return [
    '# Guarda este archivo como crew-pr-feed.yaml en la carpeta de DAGs de tu Dagu.',
    'schedule: "*/10 * * * *"',
    'overlap_policy: skip',
    'env:',
    '  - PATH: ' + quoted(path),
    'steps:',
    '  - name: pr-feed',
    '    action: exec',
    '    with:',
    '      command: ' + quoted(node),
    '      args:',
    ...[cli,'pr-feed','--state-root',workspace,'--notify'].map(argument => '        - ' + quoted(argument)),
  ].join('\n')
}

// The text travels as an argument, never as part of the script. Answers whether it was shown.
const show = text => promisify(execFile)('osascript',['-e','on run argv','-e',
  'display notification (item 1 of argv) with title "Crew"','-e','end run',text],{timeout:10_000})
  .then(() => true,() => { console.error('No se pudo mostrar la notificación.'); return false })

const failureText = message => message.startsWith('GitHub board source: ')
  ? 'no se pudo leer GitHub (' + message.slice(21) + ')' : designMessage(message,'') || message

/** `crew pr-feed`. Returns the exit code: 0 for any normal outcome, 1 for a failure. */
export async function prFeedCli(workspace, args, {env = process.env} = {}) {
  const flags = new Set(args)
  if (flags.size !== args.length || args.some(flag => !['--dry-run','--json','--notify','--print-dag'].includes(flag)) ||
      (flags.has('--print-dag') && flags.size !== 1)) {
    console.error(usage)
    return 1
  }
  const dryRun = flags.has('--dry-run'), json = flags.has('--json'), announce = flags.has('--notify') && !dryRun
  const state = join(workspace,'.crew')
  try {
    if (flags.has('--print-dag')) {
      console.log(await feedDag({workspace,env}))
      return 0
    }
    const pass = await runFeed({workspace,state,dryRun,env,...(announce ? {notify:show} : {})})
    const failed = pass.result === 'failed'
    const text = json ? JSON.stringify(pass,null,2) : describeFeed(pass).join('\n')
    if (failed && !json) console.error(text)
    else console.log(text)
    return failed ? 1 : 0
  } catch (error) {
    const reason = inert('La pasada falló: ' + failureText(error.message))
    if (json) console.log(JSON.stringify({result:'error',reason},null,2))
    else console.error(reason)
    if (dryRun || flags.has('--print-dag')) return 1
    // A failure that cannot be recorded is said every time.
    await noteFailure(state,reason,announce && show).catch(() => announce && show(reason))
    return 1
  }
}
