import {createHash} from 'node:crypto'
import {fetchBoardItems, diffBoardItems} from './board-source.mjs'
import {assessBoardItem, boardObservations, itemMeaning, normalizeBoardItems, statusError, validId, validateBoardConfig} from './board-policy.mjs'
import {assembleBoardReview, validateBoardReview} from './board-review.mjs'
import {boardPaths, readBoardFile, readBoardJson, readSnapshot, replaceBoardFile, withBoardLock} from './board-storage.mjs'
import {developmentRoles} from './operator.mjs'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const timestamp = now => new Date(typeof now === 'function' ? now() : now ?? Date.now()).toISOString()
const emptyChanges = () => ({added:[], changed:[], removed:[], unchanged:[]})
const revisionPattern = /^[a-f0-9]{64}$/
const priorRevisionLimit = 16
const configuration = async paths => validateBoardConfig(await readBoardJson(paths.config))
const boardConfigKey = ({reviewAgent, ...config}) => digest(config)
const itemRef = item => item.repo && item.number ? `${item.repo}#${item.number}` : item.id
const escaped = value => String(value ?? '').replace(/[\r\n\u2028\u2029]/g, ' ')
  .replace(/[&<>"'|`*_[\]\\~]/g, char => `&#${char.charCodeAt(0)};`)
const safeLink = (label, url) => url ? `[${escaped(label)}](${url.replace(/[()'|`]/g, char => '%' + char.charCodeAt(0).toString(16))})` : escaped(label)

function recordedDecisions(file) {
  const decisions = new Map()
  for (const match of (file?.text ?? '').matchAll(/^<!-- crew-board-decision ([A-Za-z0-9_-]+) -->$/gm)) {
    let row
    try { row = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8')) } catch { continue }
    if (!row || !validId(row.id) || !revisionPattern.test(row.basis) || !revisionPattern.test(row.revision) ||
        !['approve', 'reject'].includes(row.decision) || !Number.isFinite(Date.parse(row.at))) continue
    const key = `${row.id} ${row.basis}`
    if (!decisions.has(key)) decisions.set(key, {decision:row.decision, at:row.at, revision:row.revision})
  }
  return decisions
}

function evidenceText(row) {
  const details = [row.at || 'date unavailable', row.expiresAt && `expires ${row.expiresAt}`,
    row.windowStart && `window ${row.windowStart} to ${row.windowEnd}`, row.head && `head ${row.head}`,
    row.base && `base ${row.base}`].filter(Boolean).join(' · ')
  return `${safeLink(row.label, row.url)} (${escaped(details)})`
}

function cleanupProposal(item, config) {
  const {prs, ticket, recommendation} = item
  const owner = recommendation.owner
  const proposal = (kind, action) => ({id:item.id, kind, action, owner})
  if (item.delivered)
    return proposal('delivery', 'Valida el merge y los checks antes de decidir el cierre del issue.')
  if (recommendation.category === 'STALE')
    return proposal('stale', recommendation.reason === 'datadog'
      ? 'Revisa la ventana sin recurrencias y decide si corresponde cerrar o reclasificar.'
      : 'Confirma si el issue sigue vigente con su responsable y decide cómo clasificarlo.')
  if (prs.some(pr => !pr.linkVerified || !pr.repo || !pr.number))
    return proposal('owner', 'Confirma qué PR corresponde al issue y completa el vínculo verificable.')
  if (prs.some(pr => pr.state === 'CLOSED'))
    return proposal('owner', 'Revisa los PR cerrados sin merge y define si queda trabajo pendiente.')
  const open = prs.filter(pr => pr.state === 'OPEN')
  if (open.some(pr => pr.mergeable === 'CONFLICTING'))
    return proposal('pipeline', 'Revisa los conflictos del PR abierto con su responsable.')
  if (open.some(pr => ['FAILURE', 'ERROR'].includes(pr.checks)))
    return proposal('pipeline', 'Revisa los checks fallidos en el head del PR abierto.')
  if (open.length)
    return proposal('pipeline', 'Sigue el PR abierto y verifica su revisión, CI y merge.')
  if (prs.length || item.evidence.some(row => row.kind === 'dagu'))
    return proposal('owner', 'Completa la evidencia de entrega y confirma el resultado con su responsable.')
  if (ticket)
    return proposal('pipeline', `Revisa el estado de ${ticket} y vincula el PR correspondiente si existe.`)
  return proposal('needs-ticket', config.ticketField || config.ticketPrefix
    ? 'Busca y vincula el ticket existente. Si no aparece, confirma si corresponde crearlo.'
    : 'Haz el triage del issue y define cómo registrar el seguimiento.')
}

function cleanupAudit(items, pending, config) {
  const openIssues = items.filter(item => item.type === 'Issue' && item.state === 'OPEN')
  const tickets = new Map(), pulls = new Map()
  const prefix = config.ticketPrefix?.toUpperCase().replace(/-$/, '')
  const refs = item => [
    ...((config.ticketField || prefix) && item.ticket && (!prefix || item.ticket.startsWith(prefix + '-')) ? [[tickets, item.ticket]] : []),
    ...item.prs.filter(pr => pr.linkVerified && pr.repo && pr.number).map(pr => [pulls, `${pr.repo.toLowerCase()}#${pr.number}`]),
  ]
  const issueKey = item => `${item.repo.toLowerCase()}#${item.number}`
  for (const item of openIssues) {
    if (!item.repo || !item.number || !item.url) continue
    for (const [index, key] of refs(item)) {
      if (!index.has(key)) index.set(key, new Map())
      index.get(key).set(issueKey(item), {repo:item.repo, number:item.number, url:item.url})
    }
  }
  const waiting = new Set(pending)
  return openIssues.filter(item => waiting.has(item.id)).map(item => {
    const self = item.repo && item.number ? issueKey(item) : null
    const related = new Map()
    for (const [index, key] of refs(item)) {
      for (const [candidate, issue] of index.get(key) ?? []) {
        if (related.size >= 6) break
        if (candidate !== self) related.set(candidate, issue)
      }
    }
    return {...cleanupProposal(item, config), related:[...related.values()]}
  })
}

