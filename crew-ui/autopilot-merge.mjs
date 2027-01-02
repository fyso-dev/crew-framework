// Merging for the autopilot. Only the server's pass calls this, only while the switch is on, and only into the base
// branches the owner listed under `merge`. Every condition is read again right before the write, and whatever cannot be
// read or told counts against merging. A dry run runs the same conditions with a read-only runner and never merges.
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {homelessNeed,about,asideOf,buildUnits,cardFact,checkState,closed,crowded,excluded,flowFor,halfSaid,headOf,heldBy,leftOpen,mergedOf,needs,
  leftIssue,note,plain,readConfig,readFlows,readPull,readSwitch,refOf,requiredFor,suitesQuery,trusted,unsettled} from './autopilot.mjs'
import {findParts,refs,unclear,unclearStep} from './autopilot-parts.mjs'
import {daguComplete} from './flow-policy.mjs'

const execute = promisify(execFile)
// The push must be this much older than the end of the writing stage: the clock here and GitHub's may differ a little.
const skew = 10 * 1000
const keptMerges = 200

export const mergeQuery = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){mergeCommitAllowed squashMergeAllowed
  pullRequest(number:$number){id state isDraft mergeable mergeStateStatus createdAt headRefOid headRefName baseRefName isCrossRepository
    authorAssociation reviewDecision mergeCommit{oid}
    reviewThreads(first:100){pageInfo{hasNextPage} nodes{isResolved}}
    latestOpinionatedReviews(first:100){pageInfo{hasNextPage} nodes{state}}
    closingIssuesReferences(first:20){pageInfo{hasNextPage} nodes{number authorAssociation repository{name owner{login}}}}}}}`
export const stateQuery = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){state stateReason}}}`
export const baseQuery = `query($owner:String!,$name:String!,$ref:String!){repository(owner:$owner,name:$name){ref(qualifiedName:$ref){target{
  ... on Commit{oid statusCheckRollup{contexts(first:100){pageInfo{hasNextPage} nodes{__typename
    ... on CheckRun{name status conclusion startedAt completedAt checkSuite{workflowRun{workflow{name}}}}
    ... on StatusContext{context state createdAt}}}}}}}}}`
export const mergeMutation = `mutation($id:ID!,$head:GitObjectID!,$method:PullRequestMergeMethod!){mergePullRequest(
  input:{pullRequestId:$id,expectedHeadOid:$head,mergeMethod:$method}){pullRequest{mergeCommit{oid}}}}`

const repoName = /^(?!\.{1,2}$)[\w.-]{1,100}$/

/** The latest push to a branch, as GitHub recorded it: the one time that says since when a commit has been its head. */
export function ghActivity({cwd,env = process.env,run = execute} = {}) {
  return async (owner,repo,branch) => {
    if (!repoName.test(owner) || !repoName.test(repo)) throw Error('Invalid repository')
    const {stdout} = await run(env.CREW_GH_BIN || 'gh',['api','--hostname','github.com','--method','GET',
      'repos/' + owner + '/' + repo + '/activity?per_page=1&ref=' + encodeURIComponent('refs/heads/' + branch)],
    {cwd,timeout:30000,maxBuffer:1024 * 1024,env:{...env,GH_HOST:'github.com',GH_PROMPT_DISABLED:'1'}})
    const latest = JSON.parse(stdout)?.[0]
    return latest ? {head:latest.after,at:Date.parse(latest.timestamp)} : null
  }
}

/** The base branches the owner lets the autopilot merge into, none unless listed. */
export const bases = (config,repo) => Object.hasOwn(config.merge,repo) ? config.merge[repo] : []

/**
 * The stage that writes the code: the last one a later stage sends the work back to (`onRejected`). Its position from 0,
 * or -1 when no stage is returned to. A flow may gather context and plan before it, so it need not be the first.
 */
const writingStage = steps => Math.max(-1,...steps.map((step,index) => {
  const target = step.onRejected ? steps.findIndex(other => other.status === step.onRejected) : -1
  return target < index ? target : -1
}))

/**
 * When the checking of a completed flow's code began: the last time its writing stage succeeded, with every later stage
 * succeeding after it and nothing sent back since. null when the flow does not tell.
 */
