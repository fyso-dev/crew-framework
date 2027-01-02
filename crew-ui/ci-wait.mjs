import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'

import { checkOutputCollector } from '../factory/src/check-output.js'

const execute = promisify(execFile)
const requestPrefix = 'CREW_WAIT_CI: '
const fields = ['repo','pr','sha','check','minutes']
// Every check of the commit, with the names that must be among them. Only Crew's own Factory stage asks for it.
const allFields = ['repo','pr','sha','all','minutes']
const maxRequired = 20
const maxPages = 10
const maxLog = 16 * 1024 * 1024
const skippedConclusions = new Set(['skipped','neutral'])
const oid = /^[a-f0-9]{40}$/
const repository = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_.-]{1,100}$/i
const pollInterval = 30_000
const failedConclusions = new Set([
  'ACTION_REQUIRED','CANCELLED','FAILURE','NEUTRAL','SKIPPED','STALE','STARTUP_FAILURE','TIMED_OUT'
])
const timestamp = value => Number.isSafeInteger(value) && value >= 0
const fullSha = value => typeof value === 'string' && value.length === 40 && oid.test(value)
const checkTitle = value => typeof value === 'string' && value.length >= 1 && value.length <= 150 &&
  value.trim() === value && !/[\p{Cc}\u2028\u2029]/u.test(value)

function validRequest(wait, board, allowHeadChange) {
  if (!wait || typeof wait !== 'object' || Array.isArray(wait)) return false
  const {repo,pr,sha,check,all,minutes} = wait
  const named = all === undefined ? checkTitle(check) : check === undefined && Array.isArray(all) &&
    all.length <= maxRequired && all.every(checkTitle) && new Set(all).size === all.length
  if (typeof repo !== 'string' || repo.trim() !== repo || !repository.test(repo) || /\/\.{1,2}$/.test(repo) ||
      !Number.isInteger(pr) || pr < 1 || pr > 2_147_483_647 || !fullSha(sha) || !named ||
      !Number.isInteger(minutes) || minutes < 1 || minutes > 180) return false
  if (board?.type !== 'PullRequest') return true
  return typeof board.ref === 'string' && board.ref.toLowerCase() === repo.toLowerCase()+'#'+pr &&
    fullSha(board.head) && (allowHeadChange === true || board.head === sha)
}

export function isCiWait(wait, board, {allowHeadChange = false} = {}) {
  if (!validRequest(wait,board,allowHeadChange)) return false
  const {deadlineMs,nextCheckMs,minutes} = wait
  if (!timestamp(deadlineMs) || !timestamp(nextCheckMs)) return false
  const startedAt = deadlineMs - minutes * 60_000
  return startedAt >= 0 && nextCheckMs >= startedAt && nextCheckMs <= deadlineMs
}

export function parseCiWait(lines, board, now = Date.now(), {allowHeadChange = false, allChecks = false} = {}) {
  const invalid = 'Invalid CI wait request'
  if (!Array.isArray(lines) || !lines.length || lines.some(line => typeof line !== 'string') ||
      lines.slice(0,-1).some(line => /^\s*CREW_[A-Z0-9_]+\b/i.test(line))) throw Error(invalid)
  const line = lines.at(-1)
  if (!line.startsWith(requestPrefix) || Buffer.byteLength(line) > 4096 || /[\r\n]/.test(line)) throw Error(invalid)
  const json = line.slice(requestPrefix.length)
  if (!json.startsWith('{') || !json.endsWith('}')) throw Error(invalid)
  let request
  try { request = JSON.parse(json) } catch { throw Error(invalid) }
  // Count member names in the source as JSON.parse keeps only the last duplicate.
  const memberCount = [...json.matchAll(/"(?:[^"\\]|\\[\s\S])*"\s*(:)?/gu)].filter(match => match[1]).length
  const expected = allChecks && Object.hasOwn(request,'all') ? allFields : fields
  if (memberCount !== expected.length || Object.keys(request).length !== expected.length ||
      !expected.every(key => Object.hasOwn(request,key)) || !validRequest(request,board,allowHeadChange) ||
      !timestamp(now)) throw Error(invalid)
  const deadlineMs = now + request.minutes * 60_000
  if (!timestamp(deadlineMs)) throw Error(invalid)
  return {...request,deadlineMs,nextCheckMs:now}
}

