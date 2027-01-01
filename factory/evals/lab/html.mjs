import { readFileSync } from 'node:fs'
import { explanation } from './diagnosis.mjs'

const escape = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')
const code = value => '<code>' + escape(value ?? 'Sin dato') + '</code>'
const number = new Intl.NumberFormat('es-AR', { maximumFractionDigits: 6 })
const unknown = '<span class="na">Sin dato</span>'
const value = (n, unit = '') => n === null ? unknown : number.format(n) + unit
const verdict = v => v === null ? unknown : v ? '<span class="yes">Pasa</span>' : '<span class="no">Falla</span>'
const when = time => time ? escape(time.slice(0, 19).replace('T', ' ')) + ' UTC' : 'Sin fecha'
const phase = { review: 'Lista', paused: 'Pausada', failed: 'Fallida', interrupted: 'Interrumpida' }
const review = { approved: 'Aprobó', 'changes-requested': 'Pidió cambios' }
const actor = { plan: 'Plan', worker: 'Implementación', review: 'Revisión' }
const stageModel = (config, role) => config.models?.[role] ?? config.model
const turn = { started: 'inicio sin cierre', failed: 'fallo informado', completed: 'cierre informado', unconfirmed: 'sin confirmar' }
const reason = {
  'provider-filesystem': 'El proveedor informó un problema de acceso al sistema de archivos.',
  'provider-exit': 'El proveedor terminó con error. La salida por sí sola no confirma si hubo inferencia.',
  'provider-unconfirmed': 'Falta una respuesta verificable del proveedor.',
  'channel-unconfirmed': 'No se pudo verificar el intercambio entre los dos jobs.',
  'quota-unconfirmed': 'Los límites devueltos por Groq no coinciden con los previstos.',
  'usage-unconfirmed': 'No se pudo verificar el recibo de tokens.',
  'token-limit': 'La respuesta superó el presupuesto.',
  'size-limit': 'El contenido superó el tamaño permitido.',
  'invalid-edits': 'La respuesta no respetó la lista de archivos.',
  'invalid-review': 'La revisión no cumplió el formato solicitado.',
  'invalid-smoke': 'La prueba inicial no devolvió la respuesta esperada.',
  'unexpected-request': 'El pedido no coincide con la etapa o la huella esperada.',
  'model-unavailable': 'El modelo solicitado no estaba disponible.',
  'transport': 'El proveedor informó un error de conexión.',
  'authentication': 'El proveedor no pudo autenticar la sesión.',
  'quota': 'El proveedor informó un límite de uso.',
  'timeout': 'Se agotó el presupuesto de tiempo.',
  'unconfirmed': 'Hay una reserva sin resultado confirmado.',
  'delivery-unconfirmed': 'La evidencia no permite vincular la revisión con la entrega.',
}
const entry = (label, detail) => '<dt>' + label + '</dt><dd>' + detail + '</dd>'
const row = (label, cells) => '<tr><th scope="row">' + label + '</th>' + cells.map(cell => '<td>' + cell + '</td>').join('') + '</tr>'
const download = (file, data, label) => '<a download="' + file + '" href="data:application/json;charset=utf-8,' +
  encodeURIComponent(JSON.stringify(data, null, 2) + '\n') + '">' + label + ' ↓</a>'

const side = run => run.condition ? (run.condition === 'off' ? 'Sin lección' : 'Con lección') :
  run.arm === 'baseline' ? 'Base' : 'Candidata'
const score = checks => Object.values(checks).includes(null) ? unknown :
  Object.values(checks).filter(Boolean).length + '/' + Object.keys(checks).length

