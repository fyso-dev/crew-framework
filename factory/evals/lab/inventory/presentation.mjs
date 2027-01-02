import { randomUUID } from 'node:crypto'
import { constants, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { escape, renderEvidence } from '../evidence/render.mjs'
import { claudeModel } from '../provider.mjs'
import { complexInventory, ticket } from './case.mjs'

const tickets = ['T01', 'T02', 'T03', 'T04', 'T05']
const roles = { plan: 'Plan', worker: 'Implementación', review: 'Revisión' }
const missing = 'Sin dato'
const start = 'T01 arranca desde cero, solo con la premisa, el protocolo y el verificador fijo. El proyecto empieza sin implementación, README, historial, datos ni recuerdos previos.'
const isolation = 'Cada sesión hereda únicamente los archivos aceptados de su antecesora. La lección se registra dentro del ensayo y solo se entrega al plan cuando se recupera. La aceptación se ejecuta fuera del proyecto.'
const code = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64}|(?:lab-)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.test(value) ? value : null
const verdict = result => result === true ? 'Pasa' : result === false ? 'Falla' : missing
const tone = result => result === true ? 'yes' : result === false ? 'no' : 'na'
const score = list => list.length === 0 ? 'No aplica' : list.some(check => typeof check.ok !== 'boolean')
  ? missing : list.filter(check => check.ok).length + '/' + list.length
const quantity = (value, unit) => Number.isSafeInteger(value) && value >= 0 ? value + unit : missing

// Only use known case labels and typed receipt fields. No raw provider text, file names or session ids.
function evidence(run) {
  const index = tickets.indexOf(run.ticket)
  if (index < 0) throw Error('Ticket de inventario desconocido')
  const item = ticket(run.ticket)
  const previous = index > 0 ? ticket(tickets[index - 1]).acceptance : {}
  const checks = Object.entries(item.acceptance).map(([key, label]) => ({
    key, label, ok: run.checks?.[key], regression: Object.hasOwn(previous, key),
  }))
  const started = run.reason !== 'not-started'
  const status = !started ? 'Sin iniciar' : run.accepted === true ? 'Aceptada' : run.accepted === false ? 'Rechazada' : 'Incompleta'
  const memory = run.memory === 'on' ? 'con memoria' : 'sin memoria'
  const recall = !started ? 'Sin iniciar' : run.recall === true ? 'Recuperada' :
    run.memory === 'off' ? 'Desactivada' : run.recall === false ? 'Sin recuperar' : missing
  const review = run.reviews?.at(-1)?.verdict
  const attempts = (run.attempts ?? []).filter(a => Object.hasOwn(roles, a.role)).map(a => [
    roles[a.role], claudeModel(a.provider?.model) && a.provider.model,
    Number.isSafeInteger(a.input) && quantity(a.input, ' tokens de entrada'),
    Number.isSafeInteger(a.output) && quantity(a.output, ' de salida'),
  ].filter(Boolean).join(' · '))
  const controls = score(checks.filter(check => !check.regression))
  const regressions = score(checks.filter(check => check.regression))
  const facts = [
    ['Ejecución', code(run.runId)], ['Entrega de origen', code(run.parentRunId)],
    ['Semilla', code(run.seed)], ['Árbol inicial', code(run.seedTree)], ['Entrega revisada', code(run.candidate?.digest)],
    ['Árbol de la entrega', code(run.candidate?.tree)],
    ['Lección', recall], ['Origen de la lección', code(run.lessonSource)], ['Huella de la lección', code(run.lessonDigest)],
    ['Historial de prueba', code(run.historyDigest)], ['Recuperación', code(run.recallDigest)],
    ['Pedido inicial al plan', code(run.attempts?.[0]?.context?.prompt)],
    ['Prueba visible', verdict(run.visible)],
    ['Revisión', review === 'approved' ? 'Aprobada' : review === 'changes-requested' ? 'Pidió cambios' : missing],
    ['Duración', quantity(run.elapsedMs, ' ms')], ['Reintentos', quantity(run.retries, '')],
    ...attempts.map((attempt, i) => ['Intervención ' + (i + 1), attempt]),
  ].filter(([, value]) => value !== null)
  return { name: run.ticket + ' · ' + memory, headline: item.headline, request: item.request, checks, controls,
    regressions, facts, recall, status, accepted: run.accepted, id: run.ticket + '-' + (run.memory === 'on' ? 'on' : 'off') }
}