function checkName(row) {
  if (typeof row?.name === 'string' && row.context === undefined &&
      (row.__typename === undefined || row.__typename === 'CheckRun')) return row.name
  if (typeof row?.context === 'string' && row.name === undefined &&
      (row.__typename === undefined || row.__typename === 'StatusContext')) return row.context
}

function checkConclusion(row) {
  if (row.name !== undefined && row.status === 'COMPLETED') {
    if (row.conclusion === 'SUCCESS') return {status:'passed',conclusion:'SUCCESS'}
    if (failedConclusions.has(row.conclusion)) return {status:'failed',conclusion:row.conclusion}
  }
  if (row.context !== undefined) {
    if (row.state === 'SUCCESS') return {status:'passed',conclusion:'SUCCESS'}
    if (row.state === 'FAILURE' || row.state === 'ERROR') return {status:'failed',conclusion:row.state}
  }
}

async function readGitHub(args, timeout, run, maxBuffer = 512 * 1024) {
  try {
    const {stdout} = await run('gh',args,{
      timeout,maxBuffer,encoding:'utf8',
      env:{...process.env,GH_HOST:'github.com',GH_PROMPT_DISABLED:'1'},
    })
    return JSON.parse(stdout)
  } catch { return undefined }
}

const readPullRequest = (wait, fields, timeout, run) =>
  readGitHub(['pr','view',String(wait.pr),'--repo',wait.repo,'--json',fields],timeout,run)

// A pull request's rollup leaves out runs started by workflow_dispatch; the commit's check runs have them.
async function readCheckRuns(wait, timeout, run) {
  const found = await readGitHub(['api','--method','GET','repos/'+wait.repo+'/commits/'+wait.sha+'/check-runs',
    '--raw-field','check_name='+wait.check,'--raw-field','per_page=100'],timeout,run,4 * 1024 * 1024)
  const rows = found?.check_runs
  if (!Array.isArray(rows) || !(rows.length >= found.total_count) || rows.some(row => typeof row?.status !== 'string'))
    return undefined
  return rows.filter(row => row.name === wait.check && row.head_sha === wait.sha)
}

/** Several runs may share a name: one still going wins over any that ended, and otherwise the latest one decides. */
function runsConclusion(runs) {
  if (runs.some(row => row.status !== 'completed')) return
  const ran = runs.filter(row => !['skipped','neutral'].includes(row.conclusion))
  const latest = (ran.length ? ran : runs)
    .sort((a,b) => String(a.started_at).localeCompare(String(b.started_at)) || a.id - b.id).at(-1)
  return checkConclusion({name:latest.name,status:'COMPLETED',conclusion:String(latest.conclusion).toUpperCase()})
}

async function readPages(path, field, timeout, run) {
  const rows = []
  for (let page = 1; page <= maxPages; page++) {
    const found = await readGitHub(['api','--method','GET',path,'--raw-field','per_page=100','--raw-field','page='+page],
      timeout,run,4 * 1024 * 1024)
    if (!Array.isArray(found?.[field]) || !Number.isSafeInteger(found.total_count)) return undefined
    rows.push(...found[field])
    if (rows.length >= found.total_count) return rows
    if (!found[field].length) return undefined
  }
}

/** Check runs and commit statuses of a commit by name, or undefined when either cannot be read whole. */
async function readChecks(repo, sha, timeout, run) {
  const path = 'repos/'+repo+'/commits/'+sha
  const runs = await readPages(path+'/check-runs','check_runs',timeout,run)
  const statuses = runs && await readPages(path+'/status','statuses',timeout,run)
  if (!statuses || runs.some(row => typeof row?.name !== 'string' || typeof row.status !== 'string') ||
      statuses.some(row => typeof row?.context !== 'string' || typeof row.state !== 'string')) return undefined
  const checks = new Map()
  const named = name => checks.get(name) ?? checks.set(name,{runs:[],statuses:[]}).get(name)
  for (const row of runs) if (row.head_sha === sha) named(row.name).runs.push(row)
  for (const row of statuses) named(row.context).statuses.push(row)
  return checks
}

const latestRun = rows => [...rows].sort((a,b) => String(a.started_at).localeCompare(String(b.started_at)) || a.id - b.id).at(-1)

// A rerun stays in the app and suite of the run it repeats. The same name anywhere else is another check.
const checkIdentity = row => (row.app?.id ?? row.app?.slug) + '/' + row.check_suite?.id