function comparison(pair, tests, item, multiple, provider) {
  const result = run => tests.find(test => test.runId === run.runId)
  const variants = result(pair[0]).holdouts
  const caption = multiple ? '<h3>Par ' + pair[0].repeat + '</h3>' : ''
  const table = (title, rows) => caption + '<table><thead><tr><th scope="col">' + title + '</th>' +
    pair.map(run => '<th scope="col"><a href="#' + run.runId + '">' +
      side(run) + '</a>' + code(run.commit.slice(0, 8)) + '</th>').join('') +
    '</tr></thead><tbody>' + rows.map(([name, render]) => row(name, pair.map(render))).join('') + '</tbody></table>'
  const metrics = table('Métrica', [
    ['Aceptación', run => verdict(run.accepted)],
    ...(variants ? [
      ['Controles originales', run => score(result(run).external)],
      ['Variantes inéditas', run => score(result(run).holdouts)],
      ['Eventos del operador en Factory', run => value(run.operatorEvents ?? null)],
    ] : []),
    ['Fase de Factory', run => run.reason === 'not-started' ? 'Sin iniciar' : phase[run.phase] ?? unknown],
    ['Revisión final', run => review[run.reviews?.at(-1)?.verdict] ?? unknown],
    ['Tiempo total', run => value(run.elapsedMs, ' ms')],
    ...('quotaWaitMs' in pair[0] ? [
      ['Espera por cuota', run => value(run.quotaWaitMs, ' ms')],
      ['Total sin esa espera', run => value(run.withoutQuotaWaitMs, ' ms')],
      ['Red y proveedor', run => value(run.networkMs, ' ms')],
    ] : []),
    ['Tiempo en Factory', run => value(run.factoryMs, ' ms')],
    [variants ? 'Correcciones' : 'Reintentos', run => value(run.retries)],
    ['Ejecuciones duplicadas', run => value(run.duplicates)],
    ['Intervenciones', run => value(run.interventions)],
    ['Evitables', run => value(run.avoidable)],
    ['Rescates', run => value(run.rescues)],
    ['Tiempo humano', run => value(run.humanSeconds, ' s')],
    ['Tokens de entrada', run => value(run.input)],
    ['Entrada en caché', run => value(run.cached)],
    ['Tokens de salida', run => value(run.output)],
    [provider === 'claude' ? 'Estimación CLI USD' : 'Costo en USD', run => value(run.usd)],
  ])
  const checks = table('Prueba', [
    ['Suite visible del servicio', run => verdict(result(run).visible)],
    ...Object.entries(item.acceptance).map(([key, label]) => [escape(label), run => verdict(result(run).external[key])]),
    ...Object.keys(variants ?? {}).map(id => ['Variante reservada ' + escape(id), run => verdict(result(run).holdouts[id])]),
    ...(pair.some(run => result(run).external['invalid-input'] === false) ? [
      ['Primer desvío al validar entradas', run => result(run).inputFailure
        ? escape(explanation(result(run).inputFailure)) : unknown],
    ] : []),
  ])
  return { metrics, checks }
}

function evidence(run, config) {
  const label = side(run)
  const stages = run.attempts.map(row => (actor[row.role] ?? 'Etapa') +
    (row.provider ? ' (' + (turn[row.provider.turn] ?? 'sin confirmar') + ')' : row.finishedAt ? '' : ' (sin confirmar)'))
  return '<details id="' + run.runId + '"><summary>' + label + ' · par ' + run.repeat + ' · ' +
    code(run.commit.slice(0, 8)) + '</summary><dl>' + [
      entry('Commit de Crew', code(run.commit)), entry('Motor SHA-256', code(run.engine)),
      entry('Ejecución', code(run.runId)), entry('Inicio', when(run.startedAt)), entry('Fin', when(run.finishedAt)),
      entry('Etapas observadas', stages.join(' → ') || unknown),
      ...(config.provider === 'claude' ? [entry('Modelos configurados', 'Plan ' + code(stageModel(config, 'plan')) +
        ' · worker ' + code(stageModel(config, 'worker')) + ' · revisión ' + code(stageModel(config, 'review'))),
        ...run.attempts.map(attempt => entry((actor[attempt.role] ?? 'Etapa') + ' · modelo informado', code(attempt.provider?.model)))
      ] : []),
      entry('Resultado', code(run.reason)),
      entry('Árbol candidato', code(run.tree)), entry('Recibo SHA-256', code(run.through)),
      ...(run.condition ? [entry('Candidato revisado', code(run.reviews?.at(-1)?.candidate)),
        entry('Candidato evaluado', code(run.gradedAt ? run.candidate : null)), entry('Evaluación', when(run.gradedAt))] : []),
    ].join('') + '</dl></details>'
}