const auditLabels = {delivery:'Entrega verificada', stale:'Revisión de vigencia', 'needs-ticket':'Triage', pipeline:'Pipeline', owner:'Revisión del responsable'}

function auditEvidence(item, kind) {
  if (kind === 'stale') {
    if (item.recommendation.reason === 'datadog') return item.evidence.filter(row => row.kind === 'datadog' && row.occurrences === 0).slice(-1)
    return item.evidence.filter(row => row.kind === 'activity').sort((a, b) => a.at.localeCompare(b.at)).slice(-1)
  }
  const linked = item.evidence.filter(row => row.kind === 'pr' || row.kind === 'ticket' || row.kind === 'dagu')
  return linked.length ? linked : item.evidence.slice(-1)
}

function renderAudit(audit, items) {
  if (!audit.length) return []
  const byId = new Map(items.map(item => [item.id, item]))
  return ['', '## Propuestas de limpieza', '',
    'Los issues relacionados comparten un ticket configurado o un vínculo verificado con el mismo PR.', '',
    '| Issue | Propuesta | Evidencia | Fecha de evidencia | Issues relacionados | Responsable y acción |',
    '| --- | --- | --- | --- | --- | --- |',
    ...audit.map(({id, kind, action, owner, related}) => {
      const item = byId.get(id)
      const rows = auditEvidence(item, kind)
      const proof = rows.slice(0, 2).map(row => safeLink(row.label, row.linkVerified === false ? null : row.url))
      if (rows.length > 2) proof.push(`+${rows.length - 2} en el detalle`)
      const date = rows.map(row => row.at).filter(Boolean).sort().at(-1)
      const hints = related.map(issue => safeLink(itemRef(issue), issue.url)).join(' · ')
      return `| ${safeLink(itemRef(item), item.url)} · ${escaped(id)} | ${auditLabels[kind]} | ${proof.join(' · ') || '—'} | ${escaped(date ?? '—')} | ${hints || '—'} | ${escaped(owner)} · ${escaped(action)} |`
    })]
}

