import { deliveryEvidence, improvements } from './improvement.mjs'
import { refreshRoles } from './lifecycle.mjs'
import { recommend } from './advice.mjs'
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, openSync, fstatSync, readSync, closeSync, readFileSync, renameSync, writeFileSync, constants } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const workspace = resolve(process.argv[2])
const command = process.argv[3]
const crew = join(workspace,'.crew')
const state = join(crew,'optimization')
const label = 'ai.etendo.crew.token-saver'
const domain = `gui/${process.getuid()}`
const launcher = join(homedir(),'Library','LaunchAgents',label + '.plist')
const self = join(workspace,'bin/crew-ui/token-background.mjs')
const launchctl = (...args) => execFileSync('/bin/launchctl',args,{encoding:'utf8',stdio:['ignore','pipe','pipe']})
const get = file => { try { return JSON.parse(readFileSync(file,'utf8')) } catch (e) { if (e.code === 'ENOENT') return null; throw e } }
const save = (file,value) => {
  const next = file + '.' + process.pid
  writeFileSync(next,JSON.stringify(value,null,2)+'\n',{mode:0o600,flag:'wx'})
  renameSync(next,file)
}
const xml = value => value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')

function latestOutcomes() {
  const fd = openSync(join(crew,'live.log'),constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) throw new Error('Expected Crew live log')
    const start = Math.max(0,stat.size - 512*1024)
    const buffer = Buffer.alloc(stat.size-start)
    const count = readSync(fd,buffer,0,buffer.length,start)
    const lines = buffer.subarray(0,count).toString().split('\n')
    if (start) lines.shift()
    lines.pop()
    const result = new Map()
    for (const line of lines) {
      const m = /^\S+ {2}(ETP-\d+) {2}requested_by=\S+ {2}\S+ {2}(?:END|FAIL)\b/.exec(line)
      if (m) result.set(m[1],line)
    }
    return [...result].reverse()
  } finally { closeSync(fd) }
}

function scan() {
  let analyzed = 0
  const pending = []
  for (const [ticket,line] of latestOutcomes()) {
    const file = join(state,ticket + '.json')
    const outcome = createHash('sha256').update(line).digest('hex')
    const prior = get(file)
    if (prior?.version === 5 && prior.outcome === outcome && prior.audit?.sessions?.length) continue
    if (prior?.version === 5 && prior.outcome === outcome && Date.now() - Date.parse(prior.time) < 5*60000) continue
    let audit
    try {
      const raw = execFileSync(process.execPath,[join(workspace,'bin','crew-ui','token-audit.mjs'),workspace,ticket],
        {encoding:'utf8',timeout:30000,maxBuffer:1024*1024})
      audit = JSON.parse(raw)
    } catch (error) {
      pending.push({ticket,reason:error.code ?? 'audit_failed'})
      if (pending.length + analyzed >= 3) break
      continue
    }
    const findings = audit.sessions.flatMap(s => {
      const {firstObservedInput:first,peakObservedInput:peak,provider} = s.usage ?? {}
      if (!(first > 0 && peak >= first*2 && peak-first >= 10000)) return []
      const advice = recommend(s)
      return [{id:s.id,agent:s.agent,provider,firstObservedInput:first,peakObservedInput:peak,
        status:'candidate',...advice}]
    })
    save(file,{version:5,ticket,outcome,time:new Date().toISOString(),findings,audit})
    if (++analyzed + pending.length >= 3) break
  }
  if (analyzed) {
    const guide = join(crew,'knowledge','token-saver.md')
    try {
      writeFileSync(guide, `# Inspect large results in sections

For long sessions, reuse unchanged evidence and read large logs by range. Preserve full test execution, exit codes and review. For repeated starts, measure startup separately.

Check the matching report in .crew/optimization. Verify savings on equivalent runs before adopting a recommendation.
`, {mode:0o600,flag:'wx'})
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }
  save(join(state,'status.json'),{checkedAt:new Date().toISOString(),reportsUpdated:analyzed,pending})
  return analyzed
}

const insightsInterval = 10*60000

/** Recomputes the deterministic insights only when their inputs changed, and at most every ten minutes. Never stops the scan. */
async function refreshInsights() {
  const stateFile = join(state,'insights-state.json')
  const reportFile = join(state,'insights.json')
  try {
    const {computeInsights, fingerprint, writeInsights} = await import('./insights.mjs')
    const prior = get(stateFile)
    const stored = get(reportFile)
    const current = fingerprint(crew)
    if (stored && prior?.fingerprint === current) return stored
    if (stored && prior && Date.now() - prior.computedAt < insightsInterval) return stored
    const started = Date.now()
    const insights = computeInsights(crew)
    if (stored && stored.inputHash === insights.inputHash && stored.rulesVersion === insights.rulesVersion) {
      save(stateFile,{fingerprint:current,inputHash:insights.inputHash,computedAt:started,durationMs:Date.now()-started})
      return stored
    }
    writeInsights(state,insights)
    save(stateFile,{fingerprint:current,inputHash:insights.inputHash,computedAt:started,durationMs:Date.now()-started})
    return insights
  } catch (error) {
    save(join(state,'insights-error.json'),{error:String(error.message ?? error).slice(0,300)})
    return get(reportFile)
  }
}

if (!lstatSync(crew).isDirectory()) throw new Error('Expected the Etendo Crew state directory')
mkdirSync(state,{recursive:true,mode:0o700})
if (!lstatSync(state).isDirectory()) throw new Error('Expected the optimization directory')
if (command === 'scan') {
  save(join(state,'delivery-report.json'),await deliveryEvidence(crew))
  const insights = await refreshInsights()
  save(join(state,'improvements.json'),await improvements(crew,insights ? {insights} : {}))
  const updated = scan()
  save(join(state,'roles.json'),await refreshRoles(workspace,state))
  console.log(`Token Saver updated ${updated} reports in ${state}`)
} else if (command === 'status') {
  let scheduled = false
  try { launchctl('print', domain + '/' + label); scheduled = true } catch { /* print fails when the service is not scheduled. */ }
  console.log(JSON.stringify({scheduled,reports:state,lastScan:get(join(state,'status.json'))},null,2))
} else if (command === 'start') {
  let running = false
  try { launchctl('print',domain + '/' + label); running = true } catch { /* print fails when the service is not loaded. */ }
  if (!running) {
    mkdirSync(join(homedir(),'Library','LaunchAgents'),{recursive:true})
    const args = [process.execPath,self,workspace,'scan'].map(x => '<string>' + xml(x) + '</string>').join('')
    const plist = '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>'
      + '<key>Label</key><string>'+label+'</string><key>ProgramArguments</key><array>'+args+'</array>'
      + '<key>RunAtLoad</key><true/><key>StartInterval</key><integer>120</integer>'
      + '<key>StandardOutPath</key><string>'+xml(join(state,'background.log'))+'</string>'
      + '<key>StandardErrorPath</key><string>'+xml(join(state,'background-error.log'))+'</string></dict></plist>'
    writeFileSync(launcher,plist,{mode:0o600,flag:'w'})
    launchctl('bootstrap',domain,launcher)
  }
  console.log('Token Saver runs in the background every two minutes.')
} else if (command === 'stop') {
  launchctl('bootout',domain + '/' + label)
  const {unlinkSync} = await import('node:fs')
  unlinkSync(launcher)
  console.log('Token Saver stopped. Existing reports were preserved.')
} else throw new Error('Choose start, stop, scan, or status.')
