import { readFileSync } from 'node:fs'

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
const turn = { started: 'inicio sin cierre', failed: 'fallo informado', completed: 'cierre informado', unconfirmed: 'sin confirmar' }
const reason = {
  'provider-filesystem': 'El proveedor informó un problema de acceso al sistema de archivos.',
  'provider-exit': 'El CLI del proveedor terminó con error. La salida por sí sola no confirma si hubo inferencia.',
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

function comparison(pair, tests, item, multiple) {
  const caption = multiple ? '<h3>Par ' + pair[0].repeat + '</h3>' : ''
  const table = (title, rows) => caption + '<table><thead><tr><th scope="col">' + title + '</th>' +
    pair.map(run => '<th scope="col"><a href="#' + run.runId + '">' +
      (run.arm === 'baseline' ? 'Base' : 'Candidata') + '</a>' + code(run.commit.slice(0, 8)) + '</th>').join('') +
    '</tr></thead><tbody>' + rows.map(([name, render]) => row(name, pair.map(render))).join('') + '</tbody></table>'
  const metrics = table('Métrica', [
    ['Aceptación', run => verdict(run.accepted)],
    ['Fase de Factory', run => run.reason === 'not-started' ? 'Sin iniciar' : phase[run.phase] ?? unknown],
    ['Revisión final', run => review[run.reviews?.at(-1)?.verdict] ?? unknown],
    ['Tiempo total', run => value(run.elapsedMs, ' ms')],
    ['Tiempo en Factory', run => value(run.factoryMs, ' ms')],
    ['Reintentos', run => value(run.retries)],
    ['Ejecuciones duplicadas', run => value(run.duplicates)],
    ['Intervenciones', run => value(run.interventions)],
    ['Evitables', run => value(run.avoidable)],
    ['Rescates', run => value(run.rescues)],
    ['Tiempo humano', run => value(run.humanSeconds, ' s')],
    ['Tokens de entrada', run => value(run.input)],
    ['Entrada en caché', run => value(run.cached)],
    ['Tokens de salida', run => value(run.output)],
    ['Costo en USD', run => value(run.usd)],
  ])
  const result = run => tests.find(test => test.runId === run.runId)
  const checks = table('Prueba', [
    ['Suite visible del servicio', run => verdict(result(run).visible)],
    ...Object.entries(item.acceptance).map(([key, label]) => [escape(label), run => verdict(result(run).external[key])]),
  ])
  return { metrics, checks }
}

function evidence(run) {
  const label = run.arm === 'baseline' ? 'Base' : 'Candidata'
  const stages = run.attempts.map(row => (actor[row.role] ?? 'Etapa') +
    (row.provider ? ' (' + (turn[row.provider.turn] ?? 'sin confirmar') + ')' : row.finishedAt ? '' : ' (sin confirmar)'))
  return '<details id="' + run.runId + '"><summary>' + label + ' · par ' + run.repeat + ' · ' +
    code(run.commit.slice(0, 8)) + '</summary><dl>' + [
      entry('Commit de Crew', code(run.commit)), entry('Motor SHA-256', code(run.engine)),
      entry('Ejecución', code(run.runId)), entry('Inicio', when(run.startedAt)), entry('Fin', when(run.finishedAt)),
      entry('Etapas observadas', stages.join(' → ') || unknown), entry('Resultado', code(run.reason)),
      entry('Árbol candidato', code(run.tree)), entry('Recibo SHA-256', code(run.through)),
    ].join('') + '</dl></details>'
}

// No external assets, scripts or requests. The downloads contain the same projected JSON as the ZIP.
export function html(report, results, item) {
  const { runs, config, actions, compared } = report
  const simulated = config.provider === 'fixture'
  const accepted = runs.filter(run => run.accepted).length
  const ok = compared && accepted === runs.length
  const pairs = runs.filter(run => run.arm === 'baseline').map(base =>
    comparison([base, runs.find(run => run.arm === 'candidate' && run.repeat === base.repeat)], results.tests, item, runs.length > 2))
  const status = ok ? 'Aceptación completa' : compared ? 'Hubo rechazos' : 'Resultado incompleto'
  const observed = runs.every(run => run.avoidable !== null)
  const same = runs[0].engine === runs[1].engine
  const first = runs.find(run => run.accepted === null)
  const scope = simulated
    ? 'La prueba usa Factory y Git con un proveedor simulado. La implementación y los veredictos están programados.'
    : 'Se solicitó Codex en modo de solo texto. Cada etapa usa una sesión efímera y recibe únicamente el contexto del caso.'
  const detail = first
    ? (reason[first.reason] ?? 'Falta un resultado verificable.') +
      (runs.some(run => run.reason === 'not-started') ? ' La comparación se detuvo antes del siguiente lado.' : '')
    : 'El control externo comparó las respuestas de cada entrega con los resultados esperados.'
  const next = !compared ? 'Revisá el recibo pendiente antes de iniciar otra tarea. Conservá la reserva para evitar un segundo despacho.' :
    !ok ? 'Revisá el primer criterio fallido y la revisión asociada. Conservá este caso como regresión.' :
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
      <div class="eyebrow">${simulated ? 'Proveedor simulado' : 'Piloto con Codex'} · ${when(runs[0].startedAt)}</div>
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
      <h2>Base y candidata</h2>
      <p class="sub">${same ? 'Ambas revisiones tienen el mismo código de motor. Es una prueba de control.' :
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
      <article class="panel accent">
        <div class="eyebrow">Aprendizaje</div>
        <h2>${observed ? 'Muestra exploratoria' : 'Ahorro sin medir'}</h2>
        <p>La meta es reducir un 30 % las intervenciones evitables, mantener la calidad y evitar duplicados.</p>
        <p class="detail">${observed ? 'Esta muestra por sí sola no demuestra una mejora.' :
          'Falta una observación humana completa para poner a prueba esa hipótesis.'}</p>
      </article>
      <article class="panel"><h3>Próximo paso</h3><p>${next}</p></article>
    </aside>
  </div>
  <section class="panel tests" id="pruebas">
    <h2>Pruebas del servicio</h2>
    <p class="sub">La suite visible corre en Factory. Los demás controles se aplican desde fuera del candidato.</p>
    ${pairs.map(pair => pair.checks).join('')}
  </section>
  <section class="panel" id="evidencia">
    <h2>Configuración y evidencia</h2>
    <dl>
      ${entry('Experimento', code(report.experiment))}
      ${actions ? entry('GitHub Actions', 'Run ' + actions.run + ' · intento ' + actions.attempt) : ''}
      ${entry('Proveedor', simulated ? 'Simulado · ' + code(config.scenario) + ' · sin modelo' : 'Codex · modelo solicitado ' + code(config.model))}
      ${entry('Memoria', config.memory.mode === 'off' ? 'Desactivada' : 'Lección aprobada · ' + code(config.memory.digest))}
      ${entry('Límite por lado', config.maxAttempts + (config.maxAttempts === 1 ? ' intento' : ' intentos') + ' · hasta ' + config.maxCalls + ' llamadas · ' + config.timeoutSeconds + ' s de Factory')}
      ${entry('Entorno', 'Node ' + escape(config.node ?? 'sin dato') + ' · Git ' + escape(config.git ?? 'sin dato') + (config.version ? ' · ' + escape(config.version) : ''))}
      ${entry('Semilla', code(config.seed))}
      ${entry('Harness SHA-256', code(config.harness))}
      ${entry('Criterios SHA-256', code(config.criteria))}
      ${entry('Caso y controles SHA-256', code(config.rubric))}
    </dl>
    ${runs.map(evidence).join('')}
    <div class="downloads">${download('receipts.json', report, 'Recibos JSON')}${download('test-results.json', results, 'Pruebas JSON')}</div>
  </section>
</main>
<footer>Informe autónomo de Crew Factory · Solo cubre este caso local. Las suites generales de CI, el panel y la publicación de PRs se verifican por separado.</footer>
</body>
</html>
`
}
