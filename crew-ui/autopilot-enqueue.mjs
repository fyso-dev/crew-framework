// `crew autopilot enqueue`: one shot, for a scheduler. It fills the board's queue column with open issues the autopilot
// may take. Opt-in through `enqueue` in .crew/autopilot.json. It never starts an agent, and it only adds cards and sets
// their status.
import {join} from 'node:path'
import {buildUnits,cardFact,enqueuedPath,excluded,ghRunner,heldBy,closed,moveMutation,readBoard,readConfig,readFlows,
  readJson,readMemory,roundOf,trusted} from './autopilot.mjs'
import {writeJson} from './operator.mjs'
import {acquireLock} from './task-locks.mjs'

const issueFields = `id number title state createdAt authorAssociation assignees(first:1){totalCount}
  labels(first:30){pageInfo{hasNextPage} nodes{name}}
  closedByPullRequestsReferences(first:30,includeClosedPrs:true){pageInfo{hasNextPage} nodes{state}}`
export const issuesQuery = `query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){
  issues(states:OPEN,first:50,after:$after,orderBy:{field:CREATED_AT,direction:ASC}){pageInfo{hasNextPage endCursor}
    nodes{${issueFields}}}}}`
export const issueQuery = `query($id:ID!){node(id:$id){... on Issue{${issueFields}}}}`
export const addCardMutation = `mutation($project:ID!,$content:ID!){addProjectV2ItemById(input:{projectId:$project,contentId:$content}){item{id}}}`

/** Why an issue, by what GitHub says of it, may not be queued, or ''. Whatever cannot be read counts against it. */
function refusal(issue,skipLabels) {
  if (issue?.state !== 'OPEN') return 'ya no está abierto'
  if (!trusted(issue.authorAssociation)) return 'autor externo'
  if (issue.assignees?.totalCount !== 0) return 'asignada'
  const labels = issue.labels
  if (skipLabels.length && (!labels || labels.pageInfo?.hasNextPage !== false ||
      labels.nodes.some(label => skipLabels.some(skip => skip.toLowerCase() === label.name.toLowerCase())))) return 'con una etiqueta excluida'
  const pulls = issue.closedByPullRequestsReferences
  if (!pulls || pulls.pageInfo?.hasNextPage !== false || pulls.nodes.some(pull => !pull || pull.state !== 'CLOSED'))
    return 'con un PR abierto o mergeado'
  return ''
}

async function openIssues(gh,owner,name) {
  const found = []
  let after
  for (let page = 0; page < 40; page++) {
    const issues = (await gh(issuesQuery,{owner,name,...(after ? {after} : {})}))?.repository?.issues
    if (!issues) throw Error('No se pudieron leer los issues de ' + owner + '/' + name)
    found.push(...issues.nodes)
    if (!issues.pageInfo.hasNextPage) break
    after = issues.pageInfo.endCursor
  }
  return found
}

export async function enqueue({workspace,state = join(workspace,'.crew'),gh,dryRun = false}) {
  const config = await readConfig(state)
  if (!config?.enqueue) return {off:true,why:config ? 'autopilot.json no tiene el bloque enqueue' : 'falta .crew/autopilot.json'}
  const run = () => fill({workspace,state,config,dryRun,gh:gh ?? ghRunner({cwd:workspace,readOnly:dryRun})})
  // A dry run writes nothing, not even the lock.
  if (dryRun) return run()
  const lock = await acquireLock(state,'autopilot-enqueue')
  if (!lock) return {busy:true}
  try { return await run() } finally { await lock.release() }
}