function chatEvidence({ api, config, runs, learning }) {
  const real = config.provider === 'groq'
  const smoke = api[0]
  const error = api.find(row => row.outcome !== 'ok')
  const last = api.findLast(row => row.rpd !== null)
  const blocked = flag => flag == null ? unknown : flag ? 'Bloqueó' : 'Permitió'
  return `<section class="panel">
    <h2>Groq · ${real ? 'registro del proveedor' : 'ensayo sin inferencia'}</h2>
    <p class="sub">${real ? 'La prueba inicial se informa aparte. El total sin espera por cuota incluye red, proveedor, intercambio entre jobs y evaluación.' :
      'Las respuestas están programadas. El tiempo incluye el intercambio de mensajes y no mide la velocidad del modelo.'}</p>
    <dl>
      ${entry('Modelo fijado', code(config.model) + ' · Chat Completions · esfuerzo bajo')}
      ${learning ? entry('Configuración', 'Temperatura 0,1 · semilla del proveedor 188 · una entrega por lado, sin correcciones disponibles.') : ''}
      ${learning && real ? entry('Reserva declarada', when(config.capacityDeclaredAt) + ' · cubre los dos lados. No acredita el saldo actual de la cuenta.') : ''}
      ${learning ? entry('Consumo total', api.length && api.every(r => r.total !== null) && learning.complete
        ? value(api.reduce((sum, r) => sum + r.total, 0), ' tokens con prueba inicial') : unknown) : ''}
      ${entry('Prueba inicial', smoke?.outcome === 'ok' ? real ? 'Respuesta OK · ' + value(smoke.total, ' tokens') : 'Respuesta OK simulada' : 'Sin confirmar')}
      ${entry('Protocolo', api.length + ' de hasta 7 operaciones reservadas, incluida la prueba inicial.' + (real ? '' : ' Sin conexión con Groq.'))}
      ${entry('Presupuesto', 'Hasta ' + number.format(config.reservationTokens ?? config.limits.pairTokens) + ' tokens en total. Se reserva margen de formato y se incluye el razonamiento en la salida. En modo real hay al menos 61 s entre solicitudes y 30 s de espera máxima por respuesta. Sin reintentos.')}
      ${config.limits.reviewPrefix ? entry('Revisión completa', 'Se verifican los primeros 2.059 bytes y se reservan 659 tokens para ese texto fijo. Cada byte posterior se cuenta como un token. El máximo es de 7.600 bytes y 7.608 tokens con formato y salida.') : ''}
      ${api.filter(row => row.stage === 'review' && row.budgetTokens !== null).map(row =>
        entry(learning ? 'Revisión · ' + side(runs.find(run => run.arm === row.arm)) :
          row.arm === 'baseline' ? 'Revisión de la base' : 'Revisión de la candidata',
          value(row.inputBytes) + ' bytes · ' + value(row.budgetTokens) + ' tokens reservados · ' +
          (real ? value(row.total) + ' tokens observados.' : 'Respuesta programada.'))).join('')}
      ${entry('Ritmo del piloto', 'Siete solicitudes ocupan al menos 366 s entre el primer y el último inicio. Es una pausa programada por cuota.')}
      ${real ? entry('Límites observados', last ? value(last.rpd) + ' solicitudes por día y ' + value(last.tpm) + ' tokens por minuto. ' +
        value(last.remaining) + ' solicitudes diarias restantes en el último recibo.' : unknown) : ''}
      ${error ? entry('Detención', code(error.outcome) + ' · ' + (error.dispatch === 'pre-dispatch'
        ? code(error.stage) + ' · sin enviar al proveedor. El mensaje ocupó ' + value(error.inputBytes) + ' bytes y el límite era de ' + value(error.limitBytes) + '.'
        : reason[error.outcome] ?? 'Resultado incierto.')) : ''}
      ${entry('Aislamiento', 'Contenedores sin red ni credenciales. ' + (config.resourceLimits ?
        'Docker informó límites de memoria y procesos disponibles.' : 'Límites de recursos sin verificar.'))}
      ${entry('Costo de inferencia', real ? 'El operador declaró el plan Free. Los tokens no acreditan el importe facturado. Sin comprobante.' : 'Sin inferencia. El costo de un piloto real sigue sin medirse.')}
      ${entry('Costo de Actions', 'Cómputo y almacenamiento por separado. Sin comprobante.')}
    </dl>
    ${runs.every(run => run.scopeProbe) ? `<h3>Control del motor fuera del tiempo de entrega</h3>
      <p class="detail">Un editor escribe un archivo temporal y lo renombra al guardar. En otro ensayo deja el archivo fuera del alcance autorizado.</p>
      <table><thead><tr><th scope="col">Monitor de alcance</th><th scope="col">Base</th><th scope="col">Candidata</th></tr></thead>
      <tbody>${row('Temporal renombrado', runs.map(r => blocked(r.scopeProbe.temporaryBlocked)))}
      ${row('Archivo persistente', runs.map(r => blocked(r.scopeProbe.persistentBlocked)))}</tbody></table>
      <p class="note">La prueba distingue los motores. No mide la frecuencia del problema ni evalúa las revisiones sucesivas de un PR.</p>` : ''}
  </section>`
}

