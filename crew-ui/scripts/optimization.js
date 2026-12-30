
let optimizationSignature = '';
// Number tile used by the Token Saver summaries.
function kpi(value, label) {
  const tile = element('div', undefined, 'kpi');
  tile.append(element('div', label, 'lbl'), element('div', value, 'num'));
  return tile;
}
function formatBytes(value) {
  return value.toLocaleString('es-AR') + ' B';
}
function copyContextCommand(command) {
  const row = element('div', undefined, 'context-command');
  const code = element('code', command);
  const button = element('button', 'Copiar', 'pill line');
  button.type = 'button';
  button.setAttribute('aria-label', 'Copiar ' + command);
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(command);
      button.textContent = 'Copiado';
    } catch {
      const range = document.createRange();
      range.selectNodeContents(code);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      button.textContent = 'Seleccionado';
    }
  });
  row.append(code, button);
  return row;
}
function projectContextCard(metrics) {
  const card = element('section', undefined, 'card');
  const runs = metrics?.runs ?? 0;
  card.append(element('h2', 'Context Optimizer'),
    element('p', runs ? runs + ' ejecuciones medidas en el registro reciente del proyecto.' :
      'Todavía no hay ejecuciones de contexto medidas en este proyecto.'));
  const tiles = element('div', undefined, 'kpis');
  tiles.append(kpi(metrics?.rtk ?? 0, 'Resúmenes con RTK'), kpi(metrics?.native ?? 0, 'Filtros nativos de Crew'),
    kpi(metrics?.full ?? 0, 'Salidas completas'), kpi(metrics?.reads ?? 0, 'Consultas al original'));
  card.append(tiles);
  if (runs) {
    const bytes = element('div', undefined, 'kpis');
    bytes.append(kpi(formatBytes(metrics.raw), 'Originales'), kpi(formatBytes(metrics.sent), 'Entregados'),
      kpi(formatBytes(metrics.recovered), 'Recuperados'),
      kpi(formatBytes(metrics.net), metrics.net < 0 ? 'Ahorro neto negativo' : 'Ahorro neto'));
    card.append(bytes, element('small', 'El ahorro en bytes se calcula restando del original lo entregado y lo recuperado.'));
  }
  const examples = {diff:'un diff largo',history:'el historial detallado de Git',search:'una búsqueda con muchas coincidencias',
    tests:'una corrida de pruebas con salida extensa',log:'un log de compilación extenso'};
  card.append(element('p', 'En tu sesión de Crew, prueba con ' + (examples[metrics?.operation] ?? examples.diff) +
    '. Cambia la etiqueta y el comando para ajustarlos a tu tarea. Crew registra RTK cuando usa su resumen.'));
  card.append(copyContextCommand(metrics?.command ?? 'crew context diff git diff'));
  const retrieve = element('p', 'Para recuperar el original desde la misma sesión, usa el ID que devuelve el resumen con ');
  retrieve.append(element('code', 'crew show <id>'), '.');
  card.append(retrieve);
  if (metrics?.show) {
    const session = element('p', 'Ejemplo registrado en ');
    session.append(projectSessionLink(metrics.show.session), '.');
    card.append(session, copyContextCommand(metrics.show.command));
  }
  return card;
}
function renderProjectOptimization() {
  const turns = optimization.turns ?? [];
  const metrics = optimization.context;
  const markers = all.filter(event => event.marker && usage[event.sessionId]?.known);
  const signature = JSON.stringify([turns,metrics,markers]);
  if (signature === optimizationSignature) return;
  optimizationSignature = signature;
  document.querySelector('#optimization-label').textContent = 'Mediciones del proyecto';
  const box = document.querySelector('#optimization-reports');
  const hero = document.querySelector('#optimization-hero');
  box.replaceChildren(projectContextCard(metrics));
  hero.replaceChildren();
  hero.hidden = true;
  const format = value => value.toLocaleString('es-AR');
  const totals = turns.reduce((sum, row) => ({turns:sum.turns + row.turns, input:sum.input + row.input, output:sum.output + row.output}),
    {turns:0, input:0, output:0});
  if (turns.length) {
    const summary = element('div', undefined, 'grow');
    const figure = element('div', undefined, 'row');
    figure.append(element('span', format(totals.input + totals.output), 'big'), element('span', 'tokens en total, entrada y salida', 'muted'));
    summary.append(element('h2', 'Tokens registrados por Crew'), figure,
      element('span', format(totals.turns) + (totals.turns === 1 ? ' turno' : ' turnos') + ' en ' + format(turns.length) +
        (turns.length === 1 ? ' sesión' : ' sesiones') + ' · ' + format(totals.input) + ' de entrada · ' + format(totals.output) + ' de salida', 'muted'),
      element('small', 'Turnos completados informados por Codex en el registro reciente de Crew.'));
    hero.append(mascot('token-saver', 88), summary);
    hero.hidden = false;
  }
  const tiles = element('div', undefined, 'kpis');
  tiles.append(kpi(format(totals.turns), 'Turnos'), kpi(format(totals.input), 'Tokens de entrada'),
    kpi(format(totals.output), 'Tokens de salida'), kpi(format(markers.length), 'Conversaciones medidas'));
  box.append(tiles);
  if (turns.length) {
    const biggest = Math.max(1, ...turns.map(row => row.input + row.output));
    const agentOf = session => markers.find(event => event.session === session)?.agent ??
      all.find(event => event.session === session && event.agent && event.agent !== 'Usuario')?.agent;
    for (const {session, turns:count, input, output} of turns) {
      const card = element('section', undefined, 'card');
      const head = element('div', undefined, 'card-head');
      const text = element('div');
      const link = element('a', session, 'session-link');
      link.href = '#' + new URLSearchParams({ticket:session});
      const title = element('h3');
      title.append(link);
      text.append(title, element('p', count + (count === 1 ? ' turno' : ' turnos') + ' · ' + format(input) +
        ' tokens de entrada · ' + format(output) + ' de salida', 'muted'));
      head.append(mascot(agentOf(session) ?? 'token-saver', 40), text, element('strong', format(input + output) + ' tokens', 'pill soft'));
      const bar = element('div', undefined, 'bar');
      const fill = element('i');
      fill.style.width = Math.round(100 * (input + output) / biggest) + '%';
      bar.append(fill);
      card.append(head, bar);
      box.append(card);
    }
  } else {
    const none = element('section', undefined, 'card');
    const head = element('div', undefined, 'card-head');
    head.append(mascot('token-saver', 56), element('p', 'Sin tokens registrados en el registro reciente de Crew. Cuando el equipo complete turnos, vas a ver cuánto contexto usó cada sesión.', 'muted'));
    none.append(head);
    box.append(none);
  }
  if (markers.length) {
    box.append(element('h2', 'Conversaciones con uso medido', 'sec-title'));
    const chips = element('div', undefined, 'chips');
    for (const {session,sessionId,agent} of markers) {
      const chip = element('span', undefined, 'agent-chip');
      const link = element('a', session + ' · ' + agent + ' · ' + sessionId.slice(0,8), 'session-link');
      link.href = '#' + new URLSearchParams({ticket:session,session:sessionId});
      chip.append(mascot(agent, 24), link);
      chips.append(chip);
    }
    box.append(chips);
  }
  const link = element('a','Ver mejoras basadas en la actividad registrada','session-link');
  link.href = '#view=improve';
  box.append(link);
}
function renderOptimization() {
  const reports = optimization.reports;
  const available = new Set(all.filter(event => event.sessionId).map(event => event.session + '/' + event.sessionId));
  const signature = JSON.stringify([optimization.context, optimization.delivery, optimization.checkedAt, reports, reports.flatMap(report =>
    report.findings.map(finding => available.has(report.ticket + '/' + finding.id)))]);
  if (signature === optimizationSignature) return;
  optimizationSignature = signature;
  const count = reports.reduce((total, report) => total + report.findings.length, 0);
  document.querySelector('#optimization-label').textContent = count + (count === 1 ? ' candidato' : ' candidatos');
  const box = document.querySelector('#optimization-reports');
  box.replaceChildren(element('p', optimization.checkedAt
    ? 'Último escaneo · ' + new Date(optimization.checkedAt).toLocaleString()
    : 'Todavía no hay un escaneo registrado.', 'scan-line'));
  const hero = document.querySelector('#optimization-hero');
  hero.hidden = true;
  const metrics = optimization.context;
  const tiles = element('div', undefined, 'kpis');
  tiles.append(kpi(metrics?.runs ?? 0, 'Corridas con RTK'), kpi(metrics?.reads ?? 0, 'Consultas al original'), kpi(count, 'Hallazgos abiertos'));
  box.append(tiles);
  const delivery = optimization.delivery;
  if (delivery) {
    const outcomes = after => after.blocked + ' duplicados bloqueados · ' + after.started +
      ' ejecuciones admitidas · ' + after.passed + ' con salida 0 · ' + after.failed + ' fallidas · ' +
      after.incomplete + ' sin resultado registrado';
    const observed = delivery.after.started || delivery.after.blocked;
    const operations = {publish:'Publicación',ci:'Seguimiento de CI'};
    const parts = [
      element('h3','Coordinación de publicación y CI'),
      element('p','Acción automática · Reutilizar la ejecución en curso desde Seguimiento. Crew bloquea los intentos del mismo ticket, repositorio y operación.'),
      element('p','Antes · Sin línea base comparable por repositorio.'),
      element('p',observed ? 'Con el bloqueo · ' + outcomes(delivery.after) + ' en los últimos ' +
        delivery.days + ' días.' : 'Con el bloqueo · Sin intentos registrados.'),
    ];
    if (delivery.truncated) parts.push(element('small','El resumen abarca el tramo más reciente disponible del registro.'));
    parts.push(element('small','Los bloqueos se cuentan por separado. La verificación de calidad y el ahorro de tokens siguen pendientes de medición.'));
    for (const scope of delivery.scopes) {
      const link = element('a',scope.ticket,'session-link');
      link.href = '#view=progress&ticket=' + scope.ticket;
      const detail = element('p');
      detail.append(link,' · ' + operations[scope.operation] + ' · Repo ' + scope.repo + ' · ' + outcomes(scope.after));
      parts.push(detail);
    }
    const card = element('section', undefined, 'card');
    card.append(...parts);
    box.append(card);
  }
  if (reports.some(report => report.findings.some(finding => finding.action))) {
    box.append(element('p', 'Guía compartida con el crew para la próxima tarea comparable. El ahorro todavía se tiene que medir.', 'muted'));
  }
  if (metrics?.runs) {
    const format = value => value.toLocaleString('es-AR') + ' B';
    const saved = metrics.raw - metrics.sent - metrics.recovered;
    const share = metrics.raw > 0 ? saved / metrics.raw * 100 : 0;
    const bar = element('div', undefined, 'bar big-bar');
    const fill = element('i');
    fill.style.width = Math.min(100, Math.max(0, share)) + '%';
    bar.append(fill);
    const summary = element('div', undefined, 'grow');
    const figure = element('div', undefined, 'row');
    figure.append(element('span', Math.abs(share).toLocaleString('es-AR', {maximumFractionDigits:1}) + ' %', 'big'),
      element('span', saved >= 0 ? 'de contexto evitado' : 'de contexto adicional', 'muted'));
    const title = element('div');
    title.append(element('h2', 'Context Optimizer · Ejecuciones recientes: ' + metrics.runs));
    summary.append(title, figure, bar,
      element('span', 'Original · ' + format(metrics.raw) + ' · Entregado · ' + format(metrics.sent) + ' · Recuperado · ' + format(metrics.recovered), 'muted'),
      element('span', 'Resúmenes de RTK: ' + metrics.rtk + ' · Consultas al original: ' + metrics.reads, 'muted'),
      element('strong', (saved >= 0 ? 'Reducción neta · ' : 'Volumen adicional · ') + format(Math.abs(saved))));
    hero.replaceChildren(mascot('token-saver', 88), summary);
    hero.hidden = false;
  }
  const catalogLink = element('a','Ver actividad y disponibilidad de los agentes', 'session-link');
  catalogLink.href = '#view=crew&group=agents';
  box.append(catalogLink);
  if (!reports.length) box.append(element('p', 'Todavía no hay informes de auditoría.', 'muted'));
  if (count) box.append(element('p', 'Cada fila compara los tokens de entrada de la primera solicitud con el pico de la sesión.', 'muted'));
  if (reports.length) box.append(element('h2', 'Lo que encontré por ticket', 'sec-title'));
  for (const report of reports) {
    const section = element('section', undefined, 'card');
    const head = element('div', undefined, 'report-head');
    head.append(element('span', report.ticket, 'tk'), element('span', ' · ' + (report.sessions ?? '—') + ' sesiones analizadas', 'muted'));
    const byAgent = new Map();
    for (const finding of report.findings) {
      const name = finding.agent || finding.provider || 'Agente';
      byAgent.set(name, (byAgent.get(name) ?? 0) + 1);
    }
    for (const [name, total] of byAgent) {
      const chip = element('span', undefined, 'agent-chip');
      const strong = element('b', String(total));
      chip.append(mascot(name, 24), name + ' ', strong);
      head.append(chip);
    }
    section.append(head);
    if (!report.findings.length) {
      section.append(element('p', 'Sin candidatos de ahorro en este escaneo.', 'muted'));
      box.append(section);
      continue;
    }
    for (const finding of report.findings) {
      const item = element('div', undefined, 'finding');
      const top = element('div', undefined, 'card-head');
      const title = [finding.agent, finding.provider, finding.id.slice(0,8)].filter(Boolean).join(' · ');
      const heading = element('h3');
      if (available.has(report.ticket + '/' + finding.id)) {
        const link = element('a', title, 'session-link');
        link.href = '#' + new URLSearchParams({ticket:report.ticket, session:finding.id});
        heading.append(link);
      } else heading.append(title);
      const growth = (finding.peak / finding.first).toLocaleString('es-AR', {maximumSignificantDigits:2});
      const first = finding.first.toLocaleString('es-AR');
      const peak = finding.peak.toLocaleString('es-AR');
      const text = element('div');
      text.append(heading, element('div', 'Primera solicitud: ' + first + ' tokens · Pico: ' + peak + ' tokens', 'optimization-context'));
      top.append(mascot(finding.agent || finding.provider || 'Agente', 36), text, element('strong', 'Contexto creció ' + growth + '×', 'pill soft'));
      item.append(top);
      const tips = element('div', undefined, 'tips');
      const tip = (label, body) => {
        const cell = element('div');
        cell.append(element('b', label), body);
        tips.append(cell);
      };
      if (finding.evidence) tip('Qué vi', finding.evidence);
      if (finding.action) tip('Qué probar', finding.action);
      if (finding.check) tip('Cómo saber si sirvió', finding.check);
      if (tips.childElementCount) item.append(tips);
      section.append(item);
    }
    box.append(section);
  }
}
