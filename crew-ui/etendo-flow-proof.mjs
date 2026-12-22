// Read-only evidence for interrupted Etendo flow stages. Inputs describe the
// frozen run; neither its prompt nor local receipts are executed.
import {execFile} from 'node:child_process'
import {constants} from 'node:fs'
import {lstat,open,realpath} from 'node:fs/promises'
import {basename,dirname,isAbsolute,join} from 'node:path'
import {promisify} from 'node:util'
import {verifyApprovalHead} from './approval-head.mjs'

const execute = promisify(execFile)
const sha = /^[a-f0-9]{40}$/
const ticketName = /^ETP-[0-9]+$/
const repoName = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/
const proofError = message => Object.assign(Error(message),{code:'etendo_flow_proof'})
const noReceipt = 'No unambiguous successful Etendo push receipt matches this stage.'
const badTarget = 'The pinned Etendo PR target is missing or ambiguous.'

async function readEvidence(path,maxBytes) {
  if (await realpath(path) !== path) throw Error('Unsafe evidence path')
  const file = await open(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() ||
        (stat.mode & 0o022) || stat.size > maxBytes) throw Error('Unsafe evidence file')
    const data = Buffer.alloc(stat.size)
    const {bytesRead} = await file.read(data,0,data.length,0)
    const current = await lstat(path)
    if (bytesRead !== data.length || await realpath(path) !== path ||
        !['dev','ino','mode','uid','nlink','size','mtimeMs','ctimeMs'].every(key => current[key] === stat[key]))
      throw Error('Evidence file changed during read')
    return {text:data.toString('utf8'),mtime:stat.mtimeMs}
  } finally { await file.close() }
}

const badLaunch = 'The pinned Etendo launch approval is missing, ambiguous or no longer active.'
const approvalHeader = '#|Item|Category|Approved action|Evidence|Owner|State'

function boardRows(text) {
  const rows = []
  let inTable = false, approvalTable = false
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) {
      inTable = false
      continue
    }
    const fields = trimmed.slice(1,-1).split(/(?<!\\)\|/).map(cell => cell.trim())
    if (fields[0] === '#') {
      inTable = fields.slice(0,3).join('|') === '#|Item|Category'
      approvalTable = fields.join('|') === approvalHeader
    } else if (inTable && /^[1-9]\d{0,7}$/.test(fields[0])) {
      rows.push({id:Number(fields[0]),fields,approvalTable})
    }
  }
  return rows
}

