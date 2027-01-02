import { readFileSync } from 'node:fs'
import { claudeModel } from '../provider.mjs'
import { isRegressionProfile } from './regression-check.mjs'
import { checkedFactoryExecution } from './factory-execution.mjs'
import { operatorTools } from './activity.mjs'
import { verifyTrace } from './validation.mjs'
import { ticket } from '../inventory/case.mjs'

const filenames = ['service.mjs', 'README.md', 'regression.json']
const tools = ['Node.js', 'HTTP', 'SQLite', 'VM']
const roles = { plan: 'Plan', worker: 'Implementación', review: 'Revisión' }
const observedRoles = {
  operator: 'Operador', planner: 'Planificación', developer: 'Desarrollo', reviewer: 'Revisión',
  scope: 'Factory · Alcance', plan: 'Factory · Planificación',
  worker: 'Factory · Implementación', review: 'Factory · Revisión',
}
const operatorFailures = {
  'operator-ui-unavailable': 'No se pudo abrir y comprobar la vista de Crew.',
  'operator-submission-unconfirmed': 'El envío quedó sin confirmar. Revisá el hilo antes de repetirlo.',
  'operator-progress-unavailable': 'No se pudo confirmar el progreso del operador.',
  'operator-timeout': 'Se agotó la espera del laboratorio. Revisá el estado del proyecto en Crew.',
  'operator-local-ui-stopped': 'La interfaz local se cerró antes de la entrega.',
  'operator-publication-unconfirmed': 'No se confirmó la publicación de la entrega en Crew.',
  'operator-failed': 'El operador terminó con un error.',
  'operator-blocked': 'El operador quedó bloqueado.',
  'operator-commit-missing': 'El operador no dejó un commit local de entrega después de la semilla.',
  'operator-commit-unverified': 'El commit local no coincide con una entrega limpia de los tres archivos permitidos.',
  'operator-verification-unavailable': 'No se pudo verificar la entrega del operador.',
}
const missing = 'Sin dato'
const taskKey = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const gainedLabels = new Map(Object.entries(ticket('T05').acceptance))
const chainStatuses = {
  confirmed: ['Confirmada', 'La evidencia vincula una cadena completa de entregas.'],
  indeterminate: ['Indeterminada', 'No se pudo confirmar la cadena completa con la evidencia disponible.'],
  rejected: ['Rechazada', 'La evidencia no cumple las condiciones de la cadena.'],
}
export const escape = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')
const tag = passed => passed === true ? '<b class="yes">Pasa</b>' :
  passed === false ? '<b class="no">Falla</b>' : '<b class="na">Sin dato</b>'
const result = status => status === 'passed' ? 'Pasa' : status === 'failed' ? 'Falla' : 'Sin ejecución confirmada'
const toolList = validation => tools.filter(tool => validation?.tools?.includes(tool)).join(' · ') || missing
const lines = text => text.match(/[^\n]*\n|[^\n]+$/g) ?? []

function checkedTaskChain(value) {
  const keys = ['status', 'minTasks', 'contributingTasks', 'reason', 'tasks']
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key)) ||
      !Object.hasOwn(chainStatuses, value.status) || !Number.isSafeInteger(value.minTasks) || value.minTasks < 1 || value.minTasks > 100 ||
      !Number.isSafeInteger(value.contributingTasks) || value.contributingTasks < 0 || value.contributingTasks > 100 ||
      (value.reason !== null && (typeof value.reason !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(value.reason))) ||
      !Array.isArray(value.tasks) || value.tasks.length > 100) return null
  const seen = new Set()
  const tasks = []
  for (const row of value.tasks) {
    const fields = ['task', 'runId', 'commit', 'base', 'tree', 'checksPassed', 'passed', 'total', 'gained']
    if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length !== fields.length ||
        fields.some(key => !Object.hasOwn(row, key)) || !taskKey.test(row.task ?? '') || !uuid.test(row.runId ?? '') ||
        !objectId.test(row.commit ?? '') || !objectId.test(row.base ?? '') || !objectId.test(row.tree ?? '') ||
        !Number.isSafeInteger(row.checksPassed) || row.checksPassed < 0 || row.checksPassed > 1000 ||
        !Number.isSafeInteger(row.passed) || row.passed < 0 ||
        !Number.isSafeInteger(row.total) || row.total < row.passed || row.total > 1000 ||
        !Array.isArray(row.gained) || row.gained.length > gainedLabels.size ||
        row.gained.some(key => !gainedLabels.has(key)) || new Set(row.gained).size !== row.gained.length) return null
    const identity = row.task + '\0' + row.runId
    if (seen.has(identity)) return null
    seen.add(identity)
    tasks.push({
      task: row.task, commit: row.commit.slice(0, 8), checksPassed: row.checksPassed,
      passed: row.passed, total: row.total, gained: row.gained.map(key => gainedLabels.get(key)),
    })
  }
  const contributors = tasks.filter(row => row.gained.length > 0).length
  if (contributors !== value.contributingTasks ||
      (value.status === 'confirmed' && (tasks.length < value.minTasks || contributors < value.minTasks))) return null
  return { status: value.status, minTasks: value.minTasks, contributingTasks: contributors, tasks }
}