async function fill({state,config,gh,dryRun}) {
  const {max = 3,from = ['Plan'],repositories = Object.keys(config.checkouts),skipLabels = []} = config.enqueue
  const {queue,queued:column = queue[0]} = config.statuses
  const {owner} = config.board
  const board = await readBoard(gh,config)
  if (!board.options[column]) throw Error('El tablero no tiene la columna ' + column)
  const [flows,memory] = await Promise.all([readFlows(state),readMemory(state)])
  const units = buildUnits(board.cards,config)
  // `from` may name a frozen column: for this command alone it is not frozen.
  const holding = {...config,frozen:config.frozen.filter(name => !from.includes(name))}
  const flowsOf = key => flows.filter(run => roundOf(run.task,key) && run.status !== 'discarded')
  // A closed card left in a column the autopilot never touches holds the whole task, also one of `from`.
  const shut = unit => unit?.cards.find(card => closed(card) && config.frozen.includes(card.status))
  // `half` are the tasks of several cards this command started to move and has not seen through.
  const saved = await readJson(enqueuedPath(state),65536).catch(() => null)
  let {at,half = []} = saved ?? {}
  const save = () => writeJson(enqueuedPath(state),{...(at ? {at} : {}),...(half.length ? {half} : {})})
  const drop = async entry => { half = half.filter(other => other !== entry); if (!dryRun) await save() }
  const move = async id => gh(moveMutation,{project:board.projectId,item:id,field:board.fieldId,option:board.options[column]})

  const result = {off:false,dryRun,column,max,waiting:0,queued:[],skipped:[]}
  const {skipped} = result
  // They are finished first, in the place they already have. Only what is still as this command left it is touched.
  const pending = new Set()
  let stuck = 0
  for (const entry of half) {
    const cards = entry.cards.map(was => ({was,card:board.cards.find(card => card.itemId === was.itemId)}))
    const unit = units.find(unit => cards.some(item => unit.cards.includes(item.card)))
    if (entry.column !== column || !unit || cards.some(item => !item.card) || excluded(config,unit) || heldBy(holding,unit.cards) || shut(unit) ||
        flowsOf(unit.key).length || Object.hasOwn(memory.needs,unit.key) || Object.hasOwn(memory.merged,unit.key) ||
        unit.cards.some(card => !closed(card) && card.status && card.status !== column && !from.includes(card.status))) {
      await drop(entry)
      continue
    }
    try {
      const open = cards.filter(item => !closed(item.card))
      const facts = await Promise.all(open.map(item => cardFact(gh,item.was.itemId)))
      const rest = open.map((item,index) => ({...item,now:facts[index]})).filter(item => item.now?.status !== column)
      // Nothing left to move, or nothing that was moved: then it is a task like any other. A card that is neither where
      // it was sent nor untouched since was moved by a person.
      let stop = !rest.length || rest.length === open.length || facts.some(fact => !fact || fact.execution) ||
        rest.some(({was,now}) => now.status !== was.status || now.statusAt !== was.statusAt)
      for (const {card} of open) if (!stop && card.type === 'issue')
        stop = Boolean(refusal((await gh(issueQuery,{id:card.contentId}))?.node,skipLabels))
      if (stop) { await drop(entry); continue }
      pending.add(unit.key)
      if (!dryRun) for (const {was} of rest) await move(was.itemId)
      const [{card,was}] = rest
      result.queued.push({ref:card.repo + '#' + card.number,key:unit.key,from:was.status || 'sin estado'})
      await drop(entry)
    } catch (error) {
      pending.add(unit.key)
      stuck++
      result.error = error.message
    }
  }

  // Already waiting: a task with a card in a queue column that the autopilot would still take from there, and one
  // that could not be finished just now. Those finished above are counted with what this run queued.
  const waiting = stuck + units.filter(unit => !pending.has(unit.key)).filter(unit => {
    const open = unit.cards.filter(card => !closed(card))
    if (!open.some(card => queue.includes(card.status)) || excluded(config,unit) || heldBy(config,unit.cards) ||
        Object.hasOwn(memory.needs,unit.key) || Object.hasOwn(memory.merged,unit.key)) return false
    const runs = flowsOf(unit.key)
    if (runs.some(run => run.status !== 'blocked')) return false
    return Boolean(runs.length) || !config.requireUnassigned || !open.some(card => card.assigned)
  }).length

  result.waiting = waiting
  const eligible = []
  for (const repo of repositories) for (const issue of await openIssues(gh,owner,repo)) {
    const same = item => item.repo.toLowerCase() === repo.toLowerCase() && item.number === issue.number
    const card = board.cards.find(item => item.type === 'issue' && same(item))
    const unit = card ? units.find(item => item.cards.includes(card)) : units.find(item => item.issueRefs.some(same))
    const name = card?.repo ?? repo
    const ref = name + '#' + issue.number
    const key = unit?.key ?? name + '-' + issue.number
    // Already where the autopilot takes work from: counted above, and nothing to say about it.
    if (card && queue.includes(card.status) || pending.has(key)) continue
    const alone = {key,cards:[{repo:name,number:issue.number}]}
    const open = unit?.cards.filter(item => !closed(item)) ?? []
    const elsewhere = open.find(item => item.status && !from.includes(item.status))
    const why = excluded(config,unit ?? alone) || excluded(config,alone) ? 'excluida' : refusal(issue,skipLabels) ||
      (unit && heldBy(holding,unit.cards)) ||
      (shut(unit) ? 'su tarjeta cerrada ' + shut(unit).repo + '#' + shut(unit).number + ' sigue en ' + shut(unit).status : '') ||
      (elsewhere ? 'en ' + elsewhere.status : '') ||
      (flowsOf(key).length || flowsOf(name + '-' + issue.number).length ? 'ya tiene un flujo' : '') ||
      (Object.hasOwn(memory.needs,key) ? 'espera a una persona' : '') ||
      (Object.hasOwn(memory.merged,key) ? 'mergeada' : '')
    if (why) skipped.push({ref,why})
    else eligible.push({ref,key,repo:name,number:issue.number,id:issue.id,card,createdAt:issue.createdAt})
  }
  // Cards of the board first, then issues without one; oldest first.
  eligible.sort((a,b) => Number(!a.card) - Number(!b.card) || String(a.createdAt).localeCompare(String(b.createdAt)) ||
    a.ref.localeCompare(b.ref))

  const taken = new Set()
  for (const item of eligible) {
    // Two issues of one task are one place in the queue.
    if (taken.has(item.key)) continue
    if (waiting + result.queued.length >= max) { skipped.push({ref:item.ref,why:'la cola está llena'}); continue }
    const done = () => { taken.add(item.key); result.queued.push({ref:item.ref,key:item.key,from:item.card ? item.card.status || 'sin estado' : 'sin tarjeta'}) }
    // Every open card of the task still waiting goes with it: one left in a frozen column would hold the whole task.
    const others = (units.find(unit => unit.key === item.key)?.cards ?? []).filter(card => card.itemId !== item.card?.itemId &&
      !closed(card) && !queue.includes(card.status) && (!card.status || from.includes(card.status)))
    const refuse = card => {
      skipped.push({ref:item.ref,why:'otra tarjeta de su tarea no se puede encolar (' + card.repo + '#' + card.number + ')'})
      taken.add(item.key)
    }
    const refused = others.find(card => card.type === 'issue' && !eligible.some(other => other.card?.itemId === card.itemId))
    if (refused) { refuse(refused); continue }
    if (dryRun) { done(); continue }
    try {
      // Read again right before writing: whatever changed since wins.
      const why = refusal((await gh(issueQuery,{id:item.id}))?.node,skipLabels)
      if (why) { skipped.push({ref:item.ref,why}); continue }
      let changed
      for (const card of others) if (!changed && card.type === 'issue' &&
          refusal((await gh(issueQuery,{id:card.contentId}))?.node,skipLabels)) changed = card
      if (changed) { refuse(changed); continue }
      // Adding a card that is already there answers with that card, so no run can duplicate one.
      const itemId = item.card?.itemId ??
        (await gh(addCardMutation,{project:board.projectId,content:item.id}))?.addProjectV2ItemById?.item?.id
      const now = itemId && await cardFact(gh,itemId)
      if (now && queue.includes(now.status)) { skipped.push({ref:item.ref,why:'ya en la cola'}); continue }
      if (!now || now.execution || now.status && !from.includes(now.status)) { skipped.push({ref:item.ref,why:'la tarjeta cambió'}); continue }
      // All are read before any is moved: a task is queued whole or not at all.
      const facts = await Promise.all(others.map(card => cardFact(gh,card.itemId)))
      if (facts.some((fact,index) => !fact || fact.execution || fact.status !== others[index].status)) {
        skipped.push({ref:item.ref,why:'la tarjeta cambió'}); continue
      }
      const cards = [{itemId,...now},...others.map((card,index) => ({itemId:card.itemId,...facts[index]}))]
      // With several cards, what is about to be moved is written first: a later run can finish it.
      const entry = cards.length > 1 ? {column,cards:cards.map(({itemId,status,statusAt}) => ({itemId,status,statusAt}))} : null
      if (entry) { half = [...half,entry]; await save() }
      for (const card of cards) await move(card.itemId)
      if (entry) await drop(entry)
      done()
    } catch (error) {
      // What was already queued stays, and the next run goes on from the board.
      result.error = error.message
      break
    }
  }
  if (!dryRun && result.queued.length) { at = new Date().toISOString(); await save() }
  return result
}