export function checkedSince(run) {
  if (run?.status !== 'completed' || !daguComplete(run) || !Array.isArray(run.steps) || !Array.isArray(run.timeline)) return null
  const writing = writingStage(run.steps)
  // Positions in the timeline and in its events count from 1.
  const passed = (events,position) => events.findLastIndex(event => event.event === 'succeeded' && event.step === position)
  const last = writing < 0 ? -1 : passed(run.timeline,writing + 1)
  if (last < 0 || run.timeline.findLastIndex(event => event.event === 'returned') > last) return null
  const after = run.timeline.slice(last + 1)
  if (run.steps.some((step,index) => index > writing && passed(after,index + 1) < 0)) return null
  const at = Date.parse(run.timeline[last].at)
  return Number.isFinite(at) ? at : null
}

/** The flow was told to work on this pull request, or the pull request was opened between its start and its last stage. */
function workedOn(run,owner,repo,number,createdAt,home) {
  // Without a repository the prompt means the task's own.
  const full = owner + '/' + repo.replaceAll('.','\\.')
  const named = new RegExp('Existing PR ' + (repo === home ? '(?:' + full + ')?' : full) + '#' + number + '(?!\\d)')
  const opened = Date.parse(createdAt)
  const ended = Date.parse(run.timeline.findLast(event => ['succeeded','completed'].includes(event.event))?.at)
  return named.test(String(run.prompt)) || opened >= Date.parse(run.createdAt) - skew && opened <= ended + skew
}

/**
 * The head the last stages of a completed flow checked, recorded once: `head` is '' when the current one is not it.
 * null while it cannot be told, which is asked again.
 */
async function verifiedHead({memory,key,home,run,pull,number,owner,repo,activity}) {
  const known = verifiedFor(memory,key,repo + '#' + number)
  if (known && known.task === run.task && known.job === run.jobId) return known
  const from = checkedSince(run)
  if (from === null) return null
  let push
  try { push = await activity(owner,repo,pull.headRefName) } catch { return null }
  // GitHub has not recorded this head yet, or recorded another one since it was read.
  if (!push || push.head !== pull.headRefOid || !Number.isFinite(push.at)) return null
  const seen = push.at < from - skew && workedOn(run,owner,repo,number,pull.createdAt,home)
  return memory.verified[key + ' ' + repo + '#' + number] = {task:run.task,job:run.jobId,pr:repo + '#' + number,head:seen ? pull.headRefOid : '',
    base:pull.baseRefName}
}

/** What was verified of one pull request of a task. Earlier versions kept one for each task, under its key alone. */
const verifiedFor = (memory,key,ref) => memory.verified[key + ' ' + ref] ?? (memory.verified[key]?.pr === ref ? memory.verified[key] : undefined)

/** A branch's own head: a failing check there stops every merge in its repository. */
async function baseState(gh,owner,repo,base) {
  const found = (await gh(baseQuery,{owner,name:repo,ref:'refs/heads/' + base}))?.repository
  if (!found) return {checks:'pending'}
  // No such branch: nothing to merge into, and nothing broken.
  if (!found.ref) return {checks:'none',absent:true}
  const target = found.ref.target
  if (!target?.oid) return {checks:'pending'}
  let suites = null
  try { suites = (await gh(suitesQuery,{owner,name:repo,sha:target.oid}))?.repository?.object?.checkSuites ?? null }
  catch (error) { if (error.limited) throw error }
  return {head:target.oid,...checkState({headRefOid:target.oid,commits:{nodes:[{commit:target}]}},suites)}
}

const wait = why => ({wait:why})
/** A read that failed holds back its own task only. A limit stops the whole pass. */
const readFailed = error => {
  if (error.limited) throw error
  return {wait:'no se pudo leer de GitHub (' + plain(error.message,120) + ')',unread:true}
}
const person = (why,step) => ({person:why,step})
const again = why => ({again:why})

/** The task has, or had, pull requests in more than one place: then each of its conditions holds for the whole. */
const several = (unit,memory) => unit.targets.length > 1 || leftOpen(unit,memory)
const unlisted = (repo,number,base) => person('El PR ' + repo + '#' + number + ' va a la rama ' + plain(base,80) +
  ', que no está en la lista de merge: no se mergea ninguno de la tarea.','Cambia su base o mergéalo a mano.')
