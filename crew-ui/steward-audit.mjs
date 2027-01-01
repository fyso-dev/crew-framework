// A bounded, private record of observations. Only the host on a Steward
// launch or an explicit CLI --record writes. UI and MCP reads never refresh it.
import {spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {constants} from 'node:fs'
import {lstat,mkdir,open,rename,unlink} from 'node:fs/promises'
import {join} from 'node:path'
import {readEvidenceFile} from './delivery-evidence.mjs'
import {auditHead,mayRecord,readSnapshot} from './audit-snapshot.mjs'
import {auditState,diagnosticHome,privateFolder,readScope,revision,stillBound} from './audit-context.mjs'
import {attempt,expired,provenance,validDate} from './audit-attempt.mjs'
import {storedTestFiles} from './audit-stack.mjs'
import {sanitizeOperations} from './audit-operations.mjs'
import {ownRow,withVerdicts,maxOwn} from './audit-standard.mjs'
import {explain,rows,rules,runtime} from './audit-rules.mjs'

const historyName = 'steward-audit.json'
const attemptName = 'steward-audit-attempt.json'
const limit = 12
const sha = revision
const token = value => typeof value === 'string' && /^[a-f0-9]{16}$/.test(value)
const date = validDate
const check = ok => { if (!ok) throw Error('Invalid local audit') }
const sources = new Set(['AGENTS.md','.crew/goal.md','.crew/purpose.md','.crew/flows.json','.crew/workflow.json',
  'core/roles/system.md','core/roles/SOUL.md','core/constitution.md','core/delegation.md','.mcp.json','Git',
  '.github/workflows','.gitlab-ci.yml','.circleci/config.yml','package-lock.json','npm-shrinkwrap.json','yarn.lock','pnpm-lock.yaml','bun.lock','bun.lockb',
  ...['PRODUCT','DESIGN','SECURITY','CONTRIBUTING'].flatMap(topic => [topic+'.md','docs/'+topic+'.md'])])

// Project state is data, even when it looks like an earlier report. Only
// catalogue identifiers, allowed paths, hashes, numbers and dates survive.
function location({id,subject,flow,step,line}) {
  check(typeof id === 'string' && Object.hasOwn(rules,id) && (subject === undefined || token(subject)))
  for (const n of [flow,step,line]) check(n === undefined || (Number.isSafeInteger(n) && n > 0))
  return {id,...(subject ? {subject} : {}),...(flow ? {flow} : {}),...(step ? {step} : {}),...(line ? {line} : {})}
}
function boundedDeclaration(d) {
  if (!d) return null
  if (d.state === 'invalid') return {state:'invalid'}
  check(['skip','onWord'].includes(d.kind) && ['current','expired'].includes(d.state) &&
    typeof d.on === 'string' && /^\d{4}-\d\d-\d\d$/.test(d.on))
  return {kind:d.kind,state:d.state,on:d.on}
}
function boundedRow(input,[station,id,title]) {
  check(input.id === id && ['unknown','pass','gap'].includes(input.static))
  check(input.evidence.length <= 32 && input.runtime.receipts.length <= 32)
  const evidence = input.evidence.map(({source,line}) => {
    check(sources.has(source) && (line === undefined || Number.isSafeInteger(line) && line > 0))
    return {source,...(line ? {line} : {})}
  })
  const findings = input.findings.slice(0,32).map(f => {
    const result = explain(location(f))
    check(rules[result.id].row === id && result.id !== 'review-identity')
    return result
  })
  const declaration = boundedDeclaration(input.declaration)
  const receipts = input.runtime.receipts.map(({stage,outcome,task,attempt,at}) => {
    const expected = id === 'second-review' ? 'review' : id === 'self-check' ? 'qa' : null
    check(expected && stage === expected && token(task) &&
      (attempt === undefined && at === undefined || token(attempt) && date(at)) &&
      (['unverified','different-head'].includes(outcome) || attempt &&
        (stage === 'review' ? ['approved','same-role','same-session'].includes(outcome) : outcome === 'passed')))
    return {stage,outcome,task,...(attempt ? {attempt,at} : {})}
  })
  const status = findings.some(f => f.level === 'gap') ? 'gap' : findings.length || !evidence.length ? 'unknown' : 'pass'
  if (id === 'safety') check(findings.some(f => ['policy-empty','policy-commands','policy-unknown'].includes(f.id)))
  check(input.static === status)
  return {id,title,station,static:status,evidence,findings,declaration,runtime:runtime(id,receipts)}
}
function numbers(record,keys) {
  return Object.fromEntries(keys.map(name => {
    const n = record[name]
    check(n === null || (Number.isFinite(n) && n >= 0))
    return [name,n]
  }))
}
function flowCoverage(input) {
  const {total,pass,gap,unknown} = input
  check([total,pass,gap,unknown].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 64) &&
    total === pass+gap+unknown)
  return {total,pass,gap,unknown}
}

