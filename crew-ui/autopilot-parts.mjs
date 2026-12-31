// A task's pull request is found by the issues it closes. One that does only part of an issue closes none, so GitHub
// links nothing: it is taken from the issue's cross references, only when it says so itself and the task's own flow
// made it. A mention is never enough, and nothing is guessed.
import {buildUnits,closed,excluded,flowFor,isActive,refOf,roundOf,trusted} from './autopilot.mjs'

export const partsQuery = `query($id:ID!,$after:String){node(id:$id){... on Issue{
  timelineItems(first:100,after:$after,itemTypes:[CROSS_REFERENCED_EVENT]){pageInfo{hasNextPage endCursor} nodes{
    ... on CrossReferencedEvent{source{__typename ... on PullRequest{number state createdAt isCrossRepository authorAssociation
      headRefName body closingIssuesReferences(first:1){totalCount} repository{name owner{login}}}}}}}}}}`

// GitHub's clock and this one may differ a little.
const skew = 10 * 1000
const pages = 10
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
 * The open and merged pull requests that do part of the issue of this card. `outside` are those in what `exclude` leaves
 * alone, and `ignored` the ones that name the issue and are not taken, each with why. `known` are the ones GitHub
 * already links to the task, as `repo#n`.
 */
export async function findParts({gh,activity,config,key,card,flows,known = [],now = Date.now()}) {
  const owner = config.board.owner
  const rounds = flows.filter(run => roundOf(run.task,key))
  const during = time => rounds.some(run => time >= Date.parse(run.createdAt) - skew &&
    time <= (isActive(run) ? now : Date.parse(run.updatedAt)) + skew)
  // The prompt the autopilot wrote itself: a round that was given this pull request to work on.
  const given = (repo,number) => rounds.some(run => new RegExp('Existing PR ' + (repo === card.repo ? '(?:' + owner + '/' +
    repo.replaceAll('.','\\.') + ')?' : owner + '/' + repo.replaceAll('.','\\.')) + '#' + number + '(?!\\d)').test(String(run.prompt)))
  const pushed = async (repo,branch) => {
    try { return during((await activity(owner,repo,branch))?.at) }
    catch { return false }
  }
  const target = (owner + '/' + card.repo + '#' + card.number).toLowerCase()
  const found = {open:[],merged:[],outside:[],ignored:[]}
  const seen = new Set(known)
  let after
  for (let page = 0; page < pages; page++) {
    const items = (await gh(partsQuery,{id:card.contentId,...(after ? {after} : {})}))?.node?.timelineItems
    if (!items) return {...found,unread:true}
    for (const {source} of items.nodes) {
      if (source?.__typename !== 'PullRequest' || source.repository.owner.login.toLowerCase() !== owner.toLowerCase() ||
          !['OPEN','MERGED'].includes(source.state)) continue
      const repo = source.repository.name, number = source.number, ref = repo + '#' + number
      if (seen.has(ref)) continue
      seen.add(ref)
      const ignore = (why,extra) => found.ignored.push({repo,number,why,...extra})
      const targets = partOf(source.body,source.repository.owner.login,repo)
      if (!targets.has(target)) {
        if (during(Date.parse(source.createdAt))) ignore('lo menciona sin «Part of»')
        continue
      }
      const why = !trusted(source.authorAssociation) ? 'su autor no tiene acceso al repositorio' :
        source.isCrossRepository !== false ? 'viene de un fork' :
        targets.size > 1 ? 'dice ser parte de varios issues' :
        source.closingIssuesReferences?.totalCount !== 0 ? 'cierra otro issue' : ''
      if (why) { ignore(why); continue }
      if (!during(Date.parse(source.createdAt)) && !given(repo,number) &&
          !(source.state === 'OPEN' && await pushed(repo,source.headRefName))) { ignore('no es del flujo de esta tarea'); continue }
      const item = {repo,number,state:source.state}
      if ([repo + '#*',ref,repo + '-' + number].some(name => config.exclude.includes(name))) found.outside.push(item)
      else if (!Object.hasOwn(config.checkouts,repo)) ignore('su repositorio no tiene checkout configurado',
        source.state === 'OPEN' ? {homeless:true} : {})
      else found[source.state === 'MERGED' ? 'merged' : 'open'].push(item)
    }
    if (!items.pageInfo.hasNextPage) return found
    after = items.pageInfo.endCursor
  }
  // Not all of it could be read: whether there is another one cannot be told.
  return {...found,truncated:true}
}

/**
 * Gives each task that has a flow what it has in part: the open ones, one per repository, are linked to its issue card,
 * and from there they are the task's pull requests like the ones that close the issue. Only those tasks cost a query.
 */
export async function linkParts({gh,activity,config,board,flows,memory,now}) {
  for (const unit of buildUnits(board.cards,config)) {
    const card = unit.cards.find(item => item.type === 'issue')
    if (!card || excluded(config,unit) || !flowFor(flows,unit.key)) continue
    const mergedHere = [memory.parts?.[unit.key] ?? [],memory.merged?.[unit.key] ?? []].flat()
    // The autopilot merged the one that closes the issue and another waits: it is followed wherever its card went.
    const unfinished = mergedHere.some(item => item.closes) && !memory.merged?.[unit.key]
    // A closed issue may still have an open one beside the one that closed it.
    if (!unfinished && (card.status === config.statuses.merged || closed(card) && !unit.prs.some(pr => pr.state === 'MERGED'))) continue
    const found = await findParts({gh,activity,config,key:unit.key,card,flows,known:unit.prs.map(refOf),now})
    // What the autopilot merged itself is merged, however late GitHub says so.
    const done = mergedHere.map(part => part.repo + '#' + part.pr)
    for (const item of found.open.filter(item => done.includes(refOf(item)))) {
      found.open.splice(found.open.indexOf(item),1)
      found.merged.push({...item,state:'MERGED'})
    }
    found.merged.sort((a,b) => a.repo.localeCompare(b.repo) || a.number - b.number)
    card.found = found
    if (!unclear(found)) card.links = [...card.links,...found.open.map(item => ({...item}))]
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