/** Closed, unless it is the issue of a task whose other pull request still waits to be merged. */
const settled = (unit,memory,card) => closed(card) && !(card.type === 'issue' && leftOpen(unit,memory))
const inPlace = (config,unit,memory,card) => settled(unit,memory,card) || card.status === config.statuses.ready ||
  // GitHub may move a closed issue to the merged column by itself.
  closed(card) && card.status === config.statuses.merged

/**
 * Every condition to merge one pull request of a task, read now. Answers `ok` with what to merge, or why not: `wait` passes by itself,
 * `again` is something another round of the flow can put right, `person` is not, and `broken` stops the repository.
 */
export async function mergeGate({config,gh,activity,unit,ref = {repo:unit.prRepo,number:unit.pr},run,memory,proposals = [],flows = []}) {
  const owner = config.board.owner, {repo,number} = ref
  if (excluded(config,unit)) return wait('la tarea está excluida')
  if (Object.hasOwn(memory.needs,unit.key)) return wait('espera a una persona')
  // Its own repository's bases, and those a part of this task was already merged into.
  const into = new Map([[repo,bases(config,repo)]])
  for (const item of [memory.parts?.[unit.key] ?? [],memory.merged?.[unit.key] ?? []].flat())
    if (!into.has(item.repo)) into.set(item.repo,[item.base])
  for (const [name,list] of into) for (const base of list) {
    const state = await baseState(gh,owner,name,base)
    if (state.checks === 'failing') return {broken:'La rama ' + base + ' de ' + name + ' tiene checks en rojo (' +
      plain(state.failing.slice(0,3).join(', '),120) + '): no se mergea nada en ese repositorio.',head:state.head,repo:name}
    if (state.checks === 'pending') return wait('la rama ' + base + (name === repo ? '' : ' de ' + name) +
      ' todavía está corriendo sus checks, o no se pudieron leer')
  }
  if (crowded(unit)) return person(crowded(unit),'Deja abierto un solo PR por repositorio.')
  if (unit.cards.some(card => card.moreLinks)) return person('El issue tiene demasiados PR para saber cuáles son los de la tarea.',
    'Revisa sus PR y mergéalos a mano.')
  // Its issues are read now, card or not: a pull request opened, closed or untied since the board was read, or one the
  // board never showed, keeps the task from being merged.
  const lookUp = issues => findParts({gh,activity,config,key:unit.key,home:unit.repo,issues,flows})
  const openNow = found => [...found.open,...found.closing.filter(item => item.state === 'OPEN')]
  const unseen = found => openNow(found).filter(item => !unit.open.some(other => refOf(other) === refOf(item)) &&
    !mergedOf(unit,memory).some(other => refOf(other) === refOf(item)))
  // Its own, in a repository that cannot be worked on: the task is not whole without it.
  const homeless = found => {
    const lost = homelessNeed(found)
    return lost ? person(...lost) : null
  }
  // An issue closed as cancelled, or with nothing of the task merged, stops the merge.
  const cancelled = found => {
    const issue = found.issues.find(issue => issue.state === 'CLOSED' &&
      (['NOT_PLANNED','DUPLICATE'].includes(issue.stateReason) || !mergedOf(unit,memory).length))
    return issue ? person('El issue ' + issue.repo + '#' + issue.number + ' se cerró sin que se mergeara la tarea.',
      'Si el trabajo todavía hace falta, reabre el issue; si no, cierra sus PR.') : null
  }
  let linkedNow
  if (unit.issueRefs.length) {
    linkedNow = await lookUp(unit.issueRefs)
    if (unclear(linkedNow)) return person(unclear(linkedNow),unclearStep)
    if (excluded(config,{...unit,found:linkedNow})) return wait('la tarea está excluida')
    if (homeless(linkedNow)) return homeless(linkedNow)
    if (unseen(linkedNow).length) return wait('apareció otro PR de la tarea')
    // One merged here may still be listed as open for a moment.
    const still = [...openNow(linkedNow),...mergedOf(unit,memory)].map(refOf)
    if (unit.targets.some(item => !still.includes(refOf(item)))) return wait('ya no se puede confirmar que sus PR sean de la tarea')
    if (cancelled(linkedNow)) return cancelled(linkedNow)
  }
  const cards = []
  for (const item of unit.cards) {
    const fact = await cardFact(gh,item.itemId)
    if (!fact) return wait('no se pudo releer una de sus tarjetas')
    cards.push({...item,...fact})
  }
  if (heldBy(config,cards)) return wait('una de sus tarjetas está ' + heldBy(config,cards))
  if (cards.some(card => !inPlace(config,unit,memory,card)))
    return wait('no todas sus tarjetas están en ' + config.statuses.ready)
  if (!proposals) return wait('no se pueden leer los pedidos de Acciones')
  if (proposals.some(item => item.status === 'proposed' && !Object.hasOwn(memory.resolved,item.id) &&
      (item.task === unit.key || String(item.task).startsWith(unit.key + '-r'))))
    return wait('tiene un pedido pendiente en Acciones')

  const found = (await gh(mergeQuery,{owner,name:repo,number}))?.repository
  const pull = found?.pullRequest
  const read = await readPull(gh,owner,repo,number,requiredFor(config,repo))
  if (!pull || !read) return wait('no se pudo releer su PR')
  // The merge pins only the head: a base changed between the two reads is refused here.
  if (pull.headRefOid !== read.head || pull.baseRefName !== read.base) return wait('el PR cambió mientras se leía')
  if (pull.state !== 'OPEN') return wait('el PR ya no está abierto')
  if (several(unit,memory) && !bases(config,repo).includes(pull.baseRefName)) return unlisted(repo,number,pull.baseRefName)
  if (pull.isDraft !== false) return wait('el PR está en borrador')
  if (pull.isCrossRepository !== false) return person('El PR viene de un fork.','Revísalo y mergéalo a mano.')
  if (!bases(config,repo).includes(pull.baseRefName)) return wait('su rama base no está en la lista de merge')
  if (pull.mergeable !== 'MERGEABLE') return wait('GitHub no confirma que se pueda mergear sin conflictos')
  if (read.checks !== 'green') return wait('sus checks no están en verde')
  const threads = pull.reviewThreads
  if (!threads || threads.pageInfo?.hasNextPage !== false || threads.nodes.some(thread => thread?.isResolved !== true))
    return again('tiene hilos de revisión sin resolver')
  const reviews = pull.latestOpinionatedReviews
  if (pull.reviewDecision === 'CHANGES_REQUESTED' || !reviews || reviews.pageInfo?.hasNextPage !== false ||
      reviews.nodes.some(review => !review || review.state === 'CHANGES_REQUESTED'))
    return person('Una revisión del PR pide cambios.','Resuelve la revisión en GitHub o pide a quien la hizo que la retire.')

  const outsider = who => person(who + ' no es de alguien con acceso al repositorio.','Revisa el PR y mergéalo a mano si corresponde.')
  if (!trusted(pull.authorAssociation)) return outsider('El PR')
  const linked = pull.closingIssuesReferences
  if (!linked || linked.pageInfo?.hasNextPage !== false) return person('No se pueden leer todos los issues del PR.',
    'Revisa el PR y mergéalo a mano si corresponde.')
  const login = issue => issue.repository.owner.login.toLowerCase()
  const issues = new Map(linked.nodes.map(issue => [login(issue) + '/' + issue.repository.name + '#' + issue.number,issue.authorAssociation]))
  const ours = linked.nodes.filter(issue => login(issue) === owner.toLowerCase())
    .map(issue => ({repo:issue.repository.name,number:issue.number}))
  // An issue it closes that the task did not have, with no card: its other pull requests are read too.
  const extra = ours.filter(issue => !unit.issueRefs.some(known => refOf(known) === refOf(issue)))
  // Merging closes it too, so `exclude` covers it as it does the task's own.
  if (extra.some(issue => leftIssue(config,issue)))
    return wait('la tarea está excluida')
  const more = extra.length ? await lookUp(extra) : null
  if (more) {
    if (unclear(more)) return person(unclear(more),unclearStep)
    if (excluded(config,{...unit,found:more})) return wait('la tarea está excluida')
    if (homeless(more)) return homeless(more)
    if (cancelled(more)) return cancelled(more)
    if (unseen(more).length) return person('El PR ' + repo + '#' + number + ' también cierra ' + refs(extra) +
      ', que tiene otro PR que el piloto no ve (' + refs(unseen(more)) + ').',
    'Agrega la tarjeta de ese issue al tablero, o mergéalos a mano.')
  }
  for (const issue of [...linkedNow?.issues ?? [],...more?.issues ?? []])
    issues.set(owner.toLowerCase() + '/' + issue.repo + '#' + issue.number,issue.author)
  for (const [key,association] of issues) if (!trusted(association)) return outsider('El issue ' + key)

  if (checkedSince(run) === null) return person('El flujo ' + plain(run.task,80) + ' no permite saber qué commit se revisó.',
    'Revisa el PR y mergéalo a mano, o usa un flujo cuya revisión pueda devolver el trabajo al desarrollo (onRejected).')
  const verified = await verifiedHead({memory,key:unit.key,home:unit.repo,run,pull,number,owner,repo,activity})
  if (!verified) return wait('no se pudo confirmar qué commit revisó el flujo')
  if (verified.head !== pull.headRefOid || verified.base !== pull.baseRefName)
    return again('su último commit no pasó por la revisión del flujo')

  if (pull.mergeStateStatus === 'BLOCKED' || pull.mergeStateStatus === 'BEHIND') return person(
    'Las reglas de la rama no dejan mergear el PR (' + pull.mergeStateStatus + ').','Completa lo que pide GitHub en el PR.')
  if (!['CLEAN','HAS_HOOKS','UNSTABLE'].includes(pull.mergeStateStatus)) return wait('GitHub todavía no confirma que se pueda mergear')
  const method = found.mergeCommitAllowed ? 'MERGE' : found.squashMergeAllowed ? 'SQUASH' : null
  if (!method) return person('El repositorio ' + repo + ' no permite merge commit ni squash.','Mergea el PR a mano.')
  return {ok:{id:pull.id,head:pull.headRefOid,base:pull.baseRefName,method,closes:ours.map(refOf),
    aside:asideOf({...unit,found:linkedNow}).length > 0}}
}

