import {execFile} from 'node:child_process'
import {isAbsolute} from 'node:path'
import {promisify} from 'node:util'
import {fetchDeliveryPullRequest, pullReference} from './board-source.mjs'
import {deliveryEvidence} from './delivery-evidence.mjs'
import {identityPattern} from './operator.mjs'
import {repositoryDefinitions} from './repository-plan.mjs'

const execute = promisify(execFile)
const readBudgetMs = 25_000
const callBudgetMs = 5_000
const parallelReads = 4
const maxPulls = 12

function requestError(message) {
  return Object.assign(Error(message), {status:400})
}

function pullReferences(urls) {
  if (!Array.isArray(urls) || urls.length > 100) throw requestError('La lista de PR excede el límite o no es válida.')
  const references = new Map()
  for (const url of urls) {
    const ref = typeof url === 'string' && url.length <= 2048 && pullReference(url.replace(/\/(?=[?#]|$)/, ''))
    if (!ref) throw requestError('La lista contiene un enlace de PR de GitHub no válido.')
    if (!references.has(ref.key)) references.set(ref.key, ref)
  }
  if (references.size > maxPulls) throw requestError(`Se pueden verificar hasta ${maxPulls} PR por consulta.`)
  return [...references.values()]
}

async function compareRevisions({workspace, repo, baseOid, head, timeout}) {
  const endpoint = `repos/${repo}/compare/${baseOid}...${head}?per_page=1`
  const {stdout} = await execute('gh', ['api','--hostname','github.com',endpoint,
    '--jq','{base: .base_commit.sha, mergeBase: .merge_base_commit.sha, status, behindBy: .behind_by}'], {
    cwd:workspace, timeout, maxBuffer:64 * 1024, env:{...process.env, GH_HOST:'github.com', GH_PROMPT_DISABLED:'1'}
  })
  return JSON.parse(stdout)
}

function includesBase(data, base) {
  if (data?.base !== base || !/^[a-f\d]{40}$/i.test(data.mergeBase ?? '') ||
      !Number.isSafeInteger(data.behindBy) || data.behindBy < 0) return null
  if (data.status === 'ahead' || data.status === 'identical')
    return data.mergeBase === base && data.behindBy === 0 ? true : null
  if (data.status === 'behind' || data.status === 'diverged')
    return data.mergeBase !== base && data.behindBy > 0 ? false : null
  return null
}

function rowFor(record, evidence, upToDate, level, reasons, owner, action) {
  const {repo, number, url, head = null, base = null, baseOid = null, checks = null} = record
  const {review = null, qa = null} = evidence
  return {repo, number, url, head, base, baseOid, checks, review, qa, upToDate, level, reasons, owner, action}
}

const remediation = {
  closed:['Responsable del PR','Confirmar si corresponde reabrir o sustituir el PR.'],
  config:['Responsable del proyecto','Revisar la política de repositorios.'],
  draft:['Responsable del PR','Completar el PR y marcarlo listo para revisar.'],
  base:['Responsable del PR','Confirmar la rama base configurada y actualizar el PR.'],
  conflict:['Desarrollo','Resolver los conflictos y volver a verificar.'],
  githubReview:['Revisión','Resolver la revisión pendiente en GitHub.'],
  protection:['Responsable del PR','Revisar en GitHub las condiciones de integración.'],
  checks:['Integración continua','Revisar los checks del commit actual en GitHub.'],
  ancestry:['Desarrollo','Incorporar la punta de la rama base y volver a verificar.'],
  evidence:['Responsable del proyecto','Revisar el registro local de Review y QA.'],
  review:['Revisión','Registrar la revisión para el SHA actual de este PR.'],
  qa:['QA','Registrar QA para el SHA actual de este PR.'],
  github:['Responsable del PR','Comprobar el acceso a GitHub y volver a consultar.'],
  changed:['Responsable del PR','Volver a verificar con el head y la base actuales.']
}

function conditions(pr, policy, evidence, upToDate) {
  const issues = []
  const add = (level, reason, action) => issues.push({level, reason, action})
  if (pr.state !== 'OPEN') add('blocked','El PR está cerrado.','closed')
  if (!policy) add('unknown','Falta la política para este repositorio.','config')
  else if (pr.base !== policy.base) add('blocked','La rama base difiere de la configurada.','base')
  if (pr.draft) add('blocked','El PR es un borrador.','draft')
  if (pr.mergeable === 'CONFLICTING' || pr.mergeState === 'DIRTY')
    add('blocked','El PR tiene conflictos de integración.','conflict')
  else if (pr.mergeable !== 'MERGEABLE') add('pending','GitHub aún no confirma si el PR puede integrarse.','protection')
  if (pr.reviewDecision === 'CHANGES_REQUESTED') add('blocked','GitHub registra cambios solicitados.','githubReview')
  else if (pr.reviewDecision === 'REVIEW_REQUIRED') add('pending','GitHub requiere una aprobación.','githubReview')
  if (pr.mergeState === 'BEHIND') add('blocked','GitHub requiere actualizar el PR con la base.','ancestry')
  else if (['BLOCKED','UNSTABLE','HAS_HOOKS'].includes(pr.mergeState))
    add('blocked','Las condiciones de integración de GitHub no se cumplen.','protection')
  else if (pr.mergeState !== 'CLEAN' && pr.mergeState !== 'DIRTY' && !pr.draft)
    add('unknown','GitHub no confirma las condiciones de integración.','protection')
  if (['FAILURE','ERROR'].includes(pr.checks)) add('blocked','CI tiene fallos en el SHA actual.','checks')
  else if (pr.checks === null) add('unknown','Falta el resultado de CI para el SHA actual.','checks')
  else if (pr.checks !== 'SUCCESS') add('pending','CI está pendiente para el SHA actual.','checks')
  if (!pr.baseOid) add('unknown','GitHub no devolvió el SHA de la punta de la base.','github')
  else if (policy?.requireCurrentBase && pr.base === policy.base) {
    if (upToDate === false) add('blocked','El head no contiene la punta actual de la base.','ancestry')
    else if (upToDate !== true) add('unknown','No se pudo verificar la relación entre la base y el head.','github')
  }
  if (evidence.invalid) add('unknown','El registro local de Review y QA es inválido o ambiguo.','evidence')
  else {
    for (const [stage, label, expected] of [['review','Review','approved'],['qa','QA','passed']]) {
      const proof = evidence[stage]
      if (!proof) add('unknown',`Falta evidencia inequívoca de ${label} para este PR.`,stage)
      else if (proof.sha !== pr.head.toLowerCase()) add('blocked',`La evidencia de ${label} corresponde a otro SHA.`,stage)
      else if (proof.verdict !== expected) add('blocked',`${label} registró un resultado desfavorable.`,stage)
    }
  }
  return issues
}

function issueRow(pr, evidence, upToDate, issues) {
  const primary = issues.find(issue => issue.level === 'blocked') ??
    issues.find(issue => issue.level === 'unknown') ?? issues[0]
  return rowFor(pr, evidence, upToDate, primary.level, issues.map(issue => issue.reason), ...remediation[primary.action])
}

export async function inspectDelivery({workspace, state, task, urls, etendo = false, runGraphql,
  runCompare = compareRevisions, readRepositories = repositoryDefinitions, readEvidence = deliveryEvidence}) {
  if (typeof workspace !== 'string' || !isAbsolute(workspace) || typeof state !== 'string' || !isAbsolute(state) ||
      typeof task !== 'string' || !identityPattern.test(task))
    throw requestError('El proyecto o la tarea de entrega no es válido.')
  const references = pullReferences(urls)
  if (!references.length) return {task, checkedAt:new Date().toISOString(), pulls:[]}
  let repos
  try {
    repos = new Map((await readRepositories({workspace, state, task, etendo})).map(policy => [policy.repo.toLowerCase(), policy]))
  } catch {
    throw requestError('No se pudo leer la política de repositorios del proyecto.')
  }
  const loadEvidence = () => readEvidence({workspace, state, task, etendo, references, repos})
  const evidenceFor = await loadEvidence()
  const deadline = Date.now() + readBudgetMs
  const timeout = () => {
    const budget = Math.min(callBudgetMs, deadline - Date.now())
    if (budget <= 0) throw Error('Delivery budget exhausted')
    return budget
  }

  async function inspect(reference) {
    const getPR = () => fetchDeliveryPullRequest({workspace, reference, timeout:timeout(), runGraphql})
    let pr
    try {
      pr = await getPR()
    } catch {
      const url = `https://github.com/${reference.repo}/pull/${reference.number}`
      return rowFor({...reference, url}, evidenceFor(reference), null, 'unknown', ['No se pudo verificar este PR en GitHub.'], ...remediation.github)
    }
    const evidence = evidenceFor(reference, pr)
    if (pr.state === 'MERGED')
      return rowFor(pr, evidence, null, 'merged', ['GitHub confirma que el PR está integrado.'], 'Responsable del PR', 'Consultar la integración en GitHub.')

    const policy = repos.get(reference.repo.toLowerCase())
    let upToDate = null
    if (pr.state === 'OPEN' && policy?.requireCurrentBase && pr.base === policy.base && pr.baseOid) {
      try {
        upToDate = pr.baseOid === pr.head || includesBase(await runCompare({workspace, repo:pr.repo,
          baseOid:pr.baseOid, head:pr.head, timeout:timeout()}), pr.baseOid)
      } catch { /* Leave ancestry unknown if GitHub did not confirm it. */ }
    }
    const issues = conditions(pr, policy, evidence, upToDate)
    if (issues.length) return issueRow(pr, evidence, upToDate, issues)
    let fresh
    try {
      fresh = await getPR()
    } catch {
      return rowFor(pr, evidence, null, 'unknown', ['No se pudo confirmar que el PR y su base sigan vigentes.'], ...remediation.github)
    }
    const latestEvidence = (await loadEvidence())(reference, fresh)
    const fields = ['head','headBranch','base','baseOid','state','draft','checks','mergeable','mergeState','reviewDecision']
    if (fields.some(field => fresh[field] !== pr[field]))
      return rowFor(fresh, latestEvidence, null, 'unknown', ['El PR o su base cambió durante la consulta.'], ...remediation.changed)
    const latestIssues = conditions(fresh, policy, latestEvidence, upToDate)
    if (latestIssues.length) return issueRow(fresh, latestEvidence, upToDate, latestIssues)
    return rowFor(fresh, latestEvidence, upToDate, 'ready', [], 'Responsable del PR', 'Revisar el resultado y decidir la integración.')
  }

  const pulls = []
  for (let start = 0; start < references.length; start += parallelReads) {
    pulls.push(...await Promise.all(references.slice(start, start + parallelReads).map(inspect)))
  }
  return {task, checkedAt:new Date().toISOString(), pulls}
}