function boundedReport(input) {
  check(input.version === 1 && date(input.checkedAt) && input.snapshot.clean === true && sha(input.snapshot.sha) &&
    Array.isArray(input.rows) && input.rows.length >= rows.length && input.rows.length <= rows.length + maxOwn &&
    input.batches.length <= 32)
  const own = input.rows.slice(rows.length).map(r => {
    const result = ownRow({...r,declaration:boundedDeclaration(r.declaration)})
    check(r.own === true && Array.isArray(r.findings) && r.findings.length === result.findings.length &&
      result.findings.every((f,i) => f.id === r.findings[i].id && f.level === r.findings[i].level))
    return result
  })
  check(new Set(own.map(r => r.id)).size === own.length &&
    new Set(own.map(r => r.origin+'/'+r.ordinal)).size === own.length)
  return withVerdicts({version:1,checkedAt:input.checkedAt,snapshot:{clean:true,sha:input.snapshot.sha},
    rows:rows.map((rule,i) => boundedRow(input.rows[i],rule)).concat(own),
    ...(input.testFiles === undefined ? {} : {testFiles:storedTestFiles(input.testFiles)}),
    ...(input.flowCoverage === undefined ? {} : {flowCoverage:flowCoverage(input.flowCoverage)}),
    ...(input.operations === undefined ? {} : {operations:sanitizeOperations(input.operations)}),
    coverage:numbers(input.coverage,['omitted','unreadable','incomparable','omittedFindings']),
    batches:input.batches.map(({queue,plan,model,through,at,accepted,assessed,perAccepted}) => {
      check([queue,plan,model,through].every(token) && date(at) && Number.isSafeInteger(accepted) && accepted > 0 &&
        accepted <= 100 && Number.isSafeInteger(assessed) && assessed >= 0 && assessed <= accepted)
      return {queue,plan,model,through,at,accepted,assessed,perAccepted:numbers(perAccepted,
        ['interventions','rescues','humanSeconds','retries','executionMs','costUSD'])}
    })})
}

const key = f => f.id+(f.subject ? '/'+f.subject : '')
const gaps = report => report?.rows.flatMap(r => r.own ? [] :
  [...r.findings.filter(f => !r.onWord),...r.runtime.findings].filter(f => f.level === 'gap')) ?? []
function observation(report,finding) {
  const origin = {sha:report.snapshot.sha,checkedAt:report.checkedAt}
  if (finding.id === 'review-identity') {
    const review = report.rows.find(r => r.id === 'second-review')
    const {task,attempt} = review.runtime.receipts.find(r => ['same-role','same-session'].includes(r.outcome))
    return {...origin,task,attempt}
  }
  return origin
}