/** Completed tasks with open pull requests, one of them at least into a listed base, oldest first. */
function candidates({config,board,pulls,flows,memory}) {
  return buildUnits(board.cards,config).filter(unit => {
    const reads = unit.targets.map(item => ({...item,pr:pulls.get(refOf(item))}))
    if (!reads.length || reads.some(item => !item.pr) || excluded(config,unit) || flowFor(flows,unit.key)?.status !== 'completed' ||
        Object.hasOwn(memory.needs,unit.key) || unsettled(memory,unit.key)) return false
    // With several, one that goes elsewhere is told to a person.
    return several(unit,memory) || reads[0].pr.state === 'OPEN' && bases(config,reads[0].repo).includes(reads[0].pr.base)
  }).sort((a,b) => a.createdAt.localeCompare(b.createdAt) || a.key.localeCompare(b.key))
}
// What the cached board already rules out is not worth reading again.
const readyOnBoard = (config,unit,memory) => !heldBy(config,unit.cards) && unit.cards.every(card => inPlace(config,unit,memory,card))

/** What is kept of a merge before it is sent, to tell afterwards what it left. */
function intentFor(unit,ref,gate) {
  const part = unit.found?.open.some(other => refOf(other) === refOf(ref))
  return {...(part ? {partial:true} : {}),last:unit.targets.length === 1,issues:unit.issueRefs.map(({repo,number}) => ({repo,number})),
    closes:gate.closes,...(gate.aside ? {aside:true} : {})}
}