function view(report) {
  const rows = report.runs.map(evidence)
  if (report.config.provider === 'operator') {
    const complex = report.config.requirement === 'inventario/completo'
    if (rows.length !== 1 || report.runs[0].ticket !== (complex ? 'T05' : 'T01')) {
      throw Error('Se esperaba una entrega del caso de inventario configurado')
    }
    const row = rows[0]
    const run = report.runs[0]
    const { request, seed, crewCommit, published } = report.config
    row.name = complex ? 'Inventario completo' : 'T01'
    row.id = complex ? 'inventario-completo' : 'T01'
    if (complex) {
      row.headline = complexInventory.headline
      row.request = complexInventory.request
      row.checks = row.checks.map(check => ({ ...check, regression: false }))
      row.controls = score(row.checks)
      row.regressions = 'No aplica'
    }
    const hasRequest = typeof request === 'string' && request.trim().length > 0
    if (hasRequest) row.request = request
    row.facts = [
      ['Commit de Crew', code(crewCommit)], ['Commit inicial de la semilla', code(seed ?? run.seed)],
      ['HEAD del proyecto', code(run.commit)],
      ['Commit local requerido', report.config.delivery === 'commit' ?
        (run.candidate?.tree ? 'Confirmado' : 'Sin confirmar') : null],
      ['Origen del informe', report.config.revalidated ? 'Revalidación posterior de la entrega' : null], ['Árbol de la semilla', code(run.seedTree)],
      ['Árbol de la entrega verificada', code(run.candidate?.tree)], ['Huella de la entrega', code(run.candidate?.digest)],
      ['Entrega publicada en Crew', published === true ? 'Confirmada' : published === false ? 'Sin confirmar' : null],
      ['Envío único de tareas', report.config.chained ? (run.evidence?.taskChain?.status === 'confirmed' &&
        /^[a-f0-9]{64}$/.test(run.evidence.chainId) ? 'Confirmado' : 'Sin confirmar') : null],
    ].filter(([, value]) => value !== null)
    const repository = repositoryLink(report.config.repository, seed)
    return { operator: true, hasRequest, repository, heading: complex ? 'Inventario completo' : 'Inventario · T01', provider: 'Operador de Crew · Claude Code', status: row.status,
      total: report.complete ? row.controls + ' controles externos' : 'Sin verificación confirmada', rows }
  }
  const accepted = rows.filter(row => row.accepted === true).length
  const simulated = report.config.provider === 'fixture'
  const provider = simulated ? 'Simulación · sin inferencia' : 'Claude Code · suscripción local'
  const status = !report.complete ? 'Secuencia incompleta' : accepted === rows.length ? 'Todas aceptadas' : 'Hubo rechazos'
  const [off, on] = report.runs.filter(run => run.ticket === 'T04')
  const source = report.runs.find(run => run.ticket === 'T03')
  const shared = code(off?.seed) && off.seed === on?.seed && code(off.parentRunId) &&
    off.parentRunId === on.parentRunId && off.parentRunId === source?.runId && source.accepted === true
  const origin = shared ? 'Ambas ejecuciones partieron de la misma entrega de T03. Semilla compartida ' + off.seed :
    'Falta confirmar una semilla compartida en las dos ejecuciones de T04.'
  const caveat = simulated
    ? 'Las respuestas están programadas. Este ensayo comprueba el escenario simulado. No mide aprendizaje.'
    : 'Una sola muestra permite describir estas entregas. No permite atribuir a la memoria una diferencia entre las dos ejecuciones.'
  const context = 'T04 compara la cancelación sin memoria y con memoria. T05 requiere la entrega aceptada con memoria. En las transferencias prevalece la regla nueva sobre la lección de T03.'
  return { provider, status, origin, caveat, context, rows, total: accepted + '/' + rows.length + ' aceptadas',
    experiment: code(report.experiment) ?? missing, revision: code(report.runs[0]?.commit) ?? missing }
}