function renderAnnex(report) {
  if (!report.enabled) return ''
  if (!report.revision) return '# Board monitor\n\nNo verified snapshot yet.\n'
  const {goal, counts, changes, items, audit} = report
  const changeGroup = (label, ids) => `- ${label} (${ids.length})${ids.length ? ' · ' + ids.map(escaped).join(', ') : ''}`
  const lines = [
    '# Board monitor', '', `Checked ${report.checkedAt} · Revision ${report.revision}`, '',
    `Open ${counts.open} · Unresolved ${counts.unresolved} · Without evidence ${counts.unevidenced} · Linked tickets ${counts.traceable} · Verified delivery ${counts.delivered} · Awaiting decision ${counts.pending}`,
    `Baseline ${goal.baseline ?? 'unset'} · Target ${goal.target ?? 'unset'} · Due ${goal.dueDate ?? 'unset'}`, '',
    '## Changes', '',
    ...(report.comparison === 'baseline-unavailable' ? ['Comparison baseline unavailable. Showing the current inventory.', ''] : []),
    changeGroup('Added', changes.added), changeGroup('Changed', changes.changed),
    changeGroup('Removed', changes.removed), `- Unchanged (${changes.unchanged.length})`,
    ...renderAudit(audit, items), '',
    '## Items and evidence',
  ]
  for (const item of items) {
    lines.push('', `### ${safeLink(itemRef(item), item.url)} · ${escaped(item.title)}`, '',
      `- Status · ${escaped(item.status ?? 'unset')}`,
      `- ${item.recommendation.category} · ${item.recommendation.action} Owner · ${escaped(item.recommendation.owner)}`)
    if (item.decision) lines.push(`- Human decision · ${item.decision.decision} · ${escaped(item.decision.at)} · ${item.decision.revision}`)
    else if (item.decisionEligible) lines.push('- Awaiting human decision')
    if (item.evidence.length) for (const row of item.evidence) lines.push(`- ${evidenceText(row)}`)
    else lines.push('- No evidence available')
  }
  return lines.join('\n') + '\n'
}

function compareRevision(snapshot, sinceRevision) {
  const changes = emptyChanges()
  if (snapshot?.revision === sinceRevision) return {comparison:'revision', sinceRevision, changes}
  const baseline = snapshot?.history?.find(entry => entry.revision === sinceRevision)
  const current = new Map((snapshot?.items ?? []).map(({id, basis}) => [id, basis]))
  if (!baseline) {
    changes.added = [...current.keys()].sort()
    return {comparison:'baseline-unavailable', sinceRevision, changes}
  }
  const prior = new Map(baseline.items)
  for (const id of [...new Set([...prior.keys(), ...current.keys()])].sort()) {
    if (!prior.has(id)) changes.added.push(id)
    else if (!current.has(id)) changes.removed.push(id)
    else if (prior.get(id) !== current.get(id)) changes.changed.push(id)
    else changes.unchanged.push(id)
  }
  return {comparison:'revision', sinceRevision, changes}
}

function currentReport(config, snapshot = null, decisions = new Map(), sinceRevision, review = null) {
  const items = (snapshot?.items ?? []).map(({basis, ...item}) => ({
    ...item, decision:decisions.get(`${item.id} ${basis}`) ?? null,
  }))
  const pending = items.filter(item => item.decisionEligible && !item.decision).map(item => item.id)
  const counts = {total:items.length, open:0, unresolved:0, unevidenced:0, traceable:0, delivered:0, pending:pending.length}
  for (const item of items) {
    counts.open += Number(item.open)
    counts.unresolved += Number(item.unresolved)
    counts.unevidenced += Number(item.unevidenced)
    counts.traceable += Number(item.traceable)
    counts.delivered += Number(item.delivered)
  }
  const report = {
    enabled:Boolean(config), checkedAt:snapshot?.checkedAt ?? null, revision:snapshot?.revision ?? null,
    assignee:config?.assignee ?? null, counts, changes:snapshot?.changes ?? emptyChanges(), pending, items,
    review:unresolvedReview(review, pending), audit:config ? cleanupAudit(items, pending, config) : [],
    goal:{...(config?.goal ?? {baseline:null, target:null, dueDate:null, openStatuses:[]}),
      openCount:counts.open, unresolvedCount:counts.unresolved, unevidencedCount:counts.unevidenced},
    ...(sinceRevision === undefined ? {} : compareRevision(snapshot, sinceRevision)),
  }
  return {...report, markdown:renderAnnex(report)}
}

function unresolvedReview(review, pending) {
  if (!review) return null
  const waiting = new Set(pending)
  return {...review, decisions:review.decisions.filter(entry => waiting.has(entry.id))}
}

