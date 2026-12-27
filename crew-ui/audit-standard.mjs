// The verdict is a projection of the observed setup. A declaration never
// manufactures a receipt. Free text stays in the project, outside status/MCP.
import {createHash} from 'node:crypto'
import {rows, runtime} from './audit-rules.mjs'

export const standardFile = '.openfactory.json'
export const maxOwn = 50
const record = value => !!value && typeof value === 'object' && !Array.isArray(value)
const text = value => typeof value === 'string' && !!value.trim() && value.length <= 300
const known = new Set(rows.map(([,id]) => id))
const source = {crew:'.crew/config.json',openfactory:standardFile}
const opaque = value => createHash('sha256').update(value).digest('hex').slice(0,16)
const fields = new Set(['station','title','why','file','says'])
const flatten = value => value.replace(/\s+/g,' ').trim()

function validExpectation(id,e) {
  if (!record(e) || id.length > 60 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) || known.has(id) ||
      !rows.some(([station]) => station === e.station) || ![e.title,e.why,e.file].every(text) ||
      Object.keys(e).some(name => !fields.has(name))) return false
  if (/[\\\x00-\x1f]/.test(e.file) || e.file.split('/').some(p => !p || p === '.' || p === '..' || p === '.git')) return false
  if (e.says === undefined) return true
  const words = Array.isArray(e.says) ? e.says : [e.says]
  return words.length >= 1 && words.length <= 10 && words.every(text)
}

function parse(raw) {
  try { return JSON.parse(raw) } catch { return null }
}

// Only index configuration. An expectation can select a verified Git blob,
// never a path to open, an ignored file or a file in the separate Crew home.
export function standardSettings(files) {
  const own = new Map(), answers = new Map(), invalid = new Set()
  const project = parse(files.get(source.crew))
  const settings = [['openfactory',files.has(standardFile) ? parse(files.get(standardFile)) : {}],
    ['crew',project?.audit === undefined ? {} : project.audit]]
  for (const [origin,config] of settings) {
    if (!record(config)) { invalid.add(origin); continue }
    const {expects = {}} = config
    if (!record(expects) || Object.keys(expects).length + own.size > maxOwn) { invalid.add(origin); continue }
    for (const [index,[id,e]] of Object.entries(expects).entries()) {
      if (own.has(id) || !validExpectation(id,e)) { invalid.add(origin); continue }
      own.set(id,{origin,ordinal:index+1,station:e.station,file:e.file,says:[e.says ?? []].flat().map(flatten)})
    }
  }
  for (const [origin,config] of settings) {
    if (!record(config) || config.answers === undefined) continue
    if (!record(config.answers)) { invalid.add(origin); continue }
    for (const [id,answer] of Object.entries(config.answers)) {
      if (!known.has(id) && !own.has(id)) { invalid.add(origin); continue }
      if (answers.has(id)) { invalid.add(origin); answers.set(id,null) }
      else answers.set(id,answer)
    }
  }
  return {own,answers,invalid}
}

const dateOnly = /^\d{4}-\d\d-\d\d$/
const day = 86400000
function ageOf(on,now) {
  const date = typeof on === 'string' && dateOnly.test(on) ? Date.parse(on) : NaN
  if (!Number.isFinite(date) || new Date(date).toISOString().slice(0,10) !== on) return 'invalid'
  const age = Math.floor((now-date)/day)
  return age < -1 ? 'invalid' : age > 180 ? 'expired' : 'current'
}

export function declaration(answer,now) {
  if (answer === undefined) return null
  const keys = ['yes','skip'].filter(k => record(answer) && Object.hasOwn(answer,k))
  if (keys.length !== 1 || typeof answer[keys[0]] !== 'string' || answer[keys[0]].trim().length < 10 ||
      ageOf(answer.on,now) === 'invalid') return {state:'invalid'}
  return {kind:keys[0] === 'skip' ? 'skip' : 'onWord',on:answer.on,state:ageOf(answer.on,now)}
}

// Rebuild a custom row from fixed labels and bounded identifiers on every
// read, including when a saved report is supplied by a different process.
export function ownRow({id,station,origin,ordinal,static:status,declaration:answer}) {
  if (typeof id !== 'string' || !/^own-[a-f0-9]{16}$/.test(id) || !rows.some(([s]) => s === station) ||
      typeof origin !== 'string' || !Object.hasOwn(source,origin) ||
      !Number.isInteger(ordinal) || ordinal < 1 || ordinal > maxOwn ||
      !['pass','gap','unknown'].includes(status)) throw Error('Invalid project criterion')
  const file = source[origin]
  const findings = status === 'pass' ? [] : [{
    id:'not-as-expected',source:file,kind:status === 'gap' ? 'missing' : 'ask',level:status,
    message:status === 'gap' ? 'Falta el archivo versionado o el texto requerido.' : 'No se pudo comprobar el contenido del archivo.',
    ...(status === 'gap' ? {priority:'P2'} : {}),
  }]
  return {station,id,own:true,origin,ordinal,title:'Criterio del proyecto '+ordinal,static:status,
    evidence:[{source:file}],findings,declaration:answer,runtime:runtime(id)}
}

export function projectRows(settings,files,now,separate) {
  const result = []
  for (const [key,e] of settings.own) {
    const content = files.get(e.file)
    let status = files.has(e.file) && !(separate && e.file.startsWith('.crew/')) ? 'pass' : 'gap'
    if (status === 'pass' && e.says.length) {
      if (typeof content !== 'string') status = 'unknown'
      else {
        const actual = flatten(content)
        if (!e.says.every(s => actual.includes(s))) status = 'gap'
      }
    }
    result.push(ownRow({...e,id:'own-'+opaque(key),static:status,declaration:declaration(settings.answers.get(key),now)}))
  }
  return result
}

export function withVerdicts(report) {
  const complete = report.snapshot.clean === true
  let met = 0, onWord = 0
  for (const row of report.rows) {
    const answer = row.declaration
    if (answer?.kind) answer.state = ageOf(answer.on,Date.parse(report.checkedAt))
    // A conflicting delivery proof defeats a static pass. Aggregate event
    // counters and the absence of a receipt never change a verdict.
    const problem = answer?.state === 'invalid' || row.findings.some(f => f.kind === 'problem') ||
      row.runtime?.findings.some(f => f.kind === 'problem')
    const missing = row.findings.some(f => f.kind === 'missing')
    const open = missing || row.static !== 'pass'
    row.onWord = complete && !problem && open && answer?.state === 'current'
    row.state = !complete ? 'ask' : problem ? 'fail' : !open ? 'pass' :
      row.onWord ? (answer.kind === 'skip' ? 'skip' : 'pass') : missing ? 'fail' : 'ask'
    if (row.onWord) onWord++
    if (row.state === 'pass' || row.state === 'skip') met++
  }
  return Object.assign(report,{met,onWord,meets:complete && met === report.rows.length})
}
