const projectStatusPane = document.querySelector('#project-status');
const projectStatusDocument = document.querySelector('#project-status-document');
const projectStatusFeedback = document.querySelector('#project-status-feedback');
const projectStatusUpdated = document.querySelector('#project-status-updated');
const projectStatusRefresh = document.querySelector('#project-status-refresh');

const projectAudit = document.querySelector('#project-audit');
function renderProjectAudit(report) {
  projectAudit.replaceChildren();
  projectAudit.hidden = false;
  const title = element('div', undefined, 'board-toolbar');
  title.append(element('h2', 'Salud del proyecto'));
  projectAudit.append(title);
  const last = report?.lastAttempt;
  if (!last && !report?.snapshot) {
    projectAudit.append(element('p', 'Sin auditoría registrada. Inicia Steward o ejecuta crew audit --record desde la copia de código.', 'muted'));
    return;
  }
  const age = at => {
    const elapsed = Date.now() - Date.parse(at);
    return elapsed < 0 ? 'fecha futura' : elapsed < 60000 ? 'hace menos de un minuto' : elapsed < 3600000
      ? 'hace ' + Math.floor(elapsed/60000) + ' min' : elapsed < 86400000 ? 'hace ' + Math.floor(elapsed/3600000) + ' h'
        : 'hace ' + Math.floor(elapsed/86400000) + ' d';
  };
  const stamp = (label,at,sha) => {
    const info = element('p', label + (at ? ' · ' + flowDate(at) + ' · ' + age(at) : ''), 'audit-meta');
    if (sha) {
      const ref = element('code', sha.slice(0,12));
      ref.title = sha;
      info.append(' · ',ref);
    }
    projectAudit.append(info);
  };
  const states = {clean:'Copia limpia al comprobar',dirty:'Cambios locales',unsupported:'Sin cobertura',unavailable:'No disponible'};
  if (last) {
    const flag = last.expired && last.checkedAt ? ' · Requiere actualización' : '';
    title.append(element('span', states[last.state]+flag, 'pill' + (last.expired || last.state !== 'clean' ? ' warn' : '')));
    stamp('Último intento',last.checkedAt,last.sha);
    if (last.reason) projectAudit.append(element('p', last.message, 'audit-gap'));
  }
  if (!report.snapshot) {
    projectAudit.append(element('p', 'Sin informe completo para esta copia.', 'muted'));
    return;
  }
  const {snapshot,checkedAt,rows,proposals,batches,coverage} = report;
  const historical = last?.state !== 'clean' || last.checkedAt !== checkedAt || report.reportExpired;
  if (historical && last?.state !== 'clean')
    stamp('Última auditoría completa' + (report.reportExpired ? ' · Requiere actualización' : ''),checkedAt,snapshot.sha);
  const same = last?.state !== 'clean' && last?.sha === snapshot.sha;
  projectAudit.append(element('p', (same ? 'Ambos intentos corresponden al mismo commit. ' : '') +
    'Los cambios locales posteriores a la comprobación siguen sin verificar. Actualizar solo vuelve a leer el registro.', 'muted'));
  if (report.bindingChanged)
    projectAudit.append(element('p', 'El commit configurado cambió desde este informe. Vuelve a comprobar la copia.', 'audit-gap'));
  if (report.layout === 'separate')
    projectAudit.append(element('p', 'Código versionado · Configuración, roles y recibos del estado privado vinculado.', 'audit-meta'));
  const where = f => (f.flow ? ' · Flujo ' + f.flow : '') + (f.step ? ' · Etapa ' + f.step : '') + (f.line ? ' · Línea ' + f.line : '');
  if (report.flowCoverage?.total) {
    const f = report.flowCoverage;
    projectAudit.append(element('p', 'Revisión independiente prevista en ' + f.pass + ' de ' + f.total +
      ' flujos · ' + f.gap + ' con rutas sin revisión · ' + f.unknown + ' sin determinar', 'audit-meta'));
  }
  const findings = row => [...row.findings, ...row.runtime.findings];
  const verdicts = {pass:'Cumple',fail:'No cumple',ask:'Por confirmar',skip:'Excepción'};
  if (Number.isInteger(report.met)) {
    const summary = element('div', undefined, 'audit-counts');
    const count = state => rows.filter(row => row.state === state).length;
    summary.append(element('strong', 'Configuración · ' + report.met + ' de ' + rows.length + ' cubiertos'),
      element('span', count('fail') + ' sin cumplir'), element('span', count('ask') + ' por confirmar'),
      element('span', report.onWord + ' por declaración', 'audit-meta'));
    projectAudit.append(summary);
  }
  const gaps = rows.flatMap(r => [...(r.onWord ? [] : r.findings), ...r.runtime.findings].filter(f => f.level === 'gap')).sort((a,b) =>
    a.priority.localeCompare(b.priority) || Number(b.id.startsWith('policy-')) - Number(a.id.startsWith('policy-')));
  for (const f of gaps.slice(0,3)) {
    const note = element('p', undefined, 'audit-gap' + (f.priority === 'P1' ? ' urgent' : ''));
    note.append(element('strong', f.priority + ' · '), f.message + where(f));
    projectAudit.append(note);
  }
  const detail = element('details');
  const own = rows.filter(r => r.own).length;
  detail.append(element('summary', 'Ver criterios y evidencia' + (own ? ' · ' + own + ' del proyecto' : '')));
  detail.append(element('p', 'El informe corresponde a la copia limpia de esa fecha. Una declaración o configuración por sí sola no demuestra ejecución.', 'muted'));
  const evidenceLabels = {unknown:'Sin determinar',gap:'Pendiente',pass:'Evidencia estática'};
  const outcomes = {approved:'Revisión independiente',passed:'QA aprobada',unverified:'Recibo sin verificar',
    'different-head':'Otro HEAD','same-role':'Mismo rol','same-session':'Misma sesión'};
  for (const row of rows) {
    const entry = element('div', undefined, 'audit-row');
    const label = element('div'), body = element('div');
    label.append(element('strong', row.title), element('span', verdicts[row.state] ?? evidenceLabels[row.static],
      'pill' + (row.state === 'fail' || row.state === 'ask' ? ' warn' : '')));
    if (row.onWord) label.append(element('span', 'Por declaración', 'audit-meta'));
    if (row.id === 'self-check' && report.testFiles && Object.keys(report.testFiles).length) {
      const files = Object.entries(report.testFiles).map(([ext,n]) => n.toLocaleString('es-AR') + ' ' + (ext === 'js' ? 'JS/TS' : '.' + ext));
      body.append(element('span','Archivos de prueba detectados · ' + files.join(' · ')));
    }
    if (row.own) body.append(element('span', 'Regla propia · expects · posición ' + row.ordinal, 'audit-meta'));
    if (row.state === 'ask' && !row.own)
      body.append(element('span', 'Consultar al responsable · audit.answers.' + row.id, 'audit-meta'));
    for (const f of findings(row)) body.append(element('span', f.message + where(f)));
    const sources = [...new Set([...row.evidence.map(e => e.source + (e.line ? ':'+e.line : '')), ...findings(row).map(f => f.source)])];
    if (sources.length) body.append(element('span', sources.join(' · '), 'audit-meta'));
    const d = row.declaration;
    if (d) body.append(element('span', d.state === 'invalid' ? 'Declaración inválida' :
      (d.kind === 'skip' ? 'Excepción' : 'Declaración') + ' del propietario · ' + d.on + (d.state === 'expired' ? ' · vencida' : '')));
    const receipts = row.runtime.receipts;
    if (!row.own && row.runtime.state === 'unknown' && (!row.id || ['second-review','self-check'].includes(row.id)))
      body.append(element('span', 'Ejecución sin comprobar', 'muted'));
    for (const r of receipts) body.append(element('span', outcomes[r.outcome] + ' · ' + r.stage + ' · ' +
      (r.attempt ?? r.task) + (r.at ? ' · ' + flowDate(r.at) : ''), 'audit-meta'));
    entry.append(label,body);
    detail.append(entry);
  }
  projectAudit.append(detail);
  if (proposals.length) {
    const list = element('details');
    list.append(element('summary', (historical ? 'Propuestas del informe anterior · ' : 'Propuestas para revisión · ') + proposals.length));
    for (const p of proposals) {
      const plan = element('div', undefined, 'audit-plan');
      plan.append(element('strong', p.priority + ' · ' + p.owner + where(p.finding)),
        element('p', p.action), element('p', 'Criterio de aceptación · ' + p.check),
        element('span', (p.current && !historical ? 'Pendiente de revisión' : 'Volver a comprobar') + ' · ' + p.finding.source + ' · ' +
          p.evidence.map(e => e.sha.slice(0,12) + (e.attempt ? ' · Intento ' + e.attempt : '')).join(' → '), 'audit-meta'));
      list.append(plan);
    }
    projectAudit.append(list);
  }
  if (report.operations) {
    const {live,archived} = report.operations;
    const activity = element('details');
    activity.append(element('summary', 'Actividad del proyecto · ' + (live.runs + archived.runs) + ' ejecuciones'));
    activity.append(element('p', 'Los estados corresponden al cierre de cada registro. Un bloqueo puede haberse resuelto fuera del flujo.', 'muted'));
    const table = element('table', undefined, 'audit-stats');
    table.ariaLabel = 'Ejecuciones y eventos de los flujos';
    const head = element('thead'), labels = element('tr'), body = element('tbody');
    for (const label of ['Registro','Sin archivar','Archivo']) labels.append(element('th',label));
    head.append(labels);
    for (const [field,label] of [['runs','Ejecuciones'],['completed','Completadas'],['blocked','Con estado de bloqueo'],
        ['reviewRejections','Rechazos de revisión'],['qaRejections','Rechazos de QA'],['pushBlocks','Bloqueos de publicación'],
        ['retries','Reintentos'],['omitted','Omitidos'],['unreadable','Ilegibles'],['duplicates','Duplicados excluidos']]) {
      if (['omitted','unreadable','duplicates'].includes(field) && !live[field] && !archived[field]) continue;
      const row = element('tr');
      row.append(element('th',label),element('td',String(live[field])),element('td',String(archived[field])));
      body.append(row);
    }
    table.append(head,body);
    activity.append(table,element('p','Los rechazos, bloqueos de publicación y reintentos cuentan eventos. No acreditan entregas aceptadas.', 'audit-meta'));
    projectAudit.append(activity);
  }
  if (!batches.length) projectAudit.append(element('p', 'Sin entregas aceptadas comparables para medir intervención, reintentos, tiempo y costo.', 'muted'));
  else {
    const format = (n,unit = '') => n === null ? 'sin dato' : n.toLocaleString('es-AR',{maximumFractionDigits:6})+unit;
    const history = element('details');
    history.append(element('summary', 'Mediciones históricas por entrega aceptada'));
    for (const batch of batches) {
      const m = batch.perAccepted, item = element('div', undefined, 'audit-plan');
      item.append(element('strong', flowDate(batch.at) + ' · ' + batch.accepted +
          (batch.accepted === 1 ? ' entrega aceptada' : ' entregas aceptadas')),
        element('span', 'Por evaluación ' + batch.assessed + ' · Por referencia ' + (batch.accepted - batch.assessed), 'audit-meta'),
        element('p', 'Intervenciones ' + format(m.interventions) + ' · Rescates ' + format(m.rescues) + ' · Reintentos ' + format(m.retries)),
        element('p', 'Tiempo humano ' + format(m.humanSeconds,' s') + ' · Ejecución ' + format(m.executionMs,' ms') + ' · Costo ' + format(m.costUSD,' USD')),
        element('small', 'Cola ' + batch.queue + ' · Plan ' + batch.plan + ' · Modelo ' + batch.model + ' · Último evento ' + batch.through, 'audit-meta'));
      history.append(item);
    }
    projectAudit.append(history);
  }
  if (coverage.omitted || coverage.unreadable || coverage.incomparable || coverage.omittedFindings)
    projectAudit.append(element('p', 'Registros omitidos ' + coverage.omitted + ' · Ilegibles ' + coverage.unreadable +
      ' · Lotes sin evidencia comparable ' + coverage.incomparable + ' · Hallazgos adicionales ' + coverage.omittedFindings, 'audit-meta'));
}

