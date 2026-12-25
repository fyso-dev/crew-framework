// A bounded, private record of observations. Only the host on a Steward
// launch or an explicit CLI --record writes. UI and MCP reads never refresh it.
import {randomUUID} from 'node:crypto'
import {lstat,mkdir,open,realpath,rename,unlink} from 'node:fs/promises'
import {join} from 'node:path'
import {readEvidenceFile} from './delivery-evidence.mjs'
import {auditHead,mayRecord} from './audit-snapshot.mjs'
import {explain,rows,rules,runtime} from './audit-rules.mjs'

const parts = ['.crew','optimization','steward-audit.json']
const limit = 12
const sha = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
const token = value => typeof value === 'string' && /^[a-f0-9]{16}$/.test(value)
const date = value => typeof value === 'string' && new Date(value).toISOString() === value
const check = ok => { if (!ok) throw Error('Invalid local audit') }
const sources = new Set(['AGENTS.md','.crew/goal.md','.crew/purpose.md','.crew/flows.json','.crew/workflow.json',
  'core/roles/system.md','core/roles/SOUL.md','core/constitution.md','core/delegation.md','.mcp.json','Git',
  '.github/workflows','package-lock.json','npm-shrinkwrap.json','yarn.lock','pnpm-lock.yaml','bun.lock','bun.lockb',
  ...['PRODUCT','DESIGN','SECURITY','CONTRIBUTING'].flatMap(topic => [topic+'.md','docs/'+topic+'.md'])])

// Project state is data, even when it looks like an earlier report. Only
// catalogue identifiers, allowed paths, hashes, numbers and dates survive.
function location({id,subject,flow,step,line}) {
  check(typeof id === 'string' && Object.hasOwn(rules,id) && (subject === undefined || token(subject)))
  for (const n of [flow,step,line]) check(n === undefined || (Number.isSafeInteger(n) && n > 0))
  return {id,...(subject ? {subject} : {}),...(flow ? {flow} : {}),...(step ? {step} : {}),...(line ? {line} : {})}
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
  const d = input.declaration
  let declaration = null
  if (d?.state === 'invalid') declaration = {state:'invalid'}
  else if (d) {
    check(['skip','onWord'].includes(d.kind) && ['current','expired'].includes(d.state) &&
      typeof d.on === 'string' && /^\d{4}-\d\d-\d\d$/.test(d.on))
    declaration = {kind:d.kind,state:d.state,on:d.on}
  }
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
function boundedReport(input) {
  check(input.version === 1 && date(input.checkedAt) && input.snapshot.clean === true && sha(input.snapshot.sha) &&
    input.rows.length === rows.length && input.batches.length <= 32)
  return {version:1,checkedAt:input.checkedAt,snapshot:{clean:true,sha:input.snapshot.sha},
    rows:rows.map((rule,i) => boundedRow(input.rows[i],rule)),
    coverage:numbers(input.coverage,['omitted','unreadable','incomparable','omittedFindings']),
    batches:input.batches.map(({queue,plan,model,through,at,accepted,assessed,perAccepted}) => {
      check([queue,plan,model,through].every(token) && date(at) && Number.isSafeInteger(accepted) && accepted > 0 &&
        accepted <= 100 && Number.isSafeInteger(assessed) && assessed >= 0 && assessed <= accepted)
      return {queue,plan,model,through,at,accepted,assessed,perAccepted:numbers(perAccepted,
        ['interventions','rescues','humanSeconds','retries','executionMs','costUSD'])}
    })}
}

const key = f => f.id+(f.subject ? '/'+f.subject : '')
const gaps = report => report?.rows.flatMap(r => [...r.findings,...r.runtime.findings].filter(f => f.level === 'gap')) ?? []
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
    const k = key(finding), prior = candidates.get(k)
    if (prior) {
      const first = prior.evidence[0].sha === current.snapshot.sha ? prior.evidence[1] : prior.evidence[0]
      candidates.set(k,proposal(finding,first,observation(current,finding),true))
    } else if (old.has(k) && previous.snapshot.sha !== current.snapshot.sha) {
      candidates.set(k,proposal(finding,observation(previous,finding),observation(current,finding),true))
    }
  }
  const proposals = [...candidates.values()].sort((a,b) => Number(b.current)-Number(a.current) ||
    a.priority.localeCompare(b.priority) || a.key.localeCompare(b.key)).slice(0,limit)
  return {...current,proposals}
}

async function stored(workspace) {
  const raw = await readEvidenceFile(workspace,parts)
  if (raw === null) return null
  const file = await lstat(join(workspace,...parts))
  check(file.isFile() && file.uid === process.getuid?.() && !(file.mode & 0o077))
  const input = JSON.parse(raw)
  const report = boundedReport(input)
  const current = new Set(gaps(report).map(key))
  const proposals = input.proposals.slice(0,limit).map(p => {
    const active = current.has(key(location(p.finding))) && p.evidence[1].sha === report.snapshot.sha
    return proposal(p.finding,p.evidence[0],p.evidence[1],active)
  })
  return {...report,proposals}
}

export async function readStewardAudit(workspace) {
  try {
    const report = await stored(workspace)
    if (!report) return null
    const head = await auditHead(workspace)
    if (head && !await mayRecord(workspace,head)) return {unavailable:true}
    return {...report,headMatches:head ? head === report.snapshot.sha : null}
  } catch { return {unavailable:true} }
}

async function privateFolder(path) {
  const info = await lstat(path)
  check(info.isDirectory() && info.uid === process.getuid?.() && !(info.mode & 0o022))
}

export async function recordAudit(workspace,report) {
  if (!report.snapshot.clean || !await mayRecord(workspace,report.snapshot.sha)) return null
  const root = await realpath(workspace)
  const path = join(root,...parts)
  const dir = join(root,'.crew','optimization')
  await privateFolder(join(root,'.crew'))
  await mkdir(dir,{mode:0o700}).catch(e => { if (e.code !== 'EEXIST') throw e })
  await privateFolder(dir)
  const previous = await stored(root)
  const next = observe(previous,report)
  const temporary = path+'.'+randomUUID()
  const payload = JSON.stringify(next)+'\n'
  check(Buffer.byteLength(payload) <= 262144)
  const handle = await open(temporary,'wx',0o600)
  try {
    try { await handle.writeFile(payload) } finally { await handle.close() }
    // The branch or ignore rule may have changed during the scan.
    if (!await mayRecord(root,report.snapshot.sha)) return null
    await privateFolder(dir)
    await rename(temporary,path)
  } finally { await unlink(temporary).catch(() => {}) }
  return next
}

export async function refreshStewardAudit(workspace) {
  // One observation per launch at most. Avoid polling the same revision
  // inside the same ten-minute window, even across separate MCP processes.
  const previous = await readStewardAudit(workspace)
  const age = Date.now()-Date.parse(previous?.checkedAt)
  if (previous?.headMatches && age >= 0 && age < 600000) return
  const {audit} = await import('./audit.mjs')
  await recordAudit(workspace,await audit(workspace))
}
