// Opt-in, run-scoped GitHub Projects v2 Status transitions. No cached identity,
// free-form command or repository inference is accepted at the write boundary.
import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {constants} from 'node:fs'
import {open} from 'node:fs/promises'
import {join} from 'node:path'
import {promisify} from 'node:util'

const execute = promisify(execFile)
const invalid = 'Invalid GitHub Projects flow configuration'
const reserved = /^(done|merged?|completed|unset|blocked|waiting|approval)$/i
const fingerprint = config => createHash('sha256').update(JSON.stringify(config)).digest('hex')
const requireThat = (condition, message = invalid) => { if (!condition) throw Error(message) }

async function configuration(state) {
  let file
  try {
    file = await open(join(state,'github-project.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await file.stat()
    requireThat(info.isFile() && info.size <= 65536)
    const data = JSON.parse(await file.readFile('utf8'))
    if (data?.flowSync?.enabled !== true) return null
    const {owner,number,projectId,completedStatus,statuses} = data
    requireThat(typeof owner === 'string' && /^[a-z0-9][a-z0-9-]*$/i.test(owner) &&
      Number.isSafeInteger(number) && number > 0 && typeof projectId === 'string' && /^PVT_[\w-]+$/.test(projectId) &&
      Array.isArray(statuses) && statuses.every(s => typeof s === 'string' && s.trim() && !/[\r\n\0]/.test(s)) &&
      typeof completedStatus === 'string' && completedStatus.trim() && statuses.includes(completedStatus))
    const {requireGreenReview = false} = data.flowSync
    requireThat(typeof requireGreenReview === 'boolean')
    const map = data.flowSync.mapping
    requireThat(map && typeof map === 'object' && !Array.isArray(map) && Object.keys(map).length)
    const mapping = Object.fromEntries(Object.entries(map).sort())
    requireThat(Object.entries(mapping).every(([stage,target]) =>
      /^[a-z][a-z0-9_-]{0,39}$/.test(stage) && !reserved.test(stage) &&
      typeof target === 'string' && target.trim() && statuses.includes(target) && !reserved.test(target.trim()) &&
      target.trim().toLowerCase() !== completedStatus.trim().toLowerCase()))
    requireThat(new Set(Object.values(mapping)).size === Object.keys(mapping).length)
    return {owner,number,projectId,completedStatus,statuses:[...statuses].sort(),mapping,requireGreenReview}
  } catch (error) {
    if (!file && error.code === 'ENOENT') return null
    throw Error(invalid)
  } finally { await file?.close() }
}

export async function boardCatalog(state) {
  try {
    const config = await configuration(state)
    if (!config) return {enabled:false}
    const {owner,number,mapping,requireGreenReview} = config
    return {enabled:true,owner,number,mapping,requireGreenReview}
  } catch { return {enabled:false,error:invalid} }
}

const itemQuery = `query($item:ID!, $checks:Boolean!){
  node(id:$item) { ... on ProjectV2Item {
    id isArchived
    project { id number closed owner { ... on Organization { login } ... on User { login } } }
    content { __typename
      ... on Issue { number closed repository { nameWithOwner } }
      ... on PullRequest { number closed repository { nameWithOwner } headRefOid isDraft merged mergeCommit { oid }
        commits(last:1) @include(if:$checks) { nodes { commit { oid statusCheckRollup { state } } } }
      }
    }
    fieldValueByName(name:"Status") { ... on ProjectV2ItemFieldSingleSelectValue {
      name field { ... on ProjectV2SingleSelectField { id options { id name } } }
    } }
  } }
}`

async function gh(args) {
  const {stdout} = await execute('gh',args,{timeout:15000,maxBuffer:512*1024,
    env:{...process.env,GH_HOST:'github.com',GH_PROMPT_DISABLED:'1'}})
  return stdout
}

async function inspect(config, board, {verifyChecks = false, closing = false, sameStage = false} = {}) {
  const checks = !closing && !sameStage && (verifyChecks || (config.requireGreenReview && board.target === config.mapping.review))
  let data
  try {
    data = JSON.parse(await gh(['api','graphql','--hostname','github.com','-f','query='+itemQuery,'-f','item='+board.itemId,'-F','checks='+checks]))
  } catch { throw Object.assign(Error('No se pudo leer el ítem de GitHub Projects.'),{code:'board_unavailable'}) }
  const item = data?.data?.node
  const project = item?.project
  const content = item?.content
  requireThat(!data?.errors?.length && item?.id === board.itemId && item.isArchived === false &&
    project?.id === config.projectId && project.number === config.number && project.closed === false &&
    project.owner?.login === config.owner && content?.__typename === board.type && content.closed === closing &&
    content.repository?.nameWithOwner + '#' + content.number === board.ref,
    'El ítem no coincide con el proyecto o ya no está abierto.')
  if (closing) {
    requireThat(content.__typename === 'PullRequest' && content.merged === true && content.headRefOid === board.head &&
      /^[a-f0-9]{40}$/.test(content.mergeCommit?.oid), 'GitHub no confirma el merge de la revisión aprobada.')
    return {head:content.headRefOid,mergeCommit:content.mergeCommit.oid}
  }
  if (checks) {
    const head = content.commits?.nodes?.[0]?.commit
    requireThat(board.type === 'PullRequest' && content.isDraft === false && head?.oid && head.oid === content.headRefOid &&
      head.statusCheckRollup?.state === 'SUCCESS', 'Review requiere un PR no borrador con CI verde en el head actual.')
  }
  const {name,field} = item.fieldValueByName ?? {}
  const options = field?.options?.filter(option => option.name === board.target)
  requireThat(name && field?.id && options?.length === 1 && options[0].id, 'Falta el estado actual o la opción de destino.')
  return {current:name,fieldId:field.id,optionId:options[0].id,head:content.headRefOid,draft:content.isDraft}
}

export async function bindBoard(state, input, steps) {
  if (input === undefined) return
  const config = await configuration(state)
  requireThat(config, 'Project flow synchronization is not enabled')
  requireThat(input && Object.keys(input).every(k => ['ref','type','itemId'].includes(k)) &&
    typeof input.ref === 'string' && /^[a-zA-Z0-9-]+\/[a-zA-Z0-9][a-zA-Z0-9_.-]*#[1-9][0-9]*$/.test(input.ref) &&
    typeof input.itemId === 'string' && /^PVTI_[\w-]{1,160}$/.test(input.itemId) &&
    ['Issue','PullRequest'].includes(input.type), 'Explicit GitHub Projects item, type and full owner/repository#number required')
  requireThat(steps.every(s => Object.hasOwn(config.mapping,s.status)), 'Every linked stage must have a configured board status')
  const {ref,type,itemId} = input
  const [repo,n] = ref.split('#')
  const board = {ref,type,itemId,projectId:config.projectId,url:'https://github.com/'+repo+'/'+(type === 'Issue' ? 'issues/' : 'pull/')+n,
    configHash:fingerprint(config),mapping:config.mapping,target:config.mapping[steps[0].status],status:'linked'}
  const remote = await inspect(config,board)
  requireThat(remote.current === board.target, 'The item must already be in the first stage on GitHub Projects')
  return {...board,current:remote.current,head:remote.head,checkedAt:new Date().toISOString()}
}

export function boardView(board) {
  if (!board) return null
  const {ref,type,itemId,projectId,url,status,current,target,reason,checkedAt} = board
  return {ref,type,itemId,projectId,url,status,current,target,reason,checkedAt}
}

export function stageBoard(run, status, retry) {
  const b = run.board
  if (!b || retry) return
  b.from = b.target
  b.target = b.mapping[status]
  b.status = b.from === b.target ? 'linked' : 'pending'
  b.reason = undefined
  b.writeStarted = false
}

async function pinned(state,board) {
  const config = await configuration(state)
  requireThat(config && fingerprint(config) === board.configHash && config.projectId === board.projectId &&
    fingerprint(board.mapping) === fingerprint(config.mapping), 'La configuración del proyecto o sus estados cambió.')
  return config
}

// Local closure is a separate explicit action. This path never edits a card.
export async function verifyMergedFlow(state,run) {
  const b = run?.board
  requireThat(run?.status === 'completed' && run.step === run.steps.length && b?.type === 'PullRequest' &&
    b.status === 'synced' && /^[a-f0-9]{40}$/.test(b.head) &&
    (!run.policy?.strict || run.evidence?.head === b.head) &&
    run.timeline?.some(e => e.event === 'completed' && e.step === run.step && e.jobId === run.jobId),
    'Se requiere un flujo completo con PR y revisión verificada.')
  const config = await pinned(state,b)
  const proof = await inspect(config,b,{closing:true})
  await pinned(state,b)
  return {...proof,url:b.url,verifiedAt:new Date().toISOString()}
}

// A worker's declaration is not proof of the current GitHub revision or CI.
// Re-read the exact pinned item at exit, including the terminal step.
export async function verifyBoardExit(state, run, evidence, accepted) {
  const board = run.board
  if (!board) return
  const config = await pinned(state,board)
  const pr = board.type === 'PullRequest'
  const stage = run.steps[run.step-1].status
  requireThat(config.mapping[stage] === board.target && board.status === 'synced', 'Stage was not synchronized')
  const remote = await inspect(config, board, {verifyChecks:pr && accepted})
  board.current = remote.current
  board.checkedAt = new Date().toISOString()
  requireThat(remote.current === board.target, 'Board status changed during the stage')
  if (pr) {
    requireThat(/^[a-f0-9]{40}$/.test(evidence.head) && evidence.head === remote.head &&
      (stage === 'dev' || board.head === remote.head), 'The reported head is not the verified PR revision')
    board.head = remote.head
  }
}

// A waiting stage keeps its card where it is. Recheck this exact item without moving it.
export async function verifyBoardWait(state,run) {
  const board = run.board
  if (!board) return
  const config = await pinned(state,board)
  const stage = run.steps[run.step-1].status
  requireThat(config.mapping[stage] === board.target && board.status === 'synced', 'Stage was not synchronized')
  const remote = await inspect(config,board,{sameStage:true})
  requireThat(remote.current === board.target, 'Board status changed during the stage')
  await pinned(state,board)
  return remote
}

// A CI result can reopen the same stage even if its check failed. Normal stage exit still verifies the rollup.
export async function verifyBoardCiWait(state,run,wait) {
  const remote = await verifyBoardWait(state,run)
  if (remote && run.board.type === 'PullRequest')
    requireThat(remote.head === wait.sha && (run.steps[run.step-1].status === 'dev' ||
      run.steps[run.step-1].engine === 'factory' || run.board.head === remote.head),
      'The requested head is not the verified PR revision')
}

// Called while the durable scheduler owns the claim, before launching a worker.
// A lost mutation response can only be reconciled by reading the target again.
export async function syncBoard(state,run,save) {
  const b = run.board
  if (!b) return
  try {
    const config = await pinned(state,b)
    const stage = run.steps[run.step-1].status
    requireThat(Object.hasOwn(config.mapping,stage) && b.target === config.mapping[stage])
    const checkCI = run.policy?.strict && b.type === 'PullRequest' && stage !== 'dev'
    let remote = await inspect(config,b,{verifyChecks:checkCI})
    b.current = remote.current
    const previous = run.timeline.findLast(e => ['succeeded','returned'].includes(e.event))
    // Strict Dev already pinned the validated head on exit.
    requireThat((!run.policy?.strict && previous?.status === 'dev' && b.from !== b.target) || stage === 'dev' ||
      !b.head || b.head === remote.head, 'Cambió el head del PR revisado.')
    if (b.from !== b.target) requireThat(previous && config.mapping[previous.status] === b.from &&
      (previous.event === 'succeeded' ? previous.step + 1 === run.step :
        previous.reason === stage && run.steps[previous.step-1]?.onRejected === stage && previous.step > run.step) &&
      run.handoff?.trim(),
      'Falta una entrega verificada para avanzar el tablero.')
    if (b.current !== b.target) {
      requireThat(!b.writeStarted && b.from !== b.target && b.current === b.from && b.status !== 'synced',
        'El estado remoto cambió o hay una escritura sin confirmar.')
      await pinned(state,b)
      b.status = 'syncing'
      b.writeStarted = true
      await save()
      try {
        await gh(['project','item-edit','--project-id',b.projectId,'--id',b.itemId,
          '--field-id',remote.fieldId,'--single-select-option-id',remote.optionId])
      } catch { /* Always reconcile on GitHub, even if the client timed out. */ }
      const before = remote
      remote = await inspect(config,b,{verifyChecks:checkCI})
      b.current = remote.current
      requireThat(before.head === remote.head && before.fieldId === remote.fieldId && before.optionId === remote.optionId, 'El PR o el campo cambió durante la actualización.')
      requireThat(b.current === b.target, 'GitHub no confirmó el estado solicitado.')
    }
    await pinned(state,b)
    b.from = b.target
    b.status = 'synced'
    b.writeStarted = false
    b.head = remote.head
    b.reason = undefined
  } catch (error) {
    b.status = b.writeStarted ? 'unknown' : 'blocked'
    b.reason = error.message
  }
  b.checkedAt = new Date().toISOString()
  await save()
  if (b.status !== 'synced') throw Error('Board synchronization refused before launch')
}