async function loadProjectStatus() {
  if (projectStatusRefresh.disabled) return;
  projectStatusRefresh.disabled = true;
  projectStatusFeedback.textContent = 'Cargando estado del proyecto…';
  try {
    const response = await fetch('project-status', {cache:'no-store'});
    if (response.status === 401 || response.status === 403) {
      projectAudit.replaceChildren();
      projectAudit.hidden = true;
      projectStatusDocument.replaceChildren();
      projectStatusDocument.hidden = true;
      projectStatusUpdated.textContent = '';
    }
    if (!response.ok) throw Error();
    const {markdown,updatedAt,audit} = await response.json();
    if (markdown !== null && typeof markdown !== 'string') throw Error();
    projectStatusDocument.replaceChildren(...(markdown ? parseMarkdown(markdown).map(node => buildMarkdown(node)) : []));
    projectStatusDocument.hidden = !markdown;
    projectStatusUpdated.textContent = markdown && Number.isFinite(Date.parse(updatedAt)) ? 'Actualizado ' + flowDate(updatedAt) : '';
    projectStatusFeedback.textContent = markdown || audit ? '' : 'El operador todavía no publicó el estado del proyecto.';
    renderProjectAudit(audit);
  } catch {
    projectStatusFeedback.textContent = projectStatusDocument.hidden ? 'No se pudo cargar el estado del proyecto.'
      : 'No se pudo actualizar. Se muestra la última versión cargada.';
  } finally {
    projectStatusRefresh.disabled = false;
  }
}
projectStatusRefresh.onclick = loadProjectStatus;
document.querySelector('#project-status-copy').onclick = async () => {
  const link = new URL(location.pathname, location.origin);
  link.hash = 'view=project-status';
  try {
    await navigator.clipboard.writeText(link.href);
    projectStatusFeedback.textContent = 'Enlace copiado.';
  } catch {
    projectStatusFeedback.textContent = 'Copia el enlace desde la barra de direcciones.';
  }
};
