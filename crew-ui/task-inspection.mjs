import { identityPattern } from './operator.mjs'
import { pullReference } from './board-source.mjs'

const messagePull = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*\b/gi
const pullLimit = 30

export function taskInspectionInputs({events, taskKeys, queue, flows, boardItems, hidden}) {
  const archived = new Set(queue.filter(row => row.status === 'archived').map(row => row.ticket))
  const known = new Map()
  const keyFor = name => Object.hasOwn(taskKeys, name) ? taskKeys[name] : name
  const pullsFor = name => {
    if (typeof name !== 'string' || identityPattern.exec(name)?.[0] !== name || hidden.has(name)) return
    const key = keyFor(name)
    if (archived.has(key) || hidden.has(key)) return
    if (!known.has(key)) known.set(key, new Map())
    return known.get(key)
  }
  const add = (pulls, url) => {
    if (!pulls || pulls.size >= pullLimit || typeof url !== 'string' || url.length > 512) return
    const ref = pullReference(url)
    if (ref && !pulls.has(ref.key)) pulls.set(ref.key, `https://github.com/${ref.repo}/pull/${ref.number}`)
  }
  const boardTasks = new Map()
  for (const row of queue) {
    const pulls = pullsFor(row.ticket)
    for (const url of row.pullRequests ?? []) add(pulls, url)
  }
  for (const run of flows ?? []) {
    const pulls = pullsFor(run.task)
    if (pulls && run.board?.itemId) {
      const tasks = boardTasks.get(run.board.itemId) ?? new Set()
      tasks.add(run.task)
      boardTasks.set(run.board.itemId, tasks)
    }
    add(pulls, run.board?.url)
    if (run.ciWait) add(pulls, `https://github.com/${run.ciWait.repo}/pull/${run.ciWait.pr}`)
  }
  for (const item of boardItems) {
    for (const name of new Set([item.ticket, ...(boardTasks.get(item.id) ?? [])])) {
      const pulls = pullsFor(name)
      add(pulls, item.url)
      for (const pr of item.prs ?? []) add(pulls, pr.url)
    }
  }
  for (const event of events) {
    const pulls = pullsFor(event.session)
    if (pulls && event.type === 'message' && typeof event.text === 'string') {
      for (const [url] of event.text.matchAll(messagePull)) add(pulls, url)
    }
  }
  return Object.fromEntries([...known].map(([task, urls]) => [task, [...urls.values()].sort()]))
}

export function taskInspectionRequest(req, host, kind) {
  const single = name => req.headersDistinct[name]?.length === 1
  if (!['127.0.0.1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
      !['host', 'origin', 'sec-fetch-site', 'x-crew-request'].every(single) ||
      req.headers.origin !== 'http://' + host || req.headers['sec-fetch-site'] !== 'same-origin' ||
      req.headers['x-crew-request'] !== 'task-inspection') return {status:403, error:'Solicitud no autorizada.'}
  if (req.method !== 'POST') return {status:405, error:'Método no permitido.'}
  const prefix = '/task-inspection/' + kind + '?task='
  const task = req.url.slice(prefix.length)
  if (!req.url.startsWith(prefix) || identityPattern.exec(task)?.[0] !== task ||
      req.headers['transfer-encoding'] !== undefined || ![undefined, '0'].includes(req.headers['content-length']))
    return {status:400, error:'Tarea inválida.'}
  return {task}
}