/**
 * Whether a merge leaves nothing of its task to do. It was the last open one, and each issue of the task, read after it,
 * is closed or was closed by a pull request of this round. With one set aside by `exclude`, only a closed issue counts.
 * null while an issue cannot be read.
 */
async function finished(gh,owner,memory,intent) {
  // An intent saved by an earlier version says only whether it was whole.
  if (!intent.issues) return intent.done ?? !intent.partial
  if (!intent.last) return false
  const earlier = (memory.parts?.[intent.key] ?? []).flatMap(merge => Array.isArray(merge.closes) ? merge.closes : [])
  for (const {repo,number} of intent.issues) {
    let issue
    try { issue = (await gh(stateQuery,{owner,name:repo,number}))?.repository?.issue }
    catch (error) { if (error.limited) throw error }
    if (!issue) return null
    if (issue.state === 'CLOSED') continue
    const ref = repo + '#' + number
    if (intent.aside || !intent.closes.includes(ref) && (issue.stateReason === 'REOPENED' || !earlier.includes(ref))) return false
  }
  return true
}

function record(memory,intent,commit,done,now) {
  const {key,task,repo,pr,head,base,partial,closes} = intent
  const merge = {task,repo,pr,head,base,commit:commit ?? null,at:new Date(now).toISOString()}
  // What leaves the task open is not one of the merged tasks, whatever an earlier round of it was.
  const kept = done ? memory.merged : memory.parts
  kept[key] = done ? merge : [...kept[key] ?? [],{...merge,...(closes?.length ? {closes} : {})}]
  if (!done) delete memory.merged[key]
  delete memory.quiet?.[key]
  for (const old of Object.keys(kept).slice(0,-keptMerges)) delete kept[old]
  delete memory.merging
  delete memory.rework[key]
  delete memory.waiting[key]
  delete memory.mergeWaits[key]
  for (const id of Object.keys(memory.mergeFails)) if (id.startsWith(key + '@')) delete memory.mergeFails[id]
  note(memory,key + (partial && !done ? ': mergeada una parte, ' : ': mergeado ') + repo + '#' + pr + ' en ' + base + ' (head ' + head.slice(0,12) +
    ', merge ' + String(commit ?? 'sin confirmar').slice(0,12) + ')',now)
}

