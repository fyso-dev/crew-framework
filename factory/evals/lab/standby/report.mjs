import { readFileSync } from 'node:fs'

const css = readFileSync(new URL('../report.css', import.meta.url), 'utf8')
const state = {
  'catalog-verified': 'Catálogo verificado',
  'catalog-partial': 'Catálogo incompleto',
  'smoke-verified': 'Conexión de inferencia verificada',
  'credential-format': 'Configuración ausente o inválida',
  'access-denied': 'Acceso denegado',
  'rate-limited': 'Límite del proveedor',
  'http-error': 'Error HTTP',
  'invalid-response': 'Metadatos sin confirmar',
  'size-limit': 'Respuesta demasiado grande',
  'transport': 'Fallo de conexión',
  'timeout': 'Tiempo agotado',
  'quota-expired': 'Confirmación de cuota vencida',
  'reply-unconfirmed': 'Respuesta sin confirmar',
  'usage-unconfirmed': 'Uso sin confirmar',
  'unconfirmed': 'Resultado sin confirmar',
}
const probe = {
  'not-requested': 'Solo lectura. Sin solicitudes de inferencia.',
  'not-sent': 'El control previo detuvo la prueba antes del envío.',
  'unconfirmed': 'Hay una reserva sin validación concluyente. No reenvíes la solicitud.',
  'verified': 'Una respuesta sintética válida. Falta validar un par de Factory por separado.',
}
const operation = { catalog: 'Catálogo', schema: 'Esquema', smoke: 'Prueba mínima' }
const status = x => x === null ? 'Sin dato' : x ? 'Presente' : 'Sin coincidencia'
const contract = x => x === 'declared' ? 'Mensajes, límite de salida de 128 tokens y formato JSON declarados' : 'Contrato sin confirmar'

// Only the typed diagnostic produced in this process reaches the renderer.
// No server messages, headers, identifiers, response contents or raw logs.
export function report(row) {
  const link = 'https://github.com/fyso-dev/crew-framework/actions/runs/' + row.run
  const title = state[row.outcome]
  const summary = probe[row.inference]
  const good = ['catalog-verified', 'smoke-verified'].includes(row.outcome)
  const usage = row.usage ? row.usage.input + ' de entrada y ' + row.usage.output + ' de salida, ' +
    row.usage.total + ' en total' : 'Sin dato'
  const quota = row.plan ? 'El operador declaró Free y al menos 100 neuronas disponibles para esta prueba.' :
    'Plan y saldo de la cuenta sin verificar.'
  const next = row.inference === 'unconfirmed' ? 'Conservá la reserva y conciliá el historial de la cuenta antes de continuar.' :
    row.inference === 'verified' ? 'Cualquier comparación con este proveedor necesita una identidad nueva y la misma configuración en ambos motores.' :
    'Antes de inferir, comprobá en Workers AI el plan Free, la cuota del día y el historial de esta cuenta. El catálogo no acredita disponibilidad para inferir.'
  const lines = row.models.map(item => item.model + ' · ' + status(item.listed) + ' · ' + contract(item.contract))
  const requests = row.requests.map(x => operation[x.operation] + ' · ' + x.model + ' · ' +
    (x.http === null ? 'Sin estado HTTP' : 'HTTP ' + x.http))
  const markdown = [
    '## Respaldo de Factory · Workers AI', '', '**' + title + '**. ' + summary, '',
    ...lines.map(line => '- ' + line), '', quota, 'Tokens · ' + usage + '.',
    'Consumo de neuronas y montos de inferencia y Actions sin comprobante.', '', next, '',
    '[Run ' + row.run + '](' + link + ') · intento 1 · SHA ' + row.commit, '',
  ].join('\n')
  const receipt = encodeURIComponent(JSON.stringify(row, null, 2) + '\n')
  const html = `<!doctype html>
<html lang="es-AR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${title} · Crew Factory</title><style>${css}
main,li,code,dd{overflow-wrap:anywhere}.list{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px}
.list p+p{margin-top:10px}.note{max-width:none}@media(max-width:700px){.list{grid-template-columns:1fr}}
</style></head><body>
<header><div><div class="brand"><i>C</i> Crew <span>Laboratorio de Factory</span></div>
<a href="${link}">Ejecución ${row.run} ↗</a></div></header>
<main><section class="panel hero"><div><div class="eyebrow">Workers AI · ${row.startedAt.slice(0, 19).replace('T', ' ')} UTC</div>
<h1>Conexión de respaldo</h1><p class="lead">${summary}</p></div>
<div class="status ${good ? 'ok' : ''}"><b>${title}</b></div></section>
<section class="list">${row.models.map((item, i) =>
    `<article class="panel"><h2>${i ? 'Alternativa de razonamiento' : 'Mismo modelo nominal'}</h2>
<p><code>${item.model}</code></p><p>${status(item.listed)} · ${contract(item.contract)}.</p></article>`).join('')}</section>
<section class="panel"><h2>Qué queda por verificar</h2><p>${next}</p>
<p class="note">La selección se fija antes de cada par. Esta prueba de conexión no ejecuta la tarea de inventario, mide la calidad del modelo ni cambia el proveedor de otra ejecución.</p></section>
<section class="panel"><h2>Uso y alcance</h2><dl><dt>Cuenta</dt><dd>${quota}</dd>
<dt>Cuota publicada</dt><dd>10.000 neuronas diarias incluidas. En Workers Paid se factura el excedente.</dd>
<dt>Tokens de la prueba</dt><dd>${usage}</dd>
<dt>Neuronas y costo</dt><dd>Sin comprobante de consumo de neuronas ni importe de inferencia. Cómputo y almacenamiento de Actions por separado, sin dato monetario.</dd>
<dt>Acceso observado</dt><dd>${row.authenticated ? 'La cuenta permitió leer el catálogo.' : 'Sin confirmar.'}</dd>
<dt>Revisión</dt><dd><code>${row.commit}</code> · intento 1</dd></dl></section>
<section class="panel"><h2>Solicitudes registradas</h2>${requests.length ? '<ol>' + requests.map(r => '<li>' + r + '</li>').join('') + '</ol>' : '<p>Sin solicitudes registradas.</p>'}
<div class="downloads"><a href="${link}">Ver en Actions</a><a download="receipt.json" href="data:application/json;charset=utf-8,${receipt}">Recibo JSON ↓</a></div></section>
</main><footer>Crew Factory · Cuenta, credenciales y respuestas excluidas del informe.</footer></body></html>\n`
  return { markdown, html }
}