async function readReviewRecord(paths) {
  const record = await readBoardJson(paths.review, {privateMode:true})
  if (record === undefined) return null
  if (record?.version !== 1 || !record.review || !Array.isArray(record.receipts))
    throw statusError('Invalid board review record', 500)
  return record
}

function currentReview(review, config, snapshot, now) {
  if (review?.revision !== snapshot.revision || review.agent !== config.reviewAgent ||
      (review.expiresAt && review.expiresAt <= timestamp(now))) return null
  return review
}

async function visibleReview(paths, config, snapshot, now) {
  const record = await readReviewRecord(paths).catch(() => null)
  return currentReview(record?.review, config, snapshot, now)
}

const reviewRole = async (config, workspace) =>
  config && (await developmentRoles(workspace)).includes(config.reviewAgent) ? config.reviewAgent : null

export async function readBoardReviewAgent({workspace, state}) {
  return reviewRole(await configuration(await boardPaths(workspace, state)), workspace)
}

async function refreshSnapshot({paths, config, fetchItems, workspace, now, preserveChanges = false}) {
  const previous = await readSnapshot(paths)
  const configKey = boardConfigKey(config)
  const {goal, rules, reviewAgent, ...source} = config
  const sourceKey = digest(source)
  const decisionKey = digest([sourceKey, rules, goal.openStatuses])
  const comparable = previous?.configKey === configKey ? previous : null
  const input = await fetchItems({workspace, config})
  const updatedConfig = await configuration(paths)
  if (!updatedConfig || boardConfigKey(updatedConfig) !== configKey)
    throw statusError('Board monitor configuration changed during refresh. Review the new settings and retry.', 409)
  const observations = boardObservations(await readBoardJson(paths.evidence))
  const checkedAt = timestamp(now)
  const oldItems = new Map((previous?.sourceKey === sourceKey ? previous.items : []).map(item => [item.id, item]))
  const assessed = normalizeBoardItems(input).map(item => {
    const old = oldItems.get(item.id)
    const observedAt = old?.ticket === item.ticket ? old.evidence.find(row => row.kind === 'ticket')?.at : undefined
    const edited = old && (old.title !== item.title || old.evidenceDigest !== item.evidenceDigest)
    let detectedActivityAt = old?.detectedActivityAt ?? null
    // The remote activity date may describe a different event from the edit.
    if (edited && (!detectedActivityAt || checkedAt > detectedActivityAt)) detectedActivityAt = checkedAt
    return assessBoardItem({...item, detectedActivityAt}, config, observations, checkedAt, observedAt)
  })
  const meanings = assessed.map(itemMeaning)
  const fingerprint = digest([configKey, meanings])
  const same = comparable?.fingerprint === fingerprint
  const revision = same ? comparable.revision : digest([previous?.revision ?? null, fingerprint])
  const changes = same && preserveChanges ? comparable.changes
    : diffBoardItems((comparable?.items ?? []).map(itemMeaning), meanings)
  if (!same || !preserveChanges) {
    const changed = new Set(changes.changed)
    const unchanged = new Set(changes.unchanged)
    for (const meaning of meanings) {
      const old = comparable && oldItems.get(meaning.id)
      if (old && digest(itemMeaning(old)) !== digest(meaning)) {
        changed.add(meaning.id)
        unchanged.delete(meaning.id)
      }
    }
    changes.changed = [...changed].sort()
    changes.unchanged = [...unchanged].sort()
  }
  const items = assessed.map((item, index) => {
    const old = oldItems.get(item.id)
    const stableDecision = old && previous.decisionKey === decisionKey &&
      digest(itemMeaning(old)) === digest(meanings[index])
    const basis = stableDecision ? old.basis : digest([item.id, revision])
    return {...item, basis}
  })
  const history = comparable?.history ?? []
  const retained = !same && comparable
    ? [...history.slice(1 - priorRevisionLimit), {revision:comparable.revision, items:comparable.items.map(({id, basis}) => [id, basis])}]
    : history
  const snapshot = {version:1, configKey, sourceKey, decisionKey, fingerprint, checkedAt, revision, changes, items, history:retained}
  await replaceBoardFile(paths.snapshot, JSON.stringify(snapshot) + '\n')
  return snapshot
}