/** The latest run that was not skipped of each independent check of one name. */
function latestRuns(runs) {
  const checks = new Map()
  for (const row of runs) {
    if (skippedConclusions.has(row.conclusion)) continue
    const key = checkIdentity(row)
    checks.set(key,[...checks.get(key) ?? [],row])
  }
  return [...checks.values()].map(latestRun)
}

const runState = row => checkConclusion({name:'',status:'COMPLETED',conclusion:String(row.conclusion).toUpperCase()})
  ?.status ?? 'pending'
const statusState = ({state}) => state === 'success' ? 'passed' : ['failure','error'].includes(state) ? 'failed' : 'pending'

/** 'pending', 'failed', 'passed' or 'skipped' for one name: any of its independent checks can hold it back. */
function nameState({runs,statuses}) {
  if (runs.some(row => row.status !== 'completed')) return 'pending'
  const results = [...latestRuns(runs).map(runState),...statuses.map(statusState)]
  return ['pending','failed','passed'].find(state => results.includes(state)) ?? 'skipped'
}

/** The failed checks of one name, each with what publishes it. */
const failedChecks = ({runs,statuses}) => [
  ...latestRuns(runs).filter(row => runState(row) === 'failed').map(found => ({from:'app ' + (found.app?.id ?? found.app?.slug),found})),
  ...statuses.filter(row => statusState(row) === 'failed').map(status => ({from:'status',status})),
]

/** The verdict on every check of the commit. Green also takes the same set of names in two polls in a row. */
function allVerdict(wait, checks, pending) {
  const states = [...checks].map(([name,check]) => [name,nameState(check)])
  const of = wanted => states.filter(([,state]) => state === wanted).map(([name]) => name)
  const waiting = names => ({...pending,waiting:names.slice(0,maxRequired)})
  if (!states.length) return waiting(['ningún control publicado',...wait.all])
  const unfinished = of('pending')
  if (unfinished.length) return waiting(unfinished)
  const failed = of('failed')
  if (failed.length) return {status:'failed',conclusion:'FAILURE'}
  const passed = of('passed')
  const missing = wait.all.filter(name => !passed.includes(name))
  if (missing.length || !passed.length) return waiting(missing.length ? missing : ['ningún control con éxito'])
  const found = [...checks].map(([name,{runs}]) => [name,[...new Set(runs.map(checkIdentity))].sort()])
  const seen = createHash('sha256').update(JSON.stringify(found.sort(([a],[b]) => a < b ? -1 : 1))).digest('hex')
  return wait.seen === seen ? {status:'passed',conclusion:'SUCCESS'} : {...waiting(['confirmar la lista de controles']),seen}
}

// Job logs are plain text, and the login of `gh` may not be allowed to read them.
async function readLog(repo, id, run) {
  try {
    const {stdout} = await run('gh',['api','--method','GET','repos/'+repo+'/actions/jobs/'+id+'/logs'],{
      timeout:30_000,maxBuffer:maxLog,encoding:'utf8',env:{...process.env,GH_HOST:'github.com',GH_PROMPT_DISABLED:'1'},
    })
    return stdout.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/gm,'')
  } catch { return '' }
}

async function describeCheck(repo, name, {found:latest,status}, run) {
  const url = latest?.html_url ?? latest?.details_url ?? status?.target_url
  const output = checkOutputCollector()
  output.add('summary',[latest?.output?.title,latest?.output?.summary,latest?.output?.text,status?.description]
    .filter(text => typeof text === 'string' && text).join('\n'))
  if (latest?.app?.slug === 'github-actions' && Number.isSafeInteger(latest.id)) output.add('log',await readLog(repo,latest.id,run))
  return {name:name.slice(0,150),...(typeof url === 'string' && url.length <= 500 && {url}),...output.result(['summary','log'])}
}

/** The checks of the waited commit that failed, split by whether they also fail on the head of the base branch.
 *  {unreadable} says what could not be read: nothing is corrected on a guess. */