function taskChainEvidence(value) {
  const chain = checkedTaskChain(value)
  if (!chain) return { html: '', markdown: [] }
  const [status, note] = chainStatuses[chain.status]
  const summary = chain.tasks.length + ' tareas · ' + chain.contributingTasks + ' con aportes · mínimo ' + chain.minTasks
  const html = '<section class="task-chain"><h3>Cadena de tareas · ' + status + '</h3><p>' + summary + '</p><p>' + note + '</p>' +
    (chain.tasks.length ? '<ol>' + chain.tasks.map(row => '<li><strong>Tarea ' + escape(row.task) + '</strong>' +
      '<span>Commit · <code>' + escape(row.commit) + '</code></span>' +
      '<span>Controles de Factory verificados · ' + row.checksPassed + '</span>' +
      '<span>Aceptación externa · ' + row.passed + '/' + row.total + '</span>' +
      '<div><strong>Criterios funcionales agregados</strong>' +
      (row.gained.length ? '<ul>' + row.gained.map(label => '<li>' + escape(label) + '</li>').join('') + '</ul>' : '<p>Sin criterios nuevos.</p>') +
      '</div></li>').join('') + '</ol>' : '<p>No hay tareas confirmadas.</p>') + '</section>'
  const markdown = ['- Cadena de tareas · ' + status + ' · ' + summary, '  - ' + note,
    ...chain.tasks.flatMap(row => [
      '- Tarea ' + row.task + ' · commit ' + row.commit + ' · controles de Factory verificados ' +
        row.checksPassed + ' · aceptación externa ' + row.passed + '/' + row.total,
      ...(row.gained.length ? row.gained.map(label => '  - Criterio funcional agregado · ' + label) : ['  - Sin criterios nuevos.']),
    ])]
  return { html, markdown }
}

// Compare the two sealed texts in memory. Trim common edges before the bounded
// LCS. A large rewrite stays a valid replacement without a quadratic allocation.
function diff(before, after) {
  let first = 0
  let end = before.length
  let stop = after.length
  while (first < end && before[first] === after[first]) first++
  while (end > first && stop > first && before[end - 1] === after[stop - 1]) {
    end--
    stop--
  }
  if (first === end && first === stop) return null
  const width = stop - first + 1
  const cells = width * (end - first + 1)
  const lcs = cells <= 2_000_000 ? new Uint16Array(cells) : null
  const at = (i, j) => (i - first) * width + j - first
  if (lcs) {
    for (let i = end - 1; i >= first; i--) {
      for (let j = stop - 1; j >= first; j--) {
        lcs[at(i, j)] = before[i] === after[j] ? 1 + lcs[at(i + 1, j + 1)] :
          Math.max(lcs[at(i + 1, j)], lcs[at(i, j + 1)])
      }
    }
  }

  let i = Math.max(0, first - 3)
  let j = i
  let added = 0
  let removed = 0
  const rows = []
  while (i < end || j < stop) {
    if (i < end && j < stop && before[i] === after[j]) {
      rows.push(line('same', ++i, ++j, after[j - 1]))
    } else if (i < end && (j === stop || !lcs || lcs[at(i + 1, j)] >= lcs[at(i, j + 1)])) {
      rows.push(line('removed', ++i, '', before[i - 1]))
      removed++
    } else {
      rows.push(line('added', '', ++j, after[j - 1]))
      added++
    }
  }
  while (j < Math.min(stop + 3, after.length)) rows.push(line('same', ++i, ++j, after[j - 1]))
  return { added, removed, html: rows.join('') }
}

