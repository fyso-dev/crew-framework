
// costs:start
// The report is read when the view opens and on "Actualizar", never by itself. An answer that arrives after the view
// was left, or after a newer read started, is dropped.
// The choices and what is expanded last as long as the page does.
const costsState = {open:false, request:0, loading:false, failed:false, report:null, loadedAt:null, version:0, painted:'',
  period:'0', since:'', until:'', stage:'', stageNames:'', delivery:'', order:'cost', by:'stage', expanded:new Set(), focusable:new Map()};
const costOutcomes = {succeeded:'Completado', completed:'Completado', blocked:'Bloqueado', stopped:'Detenido', rejected:'Rechazado', failed:'Falló',
  'waiting-ci':'Esperando CI', 'waiting-human':'Espera tu respuesta', answered:'Respondido', open:'Sin cierre'};
function formatUsd(value) {
  if (value === null || value === undefined) return 'sin dato';
  if (value > 0 && value < .01) return '< US$ 0,01';
  return 'US$ ' + value.toLocaleString('es-AR', {minimumFractionDigits:2, maximumFractionDigits:2});
}
function formatTokenCount(value) {
  return value.toLocaleString('es-AR', {notation:'compact', maximumFractionDigits:1});
}
function formatRunTime(minutes) {
  if (minutes === null) return 'sin dato';
  if (minutes < 1) return '< 1 min';
  const whole = Math.round(minutes);
  return whole < 60 ? whole + ' min' : Math.floor(whole / 60) + ' h ' + whole % 60 + ' min';
}
// The operator's list is cut after its most expensive sessions, and says how many are left.
const costSessionsShown = 20;
const countOf = (count, one, many) => count + ' ' + (count === 1 ? one : many);
function closeCosts() {
  if (!costsState.open) return;
  costsState.open = costsState.loading = false;
  costsState.request++;
}
function renderCosts() {
  if (costsState.open) return paintCosts();
  costsState.open = true;
  void loadCosts();
}
async function loadCosts() {
  const request = ++costsState.request;
  const current = () => request === costsState.request && costsView();
  costsState.loading = true;
  costsState.failed = false;
  paintCosts();
  try {
    const response = await fetch('costs', {cache:'no-store'});
    if (!response.ok) throw new Error();
    const report = await response.json();
    if (!current()) return;
    Object.assign(costsState, {report, loadedAt:new Date(), version:costsState.version + 1});
  } catch {
    if (!current()) return;
    costsState.failed = true;
  }
  costsState.loading = false;
  paintCosts();
}
function paintCosts() {
  const {report, loading, failed, loadedAt} = costsState;
  const status = loading ? (report ? 'Actualizando…' : 'Calculando costos…')
    : failed ? (report ? 'No se pudo actualizar. Se muestran los datos anteriores.' : 'No se pudo calcular el costo de las tareas.')
    : loadedAt ? 'Actualizado · ' + clock.format(loadedAt) : '';
  const line = document.querySelector('#costs-status');
  if (line.textContent !== status) line.textContent = status;
  const button = document.querySelector('#costs-refresh');
  button.disabled = loading;
  button.textContent = failed ? 'Reintentar' : 'Actualizar';
  paintCostReport();
}
const costChoice = now => ({period:costsState.period, since:costsState.since, until:costsState.until, stage:costsState.stage, now});
const costDated = range => range.from !== null || range.to !== null;
const costFiltered = range => costDated(range) || !!costsState.stage;
/** A day change moves the start of a period, so it is part of what is on screen. */
function paintCostReport() {
  const {report, period, stage, delivery, order, by} = costsState;
  document.querySelector('#costs-range').hidden = period !== 'range';
  if (!report) return;
  const now = Date.now();
  const signature = JSON.stringify([costsState.version, period, stage, delivery, order, by, costRange(costChoice(now))]);
  if (signature === costsState.painted) return;
  costsState.painted = signature;
  const box = document.querySelector('#costs');
  const top = box.scrollTop;
  const focused = document.activeElement?.dataset?.focus;
  paintCostStageChoice(report);
  const view = costView(report.tickets, costChoice(now));
  // The operator has no stages, so it is out of sight while one is chosen.
  const operator = !stage && report.operator?.sessions ? costOperator(report.operator, view.range) : null;
  const words = costRangeText(view.range, report.tickets);
  const dates = document.querySelector('#costs-dates');
  dates.hidden = !words;
  dates.textContent = words ? 'Fechas: ' + words : '';
  const tickets = sortCostTickets(view.tickets, order);
  const empty = document.querySelector('#costs-empty');
  const content = document.querySelector('#costs-content');
  empty.hidden = tickets.length > 0;
  empty.textContent = tickets.length ? '' : costEmptyText(report, view.range);
  // With no attempts in view the operator may still have something to show.
  const aside = !view.range.invalid && !!operator?.sessions.length;
  content.hidden = !tickets.length && !aside;
  document.querySelector('#costs-flows').hidden = !tickets.length;
  paintCostNote(view);
  paintCostTotals(view.totals, view.range, operator);
  paintCostOperator(stage ? null : report.operator, operator);
  document.querySelector('#costs-foot').textContent = 'Costo informado por Claude Code; no es la factura de una suscripción. ' +
    (report.operator?.sessions ? 'Incluye los flujos y el operador. ' : '') +
    'No incluye el chat del proyecto, las sesiones independientes ni los resúmenes.';
  paintCostStages(view.stages, view.totals.unattributedCostUsd);
  paintCostModels(view.models, view.mixedModelsUsd);
  costsState.focusable.clear();
  // Over the whole report, so the mark does not move with the filters.
  const expensive = costExpensive(report.tickets);
  document.querySelector('#costs-threshold').textContent = expensive
    ? '«Caro»: costo completo mayor a ' + formatUsd(expensive.thresholdUsd) + ', el doble de la mediana de los tickets entregados (' +
      formatUsd(expensive.medianUsd) + '). Se calcula con todos los datos.'
    : 'Sin marca de «Caro»: hacen falta 5 tickets entregados con costo.';
  const listed = costByDelivery(tickets, delivery).map(ticket =>
    costTicketRow(ticket, expensive, costFiltered(view.range), operator?.byTask));
  if (!listed.length) listed.push(element('p', 'No hay tickets ' + (delivery === 'yes' ? 'entregados' : 'sin entregar') +
    ' en este filtro.', 'muted'));
  document.querySelector('#costs-tickets').replaceChildren(...listed);
  box.scrollTop = top;
  if (focused) costsState.focusable.get(focused)?.focus({preventScroll:true});
}
function paintCostStageChoice(report) {
  const names = [...new Set(report.tickets.flatMap(ticket => ticket.runs.map(run => run.stage)))].sort();
  if (!names.includes(costsState.stage)) costsState.stage = '';
  const select = document.querySelector('#costs-stage');
  // The options change only with the stages of the report, so an open list is left alone.
  if (names.join('|') !== costsState.stageNames) select.replaceChildren(...['', ...names].map(name => {
    const option = element('option', name ? flowStageName(name) : 'Todas');
    option.value = name;
    return option;
  }));
  costsState.stageNames = names.join('|');
  select.value = costsState.stage;
}
function costEmptyText(report, range) {
  if (range.invalid) return 'La fecha «Desde» es posterior a «Hasta».';
  if (!report.tickets.length) return 'Todavía no hay tareas con flujo en este proyecto. Cuando el equipo ejecute un flujo, aquí aparece su costo.';
  const {period, stage} = costsState;
  const last = Math.max(...report.tickets.map(ticket => Date.parse(ticket.lastAt) || 0));
  return 'No hay intentos ' + (stage ? 'de ' + flowStageName(stage) + ' ' : '') +
    (!costDated(range) ? 'registrados.' : period === '1' ? 'hoy.' : period === 'ayer' ? 'ayer.'
      : period === 'range' ? 'en esas fechas.' : 'en los últimos ' + period + ' días.') +
    (last ? ' Última actividad: ' + clock.format(new Date(last)) + '.' : '');
}
/** Says that the figures are a part, and what a filter could not place. */
function paintCostNote(view) {
  const {stage} = costsState;
  const parts = [];
  if (!view.range.invalid && costFiltered(view.range)) parts.push('Las cifras son solo ' +
    [costDated(view.range) ? 'del período elegido' : '', stage ? 'de la etapa ' + flowStageName(stage) : '']
    .filter(Boolean).join(' y ') + ', no el costo completo de cada ticket.');
  if (view.leftOutUsd !== null) parts.push('Quedan fuera ' + formatUsd(view.leftOutUsd) +
    ' de sesiones compartidas con otras etapas, que no se pueden repartir.');
  if (view.earlierSharedUsd !== null) parts.push('Incluye ' + formatUsd(view.earlierSharedUsd) +
    ' de sesiones compartidas que empezaron antes del período: cuentan enteras en su última actividad.');
  if (view.laterSharedUsd !== null) parts.push('Quedan fuera ' + formatUsd(view.laterSharedUsd) +
    ' de sesiones compartidas que siguieron después del período: cuentan en su última actividad.');
  if (stage && costsState.report.operator) parts.push('El operador no tiene etapas: se oculta mientras haya una etapa elegida.');
  const note = document.querySelector('#costs-note');
  note.hidden = !parts.length;
  note.textContent = parts.join(' ');
}
function paintCostTotals(totals, range, operator) {
  const tile = (value, label, detail) => {
    const node = kpi(value, label);
    if (detail) node.append(element('small', detail));
    return node;
  };
  const {stage} = costsState;
  const dated = costDated(range);
  const total = !costFiltered(range) ? 'Costo de los flujos' : dated && stage ? 'Costo de la etapa en el período'
    : dated ? 'Costo del período' : 'Costo de la etapa';
  // A part of a ticket is not what a delivered ticket costs, so a filter shows the average of what it left.
  const average = costFiltered(range)
    ? tile(formatUsd(totals.meanUsd), 'Promedio por ticket en el filtro', totals.ticketsWithCost
      ? 'Mediana ' + formatUsd(totals.medianUsd) + ' · ' + countOf(totals.ticketsWithCost, 'ticket', 'tickets') : '')
    : tile(formatUsd(totals.meanDeliveredUsd), 'Promedio por ticket entregado', totals.deliveredWithCost
      ? 'Mediana ' + formatUsd(totals.medianDeliveredUsd) + ' · ' + countOf(totals.deliveredWithCost, 'ticket', 'tickets') : '');
  const figure = (kind, label, apart) => {
    const value = totals[kind + 'CostUsd'], attempts = totals[kind + 'Attempts'], unpriced = totals[kind + 'Unpriced'];
    return tile(formatUsd(value), label, [
      value !== null && totals.attributedCostUsd > 0
        ? Math.round(100 * value / totals.attributedCostUsd) + ' % del costo atribuido' : '',
      countOf(attempts, 'intento', 'intentos'),
      unpriced ? unpriced + ' sin costo propio, no suman' : '',
      apart && totals[apart + 'Attempts'] ? 'aparte, ' + figureNames[apart] + ': ' + figureAmount(totals, apart) : '',
    ].filter(Boolean).join(' · '));
  };
  // No attempts in view is known to have cost nothing; the tile is only there for the operator then.
  const flows = tile(formatUsd(totals.tickets ? totals.costUsd : 0), total, !totals.tickets ? 'Sin intentos en este filtro' : [
      totals.ticketsWithCost + ' de ' + totals.tickets + ' tickets con costo',
      totals.missingAttempts ? countOf(totals.missingAttempts, 'intento sin dato', 'intentos sin dato') : '',
      totals.notRunAttempts ? countOf(totals.notRunAttempts, 'intento no se ejecutó', 'intentos no se ejecutaron') : '',
    ].filter(Boolean).join(' · '));
  const both = [];
  if (operator) {
    const known = [totals.costUsd, operator.costUsd].filter(value => value !== null);
    const some = operator.sessions.length;
    const node = tile(formatUsd(known.length ? known.reduce((sum, value) => sum + value, 0) : totals.tickets || some ? null : 0),
      'Flujos + operador', !some ? 'El operador no tuvo actividad en este filtro' : ['Operador ' + formatUsd(operator.costUsd),
        totals.tickets && totals.costUsd === null ? 'Flujos sin dato' : '',
        operator.withoutCost ? 'sin contar ' + countOf(operator.withoutCost, 'sesión sin costo', 'sesiones sin costo') : '',
      ].filter(Boolean).join(' · '));
    node.className += ' cost-wide';
    both.push(node);
  }
  document.querySelector('#costs-kpis').replaceChildren(flows, ...both, ...!totals.tickets ? [] : [
    figure('failed', 'Intentos sin éxito', 'rejected'),
    figure('repeated', 'Etapas repetidas tras aprobarse'),
    tile(formatUsd(totals.undeliveredUsd), 'Sin entregar',
      countOf(totals.undelivered, 'ticket', 'tickets') + ' de ' + totals.tickets + ', según su estado actual'),
    average]);
}
/** The operator block: nothing in a project without operator sessions, and no zeros for a range without them. */
function paintCostOperator(data, operator) {
  const block = document.querySelector('#costs-operator');
  block.hidden = !data;
  if (!data) return;
  const summary = document.querySelector('#costs-operator-summary');
  const note = document.querySelector('#costs-operator-note');
  const list = document.querySelector('#costs-operator-list');
  list.hidden = !operator?.sessions.length;
  if (!operator?.sessions.length) {
    summary.replaceChildren(element('span', data.unreadable
      ? 'No se pudo leer el registro del operador. Vuelve a probar con «Actualizar».' : 'Sin actividad del operador en este período.'));
    costBars('#costs-operator-models', []);
    note.textContent = '';
    return;
  }
  const count = operator.sessions.length;
  summary.replaceChildren(element('span', [countOf(count, 'sesión', 'sesiones'),
    operator.withoutCost ? operator.withoutCost + ' sin costo' : ''].filter(Boolean).join(' · ')),
    element('strong', formatUsd(operator.costUsd), 'cost-usd'));
  costBars('#costs-operator-models', Object.entries(operator.models).map(([name, costUsd]) =>
    ({name, costUsd, value:formatUsd(costUsd), detail:[]})));
  note.textContent = [
    'Cada respuesta cuenta cuando terminó. No tiene etapas.',
    operator.whole ? countOf(operator.whole, 'sesión no se puede repartir por día y cuenta entera',
      'sesiones no se pueden repartir por día y cuentan enteras') + ' en su última actividad.' : '',
    operator.partial ? countOf(operator.partial, 'sesión tiene', 'sesiones tienen') +
      ' una parte sin costo informado, como una respuesta en curso.' : '',
  ].filter(Boolean).join(' ');
  list.ontoggle = () => costsState.expanded[list.open ? 'add' : 'delete']('operator');
  list.open = costsState.expanded.has('operator');
  const rows = operator.sessions.slice(0, costSessionsShown).map(session => {
    const ticket = element('td', session.task ? undefined : '—');
    if (session.task) {
      const link = costFocus(element('a', session.task, 'session-link'), 'operator', session.task, String(session.lastAt));
      link.href = '#' + new URLSearchParams({ticket:session.task});
      ticket.append(link);
    }
    return costCells([costSpanText(session.firstAt, session.lastAt) || 'sin dato', ticket,
      session.used.join(', ') || 'sin dato', String(session.turns),
      session.tokens === null ? 'sin dato' : formatTokenCount(session.tokens),
      formatUsd(session.costUsd) + (session.partial ? ' (parcial)' : '')]);
  });
  const box = document.querySelector('#costs-operator-sessions');
  const more = count - rows.length;
  box.replaceChildren(costTable(['Fecha', 'Ticket', 'Modelo', 'Turnos', 'Tokens', 'Costo'], rows),
    ...more > 0 ? [element('p', 'Y ' + countOf(more, 'sesión más', 'sesiones más') + ' de igual o menor costo.', 'muted')] : []);
}
/** A cost that is unknown only because its sessions were shared, or because nothing ran, says so. */
const costLabel = (value, shared, missing) => value !== null || missing ? formatUsd(value) : shared ? 'compartido' : 'no se ejecutó';
function costBars(selector, rows) {
  const largest = Math.max(0, ...rows.map(row => row.costUsd ?? 0));
  document.querySelector(selector).replaceChildren(...rows.map(({name, costUsd, value, detail}) => {
    const row = element('div', undefined, 'cost-stage');
    const head = element('div', undefined, 'cost-line');
    head.append(element('strong', name), element('span', value, 'cost-usd'));
    const bar = element('div', undefined, 'bar');
    bar.setAttribute('aria-hidden', 'true');
    const fill = element('i');
    fill.style.width = (largest ? 100 * (costUsd ?? 0) / largest : 0) + '%';
    bar.append(fill);
    row.append(head, bar, element('small', detail.filter(Boolean).join(' · ')));
    return row;
  }));
}
const byCost = ([, a], [, b]) => (b.costUsd ?? -1) - (a.costUsd ?? -1);
const figureAmount = (part, kind) =>
  (part[kind + 'CostUsd'] === null ? 'sin costo propio' : formatUsd(part[kind + 'CostUsd'])) + ' (' + part[kind + 'Attempts'] + ')';