/** What became of a merge that was sent: read from GitHub, whatever the request answered. */
async function outcome(gh,owner,intent) {
  const pull = (await gh(mergeQuery,{owner,name:intent.repo,number:intent.pr}))?.repository?.pullRequest
  return pull ? {merged:pull.state === 'MERGED' && pull.headRefOid === intent.head,commit:pull.mergeCommit?.oid} : null
}

/** Records a merge that was made, or keeps it aside while what it left cannot be read. */
async function conclude({config,gh,memory,board,intent,commit,save,move,now}) {
  const done = await finished(gh,config.board.owner,memory,intent)
  if (done === null) {
    if (!memory.unsettled[intent.key]) note(memory,intent.key + ': mergeado ' + intent.repo + '#' + intent.pr + ', sin poder leer su issue',now())
    memory.unsettled[intent.key] = {...intent,commit:commit ?? null}
    delete memory.merging
    delete memory.mergeWaits[intent.key]
    return save()
  }
  delete memory.unsettled[intent.key]
  record(memory,intent,commit,done,now())
  await save()
  await moveMerged({config,memory,board,key:intent.key,done,move})
}

/** Moves every card of a merged task, also an issue GitHub leaves open. Upkeep repeats it if this cannot. */
async function moveMerged({config,memory,board,key,done,move}) {
  // Until the task is done only the merged pull request's card moves, by the facts of the next read.
  if (!done) return
  const unit = buildUnits(board.cards,config).find(item => item.key === key)
  // Excluded since the merge was sent: it is recorded, and its cards are left alone.
  if (!unit || excluded(config,unit)) return
  for (const card of unit.cards) {
    if (card.status === config.statuses.merged || card.execution || config.frozen.includes(card.status)) continue
    try { await move(memory,card.itemId,card.status,config.statuses.merged) }
    catch (error) { note(memory,key + ': no se pudo mover una tarjeta: ' + error.message) }
  }
}

/**
 * At most one merge. Returns the requests for a person it raised; what it saw otherwise stays in memory: merges,
 * what each task waits for, what needs another round and the repositories whose base is broken.
 */