function line(kind, old, current, text) {
  const sign = kind === 'added' ? '+' : kind === 'removed' ? '−' : ' '
  const gutter = String(old).padStart(5) + ' ' + String(current).padStart(5) + ' ' + sign
  return '<span class="' + kind + '" data-lines="' + gutter + '">' + escape(text.replace(/\r?\n$/, '')) + '</span>'
}

function sourceFile(name, text, previous) {
  const source = lines(text)
  const comparable = typeof previous === 'string'
  const changes = comparable && diff(lines(previous), source)
  const count = source.length + (source.length === 1 ? ' línea' : ' líneas')
  const delta = changes ? '<b class="yes">+' + changes.added + '</b> <b class="no">−' + changes.removed + '</b>'
    : comparable ? 'Sin cambios' : 'Sin versión anterior'
  const content = '<div class="source" tabindex="0" role="region" aria-label="Contenido de ' + name +
    '"><pre aria-hidden="true">' + source.map((_, i) => i + 1).join('\n') + '</pre><pre><code>' +
    escape(text) + '</code></pre></div>'
  return '<details class="file"><summary><code>' + name + '</code> <span>' + count +
    '</span><span class="delta">' + delta + '</span></summary>' +
    (changes && previous ? '<details open><summary>Cambios</summary><pre class="diff" tabindex="0" aria-label="Cambios en ' +
      name + '"><code>' + changes.html + '</code></pre></details>' : '') +
    (changes && previous ? '<details><summary>Archivo completo</summary>' + content + '</details>' : content) +
    '</details>'
}

function delivery(report, run, rows) {
  const index = run.parentRunId ? report.runs.findIndex(other => other.runId === run.parentRunId) : -1
  const parent = report.runs[index]
  const first = run.ticket === 'T01' && !run.parentRunId && report.config.provider !== 'operator'
  const origin = report.config.provider === 'operator' ?
    'HEAD identifica el commit del proyecto. El árbol de la entrega incluye también los cambios sin commit.' :
    first ? 'Los archivos se crearon desde cero.' : parent?.evidence?.files ?
    'Cambios respecto de <a href="#' + rows[index].id + '">' + escape(rows[index].name) + '</a>.' :
    'El informe no contiene los archivos anteriores para comparar.'
  const { files } = run.evidence
  return '<h3>Código generado</h3><p>' + origin + ' Abrí cada archivo para verlo completo.</p>' +
    filenames.map(name => sourceFile(name, files[name], first ? '' : parent?.evidence?.files?.[name])).join('')
}

function stages(run, simulated) {
  const review = run.reviews?.at(-1)?.verdict
  const verdict = review === 'approved' ? 'Aprobada' : review === 'changes-requested' ? 'Pidió cambios' : missing
  const agentTools = simulated ? 'No aplica · simulación' : Array.isArray(run.evidence.agentTools) && !run.evidence.agentTools.length ?
    'Ninguna · solo texto' : missing
  const agents = (run.attempts ?? []).filter(a => Object.hasOwn(roles, a.role)).map(attempt => {
    const model = attempt.provider?.model
    const elapsed = Date.parse(attempt.finishedAt) - Date.parse(attempt.startedAt)
    const state = attempt.error ? 'Falló' : attempt.finishedAt ? 'Completada' : 'Sin confirmar'
    const details = [simulated ? 'Simulada' : claudeModel(model) ? model : missing,
      Number.isFinite(elapsed) && elapsed >= 0 && (elapsed / 1000).toFixed(1) + ' s', state]
    return '<li><strong>' + roles[attempt.role] + '</strong>' + details.filter(Boolean).join(' · ') + '</li>'
  }).join('')
  return { markdown: ['- Herramientas de los agentes · ' + agentTools], html: '<h3>Agentes y herramientas</h3><p>Herramientas de los agentes · <strong>' +
    agentTools + '</strong></p>' + (agents ? '<ol class="stages">' + agents + '</ol>' : '') +
    '<p>Revisión · <strong>' + verdict + '</strong></p>' }
}