export function suiteSummary(report) {
  const { operator, provider, status, total, rows, origin, caveat } = view(report)
  if (operator) return [rows[0].name === 'T01' ? 'Inventario · T01' : rows[0].name, provider, status, total].join(' · ')
  return ['Inventario · ' + provider + ' · ' + status + ' · ' + total, start,
    ...rows.map(row => [row.name, row.status, 'lección ' + row.recall.toLowerCase(),
      'ocultos ' + row.controls, 'regresiones ' + row.regressions].join(' · ')), origin, caveat].join('\n')
}

function markdown(data, evidence) {
  return ['# Crew Lab · Inventario', '', [data.provider, data.status, data.total].join(' · '), '',
    ...(data.repository ? ['[Abrir repositorio local](' + data.repository + ')', ''] : []),
    ...(data.operator ? [] : ['Experimento ' + data.experiment, 'Revisión de Factory ' + data.revision, '',
      start, '', isolation, '', data.context, '', data.origin, '', data.caveat, '']),
    ...data.rows.flatMap((row, index) => [
      '## ' + row.name + ' · ' + row.headline, '', row.status + (data.operator ? ' · ' + data.total : ' · ocultos ' + row.controls + ' · regresiones ' + row.regressions), '',
      ...(evidence?.rows[index]?.markdown ?? []),
      ...row.facts.map(([label, value]) => '- ' + label + ' · ' + value), '',
      ...row.checks.map(check => '- ' + (check.regression ? 'Regresión' : 'Oculto') + ' · ' + verdict(check.ok) + ' · ' + check.label), '',
    ]),
  ].join('\n')
}

function html(data, evidence, afterIntro = '') {
  const css = readFileSync(new URL('../report.css', import.meta.url), 'utf8') + (evidence?.css ?? '')
  const row = item => '<tr><th scope="row"><a href="#' + item.id + '">' + escape(item.name) +
    '</a><small>' + escape(item.headline) + '</small></th><td>' + item.controls + '</td><td>' + item.regressions +
    '</td><td class="' + tone(item.accepted) + '">' + item.status + '</td></tr>'
  const controls = item =>
    '<table><thead><tr><th scope="col">Control externo</th><th scope="col">Tipo</th><th scope="col">Resultado</th></tr></thead><tbody>' +
    item.checks.map(check => '<tr><th scope="row">' + escape(check.label) + '</th><td>' +
      (check.regression ? 'Regresión' : 'Oculto') + '</td><td class="' + tone(check.ok) + '">' + verdict(check.ok) +
      '</td></tr>').join('') + '</tbody></table>'
  const detail = (item, index) => '<section class="panel" id="' + item.id + '"><h2>' + escape(item.name + ' · ' + item.headline) +
    '</h2><p class="sub">' + item.status + (data.operator ? '' : ' · Lección ' + item.recall.toLowerCase()) + '</p>' +
    (evidence?.rows[index]?.html ?? controls(item)) +
    (item.facts.length ? '<details><summary>Ver evidencia de la ejecución</summary><dl>' +
      item.facts.map(([label, value]) => '<dt>' + escape(label) + '</dt><dd>' + escape(value) + '</dd>').join('') +
      '</dl></details>' : '') + '</section>'
  return [
    '<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    (evidence?.policy ?? '') + '<title>Crew Lab · Inventario</title><style>' + css + '</style></head><body>',
    '<header><div><div class="brand"><i>C</i>Crew<span>Laboratorio de aprendizaje</span></div>' + data.provider + '</div></header>',
    '<main><section class="panel"' + (data.operator ? ' id="sesiones"' : '') + '><p class="eyebrow">' + data.status + ' · ' + data.total + '</p>',
    (data.operator ? '<h1>' + escape(data.heading) + '</h1><h3>' + (data.hasRequest ? 'Pedido original' : 'Consigna del caso') +
      '</h3><p style="white-space:pre-wrap;overflow-wrap:anywhere">' +
      escape(data.rows[0].request) + '</p>' :
      '<h1>Inventario desde cero</h1><p class="lead">' + start + '</p><p class="detail">' + isolation + '</p>') + (evidence?.notice ?? '') + '</section>',
    data.repository ? '<p><a href="' + escape(data.repository) + '">Abrir repositorio local</a></p>' : '', afterIntro,
    ...(data.operator ? [] : [
    '<section class="panel" id="sesiones"><h2>Resultados por sesión</h2>',
    '<p class="sub">Los controles ocultos prueban el pedido nuevo. Las regresiones vuelven a probar las entregas anteriores.</p>',
    '<table><thead><tr><th scope="col">Ticket</th><th scope="col">Ocultos</th><th scope="col">Regresiones</th><th scope="col">Aceptación</th></tr></thead>',
    '<tbody>' + data.rows.map(row).join('') + '</tbody></table></section>',
    '<section class="panel accent"><h2>Memoria de T04</h2><p>' + data.context + '</p>',
    '<p class="detail" style="overflow-wrap:anywhere">' + escape(data.origin) + '</p><p class="detail">' + data.caveat + '</p></section>']),
    ...data.rows.map(detail),
    data.operator ? '</main></body></html>' : '</main><footer><a href="#sesiones">Volver al resumen</a><p>Experimento <code>' + data.experiment +
      '</code></p><p>Revisión de Factory <code>' + data.revision + '</code></p></footer></body></html>',
  ].join('\n')
}