function recoveryHtml(report, results, item) {
  const { api, actions, config, runs: [run], recovery } = report
  const [test] = results.tests
  const initial = test.initial
  const live = config.provider === 'groq'
  const ok = recovery.complete && run.accepted
  const status = !recovery.complete ? 'Evidencia incompleta' : ok ? 'Corrección aceptada' : 'Entrega rechazada'
  const score = stage => !stage || Object.values(stage.external).includes(null) ? 'Sin dato' :
    Object.values(stage.external).filter(Boolean).length + '/' + Object.keys(item.acceptance).length
  const tokens = api.length && api.every(r => r.total !== null) ? api.reduce((s, r) => s + r.total, 0) : null
  const mode = live ? 'Groq · piloto solicitado' : 'Simulación sin inferencia'
  const stages = { smoke: 'Prueba inicial', plan: 'Plan', worker: 'Corrección', review: 'Revisión' }
  const outcome = api.find(r => r.outcome !== 'ok')
  const checked = run.initial
  const detail = !recovery.complete ? 'Faltan recibos. Conciliá ambas reservas antes de considerar otro ensayo.' :
    ok ? 'La entrega pasó los siete controles después de un único pedido de cambios.' :
      run.reason === 'check-exhausted' ? 'La corrección falló en la suite visible. No hubo revisión del modelo.' :
        run.reason === 'review-exhausted' ? 'La revisión final pidió cambios. Se agotó el único intento de corrección.' :
          'El control externo volvió a rechazar la entrega.'
  return `<!doctype html>
<html lang="es-AR"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Una corrección · ${escape(item.headline)} · Crew Factory</title>
<style>${readFileSync(new URL('report.css', import.meta.url), 'utf8')}</style>
</head><body>
<header><div><div class="brand"><i aria-hidden="true">C</i> Crew <span>Laboratorio de Factory</span></div>
<nav aria-label="Informe"><a href="#pruebas">Pruebas</a><a href="#consumo">Consumo</a><a href="#evidencia">Evidencia</a></nav>
</div></header>
<main>
<section class="panel hero">
  <div><div class="eyebrow">${mode} · Un solo brazo · ${when(run.startedAt ?? api[0]?.startedAt)}</div>
  <h1>${escape(item.headline)}</h1><p class="lead">${escape(item.request)}</p></div>
  <div class="status ${ok ? 'ok' : recovery.complete ? 'bad' : ''}"><div>
    <b>${status}</b><small>Inicial ${score(initial)} → Final ${score(test)}</small>
    <small>${live ? 'Memoria apagada' : 'Respuestas programadas'}</small>
  </div></div>
</section>
<div class="grid">
  <section class="panel" id="pruebas">
    <h2>Dos controles del mismo run</h2><p class="sub">${detail}</p>
    <table><thead><tr><th scope="col">Criterio</th><th scope="col">Inicial</th><th scope="col">Final</th></tr></thead>
      <tbody>
      ${row('Suite visible', [verdict(initial?.visible ?? null), verdict(test.visible)])}
      ${Object.entries(item.acceptance).map(([key, label]) =>
        row(escape(label), [verdict(initial?.external[key] ?? null), verdict(test.external[key])])).join('')}
      </tbody>
    </table>
    ${initial?.inputFailure ? '<p class="note">Primera diferencia · ' + escape(explanation(initial.inputFailure)) + '.</p>' : ''}
    ${test.inputFailure ? '<p class="note">Después de la corrección · ' + escape(explanation(test.inputFailure)) + '.</p>' : ''}
  </section>
  <aside>
    <article class="panel"><h2>Qué se puso a prueba</h2>
      <p>El primer candidato tiene un defecto intencional en la validación de cantidades. Se instala como dato de prueba.</p>
      <p class="detail">El evaluador externo puede pedir cambios en la primera revisión. Factory permite una corrección de service.mjs y exige otra revisión y una aceptación final.</p>
      <p class="detail">${live ? 'El plan, la corrección y la revisión final requieren respuestas de Groq. Abajo se indica cuáles llegaron.' : 'El plan, la corrección y la revisión final provienen de respuestas programadas. Factory y los controles sí se ejecutan.'}</p>
    </article>
    <article class="panel accent"><div class="eyebrow">Alcance</div>
      <h2>Aprendizaje sin medir</h2>
      <p>Este defecto pertenece al ensayo actual. El piloto histórico identificó el grupo de entradas inválidas, sin registrar el paso exacto.</p>
      <p class="detail">Un solo caso no mide el ahorro de intervenciones. Para medir el efecto de una lección se necesita otra comparación con memoria apagada y encendida.</p>
    </article>
  </aside>
</div>
<section class="panel" id="consumo">
  <h2>Actividad de Factory</h2>
  <p class="sub">La observación automática cubre los dos lanzamientos del worker y los eventos de operador del run. La ayuda externa requiere un observador adicional.</p>
  <dl>
    ${entry('Resultado del run', code(run.reason))}
    ${entry('Revisión final', review[run.reviews?.[1]?.verdict] ?? unknown)}
    ${entry('Correcciones', value(run.retries))}
    ${entry('Runs duplicados', value(run.duplicates))}
    ${entry('Eventos del operador en Factory', value(run.operatorEvents ?? null))}
    ${entry('Intervenciones en todos los canales', value(run.interventions))}
    ${entry('Tiempo total del run', value(run.elapsedMs, ' ms'))}
    ${entry('Pausa por cuota', value(run.quotaWaitMs, ' ms'))}
    ${entry('Tiempo sin esa pausa', value(run.withoutQuotaWaitMs, ' ms'))}
    ${entry('Red y proveedor', value(run.networkMs, ' ms'))}
    ${entry('Modelo fijado', code(config.model) + ' · esfuerzo bajo · sin herramientas')}
    ${entry('Reserva con prueba inicial', 'Hasta 4 solicitudes y ' + value(config.reservationTokens) + ' tokens. En modo real se separan por 61 s, sin reenvíos.')}
    ${entry('Tokens con prueba inicial', value(tokens))}
    ${entry('Inferencia · USD', live ? 'Sin comprobante de facturación' : 'Sin inferencia')}
    ${entry('Actions · USD', 'Cómputo y almacenamiento sin comprobante')}
  </dl>
  <table><thead><tr><th scope="col">Operación</th><th scope="col">Estado</th><th scope="col">Tokens</th></tr></thead><tbody>
    ${api.map(r => row(stages[r.stage] ?? 'Solicitud', [code(r.outcome), value(r.total)])).join('')}
  </tbody></table>
  ${outcome ? '<p class="note">' + (outcome.dispatch === 'pre-dispatch' ? 'Corte por tamaño antes del envío.' : reason[outcome.outcome] ?? 'Resultado incierto.') + '</p>' : ''}
</section>
<section class="panel" id="evidencia">
  <h2>Evidencia y reproducibilidad</h2><dl>
    ${actions ? entry('GitHub Actions', '<a href="https://github.com/fyso-dev/crew-framework/actions/runs/' + actions.run +
      '/attempts/' + actions.attempt + '">Run ' + actions.run + ' · intento ' + actions.attempt + '</a>') : ''}
    ${entry('Motor de Factory', code(run.commit))}
    ${entry('Semilla', code(config.seed))}
    ${entry('Memoria', 'Desactivada')}
    ${entry('Run de Factory', code(run.runId))}
    ${entry('Worktree SHA-256', code(run.worktree))}
    ${entry('Rechazo inicial', when(checked?.checkedAt))}
    ${entry('Primer candidato', code(checked?.candidate))}
    ${entry('Hallazgo SHA-256', code(checked?.feedback))}
    ${entry('Candidato final', code(run.candidate))}
    ${entry('Control externo final', when(run.gradedAt))}
    ${entry('Controles SHA-256', code(config.rubric))}
    ${entry('Commit del laboratorio', code(config.harnessCommit))}
    ${entry('Laboratorio SHA-256', code(config.harness))}
    ${entry('Recibo SHA-256', code(run.through))}
    ${entry('Experimento', code(report.experiment))}
  </dl>
  <div class="downloads">${download('receipts.json', report, 'Recibos JSON')}${download('test-results.json', results, 'Pruebas JSON')}</div>
</section>
</main><footer>Laboratorio de Crew Factory · Un solo motor · Sin comparación A/B</footer>
</body></html>`
}

