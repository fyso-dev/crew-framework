// One pass of the feed: it takes the owner's board cards and starts at most one Factory run, the validation of an open
// pull request or else the next ticket of the owner's queue. It judges nothing: Factory does, and a person approves.
import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {constants} from 'node:fs'
import {access, lstat, mkdir, open, readdir, realpath} from 'node:fs/promises'
import {freeBytes as volumeFreeBytes} from '../factory/src/disk-space.js'
import {delimiter, dirname, isAbsolute, join, resolve, sep} from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'

import {taskPolicy} from '../factory/src/inbox.js'
import {baseChecksOf, describeFailure, ensureBaseChecks, forgetBaseChecks, knownBaseChecks, originCommit} from './base-checks.mjs'
import {fetchBoardItems, fetchDeliveryPullRequest, fetchOpenPullRequests} from './board-source.mjs'
import {designMessage} from './design-messages.mjs'
import {etendoCheckout, etendoFactoryTarget, factoryPolicy, factoryRepositories} from './factory-target.mjs'
import {factoryActivity, ownSnapshot, readSnapshot} from './factory-state.mjs'
import {flowSpec, flowTemplates, flowViews, otherAtWork, taskBusy} from './flows.mjs'
import {ticketPattern, writeJson} from './operator.mjs'
import {git} from './placement.mjs'
import {repositoryDefinitions} from './repository-plan.mjs'
import {startEtendoTicket} from './start-ticket.mjs'
import {ticketRepoNames} from './ticket-settings.mjs'
import {flowReason} from './ticket-status.mjs'

const loginPattern = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i
const repositoryPattern = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/i
const ticketKeys = /(?<![A-Za-z0-9])ETP-[0-9]+(?![0-9])/gi

const home = state => join(state,'pr-feed')
const statePath = state => join(home(state),'state.json')
const lastPath = state => join(home(state),'last.json')
const noticesPath = state => join(home(state),'notices.json')

// How long a run may show no progress before a person is told that nobody seems to be running it. Only Crew moves it
// out of the first three. A running stage can be quiet for long inside one check. A stop that does not finish may need
// a person to end what is left.
const stalledAfter = {starting:30,queued:30,advancing:30,running:180,stopping:30}
const failurePrefix = 'failure:'
// What a flow takes as its prompt, so a brief is never cut.
const briefLimit = 1800

// Reasons can quote agents and GitHub, and they reach a terminal and a notification.
const inert = text => String(text ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu,' ').trim().slice(0,300)

const record = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const fields = (value, required, optional = []) => record(value) && required.every(key => Object.hasOwn(value,key)) &&
  Object.keys(value).every(key => required.includes(key) || optional.includes(key))
const exactly = (value, keys) => fields(value,keys)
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
  if (!fields(config,['project','statuses','assignee','flow','repositories'],['tickets']))
    invalid('debe tener project, statuses, assignee, flow y repositories, y solo admite además tickets')
  const {project,statuses,assignee,flow,repositories,tickets} = config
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
  if (tickets !== undefined) checkQueue(tickets)
  return config
}

function checkQueue(tickets) {
  if (!fields(tickets,['flow','queue'],['minFreeGb']) || !line(tickets.flow))
    invalid('tickets necesita flow y queue, y solo admite además minFreeGb')
  const {minFreeGb,queue} = tickets
  if (minFreeGb !== undefined && !(Number.isFinite(minFreeGb) && minFreeGb > 0))
    invalid('tickets.minFreeGb debe ser un número de GB mayor que cero')
  const entry = item => exactly(item,['ticket','repository','brief']) &&
    Object.values(item).every(value => typeof value === 'string') && ticketPattern.test(item.ticket) &&
    Object.hasOwn(factoryRepositories,item.repository)
  if (!Array.isArray(queue) || !queue.every(entry) || new Set(queue.map(item => item.ticket)).size !== queue.length)
    invalid('tickets.queue debe listar tareas ETP distintas, cada una con ticket, brief y un repository de: ' +
      Object.keys(factoryRepositories).join(', '))
}

/** The requirements of a queued ticket, from a file the owner keeps inside .crew. */
async function readBrief(workspace, state, brief) {
  const refuse = () => invalid(`el brief ${inert(brief)} debe ser un archivo de texto dentro de .crew, sin enlaces, ` +
    `no vacío y de hasta ${briefLimit} bytes`)
  const path = resolve(workspace,brief)
  if (!path.startsWith(state + sep) || await realpath(path).catch(() => null) !== path) refuse()
  const file = await open(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(refuse)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > briefLimit) refuse()
    return (await file.readFile('utf8')).trim() || refuse()
  } finally { await file.close() }
}

async function factoryStage(state, flow, use) {
  if (!Object.hasOwn(await flowTemplates(state),flow)) invalid('el proyecto no tiene el flujo ' + flow)
  const {steps,plan} = await flowSpec(state,flow)
  const single = steps.length === 1 && steps[0].engine === 'factory'
  if (!single || (use === 'validar un PR' && plan))
    invalid('el flujo ' + flow + ' no puede ' + use + ': necesita exactamente una etapa con engine factory')
}

/** The GitHub repository and base branch the project declares for the Factory repository of a ticket. */
async function targetOf(workspace, state, ticket, repository) {
  const found = (await repositoryDefinitions({workspace,state,task:ticket,etendo:true}))
    .find(row => row.path === factoryRepositories[repository])
  return found ?? invalid(`tickets necesita el repositorio y la rama base de ${repository} en .crew/repositories.json`)
}

// Checked against what a start will use. A repository mapped to the policy of another one would validate a different
// pull request, and do it again on every pass.
async function checkSetup(workspace, state, {flow,repositories,tickets}) {
  await factoryStage(state,flow,'validar un PR')
  for (const [repository,name] of Object.entries(repositories)) {
    const {task} = await factoryPolicy(state,name,undefined,{pullRequest:true})
    const target = String(task.pullRequest.repository)
    if (target.toLowerCase() !== repository.toLowerCase())
      invalid(`repositories asocia ${repository} con ${name}, pero su política de pull request en ` +
        `.crew/factory.json es de ${inert(target)}`)
  }
  if (!tickets) return
  await factoryStage(state,tickets.flow,'ejecutar una tarea')
  for (const {ticket,repository,brief} of tickets.queue) {
    const {task} = await factoryPolicy(state,repository)
    let scope
    try { scope = taskPolicy(task).scope } catch { /* An invalid policy leaves no scope, rejected below. */ }
    if (!scope) invalid(`la política task de ${repository} en .crew/factory.json no es válida o no tiene scope`)
    await readBrief(workspace,state,brief)
    await targetOf(workspace,state,ticket,repository)
  }
}