export function exportSuite(report, target) {
  const data = view(report)
  const evidence = renderEvidence(report, data.rows)
  mkdirSync(target, { mode: 0o700 })
  const options = { flag: 'wx', mode: 0o600 }
  writeFileSync(join(target, 'report.html'), html(data, evidence), options)
  writeFileSync(join(target, 'report.md'), markdown(data, evidence), options)
}

const sha1 = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)

function repositoryLink(repository, seed) {
  if (!sha1(seed) || repository?.seed !== seed || typeof repository.url !== 'string') return null
  const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/crew-lab\/(inventario-[a-f0-9]{12})$/.exec(repository.url)
  return match && Number(match[1]) <= 65535 && match[2] === repository.name ? repository.url : null
}

function pullLink(value, number) {
  if (!Number.isSafeInteger(number) || number < 1 || number > 999999) return null
  if (typeof value !== 'string') return null
  const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/crew-lab\/(?:delivery|inventario-[a-f0-9]{12})\/pulls\/([1-9][0-9]{0,5})$/.exec(value)
  if (!match || Number(match[1]) > 65535 || Number(match[2]) !== number) return null
  return value
}

function mergeCommit(localPR, report) {
  const proof = localPR?.proof
  const run = report.runs?.[0]
  if (localPR?.state !== 'merged' || !sha1(localPR.head) || !sha1(localPR.seed) || !sha1(localPR.tree) ||
      localPR.head !== run?.commit || localPR.seed !== report.config?.seed || localPR.tree !== run?.candidate?.tree ||
      !sha1(proof?.commit) || proof.tree !== localPR.tree ||
      !Array.isArray(proof.parents) || proof.parents.length !== 2 ||
      proof.parents[0] !== localPR.seed || proof.parents[1] !== localPR.head) return null
  return proof.commit
}