async function verifyLaunchApproval(state,run,commit) {
  const pinned = /^Goal rev ([1-9]\d{0,7})[^\n.]*, board-state rows ([1-9]\d{0,7}(?:,\s*[1-9]\d{0,7})*)\./i.exec(run.prompt)
  if (!pinned || typeof run.flow !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(run.flow))
    throw proofError(badLaunch)
  const ids = pinned[2].split(',').map(Number)
  if (new Set(ids).size !== ids.length) throw proofError(badLaunch)
  let source
  try {
    source = await Promise.all([
      readEvidence(join(state,'goal.md'),65536),
      readEvidence(join(state,'board-state.md'),1024*1024),
    ])
  } catch { throw proofError('The current Etendo goal or launch approval board is unavailable or unsafe.') }
  const [goal,board] = source
  const revisions = [...goal.text.matchAll(/^\s*-\s+\*\*Revision:\*\*\s+([1-9]\d{0,7})\s*$/gmi)]
  if (revisions.length !== 1 || revisions[0][1] !== pinned[1])
    throw proofError('The current Etendo goal revision differs from the pinned launch revision.')
  const approvals = [...goal.text.matchAll(/^[ \t]*-[ \t]+\*\*Approved by:\*\*[ \t]+([^\r\n]+)$/gmi)]
  const ownerApproval = /^owner \([A-Za-z0-9_.-]+\),\s+[^,]+,\s+\d{4}-\d{2}-\d{2}\b/i
  const states = [...goal.text.matchAll(/^[ \t]*-[ \t]+\*\*(?:State|Status|Approval(?: state| status)?):\*\*[ \t]+([^\r\n]+)$/gmi)]
  if (approvals.length !== 1 || !ownerApproval.test(approvals[0][1]) ||
      /\b(?:revoked|withdrawn|suspended|rescinded|revocado)\b/i.test(approvals[0][1]) ||
      states.some(([,value]) => !/^(?:approved|active)\.?$/i.test(value.trim())) ||
      /^\s*(?:#+\s+|[-*]\s+)?(?:\*\*)?(?:Goal approval revoked|Approval revoked|Goal revoked)\b/im.test(goal.text))
    throw proofError('The current Etendo goal is missing an active owner approval.')
  const rows = boardRows(board.text)
  const ticket = new RegExp('(?<![A-Za-z0-9_-])'+run.task+'(?![A-Za-z0-9_-])')
  const denied = /\b(?:revok\w*|withdraw\w*|suspend\w*|cancel\w*|forbid\w*|disallow\w*|revoc\w*)\b|\b(?:no|not|never|cannot|don't|don’t)\s+(?:\w+\s+){0,2}(?:re)?(?:launch|lanzar)\b/i
  const held = /\b(?:pending|hold|paused|blocked|excluded|excluding|except|rejected|denied|revoked|withdrawn|suspended|unapproved)\b|\b(?:not|never)\s+(?:approved|authorized)\b/i
  const heldForTicket = text => text.split(/[;,\n]/).some(clause => ticket.test(clause) && (held.test(clause) || denied.test(clause)))
  let launchRow
  for (const id of ids) {
    const matches = rows.filter(row => row.id === id)
    if (matches.length !== 1) throw proofError(badLaunch)
    const {fields,approvalTable} = matches[0]
    const [,item,category,action,evidence,,status] = fields
    if (!approvalTable || fields.length !== 7 || category !== 'PIPELINE' || status !== 'approved')
      throw proofError(badLaunch)
    if (denied.test(action) || Array.from((item+' '+action+' '+evidence).matchAll(/\b[a-f0-9]{40}\b/gi))
      .some(([pin]) => pin.toLowerCase() !== commit)) throw proofError(badLaunch)
    if ([item,action,evidence].some(heldForTicket)) throw proofError(badLaunch)
    if (!ticket.test(item)) continue
    const launch = [...action.matchAll(/\blaunch\s+`([A-Za-z0-9_.-]+)`/gi)]
    if (!launch.length) continue
    const suffix = action.slice(launch[0].index + launch[0][0].length)
    const prefix = action.slice(0,launch[0].index).split(/[.;\n]/).at(-1)
    const clause = prefix+' '+suffix.split(/[.,;\n]/)[0]
    const scoped = clause.match(/\bETP-\d+\b/g) ?? []
    const mixed = new Set(item.match(/\bETP-\d+\b/g)).size > 1
    const collective = /\b(?:per (?:ETP|ticket)|for each (?:ETP|ticket)|for all (?:ETPs|tickets))\b/i.test(clause)
    if (launchRow || launch.length !== 1 || launch[0][1] !== run.flow ||
        /^\s+(?:or|o|unless|if|when|pending)\b/i.test(suffix) ||
        (!scoped.includes(run.task) && (scoped.length || (mixed && !collective))))
      throw proofError(badLaunch)
    launchRow = id
  }
  if (!launchRow || rows.some(row => row.id > launchRow && !ids.includes(row.id) &&
      [row.fields[1],row.fields[3],row.fields[4]].some(value => ticket.test(value ?? ''))))
    throw proofError(badLaunch)
  return ids
}

async function targetOf(state,task,prompt) {
  if (typeof prompt !== 'string') throw proofError(badTarget)
  const targets = [...prompt.matchAll(/\bPR:\s*(?:[\w.-]+#[1-9]\d*\s*=\s*)?([\w.-]+\/[\w.-]+)#([1-9]\d{0,9}),\s*branch\s+([\w./-]+),\s*base\s+([\w./-]+)/gi)]
  const refs = new Set(Array.from(prompt.matchAll(/(?<![\w./-])([\w.-]+\/[\w.-]+)(?:#|\/pull\/)([1-9]\d*)(?![\w/-])/g),
    ([,name,number]) => name+'#'+number))
  const [,repo,number,branch,baseText] = targets[0] ?? []
  if (targets.length !== 1 || !repoName.test(repo ?? '') || Number(number) > 2147483647 ||
      refs.size !== 1 || !refs.has(repo+'#'+number) || branch !== 'feature/'+task) throw proofError(badTarget)
  const base = baseText.replace(/\.$/,'')
  let allowlist
  try {
    const {text} = await readEvidence(join(state,'tools','pr-batch.repos.json'),65536)
    allowlist = JSON.parse(text)
    if (!allowlist || typeof allowlist !== 'object' || Array.isArray(allowlist)) throw Error()
  } catch { throw proofError('The Etendo repository and base allowlist is unavailable or unsafe.') }
  const matches = Object.entries(allowlist).filter(([,entry]) => entry?.repo === repo)
  if (matches.length !== 1 || matches[0][1].expectedBase !== base)
    throw proofError('The pinned Etendo PR repository or base does not match the allowlist.')
  return {repo,number:Number(number),branch,base,selectors:[matches[0][0],basename(repo),repo]}
}

function selectedRepository(args,selectors) {
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) return false
  const names = []
  let fastCount = 0
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === '--repo') names.push(args[++index])
    else if (arg.startsWith('--repo=')) names.push(arg.slice('--repo='.length))
    else if (arg === '--fast') fastCount++
    else return false
  }
  return names.length === 1 && fastCount === 1 && selectors.includes(names[0])
}

const timestamp = value => typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN
const receiptName = at => new Date(at).toISOString().slice(0,19).replace(/[-:]/g,'').replace('T','-')+'-push.log'

async function verifyPushReceipt({state,worktree,task,proof,startedAt,endedAt}) {
  const start = timestamp(startedAt), end = timestamp(endedAt)
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) throw proofError(noReceipt)
  const withinStage = at => at >= start && at <= end
  try {
    const {text} = await readEvidence(join(state,'tools','ship.log'),1024*1024)
    const hits = text.split('\n').flatMap(line => {
      let row
      try { row = JSON.parse(line) } catch { return [] }
      return row?.ticket === task && row.subcmd === 'push' && withinStage(timestamp(row.at)) ? [row] : []
    })
    if (hits.length !== 1) throw Error()
    const [row] = hits
    if (row.mode !== 'detached' || !Number.isSafeInteger(row.pid) || row.pid <= 1 ||
        (row.forceWithLease !== undefined && row.forceWithLease !== false) || !selectedRepository(row.args,proof.selectors))
      throw Error()
    const at = timestamp(row.at)
    const command = ' '+join(state,'tools','lib','ship.mjs')+' push '+task+' '+row.args.join(' ')+' --no-copy --no-notify'
    // The runner starts before the wrapper writes its audit row; they may
    // straddle a whole second when the log filename is formatted.
    const names = new Set([receiptName(at),receiptName(at-1000)])
    const candidates = await Promise.all([...names].map(async name => {
      try { return await readEvidence(join(worktree,'.crew-ticket','ship',name),1024*1024) }
      catch { return null }
    }))
    const repository = basename(proof.repo)
    const confirmed = candidates.filter(receipt => {
      if (!receipt || !withinStage(receipt.mtime) || receipt.mtime < at) return false
      const lines = receipt.text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'').trimEnd().split('\n')
      const header = /^\[ship runner\] (\S+) cwd=(.*)$/.exec(lines[0])
      const runnerAt = timestamp(header?.[1])
      const program = lines[1]?.endsWith(command) ? lines[1].slice('[ship runner] '.length,-command.length) : ''
      return header?.[2] === worktree && withinStage(runnerAt) && runnerAt <= at && at-runnerAt < 2000 &&
        lines[1]?.startsWith('[ship runner] ') && isAbsolute(program) && basename(program) === 'node' && !/\s/.test(program) &&
        lines.at(-1) === '[ship runner] ended exit=0' &&
        lines.some(line => {
          const push = /^\s*(\S+)(?:\s+[1-9]\d* commits?)?\s+→ origin\/(\S+)\s*$/.exec(line)
          return push?.[1] === repository && push[2] === proof.branch
        }) &&
        lines.some(line => /^✔\s+(\S+)\s+pushed \(\d+s\)\s*$/.exec(line)?.[1] === repository)
    })
    if (confirmed.length !== 1) throw Error()
  } catch { throw proofError(noReceipt) }
}

const pullRequestQuery = `query($owner:String!, $repository:String!, $number:Int!) {
  repository(owner:$owner,name:$repository) {
    nameWithOwner
    pullRequest(number:$number) {
      number state isDraft headRefName headRefOid headRepository { nameWithOwner } baseRefName mergeable
      statusCheckRollup {
        commit { oid } state
        contexts(first:100) {
          totalCount pageInfo { hasNextPage }
          nodes { __typename ... on CheckRun { status conclusion } ... on StatusContext { state } }
        }
      }
    }
  }
}`

const successfulCheck = row => (row?.__typename === 'CheckRun' && row.status === 'COMPLETED' && row.conclusion === 'SUCCESS') ||
  (row?.__typename === 'StatusContext' && row.state === 'SUCCESS')

async function verifyGitHub(proof,commit) {
  const [owner,repository] = proof.repo.split('/')
  let result
  try {
    const {stdout} = await execute('gh',['api','graphql','--hostname','github.com','-f','query='+pullRequestQuery,
      '-f','owner='+owner,'-f','repository='+repository,'-F','number='+proof.number], {
      cwd:'/',timeout:15000,maxBuffer:512*1024,
      env:{...process.env,GH_HOST:'github.com',GH_PROMPT_DISABLED:'1',GH_NO_UPDATE_NOTIFIER:'1'},
    })
    result = JSON.parse(stdout)
  } catch { throw proofError('GitHub could not verify the pinned Etendo PR.') }
  const repo = result?.data?.repository, pr = repo?.pullRequest
  if (result?.errors?.length || repo?.nameWithOwner !== proof.repo || pr?.number !== proof.number ||
      pr.state !== 'OPEN' || pr.isDraft !== false || pr.mergeable !== 'MERGEABLE' ||
      pr.headRefOid !== commit || pr.headRefName !== proof.branch ||
      pr.headRepository?.nameWithOwner !== proof.repo || pr.baseRefName !== proof.base)
    throw proofError('GitHub does not confirm the expected open, ready and mergeable Etendo PR at the approved head.')
  const rollup = pr.statusCheckRollup, contexts = rollup?.contexts, checks = contexts?.nodes
  if (rollup?.commit?.oid !== commit || rollup.state !== 'SUCCESS' ||
      !Array.isArray(checks) || !checks.length || contexts.totalCount !== checks.length ||
      contexts.pageInfo?.hasNextPage !== false || !checks.every(successfulCheck))
    throw proofError('GitHub does not confirm complete successful checks for the approved Etendo head.')
}

/** Verify current evidence for Etendo QA rejection or a completed terminal push. */
export async function verifyEtendoFlowProof({state,run,commit,startedAt,endedAt}) {
  if (run?.adapter !== 'etendo' || !ticketName.test(run.task ?? '') ||
      typeof state !== 'string' || !isAbsolute(state) || basename(state) !== '.crew' ||
      typeof commit !== 'string' || !sha.test(commit))
    throw proofError('An Etendo run and its exact approved commit are required.')
  const stage = run.steps?.[run.step-1]?.status
  if (stage !== 'qa' && (stage !== 'push' || run.step !== run.steps.length))
    throw proofError('Only the Etendo QA and terminal push stages support recovery proof.')
  let canonical
  try {
    if (!(await lstat(state)).isDirectory()) throw Error()
    canonical = await realpath(state)
  } catch { throw proofError('The selected Etendo project state directory is unavailable or unsafe.') }
  const workspace = dirname(canonical), task = run.task
  const proof = await targetOf(canonical,task,run.prompt)
  const target = proof.repo+':'+proof.branch, pr = proof.repo+'#'+proof.number
  await verifyApprovalHead({workspace,task,target,commit,adapter:'etendo'})
  const approvalRows = await verifyLaunchApproval(canonical,run,commit)
  if (stage === 'qa') return {target,pr,commit,approvalRows}
  await verifyPushReceipt({state:canonical,worktree:join(workspace,'worktrees',task),task,proof,startedAt,endedAt})
  await verifyGitHub(proof,commit)
  await verifyApprovalHead({workspace,task,target,commit,adapter:'etendo'})
  await verifyLaunchApproval(canonical,run,commit)
  return {target,pr,commit,ci:'passed',approvalRows}
}