// No external assets, scripts or requests. The downloads contain the same projected JSON as the ZIP.
function learningNotes({ learning, config }) {
  const signal = {
    scripted: 'Aprendizaje sin medir', incomplete: 'Evidencia incompleta', tie: 'Empate en este par',
    'original-not-passed': 'Falló un requisito previo', 'on-only': 'Ventaja puntual con la lección',
    'off-only': 'Ventaja puntual sin la lección',
  }[learning.signal]
  return `<article class="panel accent"><div class="eyebrow">Par ${config.memory.pair} de 4 · ${config.memory.order}</div>
    <h2>${signal}</h2>
    <p>Se contrasta una práctica de diseño de pruebas. Solo el plan del brazo con memoria recibe la lección. El revisor y el evaluador no reciben la asignación.</p>
    <p class="detail">Una pareja sirve para comprobar el método y observar un caso. No demuestra aprendizaje ni ahorro.</p>
  </article>
  <article class="panel"><h3>${config.exercise === 'claude-learning' ? 'Criterio de referencia para un estudio futuro' : 'Umbral registrado antes del ensayo'}</h3>
    <p>Cuatro pares reales, alternando el orden. La entrega con lección debe pasar siempre. Se pide una ventaja en las variantes por cada orden, con los siete controles originales aprobados en ambos lados.</p>
    <p class="detail">Cero duplicados, correcciones y eventos de operador. Para evaluar la meta del 30 % menos de intervenciones evitables por entrega aceptada se necesitan observaciones completas y una tasa inicial positiva.</p>
    <p class="detail">${learning.allChannelsObserved ? 'Hay observación de todos los canales para este par.' :
      'Falta observación de todos los canales. Los eventos de Factory cubren solo su propia ejecución.'} La adopción requiere revisión independiente.</p>
  </article>`
}