export async function mergePass({state,config,gh,activity,board,pulls,flows,proposals,memory,save,move,now}) {
  const owner = config.board.owner
  const asked = []
  // A merge that was sent and never confirmed, such as when the server stopped, is settled before anything else.
  if (memory.merging) {
    const found = await outcome(gh,owner,memory.merging).catch(error => { readFailed(error) })
    if (!found) return asked
    if (found.merged) await conclude({config,gh,memory,board,intent:memory.merging,commit:found.commit,save,move,now})
    else delete memory.merging
    await save()
  }
  for (const intent of Object.values(memory.unsettled))
    await conclude({config,gh,memory,board,intent,commit:intent.commit,save,move,now})
  const list = candidates({config,board,pulls,flows,memory})
  // Recorded as soon as the flow is seen completed, before anything else can be pushed to the branch.
  for (const unit of list) for (const {repo,number} of unit.targets) {
    const run = flowFor(flows,unit.key), pr = pulls.get(repo + '#' + number)
    const known = verifiedFor(memory,unit.key,repo + '#' + number)
    if ((known?.task === run.task && known.job === run.jobId) || checkedSince(run) === null || pr.draft) continue
    // One that cannot be read is said by the conditions below, or asked again on a later pass.
    const pull = await gh(mergeQuery,{owner,name:repo,number}).then(found => found?.repository?.pullRequest)
      .catch(error => { readFailed(error) })
    if (pull) await verifiedHead({memory,key:unit.key,home:unit.repo,run,pull,number,owner,repo,activity})
  }
  const waits = {}, brakes = {}
  // A repository nobody is waiting to merge into has nothing to say.
  for (const unit of list) for (const {repo} of unit.targets) if (memory.brakes[repo]) brakes[repo] = memory.brakes[repo]
  // Also of a repository a part was merged into, where no pull request waits: it is set again while it stays red.
  const checked = new Set()
  let merged = false
  for (const unit of list.filter(unit => readyOnBoard(config,unit,memory))) {
    const key = unit.key
    if (merged || unit.targets.some(({repo}) => checked.has(repo) && brakes[repo])) continue
    const run = flowFor(flows,key)
    // Every one of the task has to pass before the first of them is merged.
    const gates = []
    for (const ref of unit.targets) {
      const gate = await mergeGate({config,gh,activity,unit,ref,run,memory,proposals,flows}).catch(readFailed)
      gates.push({ref,gate})
      // Nothing was learned of the repository: a known brake stays, and it is read again for the next task.
      if (gate.unread) continue
      checked.add(ref.repo)
      if (gate.broken) break
      delete brakes[ref.repo]
    }
    // Reading the others took time: the one to merge is read whole again, last, with the settings and the flow of now.
    if (gates.length > 1 && gates.every(item => item.gate.ok)) {
      const latest = await readConfig(state)
      if (!latest || !(await readSwitch(state)).enabled) break
      const [{ref}] = gates
      const flow = flowFor(await readFlows(state),key)
      gates[0] = {ref,gate:flow?.status !== 'completed' || flow.jobId !== run.jobId ? wait('su flujo cambió') :
        await mergeGate({config:latest,gh,activity,unit,ref,run:flow,memory,proposals,flows}).catch(readFailed)}
    }
    const stop = gates.find(item => item.gate.broken)
    if (stop) {
      const {gate} = stop, repo = gate.repo
      const known = brakes[repo] ?? memory.brakes[repo]
      if (known?.head !== gate.head) note(memory,gate.broken,now())
      brakes[repo] = {reason:gate.broken,head:gate.head,at:known?.at ?? new Date(now()).toISOString()}
      if (leftOpen(unit,memory)) waits[key] = {...about(unit),reason:'Sin mergear: ' + gate.broken + halfSaid(unit,memory),
        since:memory.mergeWaits[key]?.since ?? new Date(now()).toISOString()}
      continue
    }
    const failed = kind => gates.find(item => item.gate[kind])
    const said = (item,text) => (several(unit,memory) && !text.includes(refOf(item.ref)) ? refOf(item.ref) + ': ' : '') + text
    const person = failed('person'), rework = !person && failed('again')
    let held = person || rework || !failed('wait') ? undefined : said(failed('wait'),failed('wait').gate.wait)
    let ask = person ? {reason:said(person,person.gate.person),step:person.gate.step} : null
    const head = headOf(unit,pulls)
    if (rework) {
      const why = said(rework,rework.gate.again)
      // Only a card in a column that goes back to development can get another round.
      if (config.statuses.reopen.includes(config.statuses.ready)) {
        if (memory.rework[key]?.head !== head) note(memory,key + ': no se mergea, ' + why,now())
        memory.rework[key] = {head,why}
        held = why
      } else ask = {reason:'No se puede mergear: ' + why + '.',step:'Revisa el PR y mergéalo a mano.'}
    }
    if (gates.every(item => item.gate.ok)) {
      // The order of `checkouts`: the first one now, the others on later passes, each checked again.
      const [{ref,gate}] = gates
      const {repo,number} = ref
      const intent = {key,task:run.task,repo,pr:number,head:gate.ok.head,base:gate.ok.base,...intentFor(unit,ref,gate.ok)}
      memory.merging = intent
      await save()
      // Turned off, or the permission withdrawn, while the conditions were being read: nothing is merged.
      const latest = await readConfig(state)
      if (!(await readSwitch(state)).enabled || !latest || !bases(latest,repo).includes(intent.base) || excluded(latest,unit) ||
          latest.exclude.includes(repo + '#*') || intent.closes.some(ref => {
            const [name,issue] = ref.split('#')
            return leftIssue(latest,{repo:name,number:issue})
          })) {
        delete memory.merging
        break
      }
      merged = true
      let failure, commit
      try { commit = (await gh(mergeMutation,{id:gate.ok.id,head:gate.ok.head,method:gate.ok.method}))?.mergePullRequest?.pullRequest?.mergeCommit?.oid }
      catch (error) {
        if (error.limited) throw error
        failure = error
      }
      if (failure) {
        const found = await outcome(gh,owner,intent).catch(error => { readFailed(error) })
        // Without an answer the intent stays, and the next pass asks again.
        if (!found) continue
        if (found.merged) { failure = null; commit = found.commit }
      }
      if (!failure) {
        await conclude({config,gh,memory,board,intent,commit,save,move,now})
        continue
      }
      delete memory.merging
      const id = key + '@' + intent.head
      memory.mergeFails[id] = (memory.mergeFails[id] ?? 0) + 1
      note(memory,key + ': GitHub rechazó el merge (' + memory.mergeFails[id] + '): ' + failure.message,now())
      held = 'GitHub rechazó el merge; se vuelve a intentar'
      if (memory.mergeFails[id] >= config.maxAttempts) {
        delete memory.mergeFails[id]
        held = undefined
        ask = {reason:'GitHub rechazó el merge ' + config.maxAttempts + ' veces. ' + plain(failure.message,200),
          step:'Revisa el PR y mergéalo a mano, o resuelve lo que GitHub indica.'}
      }
    }
    if (ask) asked.push(needs(unit,pulls,ask.reason + halfSaid(unit,memory),ask.step))
    else if (held) waits[key] = {...about(unit),reason:'Sin mergear: ' + held + (leftOpen(unit,memory) ? '.' + halfSaid(unit,memory) : ''),
      since:memory.mergeWaits[key]?.since ?? new Date(now()).toISOString()}
  }
  // After a merge the others are judged again, against the new base.
  memory.mergeWaits = merged ? {...memory.mergeWaits,...waits} : waits
  if (merged) for (const key of Object.keys(memory.merged)) delete memory.mergeWaits[key]
  memory.brakes = brakes
  return asked
}

/** For a dry run: what the merge step would do, and why it would not. */
export async function mergePreview({config,gh,activity,board,pulls,flows,proposals,memory}) {
  const lines = []
  const copy = structuredClone(memory)
  for (const unit of candidates({config,board,pulls,flows,memory:copy})) {
    const gates = []
    for (const ref of unit.targets)
      gates.push({ref,gate:await mergeGate({config,gh,activity,unit,ref,run:flowFor(flows,unit.key),memory:copy,proposals,flows})
        .catch(readFailed)})
    const all = gates.every(item => item.gate.ok)
    for (const [at,{ref,gate}] of gates.entries()) lines.push('  - ' + unit.key + ' (' + refOf(ref) + '): ' + (!gate.ok ?
      'no: ' + (gate.broken ?? gate.wait ?? gate.person ?? gate.again) : !all ? 'listo, pero no se mergea ninguno mientras otro no pase' :
        at ? 'listo, espera su turno' : 'se mergearía en ' + gate.ok.base + ' con ' + (gate.ok.method === 'MERGE' ? 'merge commit' : 'squash')))
  }
  return lines
}