function proposal(finding,first,last,current) {
  const f = location(finding)
  const rule = rules[f.id]
  check(rule.level === 'gap' && sha(first.sha) && sha(last.sha) && first.sha !== last.sha &&
    date(first.checkedAt) && date(last.checkedAt))
  const evidence = [first,last].map(({sha,checkedAt,task,attempt}) => {
    if (f.id !== 'review-identity') return {sha,checkedAt}
    check(token(task) && token(attempt))
    return {sha,checkedAt,task,attempt}
  })
  return {key:key(f),status:'candidate',current,evidence,finding:explain(f),
    owner:rule.owner,priority:rule.priority,action:rule.action,check:rule.check,
    lesson:{scope:'local',status:'proposed',text:rule.check}}
}

// Two consecutive clean revisions, not two refreshes. Disappearing from
// the next snapshot is a reason to recheck, never a promotion or approval.
export function observe(previous,report) {
  const current = boundedReport(report)
  const old = new Set(gaps(previous).map(key))
  const candidates = new Map()
  for (const p of previous?.proposals ?? []) candidates.set(p.key,{...p,current:false})
  for (const finding of gaps(current)) {
    const k = key(finding)
    if (!old.has(k)) continue
    if (previous.snapshot.sha === current.snapshot.sha) {
      const existing = previous.proposals?.find(p => p.key === k)
      if (existing?.current) candidates.set(k,existing)
    } else {
      candidates.set(k,proposal(finding,observation(previous,finding),observation(current,finding),true))
    }
  }
  const proposals = [...candidates.values()].sort((a,b) => Number(b.current)-Number(a.current) ||
    a.priority.localeCompare(b.priority) || a.key.localeCompare(b.key)).slice(0,limit)
  return {...current,proposals}
}

function historical(input) {
  const report = boundedReport(input)
  const current = new Set(gaps(report).map(key))
  const proposals = input.proposals.slice(0,limit).map(p => {
    const active = p.current === true && current.has(key(location(p.finding))) &&
      p.evidence[1].sha === report.snapshot.sha
    check(Date.parse(p.evidence[0].checkedAt) <= Date.parse(p.evidence[1].checkedAt) &&
      Date.parse(p.evidence[1].checkedAt) <= Date.parse(report.checkedAt))
    return proposal(p.finding,p.evidence[0],p.evidence[1],active)
  })
  return {...report,proposals}
}

async function stored(ctx,name) {
  const parts = ['.crew','optimization',name]
  const raw = await readEvidenceFile(ctx.base,parts,name === historyName ? 262144 : 1024)
  if (raw === null) return null
  const file = await lstat(join(ctx.base,...parts))
  check(file.isFile() && file.uid === process.getuid?.() && !(file.mode & 0o077))
  await privateFolder(join(ctx.state,'optimization'))
  const input = JSON.parse(raw)
  const layout = input.layout ?? 'project'
  // A deliberately re-bound project starts a fresh sequence. Never carry
  // another checkout's history, proposals or cooldown into the new one.
  if (ctx.key && ['unbound','separate'].includes(ctx.layout) && ['unbound','separate'].includes(layout) &&
      typeof input.scope === 'string' && /^[a-f0-9]{64}$/.test(input.scope) && input.scope !== ctx.key) return null
  const {key,expected} = await readScope(ctx,layout)
  // A failed attempt in the new scope must remain visible even when an
  // untouched last complete report belongs to the previous checkout.
  if (layout === 'separate' && name === historyName && input.scope !== key &&
      typeof input.scope === 'string' && /^[a-f0-9]{64}$/.test(input.scope)) return null
  // Pre-diagnostic reports have no private workspace association.
  const legacy = name === historyName && input.layout === undefined && input.scope === undefined
  check(legacy || input.scope === key)
  check(!ctx.key || key === ctx.key)
  if (name === historyName) {
    check(layout !== 'unbound')
    const report = historical(input)
    return {report,layout,expected,fingerprint:input.fingerprint,legacy}
  }
  check(input.version === 1 && date(input.checkedAt) && (input.sha === null || sha(input.sha)))
  const diagnostic = attempt({sha:input.sha,clean:input.state === 'clean',reason:input.reason},input.checkedAt,Date.parse(input.checkedAt))
  check(diagnostic.reason === input.reason && diagnostic.state === input.state)
  return {diagnostic,layout}
}