async function readState(state) {
  await refuseLink(home(state),true)
  const data = await readPrivate(statePath(state))
  if (data === undefined) return {version:1,active:null,handled:{}}
  const {active,stuck} = record(data) ? data : {}
  const about = value => record(value) && typeof value.repository === 'string' && Number.isSafeInteger(value.number) &&
    typeof value.ticket === 'string'
  const queued = value => record(value) && value.kind === 'ticket' && typeof value.ticket === 'string'
  if (data?.version !== 1 || !record(data.handled) || (active !== null && !about(active) && !queued(active)) ||
      (stuck !== undefined && !about(stuck) && !queued(stuck)) || (data.deferred !== undefined && !Array.isArray(data.deferred)) ||
      (data.tickets !== undefined && !record(data.tickets)) ||
      (data.problems !== undefined && !Array.isArray(data.problems?.runs)))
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

/**
 * Asked where the run is reserved, after a worktree that can take minutes. The autopilot reserves there too and takes
 * nothing while another run is at work, so whichever comes first is the only one.
 */
function autopilotGuard(state) {
  const guard = async () => {
    if (await autopilot(state) === 'off') return
    guard.refused = true
    throw Error('El piloto automático se encendió')
  }
  return guard
}

const identity = run => run.dagu?.runId ?? run.sessionId
const unfinished = run => run.status !== 'completed'
const waitsForPerson = run => !run.factory?.queued && ['approval','paused','blocked','waiting-human','stopped'].includes(run.status)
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
  // A stop counts from its request: a new reason renews `updatedAt`, and what still writes after it is not progress.
  if (run.status === 'stopping') return quiet(Date.parse(run.stop?.at) || Date.parse(run.updatedAt)) ? minutes : 0
  if (!minutes || !quiet(Date.parse(run.updatedAt))) return 0
  return quiet(await factoryActivity(state,run)) ? minutes : 0
}

/** The records of a ticket's runs that already ended, as {folder, run}. */
async function endedRuns(state, ticket) {
  const ended = []
  for (const folder of ['completed','discarded']) {
    const directory = join(state,'flows',folder)
    const files = await readdir(directory).catch(error => { if (error.code !== 'ENOENT') throw error; return [] })
    for (const file of files) {
      if (!file.startsWith(ticket + '-') || !file.endsWith('.json') || file.endsWith('.design.json')) continue
      const run = await readPrivate(join(directory,file))
      if (run?.task === ticket) ended.push({folder,run})
    }
  }
  return ended
}

/** The run an interrupted start left, even one that was discarded or replaced before this pass. */
async function interrupted(state, runs, {number,ticket,previous,startedAt}, factoryRepository) {
  const ended = (await endedRuns(state,ticket)).map(item => item.run)
  return [...runs,...ended].find(run => run.task === ticket && run.pullRequest === number && identity(run) !== previous &&
    run.factoryRepository === factoryRepository && run.createdAt >= startedAt)
}

/**
 * What became of the run the feed started, from the run's own records and never from what an agent wrote:
 * {run} while it is unfinished, {outcome, head} once it ended, or null when nothing is left of it.
 */
