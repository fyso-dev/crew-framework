// A task's pull request is found by the issues it closes. One that does only part of an issue closes none, so GitHub
// links nothing: it is taken from the issue's cross references, only when it says so itself and the task's own flow
// made it. A mention is never enough, and nothing is guessed. Every issue of the task is read, with a card or not: that
// is also how the pull requests that close an issue without a card are seen.
import {endableFlows} from './flows.mjs'
import {buildUnits,closed,excluded,flowFor,isActive,knownTask,refOf,roundOf,trusted} from './autopilot.mjs'

export const partsQuery = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){issue(number:$number){
  state stateReason authorAssociation
  closedByPullRequestsReferences(first:20,includeClosedPrs:true){pageInfo{hasNextPage} nodes{number state mergedAt repository{name owner{login}}}}
  timelineItems(first:100,after:$after,itemTypes:[CROSS_REFERENCED_EVENT]){pageInfo{hasNextPage endCursor} nodes{
    ... on CrossReferencedEvent{source{__typename ... on PullRequest{number state createdAt mergedAt isCrossRepository authorAssociation
      headRefName body closingIssuesReferences(first:1){totalCount} repository{name owner{login}}}}}}}}}}`

// GitHub's clock and this one may differ a little.
const skew = 10 * 1000
const pages = 10
// With more issues than this, what the task has cannot be told.
const maxIssues = 10
const one = String.raw`(?:(?:[\w.-]+\/[\w.-]+)?#\d+|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/\d+)`
const line = new RegExp(String.raw`^ {0,3}(?:[-*+] +)?(?:\*\*|__)?part of(?:\*\*|__)?:?(?:\*\*|__)? +(${one}(?: *(?:,|and|&|y) *${one})*)(?![\w-])`,'i')

/** The issues a description says, on a line of its own, that it is part of, as `owner/repo#n`. Code, quotes and comments do not count. */
export function partOf(body,owner,repo) {
  const found = new Set()
  let fence
  for (const text of String(body ?? '').replace(/<!--[\s\S]*?(?:-->|$)/g,'').split(/\r?\n/)) {
    const mark = /^ {0,3}(```|~~~)/.exec(text)?.[1]
    if (mark) fence = fence === mark ? undefined : fence ?? mark
    const list = !fence && !mark && line.exec(text)?.[1]
    for (const [ref] of list ? list.matchAll(new RegExp(one,'g')) : []) {
      const url = /github\.com\/([\w.-]+\/[\w.-]+)\/\w+\/(\d+)$/.exec(ref)
      found.add((url ? url[1] + '#' + url[2] : ref.startsWith('#') ? owner + '/' + repo + ref : ref).toLowerCase())
    }
  }
  return found
}

export const refs = list => list.map(item => item.repo + '#' + item.number).join(', ')

/**
 * What GitHub says now of the issues of a task: each one's state and author, the pull requests that close them
 * (`closing`), and the open and merged ones that do part of one. `outside` are those in what `exclude` leaves alone, and
 * `ignored` the ones that name an issue and are not taken, each with why. `home` is the task's own repository.
 */
export async function findParts({gh,activity,config,key,home,issues,flows,now = Date.now()}) {
  const owner = config.board.owner
  const mine = node => node?.repository?.owner?.login?.toLowerCase() === owner.toLowerCase()
  const rounds = flows.filter(run => roundOf(run.task,key))
  const during = time => rounds.some(run => time >= Date.parse(run.createdAt) - skew &&
    time <= (isActive(run) ? now : Date.parse(run.updatedAt)) + skew)
  // The prompt the autopilot wrote itself: a round that was given this pull request to work on.
  const given = (repo,number) => rounds.some(run => new RegExp('Existing PR ' + (repo === home ? '(?:' + owner + '/' +
    repo.replaceAll('.','\\.') + ')?' : owner + '/' + repo.replaceAll('.','\\.')) + '#' + number + '(?!\\d)').test(String(run.prompt)))
  const pushed = async (repo,branch) => {
    try { return during((await activity(owner,repo,branch))?.at) }
    catch { return false }
  }
  const own = new Set(issues.map(issue => (owner + '/' + issue.repo + '#' + issue.number).toLowerCase()))
  const found = {open:[],merged:[],outside:[],ignored:[],closing:[],issues:[]}
  // Not all of it could be read: whether there is another one cannot be told.
  if (issues.length > maxIssues) return {...found,truncated:true}
  const seen = new Set(), sources = []
  for (const issue of issues) {
    let after
    for (let page = 0;; page++) {
      if (page >= pages) { found.truncated = true; break }
      const data = (await gh(partsQuery,{owner,name:issue.repo,number:issue.number,...(after ? {after} : {})}))?.repository?.issue
      const closing = data?.closedByPullRequestsReferences, items = data?.timelineItems
      if (!closing || !items) return {...found,unread:true}
      if (!page) {
        found.issues.push({repo:issue.repo,number:issue.number,state:data.state,stateReason:data.stateReason ?? null,
          author:data.authorAssociation})
        for (const node of closing.nodes.filter(mine)) if (!seen.has(node.repository.name + '#' + node.number)) {
          seen.add(node.repository.name + '#' + node.number)
          found.closing.push({repo:node.repository.name,number:node.number,state:node.state,
            ...(node.mergedAt ? {mergedAt:node.mergedAt} : {})})
        }
        if (closing.pageInfo?.hasNextPage) found.truncated = true
      }
      sources.push(...items.nodes.map(node => node.source))
      if (!items.pageInfo.hasNextPage) break
      after = items.pageInfo.endCursor
    }
  }
  for (const source of sources) {
    if (source?.__typename !== 'PullRequest' || !mine(source) || !['OPEN','MERGED'].includes(source.state)) continue
    const repo = source.repository.name, number = source.number, ref = repo + '#' + number
    if (seen.has(ref)) continue
    seen.add(ref)
    const ignore = (why,extra) => found.ignored.push({repo,number,why,...extra})
    const targets = [...partOf(source.body,source.repository.owner.login,repo)]
    const named = targets.filter(target => own.has(target))
    if (!named.length) {
      if (during(Date.parse(source.createdAt))) ignore('lo menciona sin «Part of»')
      continue
    }
    // One `exclude` names by number counts whoever made it: it only ever stops work.
    if (!config.exclude.includes(repo + '#*') && [ref,repo + '-' + number].some(name => config.exclude.includes(name))) {
      found.outside.push({repo,number,state:source.state})
      continue
    }
    const why = !trusted(source.authorAssociation) ? 'su autor no tiene acceso al repositorio' :
      source.isCrossRepository !== false ? 'viene de un fork' :
      targets.length > named.length ? 'dice ser parte de varios issues' :
      source.closingIssuesReferences?.totalCount !== 0 ? 'cierra otro issue' : ''
    if (why) { ignore(why); continue }
    if (!during(Date.parse(source.createdAt)) && !given(repo,number) &&
        !(source.state === 'OPEN' && await pushed(repo,source.headRefName))) { ignore('no es del flujo de esta tarea'); continue }
    const item = {repo,number,state:source.state,...(source.mergedAt ? {mergedAt:source.mergedAt} : {})}
    if ([repo + '#*',ref,repo + '-' + number].some(name => config.exclude.includes(name))) found.outside.push(item)
    else if (!Object.hasOwn(config.checkouts,repo)) ignore('su repositorio no tiene checkout configurado',
      source.state === 'OPEN' ? {homeless:true} : {})
    else found[source.state === 'MERGED' ? 'merged' : 'open'].push(item)
  }
  return found
}

/**
 * Gives each task that has a flow what its issues have beside the board: the pull requests that do part of one, and
 * the ones that close an issue without a card. They are linked to a card of the task, and from there they are its pull
 * requests like any other. Only those tasks cost a query, one for each of their issues.
 */
export async function linkParts({gh,activity,config,board,flows,memory,now}) {
  for (const unit of buildUnits(board.cards,config)) {
    const card = unit.cards.find(item => item.type === 'issue') ?? unit.card
    const run = flowFor(flows,unit.key)
    if (!unit.issueRefs.length || excluded(config,unit)) continue
    if (!run) {
      // Before its first round, a task is searched only for a pull request `exclude` names by number: that leaves it alone.
      if (closed(card) || ![...config.statuses.queue,config.statuses.dev,...config.statuses.reopen].includes(card.status) ||
          !config.exclude.some(item => /[#-]\d+$/.test(item))) continue
      const found = await findParts({gh,activity,config,key:unit.key,home:unit.repo,issues:unit.issueRefs,flows,now})
      if (excluded(config,{...unit,found})) card.found = found
      continue
    }
    const column = card.status === config.statuses.merged
    const over = column || closed(card)
    // Old tasks the autopilot never saw at work are not searched again once they are in the merged column, or closed
    // with nothing merged.
    // Nor the ones it finished itself.
    if (over && (Object.hasOwn(memory.merged ?? {},unit.key) ||
        !knownTask(memory,unit.key,run) && (column || !unit.prs.some(pr => pr.state === 'MERGED')))) continue
    // A task that is over and was found to hold nothing more is not asked about again until something of it changes.
    const signature = [run.jobId,run.updatedAt,card.state,card.status].join('|')
    // A flow still unfinished is asked about every time: it has yet to be ended with what is found here.
    if (over && !endableFlows.includes(run.status) && memory.quiet?.[unit.key] === signature) continue
    const found = await findParts({gh,activity,config,key:unit.key,home:unit.repo,issues:unit.issueRefs,flows,now})
    // What the autopilot merged itself is merged, however late GitHub says so.
    const done = [memory.parts?.[unit.key] ?? [],memory.merged?.[unit.key] ?? []].flat().map(part => part.repo + '#' + part.pr)
    for (const item of found.open.filter(item => done.includes(refOf(item)))) {
      found.open.splice(found.open.indexOf(item),1)
      found.merged.push({...item,state:'MERGED'})
    }
    found.merged.sort((a,b) => a.repo.localeCompare(b.repo) || a.number - b.number)
    card.found = found
    const linked = new Set(unit.prs.map(refOf))
    card.parts = [...found.closing.filter(item => item.state !== 'CLOSED' && !linked.has(refOf(item))),
      ...(unclear(found) ? [] : found.open)]
    if (over && !unclear(found) && !found.open.length && !found.closing.some(item => item.state === 'OPEN' && !done.includes(refOf(item))) &&
        found.issues.every(issue => issue.state === 'CLOSED')) (memory.quiet ??= {})[unit.key] = signature
    else delete memory.quiet?.[unit.key]
  }
}

/** Why the pull requests of a task cannot be told, or ''. */
export function unclear(found) {
  if (!found) return ''
  if (found.unread) return 'No se pudieron leer las referencias del issue.'
  if (found.truncated) return 'El issue tiene demasiadas referencias para saber qué PR es el suyo.'
  const twice = found.open.filter(item => found.open.some(other => other !== item && other.repo === item.repo))
  return twice.length ? 'Varios PR abiertos dicen ser parte del issue (' + refs(twice) + '): no elijo uno.' : ''
}
export const unclearStep = 'Deja un solo PR abierto por repositorio con «Part of» para este issue, o mergéalos a mano, y pulsa «Ya lo hice, continuar».'