export async function ciFailures(wait, run = execute) {
  const checks = await readChecks(wait.repo,wait.sha,15_000,run)
  if (!checks) return {unreadable:'los controles del commit'}
  const ref = (await readPullRequest(wait,'baseRefName',15_000,run))?.baseRefName
  const branch = typeof ref === 'string' && ref ?
    await readGitHub(['api','--method','GET','repos/'+wait.repo+'/branches/'+encodeURIComponent(ref)],15_000,run) : undefined
  const sha = branch?.commit?.sha
  const base = fullSha(sha) ? await readChecks(wait.repo,sha,15_000,run) : undefined
  if (!base) return {unreadable:'los controles de la rama base'}
  // The latest finished results: a run still going on the base says nothing yet.
  const failedOnBase = name => {
    const check = base.get(name)
    return check ? failedChecks({runs:check.runs.filter(row => row.status === 'completed'),
      statuses:check.statuses.filter(row => row.state !== 'pending')}) : []
  }
  const own = [], inherited = []
  for (const [name,check] of checks) {
    if (nameState(check) !== 'failed') continue
    const failed = failedChecks(check), before = failedOnBase(name)
    // Suites differ between commits, so a base failure covers as many failures of the same publisher as it has.
    const added = failed.filter(({from}) => {
      const index = before.findIndex(other => other.from === from)
      if (index < 0) return true
      before.splice(index,1)
      return false
    })
    if (added.length) own.push(...added.map(failure => [name,failure]))
    else inherited.push(name)
  }
  const described = []
  for (const [name,failure] of own.slice(0,5)) described.push(await describeCheck(wait.repo,name,failure,run))
  return {failed:described,inherited}
}

function compareHead(pull, sha) {
  if (pull?.state === 'CLOSED' || pull?.state === 'MERGED') return {status:'closed',conclusion:pull.state}
  if (pull?.state !== 'OPEN' || !fullSha(pull.headRefOid)) return {status:'unknown'}
  if (pull.headRefOid !== sha) return {status:'stale',conclusion:'HEAD_CHANGED'}
  return {status:'current'}
}

export async function verifyCiHead(wait, run = execute) {
  if (!isCiWait(wait)) return 'unknown'
  const pull = await readPullRequest(wait,'headRefOid,state',15_000,run)
  return compareHead(pull,wait.sha).status
}

/** Whether GitHub says the pull request of a wait was merged. What cannot be read is not. */
export async function ciPullMerged(wait, run = execute) {
  return isCiWait(wait) && (await readPullRequest(wait,'headRefOid,state',15_000,run))?.state === 'MERGED'
}

export async function pollCiWait(wait, now = Date.now(), run = execute) {
  if (!isCiWait(wait) || !timestamp(now)) throw Error('Invalid stored CI wait')
  const {sha,check,deadlineMs,nextCheckMs} = wait
  const timeout = {status:'timeout',conclusion:'DEADLINE_EXCEEDED'}
  if (now >= deadlineMs) return timeout
  if (now < nextCheckMs) return {status:'pending',nextCheckMs}
  const pending = {status:'pending',nextCheckMs:Math.min(deadlineMs,now + pollInterval)}
  const timeLeft = deadlineMs - now
  const startedAt = performance.now()
  const pull = await readPullRequest(wait,wait.all ? 'headRefOid,state' : 'headRefOid,state,statusCheckRollup',
    Math.min(15_000,timeLeft),run)
  if (performance.now() - startedAt >= timeLeft) return timeout
  const head = compareHead(pull,sha)
  if (head.status === 'unknown') return pending
  if (head.status !== 'current') return head
  if (wait.all) {
    const checks = await readChecks(wait.repo,sha,Math.max(1,Math.floor(Math.min(15_000,timeLeft))),run)
    if (performance.now() - startedAt >= timeLeft) return timeout
    return checks ? allVerdict(wait,checks,pending) : pending
  }
  if (!Array.isArray(pull.statusCheckRollup) || pull.statusCheckRollup.some(row => !checkName(row))) return pending
  const matches = pull.statusCheckRollup.filter(row => checkName(row) === check)
  const left = timeLeft - (performance.now() - startedAt)
  const runs = await readCheckRuns(wait,Math.max(1,Math.floor(Math.min(15_000,left))),run)
  if (performance.now() - startedAt >= timeLeft) return timeout
  // Without them a passing run in the rollup could be an old one.
  if (!runs) return pending
  if (!runs.length) return matches.length === 1 ? checkConclusion(matches[0]) ?? pending : pending
  // A commit status of the same name is another report of it: any failure stands, and all must have passed.
  const results = [runsConclusion(runs),...matches.filter(row => row.context !== undefined).map(checkConclusion)]
  return results.find(result => result?.status === 'failed') ?? (results.every(Boolean) ? results[0] : pending)
}