function observedTools(activity) {
  const groups = []
  const markdown = []
  for (const [role, label] of Object.entries(observedRoles)) {
    const rows = (activity ?? []).filter(item => item.role === role && operatorTools.has(item.name) &&
      [item.calls, item.ok, item.errors].every(n => Number.isSafeInteger(n) && n >= 0) &&
      item.calls > 0 && item.calls <= 1000 && item.ok + item.errors <= item.calls)
    if (!rows.length) continue
    const count = rows.reduce((n, item) => n + item.calls, 0)
    const title = label + ' · ' + count + (count === 1 ? ' llamada' : ' llamadas')
    markdown.push('- ' + title + ' · ' + rows.map(item => '`' + item.name + '` × ' + item.calls).join(', '))
    groups.push('<div class="activity" tabindex="0" role="region" aria-label="' + title + '">' +
      '<table><caption>' + title + '</caption><thead><tr>' +
      '<th scope="col">Herramienta</th><th scope="col">Llamadas</th><th scope="col">Éxitos</th>' +
      '<th scope="col">Errores</th><th scope="col">Sin confirmar</th></tr></thead><tbody>' +
      rows.map(item => '<tr><th scope="row"><code>' + escape(item.name) + '</code></th><td>' + item.calls +
        '</td><td>' + item.ok + '</td><td>' + item.errors + '</td><td>' + (item.calls - item.ok - item.errors) + '</td></tr>').join('') +
      '</tbody></table></div>')
  }
  const note = groups.length ? 'Los conteos indican el resultado de cada llamada. La aceptación se comprueba por separado.' :
    'No se pudo confirmar la actividad de las herramientas.'
  return { markdown: ['- Herramientas observadas · ' + note, ...markdown],
    html: '<h3>Herramientas observadas</h3><p>' + note + '</p>' + groups.join('') }
}

function verifier(visible, owner) {
  const ran = visible?.command?.length === 2 && visible.command[0] === 'node' && visible.command[1] === 'verify.mjs'
  return '<details class="validator"' + (visible?.status === 'failed' ? ' open' : '') + '><summary>' + owner + ' · ' +
    (ran ? '<code>node verify.mjs</code>' : 'Prueba visible') + ' · ' + result(visible?.status) + '</summary>' +
    '<p>El verificador fijo comprueba la sintaxis de <code>service.mjs</code>, la declaración de ' +
    '<code>handle</code> sin importaciones, la presencia de documentación y el formato de los escenarios de regresión.</p>' +
    (ran ? '<p>Herramientas · ' + toolList(visible) + '</p>' : '') + '</details>'
}

const json = value => '<pre><code>' + escape(JSON.stringify(value, null, 2) ?? missing) + '</code></pre>'

function response(label, value) {
  const extra = value.extraFieldCount ? '<small>Campos adicionales omitidos · ' + value.extraFieldCount + '</small>' : ''
  return '<div><strong>' + label + ' · HTTP ' + value.status + '</strong>' + json(value.body) + extra + '</div>'
}

function step({ request, expected, observed, passed }, index) {
  const query = new URLSearchParams(request.query).toString()
  const route = request.method + ' ' + request.path + (query ? '?' + query : '')
  return '<details class="step"' + (passed ? '' : ' open') + '><summary>' +
    (index + 1) + ' · <code>' + escape(route) + '</code> · ' + tag(passed) + '</summary>' +
    (request.body != null ? '<strong>Solicitud</strong>' + json(request.body) : '') +
    '<div class="responses">' + response('Esperado', expected) + response('Observado', observed) +
    '</div></details>'
}

const regressionFailures = {
  'suite-invalid': 'La declaración de la suite no cumple el contrato del evaluador.',
  'reset-failed': 'No se pudo reiniciar el estado antes de la siguiente solicitud.',
  'request-failed': 'La solicitud HTTP no devolvió una respuesta.',
  'status-mismatch': 'El estado HTTP de la respuesta difiere del esperado.',
  'body-mismatch': 'El cuerpo de la respuesta difiere del esperado.',
}

function regressionDetails(item) {
  const scenarios = item.scenarioCount + (item.scenarioCount === 1 ? ' escenario' : ' escenarios')
  const observed = item.counts === 'observed'
  const counts = observed ? scenarios + ' con estado reiniciado · ' + item.stepCount +
    (item.stepCount === 1 ? ' respuesta HTTP observada' : ' respuestas HTTP observadas') :
    scenarios + ' · ' + item.stepCount + (item.stepCount === 1 ? ' paso registrado' : ' pasos registrados')
  const note = item.passed === false && Object.hasOwn(regressionFailures, item.firstFailure) ?
    'Primer fallo de la verificación. ' + regressionFailures[item.firstFailure] : ''
  return { counts, note }
}

