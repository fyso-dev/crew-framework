import { identityPattern, uuidPattern } from './operator.mjs'
import { pullReference } from './board-source.mjs'
import { localPeer, originFor } from './request-boundary.mjs'

const messagePull = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*\b/gi
const pullLimit = 30
const validName = name => typeof name === 'string' && identityPattern.exec(name)?.[0] === name

// Match the effective owner in ownedSessions, without reading launch receipts for all registry entries.
export function inspectionRegistryOwners(registry) {
  const owners = new Map()
  for (const [session, entry] of Object.entries(registry)) {
    if (!validName(session)) continue
    for (const kind of ['chat','dev']) for (const id of Array.isArray(entry?.[kind]) ? entry[kind] : []) {
      if (typeof id === 'string' && uuidPattern.exec(id)?.[0] === id) owners.set(id,session)
    }
  }
  return owners
}

export function inspectionBindingChanges(observed, current) {
  return [...observed].flatMap(([id, before]) => {
    const after = current.get(id)
    return before === after ? [] : [[before,after]]
  })
}

function addPull(pulls, url) {
  if (!pulls || pulls.size >= pullLimit || typeof url !== 'string' || url.length > 512) return
  const ref = pullReference(url)
  if (ref && !pulls.has(ref.key)) pulls.set(ref.key, `https://github.com/${ref.repo}/pull/${ref.number}`)
}

function addMessagePulls(pulls, event) {
  if (!pulls || event.type !== 'message' || typeof event.text !== 'string') return
  for (const [url] of event.text.matchAll(messagePull)) addPull(pulls, url)
}

// Retain only names and validated PR links from native events actually included in the page feed.
export function inspectionEventLinks(events) {
  const names = new Map()
  for (const event of events) {
    if (!validName(event.session)) continue
    if (!names.has(event.session)) names.set(event.session, new Map())
    addMessagePulls(names.get(event.session), event)
  }
  return new Map([...names].map(([session, urls]) => [session, [...urls.values()]]))
}

export function taskInspectionInputs({events, nativeLinks = new Map(), taskKeys, queue, flows, boardItems, hidden}) {
  const archived = new Set(queue.filter(row => row.status === 'archived').map(row => row.ticket))
  const known = new Map()
  const keyFor = name => Object.hasOwn(taskKeys, name) ? taskKeys[name] : name
  const pullsFor = name => {
    if (!validName(name) || hidden.has(name)) return
    const key = keyFor(name)
    if (archived.has(key) || hidden.has(key)) return
    if (!known.has(key)) known.set(key, new Map())
    return known.get(key)
  }
  const boardTasks = new Map()
  for (const row of queue) {
    const pulls = pullsFor(row.ticket)
    for (const url of row.pullRequests ?? []) addPull(pulls, url)
  }
  for (const run of flows ?? []) {
    const pulls = pullsFor(run.task)
    if (pulls && run.board?.itemId) {
      const tasks = boardTasks.get(run.board.itemId) ?? new Set()
      tasks.add(run.task)
      boardTasks.set(run.board.itemId, tasks)
    }
    addPull(pulls, run.board?.url)
    if (run.ciWait) addPull(pulls, `https://github.com/${run.ciWait.repo}/pull/${run.ciWait.pr}`)
  }
  for (const item of boardItems) {
    for (const name of new Set([item.ticket, ...(boardTasks.get(item.id) ?? [])])) {
      const pulls = pullsFor(name)
      addPull(pulls, item.url)
      for (const pr of item.prs ?? []) addPull(pulls, pr.url)
    }
  }
  for (const event of events) addMessagePulls(pullsFor(event.session), event)
  for (const [session, urls] of nativeLinks) {
    const pulls = pullsFor(session)
    for (const url of urls) addPull(pulls, url)
  }
  return Object.fromEntries([...known].map(([task, urls]) => [task, [...urls.values()].sort()]))
}

export function taskInspectionRequest(req, host, kind) {
  const single = name => req.headersDistinct[name]?.length === 1
  if (!localPeer(req) ||
      !['host', 'origin', 'sec-fetch-site', 'x-crew-request'].every(single) ||
      req.headers.origin !== originFor(req,host) || req.headers['sec-fetch-site'] !== 'same-origin' ||
      req.headers['x-crew-request'] !== 'task-inspection') return {status:403, error:'Solicitud no autorizada.'}
  if (req.method !== 'POST') return {status:405, error:'Método no permitido.'}
  const prefix = '/task-inspection/' + kind + '?task='
  const task = req.url.slice(prefix.length)
  if (!req.url.startsWith(prefix) || identityPattern.exec(task)?.[0] !== task ||
      req.headers['transfer-encoding'] !== undefined || ![undefined, '0'].includes(req.headers['content-length']))
    return {status:400, error:'Tarea inválida.'}
  return {task}
}