// An unsuccessful check writes only the small diagnostic. If a successful
// writer stops between the two atomic replacements, the newer report wins.
async function latest(ctx,now) {
  let receipt, invalidAttempt = false
  try { receipt = await stored(ctx,attemptName) }
  catch (error) {
    if (ctx.key) throw error
    invalidAttempt = true
  }
  // A private home without a source pin can expose only its diagnosis.
  const history = receipt?.layout === 'unbound' ? null : await stored(ctx,historyName)
  const report = history?.report
  const seen = receipt?.diagnostic
  const clean = report && attempt(report.snapshot,report.checkedAt,now)
  let last = clean
  if (seen && (!clean || seen.checkedAt >= clean.checkedAt)) {
    if (seen.state === 'clean') check(seen.sha === clean?.sha && seen.checkedAt === clean.checkedAt)
    else last = attempt(seen,seen.checkedAt,now)
  }
  if (invalidAttempt) last = attempt({reason:'invalid-record'},null,now)
  const bindingChanged = history?.expected && history.expected !== report.snapshot.sha
  const reportExpired = report ? !!bindingChanged || expired(report.checkedAt,now) : null
  const view = {...report,layout:history?.layout ?? receipt?.layout ?? 'unknown',
    lastAttempt:last ?? null,localChanges:'unchecked',reportExpired}
  if (report) view.provenance = provenance(history.layout)
  if (bindingChanged) view.bindingChanged = true
  if (invalidAttempt) view.unavailable = true
  if (report && (last.state !== 'clean' || reportExpired))
    view.proposals = report.proposals.map(p => ({...p,current:false}))
  return {history,view}
}

export async function readStewardAudit(workspace,state = join(workspace,'.crew'),now = Date.now()) {
  try {
    const ctx = await auditState(workspace,state)
    await privateFolder(ctx.state)
    return (await latest(ctx,now)).view
  } catch {
    return {unavailable:true,layout:'unknown',lastAttempt:attempt({reason:'invalid-record'},null,now),
      localChanges:'unchecked',reportExpired:null}
  }
}

async function permitted(ctx,report,name) {
  await privateFolder(ctx.state)
  if (ctx.diagnosticOnly) return name === attemptName && !report.snapshot.clean && await stillBound(ctx)
  if (ctx.layout === 'separate') {
    if (!await stillBound(ctx,report.snapshot.clean ? ctx.fingerprint : null)) return false
    return !report.snapshot.clean || (report.snapshot.sha === ctx.pin.sha && await auditHead(ctx.workspace) === ctx.pin.sha)
  }
  return !!report.snapshot.sha && await mayRecord(ctx.workspace,report.snapshot.sha,[...new Set([name,attemptName])])
}

// Like Crew evolution, use a nonblocking OS lock. The system helper inherits
// only this open directory as stdin. flock is held on the shared open file
// description until the host closes it, including on abrupt process exit.
// No pid files, time-based stealing, shell, project code or user environment.
export async function withAuditLock(directory,work) {
  await privateFolder(directory)
  const lock = await open(directory,constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const acquired = await new Promise(resolve => {
      const script = 'use Fcntl qw(LOCK_EX LOCK_NB); exit(flock(STDIN, LOCK_EX | LOCK_NB) ? 0 : 1)'
      const child = spawn('/usr/bin/perl',['-T','-e',script],{
        cwd:'/',env:{PATH:'/usr/bin:/bin',LC_ALL:'C'},stdio:[lock.fd,'ignore','ignore'],timeout:1500,
      })
      child.once('error',() => resolve(false))
      child.once('close',code => resolve(code === 0))
    })
    if (!acquired) return null
    const held = await lock.stat()
    const verify = async () => {
      const current = await privateFolder(directory)
      check(current.dev === held.dev && current.ino === held.ino)
    }
    await verify()
    return await work(verify)
  } finally { await lock.close() }
}