function validation(item) {
  if (item.channel === 'agent-regression') {
    const { counts, note } = regressionDetails(item)
    return '<div class="step"><strong>regression.json · ' + counts + '</strong>' +
      '<p>Se espera que cada respuesta coincida con el estado y el cuerpo definidos en el archivo.</p>' +
      '<p>Resultado de la verificación · ' + tag(item.passed) + '</p>' +
      (note ? '<p>' + note + '</p>' : '') + '</div>'
  }
  if (item.channel === 'documentation' || item.channel === 'runtime') {
    const subject = item.channel === 'documentation' ? 'Contenido requerido en README.md' : 'Contrato del módulo en la máquina virtual'
    return '<div class="step"><strong>' + subject + '</strong><p>Esperado · Cumple el contrato</p>' +
      '<p>Observado · ' + tag(item.passed) + '</p></div>'
  }
  return (item.channel === 'sqlite-restart' ? '<p class="restart">Reinicio del servicio y reapertura de SQLite</p>' : '') +
    item.steps.map(step).join('')
}

function control(check, trace) {
  const details = trace.filter(entry => entry.acceptanceKey === check.key)
  const group = check.regression ? 'Regresión' : 'Oculto'
  const text = '<span class="kind">' + group + '</span> ' + escape(check.label.replace(/\.$/, '')) + ' · ' + tag(check.ok)
  const body = details.map(validation).join('')
  if (!body) return '<p class="check">' + text + '</p>'
  return '<details class="check"' + (check.ok === false ? ' open' : '') + '><summary>' + text + '</summary>' +
    body + '</details>'
}

function factoryExecution(run, regressionCheck) {
  const { status, elapsedMs, proof, reason, reviewedTree } = checkedFactoryExecution(run.evidence?.factory, run.candidate?.tree)
  const states = { confirmed: 'Confirmada para la entrega', absent: 'Sin ejecución vinculada', indeterminate: 'Indeterminada' }
  const note = status === 'confirmed' ?
    'Dagu cerró el flujo y Factory aplicó el candidato que recibió el veredicto aprobado.' :
    reason === 'different-delivery' ?
      'Factory aprobó y aplicó un árbol distinto del que se entregó. Árbol revisado ' + reviewedTree + '.' :
      status === 'absent' ? 'El pedido global no tiene un flujo de Factory vinculado en su registro.' :
        'Falta evidencia que vincule el flujo terminado, el resultado de Factory y el árbol entregado.'
  const timing = elapsedMs === null ? [] : ['Duración del turno global ' + Math.round(elapsedMs / 1000) + ' s']
  const details = proof ? [
    'Etapa Factory ' + proof.stage, 'Controles del candidato ' + proof.checkCount,
    ...(proof.checkCount === 2 && isRegressionProfile(regressionCheck) ? ['Incluye regresiones públicas por HTTP y SQLite.'] : []),
    'Duración del flujo ' + Math.round(proof.elapsedMs / 1000) + ' s',
    'Árbol revisado ' + proof.tree, 'Huella del candidato ' + proof.candidateDigest,
    'Huella del flujo Dagu ' + proof.flowDigest, 'Huella del intento Factory ' + proof.attemptDigest,
  ] : []
  const lines = [note, ...timing, ...details]
  return { html: '<h3>Ejecución de Factory · ' + states[status] + '</h3><ul>' +
      lines.map(line => '<li style="overflow-wrap:anywhere">' + escape(line) + '</li>').join('') + '</ul>',
    markdown: ['- Ejecución de Factory · ' + states[status], ...lines.map(line => '  - ' + line)] }
}