export function describe(result) {
  if (result.off) return 'Encolado desactivado: ' + result.why + '.'
  if (result.busy) return 'Otra corrida de encolado está en marcha; no se hizo nada.'
  const lines = ['En la cola antes de esta corrida: ' + result.waiting + ' de ' + result.max + '.',
    (result.dryRun ? 'Se encolarían' : 'Encoladas') + ' (' + result.column + '): ' +
      (result.queued.map(item => item.ref + ' (' + item.from + ')').join(', ') || 'ninguna')]
  const groups = new Map()
  for (const {ref,why} of result.skipped) groups.set(why,[...(groups.get(why) ?? []),ref])
  if (groups.size) lines.push('Saltadas:',...[...groups].map(([why,refs]) => '  - ' + why + ' (' + refs.length + '): ' +
    refs.slice(0,10).join(', ') + (refs.length > 10 ? ', …' : '')))
  if (result.error) lines.push('Error: ' + result.error)
  return lines.join('\n')
}

export const usage = 'Usage: crew autopilot enqueue [--state-root <project>] [--dry-run] [--json]'

export async function enqueueCli(workspace,args,{log = console.log,error:fail = console.error} = {}) {
  const [command,...flags] = args
  if (command !== 'enqueue' || flags.some(flag => !['--dry-run','--json'].includes(flag))) { fail(usage); return 2 }
  try {
    const result = await enqueue({workspace,dryRun:flags.includes('--dry-run')})
    log(flags.includes('--json') ? JSON.stringify(result) : describe(result))
    return result.error ? 1 : 0
  } catch (error) {
    fail(error.message)
    return 1
  }
}
