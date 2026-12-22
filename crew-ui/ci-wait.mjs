import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const requestPrefix = 'CREW_WAIT_CI: '
const fields = ['repo','pr','sha','check','minutes']
const oid = /^[a-f0-9]{40}$/
const repository = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_.-]{1,100}$/i
const pollInterval = 30_000
const failedConclusions = new Set([
  'ACTION_REQUIRED','CANCELLED','FAILURE','NEUTRAL','SKIPPED','STALE','STARTUP_FAILURE','TIMED_OUT'
])
const timestamp = value => Number.isSafeInteger(value) && value >= 0
const fullSha = value => typeof value === 'string' && value.length === 40 && oid.test(value)

function validRequest(wait, board, allowHeadChange) {
  if (!wait || typeof wait !== 'object' || Array.isArray(wait)) return false
  const {repo,pr,sha,check,minutes} = wait
  if (typeof repo !== 'string' || repo.trim() !== repo || !repository.test(repo) || /\/\.{1,2}$/.test(repo) ||
      !Number.isInteger(pr) || pr < 1 || pr > 2_147_483_647 || !fullSha(sha) ||
      typeof check !== 'string' || check.length < 1 || check.length > 150 ||
      check.trim() !== check || /[\p{Cc}\u2028\u2029]/u.test(check) ||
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

export function parseCiWait(lines, board, now = Date.now(), {allowHeadChange = false} = {}) {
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
  if (memberCount !== fields.length || Object.keys(request).length !== fields.length ||
      !fields.every(key => Object.hasOwn(request,key)) || !validRequest(request,board,allowHeadChange) ||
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

async function readPullRequest(wait, fields, timeout, run) {
  try {
    const {stdout} = await run('gh',['pr','view',String(wait.pr),'--repo',wait.repo,'--json',fields],{
      timeout,maxBuffer:512 * 1024,encoding:'utf8',
      env:{...process.env,GH_HOST:'github.com',GH_PROMPT_DISABLED:'1'},
    })
    return JSON.parse(stdout)
  } catch { return undefined }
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

export async function pollCiWait(wait, now = Date.now(), run = execute) {
  if (!isCiWait(wait) || !timestamp(now)) throw Error('Invalid stored CI wait')
  const {sha,check,deadlineMs,nextCheckMs} = wait
  const timeout = {status:'timeout',conclusion:'DEADLINE_EXCEEDED'}
  if (now >= deadlineMs) return timeout
  if (now < nextCheckMs) return {status:'pending',nextCheckMs}
  const pending = {status:'pending',nextCheckMs:Math.min(deadlineMs,now + pollInterval)}
  const timeLeft = deadlineMs - now
  const startedAt = performance.now()
  const pull = await readPullRequest(wait,'headRefOid,state,statusCheckRollup',Math.min(15_000,timeLeft),run)
  if (performance.now() - startedAt >= timeLeft) return timeout
  const head = compareHead(pull,sha)
  if (head.status === 'unknown') return pending
  if (head.status !== 'current') return head
  if (!Array.isArray(pull.statusCheckRollup) || pull.statusCheckRollup.some(row => !checkName(row))) return pending
  const matches = pull.statusCheckRollup.filter(row => checkName(row) === check)
  return matches.length === 1 ? checkConclusion(matches[0]) ?? pending : pending
}