function localPRView(report, localPR) {
  const states = {
    validated: 'Validado en Gitea, pendiente de integración',
    merged: mergeCommit(localPR, report) ? 'PR integrado con prueba de merge verificada' : 'Integración no confirmada',
    rejected: 'PR rechazado por la verificación independiente',
    error: 'Error al verificar el PR',
  }
  const status = states[localPR?.state] ?? 'Estado del PR sin confirmar'
  const data = view(report)
  const run = report.runs?.[0]
  const functional = !report.complete ? 'Sin confirmar' : run?.accepted === true ? 'Aceptada' :
    run?.accepted === false ? 'Rechazada' : 'Incompleta'
  const functionalCount = report.complete ? data.total : 'Sin verificación confirmada'
  const chain = run?.evidence?.taskChain
  const required = report.config?.minTasks
  const minimum = !chain ? Number.isSafeInteger(required) && required > 0
    ? 'No confirmado · mínimo ' + required : 'No solicitado' :
    chain.status === 'confirmed' && Number.isSafeInteger(chain.minTasks) && Number.isSafeInteger(chain.contributingTasks) &&
    (!Number.isSafeInteger(required) || chain.minTasks === required)
      ? chain.contributingTasks >= chain.minTasks
        ? 'Confirmado · ' + chain.contributingTasks + ' tareas con aporte · mínimo ' + chain.minTasks
        : 'No confirmado · ' + chain.contributingTasks + ' tareas con aporte · mínimo ' + chain.minTasks
      : chain.status === 'rejected' ? 'Rechazado' :
        Number.isSafeInteger(required) && required > 0 ? 'No confirmado · mínimo ' + required : 'No confirmado'
  const address = pullLink(localPR?.url, localPR?.number)
  const link = !report.config.repository || (data.repository && address?.startsWith(data.repository + '/pulls/')) ? address : null
  const merged = mergeCommit(localPR, report)
  return { status, functional, functionalCount, minimum, link, merged }
}

function flowPulls(report, localPR) {
  const { seed, repository } = report.config
  const repo = repositoryLink(repository, seed)
  const run = report.runs[0]
  const chain = run.evidence?.taskChain
  const tasks = Array.isArray(localPR.tasks) ? localPR.tasks.slice(0, 14) : []
  let base = seed
  const rows = tasks.map((row, index) => {
    const task = chain?.tasks?.[index]
    const link = pullLink(row.url, row.number)
    const url = repo && link?.startsWith(repo + '/pulls/') ? link : null
    const head = sha1(row.head) ? row.head : null
    const matched = url && head && sha1(base) && sha1(row.tree) && row.index === index + 1 && row.base === base &&
      row.state === 'merged' && row.proof?.commit === head && row.proof.tree === row.tree &&
      Array.isArray(row.proof.parents) && row.proof.parents.length === 1 && row.proof.parents[0] === base
    const verified = matched && task?.task === row.task && task.commit === head && task.base === base && task.tree === row.tree &&
      row.total === chain.tasks.length && (index + 1 !== row.total || head === run.commit)
    base = verified ? head : null
    const status = verified ? 'Merge verificado' :
      row.state === 'rejected' ? 'Validación rechazada' : row.state === 'open' ? 'PR abierto' :
        row.state === 'validated' ? 'Validado, pendiente de merge' : 'Merge sin confirmar'
    const title = url ? 'PR #' + row.number : 'Tarea ' + (index + 1)
    const progress = verified && Number.isSafeInteger(task.passed) && task.passed >= 0 && task.passed <= 16
      ? ' · ' + task.passed + '/16 criterios acumulados' : ''
    return { title, url, verified, detail: status + progress + (head ? ' · ' + head : '') }
  })
  const approved = report.complete === true && run.accepted === true && localPR.state === 'merged' &&
    chain?.status === 'confirmed' && rows.length >= 2 && rows.length === localPR.tasks.length &&
    rows.length === chain.tasks?.length && rows.every(row => row.verified)
  return { rows, audit: approved ? 'Auditoría final aprobada.' : 'Auditoría final sin confirmar.' }
}