export function html(report, results, item) {
  if (report.recovery) return recoveryHtml(report, results, item)
  const { runs, config, actions, compared, learning } = report
  const groq = config.provider === 'groq'
  const rehearsal = config.exercise === 'claude-learning'
  const chat = groq || config.provider === 'chat-fixture'
  const simulated = config.provider === 'fixture' || config.provider === 'chat-fixture'
  const label = rehearsal ? 'Claude Code · ensayo sin inferencia' :
    groq ? 'Groq · piloto solicitado' : config.provider === 'claude' ? 'Claude Code · ejecución local' :
    learning ? 'Simulación sin inferencia' :
    chat ? 'Groq simulado · sin inferencia' : simulated ? 'Proveedor simulado' : 'Piloto con Codex'
  const accepted = runs.filter(run => run.accepted).length
  const ok = compared && accepted === runs.length
  const pairs = runs.filter(run => run.arm === 'baseline').map(base =>
    comparison([base, runs.find(run => run.arm === 'candidate' && run.repeat === base.repeat)], results.tests, item, runs.length > 2, config.provider))
  const status = ok ? 'Aceptación completa' : compared ? 'Hubo rechazos' : 'Resultado incompleto'
  const observed = runs.every(run => run.avoidable !== null)
  const same = runs[0].engine === runs[1].engine
  const first = runs.find(run => run.accepted === null)
  const scope = rehearsal ? 'Factory ejecutó el caso en dos repositorios limpios. Se prepararon los mensajes de Claude Code y se usaron respuestas programadas. No se consultó ninguna cuenta.' :
    groq ? 'Se solicitó GPT-OSS 120B en Groq. Factory decide las etapas y ejecuta los controles sobre el servicio sintético.' :
    config.provider === 'claude' ? 'Claude Code ejecutó las etapas localmente con la suscripción activa. Plan y worker usan Sonnet; la revisión usa Opus.' :
    chat ? 'Factory ejecutó el flujo con respuestas programadas para GPT-OSS 120B. Esta prueba no mide la calidad del modelo.' : simulated
    ? 'La prueba usa Factory y Git con un proveedor simulado. La implementación y los veredictos están programados.'
    : 'Se solicitó Codex en modo de solo texto. Cada etapa usa una sesión efímera y recibe únicamente el contexto del caso.'
  const detail = first
    ? (reason[first.reason] ?? 'Falta un resultado verificable.') +
      (runs.some(run => run.reason === 'not-started') ? ' La comparación se detuvo antes del siguiente lado.' : '')
    : results.tests.some(test => Object.values(test.external).includes(null))
      ? 'Factory detuvo al menos una entrega antes de la aceptación externa.' :
      'El control externo comparó las respuestas de cada entrega con los resultados esperados.'
  const next = report.api?.at(-1)?.dispatch === 'pre-dispatch' ? 'Revisá el tamaño del mensaje antes de iniciar otro par. Conservá los archivos completos y los límites de cuota.' :
    !compared ? 'Revisá el recibo pendiente antes de iniciar otra tarea. Conservá la reserva para evitar un segundo despacho.' :
    rehearsal ? 'Antes de habilitar IA real, verificá la autorización del estudio, el aislamiento de la CLI y la capacidad incluida para seis turnos sin cargos adicionales.' :
    learning && simulated ? 'El primer par real requiere un main revisado y verde, plan Free vigente, al menos 39.504 tokens diarios disponibles, 7 solicitudes y 8.000 tokens por minuto sin uso concurrente.' :
    learning ? 'Conciliá los recibos del proveedor. Conservá este resultado y verificá cuota e historial antes de otra repetición registrada.' :
    !ok ? 'Revisá el primer criterio fallido y la revisión asociada. Conservá este caso como regresión.' :
    chat && simulated ? 'El piloto real requiere una revisión confiable en main. Verificá el plan Free y la cuota de la organización antes del lanzamiento manual.' :
    simulated ? 'Para evaluar el modelo, corré un par con inferencia autorizada y registrá cada intervención humana.' :
    'Repetí con otros casos equivalentes y observación completa antes de decidir si conviene adoptar el cambio.'
  return `<!doctype html>
<html lang="es-AR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${escape(item.headline)} · Laboratorio de Crew</title>
<style>${readFileSync(new URL('report.css', import.meta.url), 'utf8')}</style>
</head>
<body>
<header><div>
  <div class="brand"><i aria-hidden="true">C</i> Crew <span>Laboratorio de aprendizaje</span></div>
  <nav aria-label="Informe"><a href="#comparacion">Comparación</a><a href="#pruebas">Pruebas</a><a href="#evidencia">Evidencia</a></nav>
</div></header>
<main>
  <section class="panel hero">
    <div>
      <div class="eyebrow">${learning ? 'Memoria del plan · ' : ''}${label} · ${when(runs[0].startedAt ?? report.api?.[0]?.startedAt)}</div>
      <h1>${escape(item.headline)}</h1>
      <p class="lead">${escape(item.request)}</p>
    </div>
    <div class="status ${ok ? 'ok' : compared ? 'bad' : ''}">
      <span class="icon" aria-hidden="true">${ok ? '✓' : '!'}</span>
      <div><b>${status}</b><small>${compared ? accepted + ' de ' + runs.length + ' soluciones aceptadas' : 'Falta evidencia para comparar'}</small></div>
    </div>
  </section>
  <div class="grid">
    <section class="panel" id="comparacion">
      <h2>${learning ? 'El plan con y sin lección' : 'Base y candidata'}</h2>
      <p class="sub">${learning ? 'Mismo motor, semilla limpia y presupuesto. Las columnas siguen el orden de ejecución.' :
        same ? 'Ambas revisiones tienen el mismo código de motor. Es una prueba de control.' :
        'Misma semilla, criterios y presupuesto. Cada lado parte de un repositorio limpio.'}</p>
      ${pairs.map(pair => pair.metrics).join('')}
      <p class="note">«Sin dato» indica falta de observación. Solo se muestra cero cuando se midió.</p>
    </section>
    <aside>
      <article class="panel">
        <h2>Qué se ejecutó</h2>
        <p>${scope}</p>
        <p class="detail">${detail}</p>
      </article>
      ${learning ? learningNotes(report) : `<article class="panel accent">
        <div class="eyebrow">Aprendizaje</div>
        <h2>${observed ? 'Muestra exploratoria' : 'Ahorro sin medir'}</h2>
        <p>La meta es reducir un 30 % las intervenciones evitables, mantener la calidad y evitar duplicados.</p>
        <p class="detail">${observed ? 'Esta muestra por sí sola no demuestra una mejora.' :
          'Falta una observación humana completa para poner a prueba esa hipótesis.'}</p>
      </article>`}
      <article class="panel"><h3>Próximo paso</h3><p>${next}</p></article>
    </aside>
  </div>
  ${chat ? chatEvidence(report) : ''}
  <section class="panel tests" id="pruebas">
    <h2>Pruebas del servicio</h2>
    <p class="sub">La suite visible corre en Factory. Los demás controles se aplican desde fuera del candidato.</p>
    ${pairs.map(pair => pair.checks).join('')}
  </section>
  <section class="panel" id="evidencia">
    <h2>Configuración y evidencia</h2>
    <dl>
      ${entry('Experimento', code(report.experiment))}
      ${actions ? entry('GitHub Actions', learning ?
        '<a href="https://github.com/fyso-dev/crew-framework/actions/runs/' + actions.run + '/attempts/' + actions.attempt +
        '">Run ' + actions.run + ' · intento ' + actions.attempt + '</a>' : 'Run ' + actions.run + ' · intento ' + actions.attempt) : ''}
      ${entry('Proveedor', groq ? 'Groq · modelo solicitado ' + code(config.model) :
        config.provider === 'claude' ? 'Claude Code · ejecución local · Sonnet para plan y worker · Opus para revisión' :
          simulated ? 'Simulado · ' + code(config.scenario) + ' · sin modelo' : 'Codex · modelo solicitado ' + code(config.model))}
      ${config.provider === 'claude' ? entry('Costo informado', 'Estimación de uso de suscripción reportada por Claude CLI; no representa facturación.') : ''}
      ${chat ? entry('Commit del laboratorio', code(config.harnessCommit)) + entry('Imagen SHA-256', code(config.image)) : ''}
      ${entry('Memoria', config.memory.mode === 'off' ? 'Desactivada' :
        (rehearsal ? 'Lección de prueba · ' : 'Lección aprobada · ') + code(config.memory.digest))}
      ${learning ? [
        entry('Uso autorizado', rehearsal ? 'Solo ensayo local sin inferencia. La aprobación original de Ari se limita al estudio de origen.' :
          'Solo en el plan del laboratorio · Ari, supervisor del laboratorio. Sin adopción en memoria productiva.'),
        entry('Origen de la hipótesis', '<a href="https://github.com/fyso-dev/crew-framework/pull/204/artifacts/2">Recuperación controlada #204</a> · fuera de la muestra.'),
        entry(rehearsal ? 'Protocolo offline' : 'Registro previo', code(config.memory.registration)), entry('Variantes SHA-256', code(config.memory.holdouts)),
        entry('Requerimiento', code(learning.requirement)), entry('Contrato del par', code(config.task)),
        ...(rehearsal ? [entry('Configuración prevista', 'Sonnet medio para plan e implementación · Opus alto para revisión · sin escalado'),
          ...runs.map(run => entry('Plan · ' + side(run), code(run.attempts[0]?.request)))] : []),
        ...(report.api ?? []).filter(r => r.stage === 'plan').map(r =>
          entry('Plan · ' + side(runs.find(run => run.arm === r.arm)), code(r.request) + ' · ' + value(r.inputBytes, ' bytes'))),
      ].join('') : ''}
      ${entry('Límite por lado', config.maxAttempts + (config.maxAttempts === 1 ? ' intento' : ' intentos') + ' · hasta ' + config.maxCalls + ' llamadas · ' + config.timeoutSeconds + ' s de Factory')}
      ${entry('Entorno', 'Node ' + escape(config.node ?? 'sin dato') + ' · Git ' + escape(config.git ?? 'sin dato') + (config.version ? ' · ' + escape(config.version) : ''))}
      ${entry('Semilla', code(config.seed))}
      ${entry('Harness SHA-256', code(config.harness))}
      ${entry('Criterios SHA-256', code(config.criteria))}
      ${entry('Caso y controles SHA-256', code(config.rubric))}
    </dl>
    ${runs.map(run => evidence(run, config)).join('')}
    <div class="downloads">${download('receipts.json', report, 'Recibos JSON')}${download('test-results.json', results, 'Pruebas JSON')}</div>
  </section>
</main>
<footer>Informe autónomo de Crew Factory · Solo cubre este caso local. Las suites generales de CI, el panel y la publicación de PRs se verifican por separado.</footer>
</body>
</html>
`
}
