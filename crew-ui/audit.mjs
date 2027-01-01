// Advisory mapping of OpenFactory v1 to Crew. No project code, prompts,
// transcripts, account lookups, provider calls or mutable policy here.
import {readFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {agentContext} from '../tools/agent-context.mjs'
import {validateConfig} from '../tools/project.mjs'
import {goalContent} from '../tools/project-goal.mjs'
import {auditGraph,pointer} from './audit-graph.mjs'
import {auditReceipts} from './audit-receipts.mjs'
import {explain,rows,rules,runtime} from './audit-rules.mjs'
import {auditHead,readSnapshot} from './audit-snapshot.mjs'
import {stillBound} from './audit-context.mjs'
import {attempt,provenance} from './audit-attempt.mjs'
import {readOperations} from './audit-operations.mjs'
import {checkCi,checkCommand,checkSelf,testFiles} from './audit-stack.mjs'
import {declaration,standardSettings,projectRows,withVerdicts} from './audit-standard.mjs'
import {redact} from './redact.mjs'

const guide = 'AGENTS.md', config = '.crew/config.json', flows = '.crew/flows.json', policyFile = '.crew/workflow.json'
const record = value => value && typeof value === 'object' && !Array.isArray(value)
const parse = raw => { try { return JSON.parse(raw) } catch { return null } }
const lineOf = (text,re) => text.split(/\r?\n/).findIndex(line => re.test(line))+1
const nonempty = text => typeof text === 'string' && !!text.trim()
const framework = readFileSync(new URL('../VERSION',import.meta.url),'utf8').trim()

function documented(files,code,description,expression) {
  const page = [description+'.md','docs/'+description+'.md'].find(file => nonempty(files.get(file)))
  if (page) return {source:page}
  const text = files.get(guide) ?? ''
  const line = lineOf(text,expression)
  if (line && nonempty(text.split(/\r?\n/).slice(line).join('\n').split(/^#/m)[0])) return {source:guide,line}
  if (code === 'product' && nonempty(files.get('.crew/purpose.md'))) return {source:'.crew/purpose.md'}
  return null
}

function checkGuide(files,pkg,see,find,separate) {
  const text = files.get(guide) ?? ''
  if (!text.trim()) find('missing-guide')
  else {
    see('instructions',guide)
    const claude = files.get('CLAUDE.md')
    if (claude !== undefined && !/^@(?:\.\/)?AGENTS\.md\s*$/m.test(claude) && claude !== text) find('contract-unknown')
    for (const [i,line] of text.split(/\r?\n/).entries()) {
      const imports = line.matchAll(/(?:^|\s)@(?:\.\/)?([\w./-]{1,180}\.(?:md|json|txt))\b/g)
      for (const match of imports) if (!files.has(match[1]) || separate && match[1].startsWith('.crew/'))
        find('broken-guide',{line:i+1,subject:pointer(match[1])})
      checkCommand(line,files,pkg,find,i)
    }
  }
  if (goalContent(files.get('.crew/goal.md') ?? '').status === 'present') see('instructions','.crew/goal.md')
  else find('goal-unknown')
  // These are packaged phase contracts. Profiles never replace them.
  agentContext('session')
  agentContext('reviewer')
  see('instructions','core/roles/system.md')
  see('instructions','core/roles/SOUL.md')

  for (const [topic,heading] of [['product',/^#{1,6} (?:Product|Producto|Vision)\s*$/i],
    ['design',/^#{1,6} (?:Design|Diseño)\s*$/i],['security',/^#{1,6} (?:Security|Seguridad|Privacy)\s*$/i]]) {
    const evidence = documented(files,topic,topic.toUpperCase(),heading)
    if (evidence) see('principles',evidence.source,evidence.line)
    else find('principles-unknown')
  }
}

function checkTools(files,see,find) {
  const raw = files.get('.mcp.json')
  if (!raw) return find('tools-unknown')
  const servers = parse(raw)?.mcpServers
  if (!record(servers)) return find('bad-tools')
  let literal
  try { literal = JSON.stringify(servers).replace(/"(?:Bearer )?\$\{[A-Za-z_]\w*\}"/g,'null') }
  catch { return find('tools-unknown') }
  if (redact(literal) !== literal || /"(?:authorization|password|token|api[_-]?key|secret)":"[^"]+"/i.test(literal))
    return find('tool-secret')
  if (Object.values(servers).some(s => record(s) && s.disabled !== true && s.enabled !== false &&
      (nonempty(s.command) || (typeof s.url === 'string' && /^https?:\/\//.test(s.url)))))
    see('tools','.mcp.json')
  else find('tools-unknown')
}

function checkPolicy(files,policy,see,find) {
  const text = [guide,'core/constitution.md','core/delegation.md','CONTRIBUTING.md','docs/CONTRIBUTING.md']
    .map(path => [path,files.get(path) ?? ''])
  const stop = text.find(([,body]) => /^#{1,6} (?:Ask first|Approvals|Never|Límites)|\bunless .{0,100}authorized/im.test(body))
  const actions = policy?.approvalActions ?? []
  if (actions.length) see('safety',policyFile)
  if (stop) see('safety',stop[0])
  if (!actions.length && !stop) find('stops-unknown')
  // launch.mjs attaches protectedRules for non-empty agentCommands or taskCommands.
  // Even then a command is not sandboxed and the step hash excludes policy.
  if (!policy) find('policy-unknown')
  else find(policy.agentCommands?.length ? 'policy-commands' : 'policy-empty')
  const ci = text.find(([,body]) => /\b(?:fix|address|resolve|handle|corregir|resolver)\b.{0,70}\b(?:failed checks|CI|fallos)\b/i.test(body))
  const comments = text.find(([,body]) => /\b(?:address|resolve|answer|handle|respond to|contestar|resolver)\b.{0,70}\b(?:comments|feedback|comentarios)\b/i.test(body))
  const decision = text.find(([,body]) => /(?:owner|maintainer|human|propietario).{0,60}(?:approves?|decides?|authorizes?|decide).{0,35}merge|merge.{0,60}(?:unless|requires?|only when|only if).{0,50}(?:authoriz|approv)/i.test(body))
  if (actions.includes('merge')) see('merge',policyFile)
  if (decision) see('merge',decision[0])
  if (ci) see('merge',ci[0])
  if (comments) see('merge',comments[0])
  if (!ci || !comments || !(decision || actions.includes('merge'))) find('merge-unknown')
}

export async function audit(workspace,now = Date.now(),state) {
  return auditSnapshot(await readSnapshot(workspace,state),now)
}

export async function auditSnapshot(input,now = Date.now()) {
  const report = await evaluate(input,now).catch(() =>
    evaluate({snapshot:{sha:input.snapshot.sha,clean:null,reason:'unavailable'}},now))
  report.layout = input.context?.layout ?? 'unknown'
  if (report.snapshot.clean) report.provenance = provenance(report.layout)
  report.lastAttempt = attempt(report.snapshot,report.checkedAt,now)
  if (!report.snapshot.clean) report.snapshot.reason = report.lastAttempt.reason
  report.localChanges = 'unchecked'
  return withVerdicts(report)
}

async function evaluate(input,now) {
  const {snapshot,files,remote} = input
  const report = {version:1,checkedAt:new Date(now).toISOString(),snapshot,
    rows:rows.map(([station,id,title]) => ({station,id,title,static:'unknown',evidence:[],findings:[],declaration:null,
      runtime:runtime(id)})),graph:[],batches:[],coverage:null}
  const row = id => report.rows.find(item => item.id === id)
  const found = new Set()
  const see = (id,source,line) => {
    const evidence = row(id).evidence
    if (!evidence.some(e => e.source === source && e.line === line)) evidence.push({source,...(line ? {line} : {})})
  }
  const find = (id,location = {}) => {
    const key = id+'/'+(location.subject ?? '')
    if (found.has(key)) return
    found.add(key)
    row(rules[id].row).findings.push(explain({id,...location}))
  }
  const unknown = reason => {
    if (reason) report.snapshot = {sha:snapshot.sha,clean:null,reason}
    find('policy-unknown')
    return report
  }
  if (!snapshot.clean) return unknown()
  const project = parse(files.get(config))
  if (!record(project)) return unknown('invalid-project')
  try { validateConfig(project,config) } catch { return unknown('invalid-project') }
  if (project.framework !== framework) return unknown('framework-mismatch')
  const {receipts,batches,coverage} = await auditReceipts(input)
  const operations = await readOperations(input.context?.base ?? input.root,files)
  const separate = input.context?.layout === 'separate'
  if (separate && !await stillBound(input.context,input.context.fingerprint)) return unknown('private-changed')
  if (await auditHead(input.root) !== snapshot.sha) return unknown('changed')
  const settings = standardSettings(files)
  for (const origin of settings.invalid) find(origin === 'crew' ? 'invalid-audit' : 'invalid-standard')
  const pkg = parse(files.get('package.json'))
  const {graph,policy} = auditGraph(files,find)
  report.graph = graph
  report.flowCoverage = {total:graph.length,pass:0,gap:0,unknown:0}
  for (const flow of graph) report.flowCoverage[flow.review.state]++
  if (graph.length) see('second-review',flows)
  if (files.has(flows)) see('instructions',flows)
  if (files.has(policyFile)) see('instructions',policyFile)
  checkGuide(files,pkg,see,find,separate)
  const tests = testFiles(files)
  report.testFiles = Object.fromEntries(tests)
  checkSelf(files,pkg,see,find,tests)
  checkTools(files,see,find)
  checkCi(files,pkg,remote,see,find)
  checkPolicy(files,policy,see,find)
  Object.assign(report,{batches,coverage,operations})
  for (const item of report.rows) {
    if (item.findings.length > 32) {
      item.findings.sort((a,b) => (a.priority ?? 'Z').localeCompare(b.priority ?? 'Z'))
      coverage.omittedFindings += item.findings.length-32
      item.findings.length = 32
    }
    item.declaration = declaration(settings.answers.get(item.id),now)
    item.static = item.findings.some(f => f.level === 'gap') ? 'gap'
      : item.findings.length || !item.evidence.length ? 'unknown' : 'pass'
    const stage = item.id === 'second-review' ? 'review' : item.id === 'self-check' ? 'qa' : null
    item.runtime = runtime(item.id,receipts.filter(r => r.stage === stage))
  }
  report.rows.push(...projectRows(settings,files,now,separate))
  return report
}

// Parse both root selectors together. Invalid arguments must not echo a
// private directory or escape through the normal project resolver's stack.
export async function auditCli(cwd,args) {
  const options = new Map()
  for (let i=0; i<args.length; i++) {
    const name = args[i]
    const path = name === '--state-root' || name === '--workspace'
    const value = path ? args[++i] : true
    if (options.has(name) || (path ? !value?.trim() || value.startsWith('--') : !['--record','--json'].includes(name))) {
      console.error('Usage: crew audit [--state-root <path>] [--workspace <source>] [--json] [--record]')
      return 2
    }
    options.set(name,value)
  }
  const stateRoot = resolve(cwd,options.get('--state-root') ?? '.')
  const workspace = resolve(cwd,options.get('--workspace') ?? stateRoot)
  const now = Date.now()
  const input = await readSnapshot(workspace,join(stateRoot,'.crew'))
  const report = await auditSnapshot(input,now)
  if (options.has('--record')) {
    const {recordAudit} = await import('./steward-audit.mjs')
    const saved = await recordAudit(input,report).catch(() => null)
    report.attemptRecorded = !!saved
    report.recorded = !!saved && report.snapshot.clean === true
    if (report.recorded) report.proposals = saved.proposals
    else report.recordProblem = report.lastAttempt.reason ?? 'not-recorded'
  }
  if (options.has('--json')) console.log(JSON.stringify(report,null,2))
  else {
    console.log('Crew audit · '+(report.snapshot.sha ?? 'sin SHA')+' · '+report.checkedAt)
    console.log(report.lastAttempt.state+' · '+report.lastAttempt.message+' · '+report.layout)
    if (report.snapshot.reason) console.log('Sin auditoría de la copia · '+report.lastAttempt.reason)
    for (const row of report.rows) {
      console.log(row.title+'  '+row.state+(row.onWord ? ' (declaración)' : '')+' · estático '+row.static+' · ejecución '+row.runtime.state+
        (row.declaration ? ' · declaración '+(row.declaration.kind ?? '')+' '+row.declaration.state : ''))
      for (const finding of [...row.findings,...row.runtime.findings])
        console.log('  '+(finding.priority ?? '?')+' '+finding.message+' ('+finding.source+')')
      for (const receipt of row.runtime.receipts) console.log('  '+receipt.stage+' · '+receipt.outcome+' · '+(receipt.attempt ?? receipt.task))
    }
    if (report.snapshot.clean) {
      console.log('Criterios cubiertos '+report.met+'/'+report.rows.length+' · Por declaración '+report.onWord)
      for (const [key,label] of [['live','Sin archivar'],['archived','Archivo']]) {
        const o = report.operations[key]
        console.log(label+' · Ejecuciones '+o.runs+' · Reintentos '+o.retries+' · Rechazos de revisión '+o.reviewRejections+
          ' · Rechazos de QA '+o.qaRejections+' · Bloqueos de publicación '+o.pushBlocks)
      }
      console.log('Lotes aceptados comparables '+report.batches.length)
    }
    if (report.recorded !== undefined) console.log(report.recorded
      ? 'Guardado en .crew/optimization/steward-audit.json'
      : (report.attemptRecorded ? 'Solo se guardó el diagnóstico · ' : 'Sin guardar · ')+report.recordProblem)
  }
  // A gap never fails a build. Distinguish an unavailable scan from findings.
  return report.snapshot.clean && report.recorded !== false ? 0 : 2
}