async function settle(state, active, runs) {
  // A relaunch gives a run a new Dagu id and keeps when it was created, so a run is followed by that too.
  const own = item => item.task === active.ticket && (identity(item) === active.runId ||
    Boolean(active.createdAt) && item.createdAt === active.createdAt)
  let run = runs.find(own), discarded = false
  const listed = Boolean(run)
  if (!run) {
    const name = active.ticket + '-' + active.runId + '.json'
    run = await readPrivate(join(state,'flows','completed',name))
    if (!run) {
      run = await readPrivate(join(state,'flows','discarded',name))
      discarded = Boolean(run)
    }
  }
  // After a relaunch that no pass saw, the record that ended is filed under the new id.
  if (!run) {
    const ended = (await endedRuns(state,active.ticket)).find(item => own(item.run))
    if (!ended) return null
    run = ended.run
    discarded = ended.folder === 'discarded'
  }
  active.runId = identity(run) ?? active.runId
  active.createdAt ??= run.createdAt
  if (listed && unfinished(run)) return {run}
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

const worktreeExists = (workspace, ticket) => lstat(join(workspace,'worktrees',ticket))
  .then(() => true,error => { if (error.code !== 'ENOENT') throw error; return false })

/** The Factory repository a held start would run in again, or undefined once what it was about has moved on. */
function heldTarget(config, stuck, cards) {
  if (stuck.kind === 'ticket') {
    const entry = config.tickets?.queue.find(item => item.ticket === stuck.ticket && item.repository === stuck.repository)
    return entry && !queuedCard(config.assignee,cards,stuck.ticket).reason ? entry.repository : undefined
  }
  const listed = cards.flatMap(card => card.prs)
    .find(pr => pr.number === stuck.number && pr.repo.toLowerCase() === stuck.repository.toLowerCase())
  if (listed?.state !== 'OPEN' || listed.head !== stuck.head) return undefined
  return Object.entries(config.repositories)
    .find(([name]) => name.toLowerCase() === stuck.repository.toLowerCase())?.[1]
}

/**
 * A start that failed on the way holds the whole feed: another one would most likely fail the same way and leave one
 * more partial worktree. It is over once the worktree is usable or gone, or what it was for moved on.
 */
async function stillStuck(workspace, config, stuck, cards) {
  const repository = heldTarget(config,stuck,cards)
  if (!repository || !await worktreeExists(workspace,stuck.ticket)) return false
  return !await etendoFactoryTarget(workspace,stuck.ticket,repository).catch(() => null)
}

/**
 * The source repositories the worktrees of other tickets take this Factory repository from. bin/worktree chooses that
 * checkout from settings Crew is not told about. A folder that cannot run a stage, such as a sparse one, still tells
 * where its repository comes from.
 */
async function sourcesOf(workspace, repository) {
  const names = await readdir(join(workspace,'worktrees'))
    .catch(error => { if (error.code !== 'ENOENT') throw error; return [] })
  const found = new Set()
  for (const ticket of names.filter(name => ticketPattern.test(name))) {
    const target = await etendoCheckout(workspace,ticket,repository).catch(() => null)
    if (target) found.add((await git(target.cwd,['rev-parse','--path-format=absolute','--git-common-dir'])).trim())
  }
  return [...found]
}

/**
 * Where bin/worktree would resume the branch of a ticket from: every repository it prepares, with the source checkout
 * the worktrees of other tickets use and the base the project declares. `cause` names the first that cannot be looked
 * up, which no ticket without a worktree can get past.
 */
async function branchSources(workspace, state, ticket) {
  const definitions = await repositoryDefinitions({workspace,state,task:ticket,etendo:true})
  const sources = []
  for (const [name,path] of Object.entries(factoryRepositories)) {
    const unknown = why => ({cause:'la cola no puede crear worktrees: en ' + name +
      ' no se puede saber si ya hay una rama de la tarea, porque ' + why})
    const base = definitions.find(row => row.path === path)?.base
    if (!base) return unknown('faltan su repositorio y rama base en .crew/repositories.json')
    const found = await sourcesOf(workspace,name)
    if (found.length !== 1) return unknown(found.length ? 'los worktrees de otras tareas son de repositorios distintos'
      : 'no hay un worktree de otra tarea desde el que mirarlo')
    sources.push({name,base,source:found[0]})
  }
  return {sources}
}

/**
 * Why the branch of a ticket in one repository is not one to create its worktree from, or ''. bin/worktree resumes it,
 * local or fetched from origin, and merges the base into it: whatever is there would become part of the run, and
 * somebody's branch would move. It is only read.
 */
async function oldBranch({name,base,source}, ticket) {
  const branch = 'feature/' + ticket
  const ahead = async (...commits) =>
    Number(await git(source,['rev-list','--count',...commits,'--not','refs/remotes/origin/' + base])) > 0
  try {
    const refs = (await git(source,['for-each-ref','--format=%(refname)','refs/heads/' + branch,
      'refs/remotes/origin/' + branch])).split('\n').filter(Boolean)
    if (refs.length && await ahead(...refs)) return 'en ' + name + ' su rama tiene commits que no están en origin/' + base
  } catch { return 'en ' + name + ' no se puede inspeccionar la rama ' + branch }
  // Asked without writing a ref. No answer is not an empty one, and the reason Git gives may quote a credential.
  const unread = () => { throw Error('No se pudo consultar la rama ' + branch + ' en origin de ' + name) }
  const listed = await git(source,['ls-remote','--heads','origin','refs/heads/' + branch],{timeout:15_000}).catch(unread)
  for (const row of listed.split('\n').filter(Boolean)) {
    const [head,ref] = row.split('\t')
    if (!/^[0-9a-f]{40,64}$/.test(head)) unread()
    // A head this checkout does not have cannot be compared, and counts as work too.
    if (ref === 'refs/heads/' + branch && await ahead(head).catch(() => true))
      return 'en ' + name + ' su rama en origin tiene commits que no están en origin/' + base +
        ' o que aún no se han traído'
  }
  return ''
}

/** Why the worktree a ticket already has holds work of its own that a run would take in, or ''. It is only read. */
async function ownWork(workspace, ticket, repository, base) {
  try {
    const {cwd,worktree} = await etendoFactoryTarget(workspace,ticket,repository)
    const read = (...args) => git(cwd,['-c','core.fsmonitor=false',...args])
    // At the root of a worktree Crew itself writes the ticket settings, and the other checkouts sit inside it.
    const expected = cwd === worktree
      ? ['.claude/settings.local.json',...ticketRepoNames.filter(Boolean).map(name => name + '/')] : []
    const changes = (await read('status','--porcelain','--untracked-files=all')).split('\n')
      .filter(change => change && !expected.some(path => change === '?? ' + path))
    if (changes.length) return 'su worktree tiene cambios sin commitear o archivos sin seguimiento'
    const branches = (await read('for-each-ref','--format=%(refname)','refs/heads/feature/' + ticket)).split('\n')
    const ahead = await read('rev-list','--count','HEAD',...branches.filter(Boolean),
      '--not','refs/remotes/origin/' + base)
    return Number(ahead) === 0 ? '' : 'su rama tiene commits que no están en origin/' + base
  } catch { return 'no se puede inspeccionar su worktree' }
}

const startedReasons = {completed:'ya la terminó', blocked:'quedó bloqueada', rejected:'se descartó'}

/** The card of a queued ticket among the eligible ones, and why it cannot start from it. */
function queuedCard(assignee, cards, ticket) {
  const named = cards.filter(card => card.ticket === ticket)
  // A card that only mentions the ticket in its body gives way to one whose title names it.
  const titled = named.filter(card => [...String(card.title).matchAll(ticketKeys)]
    .some(match => match[0].toUpperCase() === ticket))
  const found = titled.length ? titled : named
  if (!found.length) return {reason:`ninguna tarjeta de ${assignee} en las columnas configuradas la nombra`}
  if (found.length > 1) return {reason:'la nombran varias tarjetas: ' + found.map(card => card.url).join(', ')}
  const [card] = found
  const reason = card.state !== 'OPEN' ? 'su tarjeta está cerrada'
    : card.prs.some(pr => pr.state === 'OPEN') ? 'tiene un PR abierto, que sigue la validación de PRs'
      : card.prs.length && card.prs.every(pr => pr.state === 'MERGED') ? 'todos sus PRs están fusionados' : ''
  return {card,reason}
}

const pullMark = (pr, head) => `${pr.repo.toLowerCase()}#${pr.number}@${head}`
const ticketMark = ticket => 'ticket:' + ticket

/**
 * Whether the unchanged base of the ticket's repository passes its Factory checks, asked before anything is created.
 * A dry run runs nothing and says what is known.
 */
async function baseGate(turn, ticket, repository, base) {
  const {workspace,state,dryRun,env,recheck} = turn
  const checks = baseChecksOf(await factoryPolicy(state,repository))
  if (!checks) return {}
  const source = await worktreeExists(workspace,ticket)
    ? (await etendoFactoryTarget(workspace,ticket,repository)).cwd
    : turn.looked.branches.sources.find(item => item.name === repository).source
  const commit = await originCommit(source,base,{fetch:!dryRun})
  const known = dryRun ? await knownBaseChecks({state,name:repository,commit,checks}) : null
  let ran = false
  const verdict = dryRun ? known.failure ?? {ok:true}
    : await ensureBaseChecks({state,name:repository,source,commit,checks,recheck,env,onRun:() => { ran = true }})
  if (verdict.ok) {
    turn.looked.base = {cause:''}
    return dryRun ? {base:known.status} : {ran}
  }
  const cause = 'la cola está detenida: los controles fallan en la base sin cambios de ' + repository + ' (' +
    commit.slice(0,12) + '). ' + describeFailure(verdict,repository) + ' Corrige la base; si la causa está fuera de Git, ' +
    'ejecuta crew pr-feed --recheck. Si esos controles solo pueden pasar con el cambio, pon "baseChecks": "off" en ' +
    '.crew/factory.json'
  turn.looked.base = {cause}
  return {failed:{result:'needs-person',reason:cause}}
}

/**
 * What starting this queued ticket gives, or nothing to go on with the next. It is started once: repeating it is a
 * person's decision. `ahead` is what a dry run already found would start, and `gated` says the base was just checked.
 */
async function tryTicket(turn, entry, ahead, gated = false) {
  const {ticket,repository,brief} = entry
  const {config,workspace,state,dryRun,env,start,now,readOpenPulls,data,cards,runs,skipped,refused,reread,lowDisk,
    openPulls} = turn
  const drop = (reason, url) => { skipped.push({ticket,...(url ? {url} : {}),reason:inert(reason)}) }
  const past = data.tickets?.[ticket]
  if (past) { drop('la cola ya la inició y ' + startedReasons[past.outcome] + ': repetirla es decisión tuya'); return }
  // Whatever already exists for the ticket is somebody's work, and it is never replaced.
  if (runs.some(run => run.task === ticket)) { drop('ya tiene un flujo en Crew'); return }
  if ((await endedRuns(state,ticket)).length) { drop('ya tuvo un flujo en Crew'); return }
  if (await taskBusy(state,ticket)) { drop('ya hay una sesión trabajando en ella'); return }
  const {card,reason} = queuedCard(config.assignee,cards,ticket)
  if (reason) { drop(reason,card?.url); return }
  const target = await targetOf(workspace,state,ticket,repository)
  let work
  if (await worktreeExists(workspace,ticket)) work = await ownWork(workspace,ticket,repository,target.base)
  else {
    // The same for every ticket, so it is looked up once a pass.
    const {cause,sources} = turn.looked.branches ??= await branchSources(workspace,state,ticket)
    if (cause) { drop(cause,card.url); return }
    work = (await Promise.all(sources.map(source => oldBranch(source,ticket)))).filter(Boolean).join('; ')
  }
  if (work) { drop(work,card.url); return }
  // Only a dry run goes past the one that would start.
  if (ahead) { drop('en cola, detrás de ' + named(ahead),card.url); return }
  const fresh = queuedCard(config.assignee,await reread(),ticket)
  if (fresh.reason || fresh.card.id !== card.id) { drop('la tarjeta cambió mientras se elegía',card.url); return }
  // A pull request nobody linked to the card. A list that cannot be read fails the pass: it is not an empty one.
  if (!openPulls.has(target.repo)) openPulls.set(target.repo,await readOpenPulls(target.repo))
  const pull = openPulls.get(target.repo).find(pr => pr.head.toLowerCase() === 'feature/' + ticket.toLowerCase() ||
    [...pr.title.matchAll(ticketKeys)].some(match => match[0].toUpperCase() === ticket))
  if (pull) { drop('ya tiene el PR abierto ' + pull.url,card.url); return }
  const wait = await anotherAtWork(turn,ticket)
  if (wait) return wait
  const low = await lowDisk()
  if (low) return low
  const gate = gated ? {} : await baseGate(turn,ticket,repository,target.base)
  // No other ticket is tried, and nothing was created for this one. Pull requests are still validated.
  if (gate.failed) {
    turn.held = gate.failed
    return
  }
  // Checks take long enough for the card or its pull requests to change, so everything is asked again.
  if (gate.ran) {
    turn.forget()
    return tryTicket(turn,entry,ahead,true)
  }
  if (dryRun) return {result:'started',ticket,...gate}

  const prompt = await readBrief(workspace,state,brief)
  const active = {kind:'ticket',ticket,repository,startedAt:new Date(now()).toISOString()}
  await save(state,statePath(state),{...data,active})
  let started, refusal, atWork, reached = false
  const guard = autopilotGuard(state)
  try {
    started = await start({workspace,state,ticket,flow:config.tickets.flow,repository,prompt,alone:true,
      onWorktree:() => { reached = true },guard,env})
    // A start can fail after writing its run: one that appeared during this start is followed, never left alone.
    const ours = reached && started.factoryRepository === repository && !started.pullRequest &&
      started.createdAt >= active.startedAt
    // Any other run that was already there is another start's, and the feed does not take it over.
    if (started.existing && !ours) refusal = 'ya tiene un flujo en Crew'
    else if (!identity(started)) refusal = started.reason ?? started.stateLabel
  } catch (error) {
    if (error.turn) atWork = error.task
    refusal = designMessage(error.message,'') || error.message
  }
  if (guard.refused) return withdraw(state,data,{result:'autopilot-on'})
  if (atWork) return withdraw(state,data,{result:'in-progress',ticket:atWork})
  const others = (data.deferred ?? []).filter(item => item !== ticketMark(ticket))
  if (refusal === undefined) {
    data.active = {...active,createdAt:started.createdAt}
    if (data.deferred) data.deferred = others
    await save(state,statePath(state),data)
    return {result:'started',ticket}
  }
  // Nothing ran, so the ticket was not started: it holds the feed like a pull request and is tried again.
  if (reached && !started?.existing && started?.status !== 'in_progress') {
    data.stuck = {kind:'ticket',ticket,repository,reason:inert(refusal)}
    data.deferred = [...others,ticketMark(ticket)].slice(-50)
    await save(state,statePath(state),{...data,active:null})
    return {result:'failed',ticket,reason:data.stuck.reason,stuck:true}
  }
  refused.push({url:card.url,ticket,reason:inert(refusal)})
  drop('Crew no la inició: ' + refusal,card.url)
  await save(state,statePath(state),{...data,active:null})
}

/** Nothing ran: the intent is withdrawn and nothing is held against what was about to start. */
async function withdraw(state, data, result) {
  await save(state,statePath(state),{...data,active:null})
  return result
}

/**
 * The wait for the flow of another task that is at work, as one the autopilot left running, or null. It is asked before
 * anything is checked or created; the reservation of the run asks again.
 */
async function anotherAtWork({state,now}, ticket) {
  const other = await otherAtWork(state,ticket)
  // Only what the wait says comes from what the run shows.
  const [run] = other ? await flowViews(state,{task:other.task}) : []
  return run ? holding(state,run,now,{ticket:run.task}) : null
}

/** What starting the validation of this pull request gives, or nothing to go on with the next. */
async function tryPull(turn, {card,pr}) {
  const {config,workspace,state,dryRun,env,start,now,readPullRequest,data,runs,skipped,refused,reread,lowDisk,
    repositories,seen} = turn
  const key = `${pr.repo.toLowerCase()}#${pr.number}`
  if (seen.has(key)) return
  seen.add(key)
  const drop = reason => { skipped.push({url:pr.url,reason:inert(reason)}) }
  const handled = head => data.handled[key]?.head === head && handledReasons[data.handled[key].outcome]
  const closed = pull => pull.state === 'MERGED' ? 'ya está fusionado' : pull.state !== 'OPEN' ? 'está cerrado'
    : pull.draft ? 'es un borrador' : pull.crossRepository ? 'viene de un fork' : ''
  const repository = repositories.get(pr.repo.toLowerCase())
  const early = closed(pr) || (!repository && 'su repositorio no está en .crew/pr-feed.json') || handled(pr.head)
  if (early) { drop(early); return }

  const reference = {repo:pr.repo,number:pr.number,key}
  const found = await readPullRequest(reference)
  const keys = [...new Set([...(found.headBranch ?? '').matchAll(ticketKeys),...(found.title ?? '').matchAll(ticketKeys)]
    .map(match => match[0].toUpperCase()))]
  if (closed(found) || handled(found.head)) { drop(closed(found) || handled(found.head)); return }
  if (keys.length !== 1) {
    drop(keys.length ? 'la rama y el título nombran varias tareas: ' + keys.join(', ')
      : 'ni la rama ni el título nombran una tarea ETP')
    return
  }
  const ticket = keys[0]
  const prior = runs.find(run => run.task === ticket)
  if (prior && unfinished(prior)) { drop(ticket + ' ya tiene un flujo sin terminar'); return }

  // A person may have validated this head with `crew start --pull-request`, and that is not repeated either.
  const byHand = prior ? await factoryRecord(state,prior,pr.repo,pr.number) : {}
  if (byHand.validated === found.head) {
    data.handled[key] = {head:found.head,outcome:byHand.pushed ? 'published' : 'validated',runId:identity(prior),
      at:new Date(now()).toISOString()}
    drop(handled(found.head))
    return
  }

  const fresh = (await reread()).find(item => item.id === card.id)
  if (!fresh || fresh.status !== card.status || !fresh.prs.some(item => item.url === pr.url)) {
    drop('la tarjeta cambió mientras se elegía')
    return
  }
  const again = await readPullRequest(reference)
  if (again.head !== found.head || closed(again)) { drop('el PR cambió mientras se elegía'); return }

  const wait = await anotherAtWork(turn,ticket)
  if (wait) return wait
  const low = await lowDisk()
  if (low) return low
  const pullRequest = {repository:pr.repo,number:pr.number,url:pullUrl(pr.repo,pr.number)}
  if (dryRun) return {result:'started',pullRequest,ticket}
  // The intent comes first: if the process dies during the start, the next pass looks for its run.
  const active = {repository:pr.repo,number:pr.number,head:found.head,ticket,startedAt:new Date(now()).toISOString(),
    ...(prior ? {previous:identity(prior)} : {})}
  await save(state,statePath(state),{...data,active})
  let started, refusal, atWork, reached = false
  const guard = autopilotGuard(state)
  try {
    started = await start({workspace,state,ticket,flow:config.flow,repository,pullRequest:pr.number,
      replaceCompleted:true,alone:true,onWorktree:() => { reached = true },guard,env})
    // Without a run, as when the worktree could not be created, nothing started.
    if (!identity(started) || identity(started) === active.previous) refusal = started.reason ?? started.stateLabel
  } catch (error) {
    if (error.turn) atWork = error.task
    refusal = designMessage(error.message,'') || error.message
  }
  if (guard.refused) return withdraw(state,data,{result:'autopilot-on'})
  if (atWork) return withdraw(state,data,{result:'in-progress',ticket:atWork})
  const others = (data.deferred ?? []).filter(item => item !== pullMark(pr,found.head))
  if (refusal !== undefined && reached) {
    data.stuck = {repository:pr.repo,number:pr.number,head:found.head,ticket,reason:inert(refusal)}
    data.deferred = [...others,pullMark(pr,found.head)].slice(-50)
    await save(state,statePath(state),{...data,active:null})
    return {result:'failed',pullRequest,ticket,reason:data.stuck.reason,stuck:true}
  }
  if (refusal !== undefined) {
    refused.push({url:pr.url,reason:inert(refusal)})
    drop('Crew no lo inició: ' + refusal)
    await save(state,statePath(state),{...data,active:null})
    return
  }
  data.active = {...active,runId:identity(started),createdAt:started.createdAt}
  if (data.deferred) data.deferred = others
  await save(state,statePath(state),data)
  return {result:'started',pullRequest,ticket}
}

async function selectAndStart(input,data,runs,skipped) {
  const {config,workspace,dryRun,readBoard,freeBytes} = input
  const repositories = new Map(Object.entries(config.repositories).map(([name,target]) => [name.toLowerCase(),target]))
  const assignee = config.assignee.toLowerCase()
  const eligible = card => card?.type === 'Issue' && config.statuses.includes(card.status) && card.assignees.includes(assignee)
  const cards = (await readBoard(config)).filter(eligible)
    .sort((a,b) => config.statuses.indexOf(a.status) - config.statuses.indexOf(b.status) || a.position - b.position)
  if (data.stuck) {
    const {kind,repository,number,ticket,reason} = data.stuck
    if (await stillStuck(workspace,config,data.stuck,cards))
      return {result:'needs-person',
        ...(kind === 'ticket' ? {} : {pullRequest:{repository,number,url:pullUrl(repository,number)}}),
        ticket,reason,stuck:true}
    delete data.stuck
  }
  const seen = new Set(), refused = []
  let second
  // The owner or the author can act while the pass reads, so the board is read again before the first start. It costs
  // many requests, and a refusal is quick enough for later cards to use that read.
  const reread = async () => (second ??= (await readBoard(config)).filter(eligible))
  // Asked only when something is about to start.
  const lowDisk = async () => {
    const minimum = config.tickets?.minFreeGb
    if (minimum === undefined || await freeBytes(workspace) >= minimum * 1024 ** 3) return null
    return {result:'needs-person',
      reason:`hay menos de ${minimum} GB libres en el volumen de worktrees, así que no se inicia nada: libera espacio`}
  }
  // One whose start failed goes after every other pull request and ticket, the oldest failure first: it may be the only
  // broken one, and a pass makes one start, so it would keep the others waiting.
  const rank = ({mark}) => (data.deferred?.indexOf(mark) ?? -1) + 1
  const pulls = cards.flatMap(card => card.prs.map(pr => ({card,pr,mark:pullMark(pr,pr.head)})))
  const halt = halted(data.problems)
  const queue = (halt ? [] : config.tickets?.queue ?? []).map(entry => ({entry,mark:ticketMark(entry.ticket)}))
  const openPulls = new Map()
  const forget = () => { second = undefined; openPulls.clear() }
  const turn = {...input,data,cards,runs,skipped,refused,reread,forget,lowDisk,repositories,seen,openPulls}
  let chosen
  // The sort is stable: pull requests go before tickets, and each keep their own order.
  for (const candidate of [...pulls,...queue].sort((a,b) => rank(a) - rank(b))) {
    // Past the one that would start, a dry run only explains the queue.
    if (chosen && !candidate.entry) continue
    if (turn.held && candidate.entry) continue
    const result = candidate.entry ? await tryTicket(turn,candidate.entry,chosen) : await tryPull(turn,candidate)
    if (!result) continue
    if (!dryRun || result.result !== 'started') return result
    chosen = result
  }
  if (chosen) return chosen
  if (turn.held) return turn.held
  if (refused.length) return {result:'refused',count:refused.length,reason:refused[0].reason,refused}
  if (halt) return {result:'needs-person',reason:haltReason(data.problems),held:true}
  const cause = input.looked.branches?.cause
  if (cause) return {result:'needs-person',reason:cause}
  return {result:'nothing',...(config.tickets ? {queue:true} : {})}
}

const why = run => inert(run.factory?.reason || flowReason(run.reason ?? '')) || 'está detenido'

/** What a run of the feed that has not ended asks for: nothing yet, or a person. */
async function holding(state, run, now, about) {
  if (!waitsForPerson(run)) {
    const minutes = await stalled(state,run,now())
    if (!minutes) return {result:'in-progress',...about}
    const check = 'comprueba que Crew esté abierto'
    const lasted = minutes < 60 ? minutes + ' minutos' : minutes / 60 + ' horas'
    return {result:'needs-person',...about,attemptId:run.attemptId,reason:run.status === 'stopping'
      ? 'la detención no ha terminado después de más de ' + lasted + ': ' + (inert(flowReason(run.reason ?? '')) || check)
      : 'no avanza desde hace más de ' + lasted + ': ' + check}
  }
  const reason = run.status === 'approval' ? 'espera la aprobación del plan'
    : run.status === 'waiting-human' ? 'espera una respuesta'
    : run.status === 'stopped' ? 'está detenida: falta relanzarla o descartarla' : why(run)
  // The attempt and what Factory shows tell a new wait from the one already announced.
  return {result:'needs-person',...about,reason,attemptId:run.attemptId,digest:run.factory?.digest}
}

/** A blocked ticket the queue moved past that a person set going again: it is a run of the feed once more. */
function resumed(data, runs) {
  for (const [ticket,{createdAt,attemptId}] of Object.entries(data.tickets ?? {}))
    // Another attempt counts even when it was blocked again before this pass saw it run.
    if (createdAt && runs.some(run => run.task === ticket && run.createdAt === createdAt &&
        (!['completed','blocked'].includes(run.status) || (attemptId && run.attemptId !== attemptId))))
      return {kind:'ticket',ticket,createdAt}
  return null
}

// `data.problems` holds the queued runs that ended blocked since the last completed one. The queue stops at one that
// never got a plan, as with an expired agent login, or at two in a row: going on would only use up the list.
const halted = problems => Boolean(problems) && (problems.runs.length > 1 || problems.runs.some(run => !run.planned))
const queueDigest = config => digest(config.tickets?.queue ?? [])

/** Forgets them once a person retried or discarded one of those runs, or edited the queue. */
function release(config, data, runs) {
  const {problems} = data
  const untouched = item => runs.some(run => run.task === item.ticket && run.createdAt === item.createdAt &&
    run.attemptId === item.attemptId && run.status === 'blocked')
  if (problems && (problems.queue !== queueDigest(config) || !problems.runs.every(untouched))) delete data.problems
}

function haltReason({runs}) {
  const unplanned = runs.find(run => !run.planned)
  return 'la cola está detenida: ' + (unplanned ? 'Factory se detuvo sin preparar un plan en ' + unplanned.ticket
    : 'dos ejecuciones seguidas quedaron bloqueadas') + '. Reintenta o descarta la ejecución de ' +
    (unplanned ? [unplanned] : runs).map(run => run.ticket).join(' o ') + ', o edita la cola en .crew/pr-feed.json'
}

// A session that outlives its run holds the whole feed, and nobody hears of it unless the feed says so: after a while
// when the session is known to be at work, at once when its lock cannot be verified.
const lingerLimit = 60 * 60_000

function lingering(lock, run, data, time, ticket) {
  // A record that is gone does not say when it ended: the wait counts from when the feed first saw it.
  const since = Date.parse(run?.updatedAt) || Date.parse(data.active.endedAt ??= new Date(time).toISOString())
  const unverified = lock.state !== 'alive'
  if (!unverified && time - since < lingerLimit) return {result:'in-progress',ticket}
  return {result:'needs-person',ticket,reason:'su flujo terminó ' +
    (unverified ? 'y no se puede comprobar el bloqueo ' + lock.name + ' de una sesión de la tarea'
      : 'hace más de 60 minutos y una sesión sigue trabajando en la tarea (bloqueo ' + lock.name + ')') +
    ': no se inicia nada hasta que se libere'}
}

/** The result while the ticket's run or its agent goes on, or null once both ended. */
async function followTicket({config,state,now,dryRun},data,runs) {
  const {ticket,createdAt} = data.active
  const own = run => run.task === ticket && run.createdAt === createdAt
  let run = runs.find(own), discarded = false
  if (!run) {
    const ended = (await endedRuns(state,ticket)).find(item => own(item.run))
    run = ended?.run
    discarded = ended?.folder === 'discarded'
  }
  // A record that is gone was taken away by a person, and that is not repeated either.
  const outcome = !run || discarded ? 'rejected' : ['completed','blocked'].includes(run.status) ? run.status : null
  if (!outcome) return holding(state,run,now,{ticket})
  // Crew also blocks a run whose stage it cannot verify, so the agent of an ended run may still be at work.
  const lock = await taskBusy(state,ticket)
  if (lock) return outcome === 'blocked' ? holding(state,run,now,{ticket}) : lingering(lock,run,data,now(),ticket)
  data.tickets = {...data.tickets,
    [ticket]:{outcome,createdAt,attemptId:run?.attemptId,at:new Date(now()).toISOString()}}
  if (outcome === 'completed') delete data.problems
  // The environment may be what blocked it: the base is checked again before another ticket.
  if (outcome === 'blocked' && !dryRun && run.factoryRepository) await forgetBaseChecks(state,run.factoryRepository)
  if (outcome === 'blocked') data.problems = {queue:queueDigest(config),runs:[...data.problems?.runs ?? [],
    {ticket,createdAt,attemptId:run.attemptId,planned:Boolean(run.factory?.plan)}].slice(-2)}
  data.unsaid = {outcome,ticket,
    ...(outcome === 'blocked' ? {reason:why(run),...(halted(data.problems) ? {held:true} : {})} : {})}
  data.active = null
  return null
}

// One run of the feed at a time: follow it up, and only when none is left start the next.
async function advance(input, data, skipped) {
  const {state,config,now} = input
  const runs = await flowViews(state)
  release(config,data,runs)
  if (data.active?.kind === 'ticket' && !data.active.createdAt) {
    // An intent whose pass died, as below.
    const {ticket,repository} = data.active
    const run = await interrupted(state,runs,data.active,repository)
    // Half a worktree without a run is a start that failed inside bin/worktree with nobody there to note it.
    if (!run && await worktreeExists(input.workspace,ticket) &&
        !await etendoFactoryTarget(input.workspace,ticket,repository).catch(() => null)) {
      data.stuck = {kind:'ticket',ticket,repository,reason:'una pasada se interrumpió mientras se creaba su worktree'}
      data.deferred = [...(data.deferred ?? []).filter(item => item !== ticketMark(ticket)),ticketMark(ticket)].slice(-50)
    }
    data.active = run ? {...data.active,createdAt:run.createdAt} : null
  } else if (data.active && data.active.kind !== 'ticket' && !data.active.runId) {
    // An intent whose pass died. The run is ours if it appeared for this pull request since then.
    const name = Object.entries(config.repositories)
      .find(([name]) => name.toLowerCase() === data.active.repository.toLowerCase())?.[1]
    const run = await interrupted(state,runs,data.active,name)
    data.active = run ? {...data.active,runId:identity(run),createdAt:run.createdAt} : null
  }
  if (data.active && data.active.kind !== 'ticket') {
    const {repository,number,ticket} = data.active
    const pullRequest = {repository,number,url:pullUrl(repository,number)}
    const end = await settle(state,data.active,runs)
    if (end?.run) return holding(state,end.run,now,{pullRequest,ticket})
    if (end) {
      data.handled[`${repository.toLowerCase()}#${number}`] =
        {head:end.head,outcome:end.outcome,runId:data.active.runId,at:new Date(now()).toISOString()}
      // Kept until a pass gets to its end: a start writes the state before GitHub is read again.
      data.unsaid = {outcome:end.outcome,pullRequest,ticket}
    }
    data.active = null
  }
  // Following a ticket run that ended clears it, and then a resumed one may be waiting.
  while ((data.active ??= resumed(data,runs))) {
    const result = await followTicket(input,data,runs)
    if (result) return result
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
  return {told:Array.isArray(data?.told) ? data.told : [],pending:Array.isArray(data?.pending) ? data.pending : [],
    ...(typeof data?.cause === 'string' ? {cause:data.cause} : {}),
    ...(typeof data?.base === 'string' ? {base:data.base} : {})}
}

/** The name under which what waits for a person is shown once, or null when nothing waits. */
function situation(pass, stuck, held) {
  // A held queue was announced once, with the ending that stopped it.
  if (held) return null
  // The failure and the passes that then wait on it are one situation.
  if (stuck) return digest(['stuck',pass.pullRequest?.url,pass.ticket,pass.reason])
  if (pass.result === 'needs-person')
    return digest([pass.result,pass.pullRequest?.url,pass.ticket,pass.reason,pass.attemptId,pass.digest])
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
async function deliver(state, pass, {stuck,held,branches,base}, notify) {
  const notices = await readNotices(state)
  const before = JSON.stringify(notices)
  const over = pass.settled && pass.settled.outcome !== 'rejected' && ending(pass.settled)
  if (over && !notices.pending.includes(over)) notices.pending = [...notices.pending,over].slice(-20)
  const id = situation(pass,stuck,held)
  // A pass that completed ended any failure, so the same one is told again if it comes back.
  notices.told = id ? notices.told.filter(item => !item.startsWith(failurePrefix)) : []
  // A cause that concerns only the queue is remembered apart: passes that attend a pull request do not look it up, and
  // it is news again only after a lookup that succeeded.
  const queueCause = branches?.cause !== undefined && pass.reason === branches.cause
  if (branches && !branches.cause) delete notices.cause
  // A failing base is remembered apart too, until it passes.
  const baseCause = Boolean(base?.cause) && pass.reason === base.cause
  if (base && !base.cause) delete notices.base
  const apart = queueCause ? 'cause' : baseCause ? 'base' : null
  const told = apart ? notices[apart] === id : notices.told.includes(id)
  const due = id && !told ? sentences[pass.result](pass) : null
  const news = [...notices.pending,...(due ? [due] : [])]
  // Queued on disk before the first notification.
  if (JSON.stringify(notices) !== before) await save(state,noticesPath(state),notices)
  if (!notify) return news
  for (const text of news) {
    if (!await notify(text)) continue
    if (text === due && apart) notices[apart] = id
    else if (text === due) notices.told = [...notices.told,id].slice(-50)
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

const worktreeSpace = workspace => volumeFreeBytes(join(workspace,'worktrees'))

/**
 * result: busy, autopilot-on, in-progress, needs-person, started, failed, refused or nothing. `settled` says how the
 * previous run of the feed ended, when this pass saw it end. A failure to read GitHub or a setting throws.
 */
export async function runFeed({workspace, state, dryRun = false, env = process.env, readBoard, readPullRequest,
  start = startEtendoTicket, now = Date.now, freeBytes = worktreeSpace, readOpenPulls, notify, recheck = false}) {
  workspace = await realpath(workspace)
  if (await realpath(state) !== join(workspace,'.crew')) throw Error('El estado debe ser la carpeta .crew del proyecto')
  state = join(workspace,'.crew')
  const config = await readFeedConfig(state)
  await checkSetup(workspace,state,config)
  // The queue finds a card by its ticket, so only ETP keys count there.
  readBoard ??= ({project,assignee,statuses,tickets}) => fetchBoardItems({workspace,
    config:{...project,assignee,...(tickets ? {ticketPrefix:'ETP'} : {})},includeClosed:true,statuses})
  readPullRequest ??= reference => fetchDeliveryPullRequest({workspace,reference,timeout:15_000})
  readOpenPulls ??= repo => fetchOpenPullRequests({workspace,repo})
  // A dry run creates nothing, not even the lock.
  const release = dryRun ? () => {} : await lockPass(state)
  if (!release) return {result:'busy',needsPerson:false,skipped:[],changed:false,news:[]}
  // What this pass learns about where new worktrees would come from.
  const looked = {}
  try {
    const done = await pass({config,workspace,state,dryRun,env,readBoard,readPullRequest,readOpenPulls,start,now,
      freeBytes,looked,recheck})
    const result = {skipped:[],...done,...(dryRun ? {dryRun} : {}),
      needsPerson:['needs-person','failed','refused'].includes(done.result) || done.settled?.outcome === 'blocked' ||
        (done.result === 'autopilot-on' && Boolean(done.reason))}
    const {stuck,held} = result
    delete result.stuck
    delete result.held
    const said = digest(stuck ? ['stuck',result.pullRequest?.url,result.ticket,result.reason]
      : [result.result,result.pullRequest?.url,result.ticket,result.count,result.reason,result.attemptId,result.digest,
        result.skipped,result.settled])
    // A start and an ending are news even when an earlier pass used the same words.
    result.changed = result.result === 'started' || Boolean(result.settled) || (await lastSaid(state)).pass !== said
    if (!dryRun && result.changed) await save(state,lastPath(state),{pass:said})
    result.news = dryRun ? [] : await deliver(state,result,{stuck,held,branches:looked.branches,base:looked.base},notify)
    return result
  } finally { release() }
}

const named = ({pullRequest,ticket}) =>
  pullRequest ? `PR ${pullRequest.repository}#${pullRequest.number} (${ticket})` : 'tarea ' + ticket
const endings = {
  validated:run => named(run) + ' validado sin cambios.',
  published:run => named(run) + ' corregido y publicado.',
  rejected:run => named(run) + ' descartado: no se vuelve a validar hasta que tenga commits nuevos.',
  blocked:run => named(run) + ' terminó sin un registro de validación de Factory: revisa la ejecución en Crew.',
}
const ticketEndings = {
  completed:({ticket}) => 'Tarea ' + ticket + ' terminada: revisa el resultado en Crew.',
  rejected:({ticket}) => 'Tarea ' + ticket + ' descartada: la cola no la vuelve a iniciar.',
  blocked:({ticket,reason,held}) => 'Tarea ' + ticket + ' bloqueada: ' + reason.replace(/\.?$/,'.') +
    ' Su ejecución queda como está y la cola ' +
    (held ? 'se detiene: reintenta o descarta esa ejecución, o edita la cola en .crew/pr-feed.json.' : 'sigue.'),
}
const ending = run => (run.pullRequest ? endings : ticketEndings)[run.outcome](run)
const sentences = {
  busy:() => 'Otra pasada está en curso.',
  'autopilot-on':({reason}) => reason ? 'No se inicia nada: ' + reason + '.'
    : 'El piloto automático está activado: no se inicia nada.',
  'in-progress':pass => (pass.pullRequest ? 'Validación en curso: ' + named(pass) : 'Tarea en curso: ' + pass.ticket) + '.',
  'needs-person':pass => 'Requiere tu atención: ' + (pass.ticket ? named(pass) + ': ' : '') +
    pass.reason.replace(/\.?$/,'.'),
  failed:pass => 'La pasada falló: no se pudo iniciar la ' + (pass.pullRequest ? 'validación de ' : '') + named(pass) +
    ': ' + pass.reason.replace(/\.?$/,'.'),
  refused:({count,reason,refused}) => {
    const tickets = refused.filter(item => item.ticket).length
    const [one,many] = !tickets ? ['PR','PRs'] : tickets === count ? ['tarea','tareas'] : ['','PRs o tareas']
    return (count === 1 ? '1 ' + one + ' no se pudo iniciar: '
      : count + ' ' + many + ' no se pudieron iniciar. El primer motivo: ') + reason.replace(/\.?$/,'.')
  },
  started:pass => pass.pullRequest
    ? (pass.dryRun ? 'Se iniciaría la validación de ' : 'Validación iniciada: ') + named(pass) + '.'
    : (pass.dryRun ? 'Se iniciaría la tarea ' : 'Tarea iniciada: ') + pass.ticket + '.' +
      (pass.base === 'verified' ? ' La base ya está verificada.'
        : pass.base === 'unchecked' ? ' La base aún no está comprobada.' : ''),
  nothing:({queue}) => queue ? 'No hay PRs para validar ni tareas de la cola para iniciar.' : 'No hay PRs para validar.',
}

/** One line per relevant change. A pass that repeats the previous one prints one short line. */
export function describeFeed(pass) {
  // A failed pass says why even when it repeats: it ends with an error.
  if (!pass.changed && !pass.dryRun && !['busy','failed'].includes(pass.result))
    return ['Sin cambios desde la pasada anterior.']
  return [
    pass.settled && ending(pass.settled),
    sentences[pass.result](pass),
    ...pass.skipped.map(({ticket,url,reason}) => 'Omitido ' + (ticket ?? url) + ': ' + reason.replace(/\.?$/,'.')),
  ].filter(Boolean)
}

const usage = 'Usage: crew pr-feed [--state-root <path>] [--dry-run] [--json] [--notify] [--recheck] | ' +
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
  if (flags.size !== args.length || args.some(flag => !['--dry-run','--json','--notify','--print-dag','--recheck'].includes(flag)) ||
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
    const pass = await runFeed({workspace,state,dryRun,env,recheck:flags.has('--recheck'),
      ...(announce ? {notify:show} : {})})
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