function session(report, run, rows, row) {
  const operator = report.config.provider === 'operator'
  const factory = operator ? factoryExecution(run, report.config.regressionCheck) : { html: '', markdown: [] }
  const chain = operator ? taskChainEvidence(run.evidence?.taskChain) : { html: '', markdown: [] }
  if (!filenames.every(name => typeof run.evidence?.files?.[name] === 'string')) {
    if (!operator) return null
    const agents = observedTools(run.evidence?.agentTools)
    const note = Object.hasOwn(operatorFailures, run.reason) ? operatorFailures[run.reason] :
      'No se confirmó una entrega verificable. El código y los resultados de las pruebas quedan pendientes.'
    return { html: '<article class="evidence"><p>' + note + '</p>' + factory.html + chain.html + agents.html + '</article>',
      markdown: [note, '', ...factory.markdown, ...chain.markdown, ...agents.markdown, ''] }
  }
  const { validations, origin } = run.evidence
  const visible = validations.find(v => v.id === 'factory-visible')
  const external = validations.find(v => v.id === 'external')
  const revalidated = origin === 'revalidated' || operator
  const checks = run.checks ?? external?.checks
  const trace = external?.trace?.length ? verifyTrace(run.ticket, checks, external.trace,
    revalidated ? 'revalidation' : 'live') : []
  const source = operator ? 'Revalidación independiente' : revalidated ? 'Revalidación posterior' : 'Evidencia de la corrida'
  const originNote = operator ? 'El verificador y las pruebas externas se ejecutaron sobre una copia privada de la entrega.' :
    revalidated ? 'Se repitieron los controles sobre una copia verificada. La aceptación y la revisión corresponden a la corrida original.' : ''
  const agents = operator ? observedTools(run.evidence.agentTools) : stages(run, report.config.provider === 'fixture')
  const verifyOwner = operator ? 'Lab' : 'Factory'
  const labTools = toolList(external)
  const title = 'Lab · Controles externos · ' + result(external?.status)
  const totalSteps = trace.reduce((count, item) => count + (item.steps?.length ?? 0), 0)
  const summary = labTools + (totalSteps ? ' · ' + totalSteps + ' solicitudes HTTP detalladas' : '')
  return {
    html: '<article class="evidence"><p class="provenance"><strong>' + source + '</strong>' +
      (originNote ? ' · ' + originNote : '') +
      '</p><details class="protocol"><summary>' + (operator ? 'Protocolo' : 'Pedido y protocolo') + '</summary>' +
      (operator ? '' : '<p>' + escape(row.request) + '</p>') +
      '<p>El servicio recibe el estado y la solicitud en <code>handle(state, request)</code> y devuelve ' +
      '<code>{state, status, body}</code>. El evaluador aloja la API HTTP y guarda el estado en SQLite.</p></details>' +
      delivery(report, run, rows) + factory.html + chain.html + agents.html + verifier(visible, verifyOwner) + '<h3>' + title + '</h3><p>Herramientas · ' +
      summary + '</p>' + row.checks.map(check => control({ ...check, ok: checks?.[check.key] }, trace)).join('') +
      '<a class="return" href="#sesiones">Volver al resumen</a></article>',
    markdown: ['- ' + source + ' · Código y cambios en el informe HTML privado (service.mjs, README.md y regression.json).',
      ...factory.markdown, ...chain.markdown, ...agents.markdown, '- ' + verifyOwner + ' · Prueba visible · ' + result(visible?.status),
      '- ' + title + ' · ' + summary,
      ...trace.filter(item => item.channel === 'agent-regression').flatMap(item => {
        const { counts, note } = regressionDetails(item)
        return ['- regression.json · ' + counts, ...(note ? ['  - ' + note] : [])]
      }), ''],
  }
}

// Legacy receipts have no source material. Preserve their presentation and
// never reconstruct a missing delivery from a simulated reference.
export function renderEvidence(report, rows) {
  const sessions = report.runs.map((run, index) => session(report, run, rows, rows[index]))
  if (!sessions.some(Boolean)) return null
  return {
    rows: sessions,
    css: readFileSync(new URL('./render.css', import.meta.url), 'utf8'),
    policy: '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'">',
    notice: report.config.provider === 'operator' ?
      '<p class="private"><strong>Informe privado</strong> · ' +
        (report.runs[0]?.evidence?.files ? 'Incluye el código entregado y los resultados de las pruebas.' : 'Entrega sin confirmar.') + '</p>' :
      '<p class="private"><strong>Informe privado</strong> · Incluye código y validaciones en ' +
      sessions.filter(Boolean).length + ' de ' + sessions.length + ' sesiones. Elegí un ticket para ver sus archivos y pruebas.</p>',
  }
}