export async function readBoardReport({workspace, state, sinceRevision, now}) {
  if (sinceRevision !== undefined && sinceRevision !== null &&
      (typeof sinceRevision !== 'string' || !revisionPattern.test(sinceRevision)))
    throw statusError('Expected a board revision for comparison', 400)
  const paths = await boardPaths(workspace, state)
  const config = await configuration(paths)
  if (!config) return currentReport(null, null, undefined, sinceRevision)
  const snapshot = await readSnapshot(paths)
  if (snapshot?.configKey !== boardConfigKey(config)) return currentReport(config, null, undefined, sinceRevision)
  const decisions = recordedDecisions(await readBoardFile(paths.decisions))
  return currentReport(config, snapshot, decisions, sinceRevision, await visibleReview(paths, config, snapshot, now))
}

export async function readBoardMetadata({workspace, state, now}) {
  const paths = await boardPaths(workspace, state)
  const config = await configuration(paths)
  const snapshot = config ? await readSnapshot(paths) : null
  const usable = config && snapshot?.configKey === boardConfigKey(config)
  const review = usable ? await visibleReview(paths, config, snapshot, now) : null
  return {enabled:Boolean(config), revision:usable ? snapshot.revision : null, checkedAt:usable ? snapshot.checkedAt : null,
    reviewAt:review?.submittedAt ?? null}
}

async function refreshReport({workspace, state, fetchItems = fetchBoardItems, now, includeReviewAgent = false}) {
  const paths = await boardPaths(workspace, state)
  const disabled = () => ({report:currentReport(null), reviewAgent:null})
  if (!await configuration(paths)) return disabled()
  return withBoardLock(paths, async () => {
    const config = await configuration(paths)
    if (!config) return disabled()
    const reviewAgent = includeReviewAgent ? await reviewRole(config, workspace) : null
    const decisions = recordedDecisions(await readBoardFile(paths.decisions))
    const snapshot = await refreshSnapshot({paths, config, fetchItems, workspace, now})
    const report = currentReport(config, snapshot, decisions, undefined, await visibleReview(paths, config, snapshot, now))
    return {report, reviewAgent}
  })
}

export async function refreshBoardReport(options = {}) {
  return (await refreshReport(options)).report
}

export async function boardScheduleGate({workspace, state, previousRevision, fetchItems, now}) {
  const {report, reviewAgent} = await refreshReport({workspace, state, fetchItems, now, includeReviewAgent:true})
  return {changed:Boolean(report.revision && report.revision !== previousRevision), revision:report.revision, reviewAgent}
}

export async function submitBoardReview({workspace, state, context, args, now}) {
  const payload = validateBoardReview(context, args)
  const paths = await boardPaths(workspace, state)
  if (await reviewRole(await configuration(paths), workspace) !== context.agent)
    throw statusError('Board review requires the configured PM role', 403)
  return withBoardLock(paths, async () => {
    const config = await configuration(paths)
    if (await reviewRole(config, workspace) !== context.agent)
      throw statusError('Board review requires the configured PM role', 403)
    const snapshot = await readSnapshot(paths)
    if (snapshot?.configKey !== boardConfigKey(config) || snapshot.revision !== context.revision)
      throw statusError('Board review evidence is no longer current', 409)
    const stored = await readReviewRecord(paths)
    const receipts = stored?.review.revision === snapshot.revision ? stored.receipts : []
    const sinceRevision = context.sinceRevision ?? null
    const checksum = digest([context.sessionId, context.jobId, context.agent, sinceRevision, payload])
    const receipt = receipts.find(entry => entry.jobId === context.jobId)
    const decisions = recordedDecisions(await readBoardFile(paths.decisions))
    const report = currentReport(config, snapshot, decisions, sinceRevision)
    if (receipt) {
      if (receipt.checksum === checksum && stored.review.jobId === context.jobId && currentReview(stored.review, config, snapshot, now))
        return unresolvedReview(stored.review, report.pending)
      throw statusError('This PM launch already submitted a different, expired, or superseded review', 409)
    }
    const review = assembleBoardReview({report, context, payload, submittedAt:timestamp(now)})
    const record = {version:1, review, receipts:[...receipts, {jobId:context.jobId, checksum}]}
    await replaceBoardFile(paths.review, JSON.stringify(record) + '\n')
    return review
  })
}