function prHtml(report, localPR) {
  if (localPR.mode === 'per-task') {
    const { rows, audit } = flowPulls(report, localPR)
    return '<section class="panel" id="gitea-local"><h2>PR por tarea en Gitea</h2><ol>' +
      rows.map(({ title, url, detail }) => '<li>' +
        (url ? '<a href="' + escape(url) + '">' + title + '</a>' : title) + ' · ' + escape(detail) + '</li>').join('') +
      '</ol><p>' + audit + '</p></section>'
  }
  const item = localPRView(report, localPR)
  return '<section class="panel" id="gitea-local"><h2>Resultado de Gitea local</h2>' +
    '<p><strong>Aceptación funcional</strong> · ' + escape(item.functional) + ' · ' + escape(item.functionalCount) + '</p>' +
    '<p><strong>Estado del PR</strong> · ' + escape(item.status) + '</p>' +
    '<p><strong>Mínimo de tareas</strong> · ' + escape(item.minimum) + '</p>' +
    (item.link ? '<p><a href="' + escape(item.link) + '">Abrir PR local</a></p>' : '') +
    (item.merged ? '<p><strong>SHA del merge</strong> · <code>' + item.merged + '</code></p>' : '') +
    '<p class="detail">La aceptación funcional, el estado del PR y el mínimo de tareas son resultados separados.</p></section>'
}

function prMarkdown(report, localPR) {
  if (localPR.mode === 'per-task') {
    const { rows, audit } = flowPulls(report, localPR)
    return ['', '## PR por tarea en Gitea', '',
      ...rows.map(({ title, url, detail }) => '- ' + (url ? '[' + title + '](' + url + ')' : title) + ' · ' + detail),
      '', audit,
    ].join('\n')
  }
  const item = localPRView(report, localPR)
  return [
    '', '## Resultado de Gitea local', '',
    '- Aceptación funcional · ' + item.functional + ' · ' + item.functionalCount,
    '- Estado del PR · ' + item.status,
    '- Mínimo de tareas · ' + item.minimum,
    ...(item.link ? ['- [Abrir PR local](' + item.link + ')'] : []),
    ...(item.merged ? ['- SHA del merge · `' + item.merged + '`'] : []),
    '', 'La aceptación funcional, el estado del PR y el mínimo de tareas son resultados separados.',
  ].join('\n')
}

function checkedReportTarget(target) {
  const requested = resolve(target)
  const stat = lstatSync(requested)
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
    throw Error('El directorio del informe no es privado')
  }
  const directory = realpathSync(requested)
  for (const name of ['report.html', 'report.md']) {
    const file = lstatSync(join(directory, name))
    if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1 || (file.mode & 0o077) !== 0 ||
        (typeof process.getuid === 'function' && file.uid !== process.getuid())) {
      throw Error('El archivo del informe no es privado')
    }
  }
  return directory
}

function writeTemporary(directory, name, contents) {
  const temporary = join(directory, '.' + name + '.' + randomUUID() + '.tmp')
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0)
  const fd = openSync(temporary, flags, 0o600)
  try {
    writeFileSync(fd, contents, 'utf8')
    fsyncSync(fd)
    return temporary
  } catch (error) {
    try { unlinkSync(temporary) } catch (cleanupError) {
      if (cleanupError.code !== 'ENOENT') error.cleanupError = cleanupError
    }
    throw error
  } finally {
    closeSync(fd)
  }
}

export function presentLocalPR(report, target, localPR) {
  const directory = checkedReportTarget(target)
  const data = view(report)
  if (!data.operator) throw Error('El resultado de Gitea requiere un informe del operador')
  const proof = renderEvidence(report, data.rows)
  const htmlText = html(data, proof, prHtml(report, localPR))
  const markdownText = markdown(data, proof) + prMarkdown(report, localPR)
  const files = ['report.html', 'report.md']
  const temporary = []
  try {
    for (const [index, contents] of [htmlText, markdownText].entries()) {
      temporary.push(writeTemporary(directory, files[index], contents))
    }
    for (const [index, path] of temporary.entries()) renameSync(path, join(directory, files[index]))
  } finally {
    for (const path of temporary) {
      try { unlinkSync(path) } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
  }
}
