import { readFile, readdir, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { roleHistory } from './role-history.mjs'
import { readLiveText } from '../tools/live-log.mjs'

const protectedRoles = new Set(['alex','qa','workflow','token-saver','vigia-ui'])
const words = text => new Set(text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [])
const shared = (left,right) => [...left].filter(word => right.has(word)).length

export function classify(roles, now = Date.now(), {etendo = true} = {}) {
  for (const role of roles) {
    const age = (now - Date.parse(role.last)) / 86400000
    const recurring = Math.max(role.sessions,role.starts) >= 5 && age <= 90
    role.protected = etendo && protectedRoles.has(role.name)
    role.status = recurring ? 'active' : role.last || role.protected ? 'specialist' : 'dormant'
    if (role.protected || role.last || role.terms.size < 5) continue
    const similar = roles.find(other => other !== role && (!etendo || !protectedRoles.has(other.name))
      && shared(role.terms,other.terms) / new Set([...role.terms,...other.terms]).size >= 0.8)
    if (similar) {
      role.status = 'review'
      role.overlap = similar.name
    }
  }
  return roles.map(({terms,...role}) => role)
}

export function projectRoles(catalog, events) {
  const roles = new Map(catalog.filter(item => item.group === 'agents').map(item => [item.name, {
    name:item.name, terms:words(item.text?.match(/^description: *(.*)$/m)?.[1] ?? ''),
    sessions:new Set(), starts:0, passed:0, failed:0, last:null,
  }]))
  for (const event of events) {
    const role = roles.get(event.agent)
    if (!role || !(event.type === 'message' || event.requested || event.action === 'listen')) continue
    role.sessions.add(event.session)
    if (event.time > (role.last ?? '')) role.last = event.time
    if (!event.requested) continue
    if (/^START\b/.test(event.text)) role.starts++
    if (/^END exit=0\b/.test(event.text)) role.passed++
    if (/^FAIL\b/.test(event.text)) role.failed++
  }
  return classify([...roles.values()].map(role => ({...role,sessions:role.sessions.size})), Date.now(), {etendo:false})
}

export async function refreshRoles(workspace, state) {
  const folder = join(workspace,'.crew','agents')
  if (!(await lstat(folder)).isDirectory()) throw Error('Invalid agent directory')
  const history = await roleHistory(workspace,state)
  const log = await readLiveText(join(workspace,'.crew')) ?? ''
  const roles = []
  for (const entry of await readdir(folder,{withFileTypes:true})) {
    if (!entry.isFile() || !/^[\w-]+\.md$/.test(entry.name)) continue
    const name = entry.name.slice(0,-3)
    const text = await readFile(join(folder,entry.name),'utf8')
    const description = text.match(/^description: *(.*)$/m)?.[1] ?? ''
    const runs = history.roles.filter(run => run.role === name)
    const dates = runs.map(run => run.time)
    const role = {name,terms:words(description),sessions:runs.length,
      schema:runs.filter(run=>run.project === 1).length,starts:0,passed:0,failed:0}
    for (const line of log.split('\n')) {
      const [time,ticket,actor,,detail] = line.split('  ')
      if (actor !== 'requested_by=' + name || !/^ETP-\d+$/.test(ticket)) continue
      if (detail?.startsWith('START ')) {
        role.starts++
        dates.push(time)
      }
      if (detail?.startsWith('END exit=0 ')) role.passed++
      if (detail?.startsWith('FAIL ')) role.failed++
    }
    role.last = dates.filter(Boolean).sort().at(-1) ?? null
    role.tokens = 0
    role.measured = 0
    roles.push(role)
  }
  for (const file of await readdir(state,{withFileTypes:true})) {
    if (!file.isFile() || !/^ETP-\d+\.json$/.test(file.name)) continue
    const report = JSON.parse(await readFile(join(state,file.name),'utf8'))
    for (const session of report.audit?.sessions ?? []) {
      const role = roles.find(item => item.name === session.agent)
      if (!role || !Number.isFinite(session.usage?.total) || session.usage.partial) continue
      role.tokens += session.usage.total
      role.measured++
    }
  }
  return {checkedAt:new Date().toISOString(),failures:history.failures,roles:classify(roles)}
}

export function capabilityScore(name, description, query) {
  const terms = words(query)
  if (name === query.toLowerCase()) return 1000
  // A role may name another specialist when describing its own boundaries.
  const own = description.split(/(?<=[.!?])\s+/).filter(sentence => !/\bbelongs to\b/i.test(sentence))
  return 3 * shared(terms,words(name)) + shared(terms,words(own.join(' ')))
}

export async function discover(workspace, query) {
  const state = join(workspace,'.crew','optimization','roles.json')
  const {roles} = JSON.parse(await readFile(state,'utf8'))
  const matches = []
  for (const role of roles) {
    const path = join(workspace,'.crew','agents',role.name + '.md')
    if (!/^[\w-]+$/.test(role.name) || !(await lstat(path).catch(()=>null))?.isFile()) continue
    const text = await readFile(path,'utf8')
    const description = text.match(/^description: *(.*)$/m)?.[1] ?? ''
    const score = capabilityScore(role.name, description, query)
    if (query ? score > 0 : role.status === 'active') matches.push({name:role.name,score,description,path})
  }
  return matches.sort((a,b)=>b.score-a.score || a.name.localeCompare(b.name)).slice(0,query ? 3 : undefined)
}