const figureNames = {failed:'sin éxito', rejected:'rechazos', repeated:'repetidas'};
/** A figure of a stage or ticket, such as "sin éxito US$ 1,00 (2)"; nothing when no attempt is of the kind. */
const figureText = (part, kind) => part[kind + 'Attempts'] ? figureNames[kind] + ' ' + figureAmount(part, kind) : '';
const figureCell = (part, kind) => part[kind + 'Attempts'] ? figureAmount(part, kind) : '—';
function paintCostStages(stages, shared) {
  const rows = Object.entries(stages).sort(byCost).map(([name, stage]) => ({name:flowStageName(name), costUsd:stage.costUsd,
    value:costLabel(stage.costUsd, stage.sharedAttempts, stage.missingAttempts), detail:[
      countOf(stage.attempts, 'intento', 'intentos'), figureText(stage, 'failed'), figureText(stage, 'rejected'),
      figureText(stage, 'repeated'),
      stage.sharedCostUsd === null ? stage.sharedAttempts ? stage.sharedAttempts + ' en sesión compartida' : ''
        : 'incluye ' + formatUsd(stage.sharedCostUsd) + ' de sesiones compartidas',
      stage.missingAttempts ? stage.missingAttempts + ' sin dato' : '',
      stage.notRunAttempts ? countOf(stage.notRunAttempts, 'no se ejecutó', 'no se ejecutaron') : '',
    ]}));
  if (shared > 0) rows.push({name:'Sesiones compartidas', costUsd:shared, value:formatUsd(shared),
    detail:['Costo de sesiones que usaron varias etapas: no se puede repartir entre ellas.']});
  costBars('#costs-stages', rows);
}
const modelText = name => name || 'sin dato';
function paintCostModels(models, mixed) {
  const rows = Object.entries(models).sort(byCost).map(([name, model]) => ({name:name || 'Modelo sin dato', costUsd:model.costUsd,
    value:costLabel(model.costUsd, model.sharedAttempts, model.missingAttempts), detail:[
      countOf(model.attempts, 'intento', 'intentos'),
      name.includes(' + ') ? 'usaron varios modelos: cuentan una sola vez, juntos' : '',
      model.missingAttempts ? model.missingAttempts + ' sin dato' : '',
    ]}));
  if (mixed !== null) rows.push({name:'Sesiones compartidas entre modelos', costUsd:mixed, value:formatUsd(mixed),
    detail:['No se puede repartir entre los modelos que las usaron.']});
  costBars('#costs-models', rows);
}
/** Remembers the element under a key, so a repaint can give it the focus back. */
function costFocus(node, ...key) {
  node.dataset.focus = key.join('|');
  costsState.focusable.set(node.dataset.focus, node);
  return node;
}
function costTicketRow(ticket, expensive, filtered, operator) {
  const row = element('details', undefined, 'cost-ticket');
  row.dataset.ticket = ticket.ticket;
  row.open = costsState.expanded.has(ticket.ticket);
  row.ontoggle = () => costsState.expanded[row.open ? 'add' : 'delete'](ticket.ticket);
  const summary = costFocus(element('summary'), ticket.ticket);
  const head = element('span', undefined, 'cost-line');
  head.append(element('span', ticket.ticket, 'tk'),
    element('span', ticket.delivered ? 'Entregado' : 'Sin entregar', ticket.delivered ? 'pill ok' : 'pill'),
    ...expensive?.costs.has(ticket.ticket) ? [element('span', 'Caro', 'pill warn')] : [],
    element('span', costLabel(ticket.costUsd, ticket.sharedAttempts, ticket.missing), 'cost-usd'));
  summary.append(head, element('small', [
    costSpanText(ticket.firstAt, ticket.lastAt),
    countOf(ticket.attempts, 'intento', 'intentos'),
    ticket.returns === null ? '' : countOf(ticket.returns, 'devolución', 'devoluciones'),
    ticket.tokens ? formatTokenCount(ticket.tokens.total) + ' tokens' : 'tokens sin dato',
    figureText(ticket, 'failed'),
    figureText(ticket, 'rejected'),
    figureText(ticket, 'repeated'),
    ticket.costUsd !== null && ticket.missing ? 'costo parcial: ' + ticket.missing + ' sin dato' : '',
    filtered && expensive?.costs.has(ticket.ticket) ? 'costo completo ' + formatUsd(expensive.costs.get(ticket.ticket)) : '',
    // Not part of the ticket's cost.
    operator?.has(ticket.ticket) ? 'operador, aparte: ' + formatUsd(operator.get(ticket.ticket)) : '',
  ].filter(Boolean).join(' · ')));
  const body = element('div', undefined, 'cost-body');
  const link = costFocus(element('a', 'Ver ticket', 'session-link'), ticket.ticket, 'link');
  link.href = '#' + new URLSearchParams({ticket:ticket.ticket});
  const scroll = element('div', undefined, 'cost-scroll');
  scroll.append(costsState.by === 'stage' ? costStageTable(ticket) : costAttemptTable(ticket));
  body.append(link, scroll);
  row.append(summary, body);
  return row;
}
function costTable(titles, rows) {
  const table = element('table');
  const header = element('tr');
  for (const title of titles) header.append(element('th', title));
  const columns = element('thead'), body = element('tbody');
  columns.append(header);
  body.append(...rows);
  table.append(columns, body);
  return table;
}
function costCells(cells, css) {
  const row = element('tr', undefined, css);
  row.append(...cells.map(cell => typeof cell === 'string' ? element('td', cell) : cell));
  return row;
}
/** A token total that expands to its parts. */
function costTokenCell(tokens, ...key) {
  if (!tokens) return element('td', 'sin dato');
  const cell = element('td');
  const detail = element('details');
  const id = ['tokens', ...key].join('|');
  detail.open = costsState.expanded.has(id);
  detail.ontoggle = () => costsState.expanded[detail.open ? 'add' : 'delete'](id);
  const list = element('ul');
  for (const [label, part] of [['Entrada','input'], ['Caché leída','cacheRead'], ['Caché escrita','cacheWrite'], ['Salida','output']])
    list.append(element('li', label + ': ' + tokens[part].toLocaleString('es-AR')));
  detail.append(costFocus(element('summary', formatTokenCount(tokens.total)), id), list);
  cell.append(detail);
  return cell;
}
const costModelText = run => run.notRun ? '—' : [modelText(costModelName(run)), run.effort].filter(Boolean).join(' · ');
const costTryText = run => run.tryIndex === null ? 'sin dato' : 'Intento ' + (run.tryIndex + 1);
const costRunUsd = run => run.notRun ? 'no se ejecutó' : run.costShared ? 'compartido' : formatUsd(run.costUsd);
const costRunTime = run => run.notRun ? '—' : formatRunTime(run.runMin);
function costOutcomeCell(run) {
  const cell = element('td', costOutcomes[run.outcome] ?? run.outcome);
  if (run.repeated && !run.notRun) cell.append(element('small', 'ya aprobada', 'cost-when'));
  return cell;
}
/** The first cell of an attempt, with when it started. */
function costStartCell(text, run) {
  const cell = element('td', text);
  const start = costRunStart(run);
  if (start) cell.append(element('small', costTimeText(start), 'cost-when'));
  return cell;
}
/** The attempts without success of a stage, with its rejections noted apart. */
function costFailedCell(stage) {
  const cell = element('td', figureCell(stage, 'failed'));
  if (stage.rejectedAttempts) cell.append(element('small', figureText(stage, 'rejected'), 'cost-when'));
  return cell;
}
const costKindText = (run, kind) => costKindOf[kind](run) ? 'Sí' : 'No';
function costStageTable(ticket) {
  const names = [...new Set(ticket.runs.map(run => run.stage))];
  const rows = names.flatMap(name => {
    const stage = ticket.stages[name];
    const id = ticket.ticket + '|' + name;
    const mine = ticket.runs.map((run, index) => [run, index]).filter(([run]) => run.stage === name);
    const attempts = mine.map(([run, index]) => costCells([costStartCell(costTryText(run), run), costOutcomeCell(run),
      costRunTime(run), costModelText(run), run.notRun ? '—' : costTokenCell(run.tokens, ticket.ticket, index),
      costKindText(run, 'failed'), costKindText(run, 'repeated'), costRunUsd(run)], 'cost-attempt'));
    const toggle = costFocus(element('button', flowStageName(name), 'cost-toggle'), id);
    toggle.type = 'button';
    const show = open => {
      toggle.setAttribute('aria-expanded', String(open));
      for (const attempt of attempts) attempt.hidden = !open;
    };
    show(costsState.expanded.has(id));
    toggle.onclick = () => {
      const open = !costsState.expanded.has(id);
      costsState.expanded[open ? 'add' : 'delete'](id);
      show(open);
    };
    const first = element('td');
    first.append(toggle);
    return [costCells([first, String(stage.attempts), formatRunTime(stage.runMin), stage.models.map(modelText).join(', '),
      costTokenCell(stage.tokens, ticket.ticket, name), costFailedCell(stage), figureCell(stage, 'repeated'),
      costLabel(stage.costUsd, stage.sharedAttempts, stage.missingAttempts)]), ...attempts];
  });
  // Sessions of one stage are in its row; the others get their own, so the column adds up.
  rows.push(...ticket.shared.filter(session => session.stages.length > 1).map(session => costCells(['Sesión compartida: ' +
    session.stages.map(flowStageName).join(', '), '', '', session.models.map(modelText).join(', '), '', '', '', formatUsd(session.costUsd)])));
  return costTable(['Etapa', 'Intentos', 'Duración total', 'Modelos', 'Tokens', 'Sin éxito', 'Repetidas', 'Costo'], rows);
}
function costAttemptTable(ticket) {
  const rows = ticket.runs.map((run, index) => costCells([costStartCell(flowStageName(run.stage), run), costTryText(run),
    costOutcomeCell(run), costModelText(run), costRunTime(run),
    run.notRun ? '—' : costTokenCell(run.tokens, ticket.ticket, index), costRunUsd(run)]));
  rows.push(...ticket.shared.map(session => costCells([session.stages.map(flowStageName).join(', '),
    countOf(session.attempts, 'intento', 'intentos'), 'Sesión compartida', session.models.map(modelText).join(', '), '', '',
    formatUsd(session.costUsd)])));
  return costTable(['Etapa', 'Intento', 'Resultado', 'Modelo · effort', 'Duración', 'Tokens', 'Costo'], rows);
}
document.querySelector('#costs-refresh').onclick = () => void loadCosts();
for (const [id, key] of [['#costs-period','period'], ['#costs-since','since'], ['#costs-until','until'], ['#costs-stage','stage'], ['#costs-delivery','delivery'], ['#costs-order','order'], ['#costs-by','by']])
  document.querySelector(id).onchange = event => {
    costsState[key] = event.target.value;
    paintCosts();
  };
// The page renders when its data changes, so a day that turns over an idle page is noticed here.
setInterval(() => { if (costsState.open) paintCostReport(); }, 60000);
// costs:end