const stateColumns = '| # | Item | Category | Approved action | Evidence | Owner | State |'
const stateDivider = '|---|---|---|---|---|---|---|'

function decisionSection(config, items, entries, decision, at, revision, person) {
  const action = decision === 'approve' ? 'approval' : 'rejection'
  const lines = [
    `## Board monitor ${action} batch · ${at}`, '',
    `- Confirmation · Operator UI · ${at}${person ? ' · ' + escaped(person) : ''}`,
    `- Evidence revision · ${revision}`, '',
  ]
  if (decision === 'approve' && config.rules.boardStateFormat === 'etendo') {
    lines.push(stateColumns, stateDivider)
    for (const [index, item] of items.entries()) {
      const reference = [itemRef(item), item.ticket, `Board item ${item.id}`].filter(Boolean).map(escaped).join(' · ')
      const attributions = item.evidence.map(evidenceText).join(' · ') || 'No current delivery evidence'
      lines.push(`| ${index + 1} | ${reference} | ${item.recommendation.category} | ${item.recommendation.action} | ${attributions} | ${escaped(item.recommendation.owner)} | approved |`)
    }
  } else {
    for (const item of items) {
      lines.push(`- ${escaped(itemRef(item))} · Board item ${escaped(item.id)} · ${decision} · ${item.recommendation.category} · ${item.recommendation.action} Owner · ${escaped(item.recommendation.owner)}`)
      for (const row of item.evidence) lines.push(`  - ${evidenceText(row)}`)
    }
  }
  lines.push('', ...entries.map(entry => `<!-- crew-board-decision ${Buffer.from(JSON.stringify(entry)).toString('base64url')} -->`))
  return lines.join('\n') + '\n'
}

function staleReport(report) {
  return Object.assign(statusError('Board evidence changed. Review the refreshed report before deciding.', 409), {report})
}

export async function decideBoardItems({workspace, state, revision, ids, decision, human, person, fetchItems = fetchBoardItems, now} = {}) {
  if (human !== true) throw statusError('Board decisions require manual confirmation in the operator UI', 403)
  if (typeof revision !== 'string' || !revisionPattern.test(revision) || !Array.isArray(ids) || !ids.length ||
      !ids.every(validId) || new Set(ids).size !== ids.length || !['approve', 'reject'].includes(decision))
    throw statusError('Expected an evidence revision, explicit board items and a decision', 400)
  const paths = await boardPaths(workspace, state)
  if (!await configuration(paths)) throw statusError('Board monitoring is disabled', 409)
  return withBoardLock(paths, async () => {
    const config = await configuration(paths)
    const previous = await readSnapshot(paths)
    if (!config || previous?.configKey !== boardConfigKey(config)) throw staleReport(currentReport(config))
    const file = await readBoardFile(paths.decisions)
    const recorded = recordedDecisions(file)
    if (previous.revision !== revision)
      throw staleReport(currentReport(config, previous, recorded, undefined, await visibleReview(paths, config, previous, now)))
    const snapshot = await refreshSnapshot({paths, config, fetchItems, workspace, now, preserveChanges:true})
    if (snapshot.revision !== revision) throw staleReport(currentReport(config, snapshot, recorded))
    const review = await visibleReview(paths, config, snapshot, now)
    const known = new Map(snapshot.items.map(item => [item.id, item]))
    const items = ids.map(id => known.get(id))
    if (items.some(item => !item?.decisionEligible)) throw statusError('Each decision must name an eligible board item', 400)
    const prior = items.map(item => recorded.get(`${item.id} ${item.basis}`))
    if (prior.every(row => row?.decision === decision)) return currentReport(config, snapshot, recorded, undefined, review)
    if (prior.some(Boolean)) throw statusError('A decision already exists for one or more selected items', 409)
    const at = snapshot.checkedAt
    const entries = items.map(({id, basis}) => ({id, basis, revision, decision, at, ...(person ? {by:person} : {})}))
    const before = file?.text || ''
    const separator = before ? (before.endsWith('\n') ? '\n' : '\n\n') : '# Board state\n\n'
    const text = before + separator + decisionSection(config, items, entries, decision, at, revision, person)
    await replaceBoardFile(paths.decisions, text, file?.stat ?? null)
    return currentReport(config, snapshot, recordedDecisions({text}), undefined, review)
  })
}