async function atomic(ctx,report,verify,name,value) {
  const directory = join(ctx.state,'optimization')
  const path = join(directory,name)
  const temporary = path+'.'+randomUUID()
  const payload = JSON.stringify(value)+'\n'
  check(Buffer.byteLength(payload) <= (name === historyName ? 262144 : 1024))
  await verify()
  const handle = await open(temporary,'wx',0o600)
  try {
    try { await handle.writeFile(payload) } finally { await handle.close() }
    // Recheck the binding, revision and destination after the temporary write.
    if (!await permitted(ctx,report,name)) return null
    await verify()
    await rename(temporary,path)
    return value
  } finally { await verify().then(() => unlink(temporary)).catch(() => { /* Temporary file cleanup is best effort. */ }) }
}

export async function recordAudit({context:ctx},report,asOf) {
  if (!ctx || !date(report.checkedAt) || Date.parse(report.checkedAt) > (asOf ?? Date.now())) return null
  const name = report.snapshot.clean ? historyName : attemptName
  if (!await permitted(ctx,report,name)) return null
  const dir = join(ctx.state,'optimization')
  await mkdir(dir,{mode:0o700}).catch(e => { if (e.code !== 'EEXIST') throw e })
  return withAuditLock(dir,async verify => {
    // A later scan may have finished while this one read the checkout.
    // Compare receipt times with the clock after taking the lock.
    const now = asOf ?? Date.now()
    const {history,view} = await latest(ctx,now)
    const last = view.lastAttempt
    if (last && last.checkedAt >= report.checkedAt && Date.parse(last.checkedAt) <= now) return null
    const identity = {layout:ctx.layout,scope:ctx.key}
    const {checkedAt,sha,state,reason} = attempt(report.snapshot,report.checkedAt,now)
    const receipt = {version:1,...identity,checkedAt,sha,state,reason}
    if (!report.snapshot.clean) return await atomic(ctx,report,verify,attemptName,receipt)
    const previous = history?.report
    const prior = !history?.legacy && previous && Date.parse(previous.checkedAt) <= now ? previous : null
    const next = observe(prior,report)
    if (!await atomic(ctx,report,verify,historyName,{...next,...identity,fingerprint:ctx.fingerprint})) return null
    return await atomic(ctx,report,verify,attemptName,receipt) ? next : null
  })
}

// Only the launch path scans. Check for local edits even during the cooldown.
// Reuse a recent complete result only for the same clean inputs, never after
// an intervening failed attempt, a clock reversal or a changed private graph.
export async function refreshStewardAudit(workspace,state = join(workspace,'.crew'),asOf) {
  const now = asOf ?? Date.now()
  const input = await readSnapshot(workspace,state)
  try {
    if (!input.context && input.snapshot.reason === 'binding-required')
      input.context = await diagnosticHome(workspace,state).catch(() => null)
    if (input.snapshot.clean) {
      const {history,view} = await latest(input.context,now)
      if (view.lastAttempt?.state === 'clean' && !view.reportExpired && !history.legacy &&
          view.snapshot.sha === input.snapshot.sha && history.fingerprint === input.context.fingerprint)
        return view.lastAttempt
    }
    const {auditSnapshot} = await import('./audit.mjs')
    const report = await auditSnapshot(input,now)
    if (await recordAudit(input,report,asOf)) return report.lastAttempt
    if (!report.snapshot.clean) return report.lastAttempt
  } catch { /* Non-blocking. Never include exception text or local paths. */ }
  return attempt({reason:'not-recorded'},new Date(now).toISOString(),now)
}
