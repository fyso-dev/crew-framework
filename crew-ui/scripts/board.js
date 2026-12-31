
// Board evidence and decisions are bound to the last report shown by the project.
let boardMonitor = null, boardReport = null, boardBusy = false, boardLoadKey, boardConfirmation, boardLimit = 12, boardReviewSignature, loadingBoardReview = false;
const boardSelected = new Set(), boardExpanded = new Set();
const boardActions = new Map([
  ['Check the linked pull requests, current checks and review state.','Revisar los pull requests vinculados, los checks y el estado de revisión.'],
  ['Review the merged delivery evidence for this board item.','Revisar la evidencia de entrega que aportan los cambios integrados.'],
  ['Review the scoped zero-recurrence evidence and decide this item’s disposition.','Revisar la evidencia de que el problema no reapareció y decidir qué hacer con el ítem.'],
  ['Verify delivery for the recorded workflow run.','Verificar la entrega de la ejecución registrada.'],
  ['Review the available evidence and identify the item’s next step.','Revisar la evidencia disponible y definir el próximo paso.'],
]);
const boardCategoryLabels = new Map([['PIPELINE','Revisar PR'],['OWNER','Revisión del responsable'],['DONE','Entrega verificada'],['STALE','Revisar vigencia']]);
function boardCategoryLabel({recommendation}) {
  if (recommendation?.category === 'STALE') {
    if (recommendation.reason === 'inactivity') return 'Inactividad';
    if (recommendation.reason === 'datadog') return 'Cero recurrencias en la ventana de Datadog';
  }
  return boardCategoryLabels.get(recommendation?.category);
}
function boardActionLabel({recommendation}) {
  if (recommendation?.reason === 'inactivity') return 'Revisar el período de inactividad con el responsable y decidir el próximo paso del ítem.';
  return boardActions.get(recommendation?.action) ?? recommendation?.action;
}
const boardNode = id => document.querySelector('#' + id);
const boardDialog = boardNode('board-confirm');
const boardDate = value => typeof value === 'string' && value ? flowDate(value) : '';
const boardItems = () => Array.isArray(boardReport?.items) ? boardReport.items : [];
const pendingBoardIds = () => new Set(Array.isArray(boardReport?.pending) ? boardReport.pending : []);
const boardChangeIds = kind => new Set(Array.isArray(boardReport?.changes?.[kind]) ?
  boardReport.changes[kind].map(value => typeof value === 'string' ? value : value?.id).filter(Boolean) : []);
const boardItemRef = item => [item.repo,item.number ? '#' + item.number : item.id].filter(Boolean).join(' ');
const boardAuditView = () => boardNode('board-filter').value === 'audit';
const boardAuditProposals = () => new Map((Array.isArray(boardReport?.audit) ? boardReport.audit : []).map(proposal => [proposal.id,proposal]));
const boardAuditKinds = new Map([
  ['delivery','Entrega registrada'], ['stale','Revisar vigencia'], ['needs-ticket','Falta ticket'],
  ['pipeline','Revisar PR'], ['owner','Revisión del responsable'],
]);
/** The board item's title, only when a board report the page already loaded has it. */
function boardItemTitle(task) {
  const link = flows?.find(run => run.task === task)?.board;
  const item = link && boardItems().find(entry => entry.id === link.itemId);
  return typeof item?.title === 'string' ? item.title : '';
}
function boardLink(value, label) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) {
      const link = element('a',label);
      link.href = url.href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      return link;
    }
  } catch { /* Browser storage may be blocked; the page works without it. */ }
  return element('span',label);
}
function updateBoardTaskLink(link) {
  const ticket = link.dataset.auditTask;
  link.hidden = !taskInspection || !Object.hasOwn(taskInspection,ticket);
  if (link.hidden) link.removeAttribute('href');
  else link.href = '#' + new URLSearchParams({ticket});
}
function filteredBoardItems() {
  const pending = pendingBoardIds(), added = boardChangeIds('added'), changed = boardChangeIds('changed'), unchanged = boardChangeIds('unchanged');
  const period = boardNode('board-filter').value;
  const category = boardNode('board-category').value;
  const audit = period === 'audit' ? boardAuditProposals() : null;
  const priority = item => [
    item.open && item.unevidenced ? 0 : item.open && item.unresolved ? 1 : item.open ? 2 : 3,
    pending.has(item.id) ? 0 : 1,
    added.has(item.id) ? 0 : changed.has(item.id) ? 1 : 2,
  ];
  return boardItems().filter(item => (!category || item.recommendation?.category === category) && (period === 'all' ||
    (period === 'goal' && item.open) || (period === 'pending' && pending.has(item.id)) ||
    (period === 'unchanged' && unchanged.has(item.id)) || (audit?.has(item.id) && pending.has(item.id)) ||
    (period === 'focus' && (item.open || pending.has(item.id) || added.has(item.id) || changed.has(item.id)))))
    .sort((a,b) => {
      const left = priority(a), right = priority(b);
      return left[0]-right[0] || left[1]-right[1] || left[2]-right[2] ||
        (a.repo ?? '').localeCompare(b.repo ?? '') || (a.number ?? 0)-(b.number ?? 0);
    });
}
const visibleBoardItems = () => filteredBoardItems().slice(0,boardLimit);
function boardPrSummary(prs) {
  if (!prs?.length) return '';
  const notes = [prs.length + (prs.length === 1 ? ' PR' : ' PRs')];
  const flags = [
    [pr => pr.mergeable === 'CONFLICTING','con conflictos'],
    [pr => ['FAILURE','ERROR'].includes(pr.checks),'con checks fallidos'],
    [pr => ['PENDING','EXPECTED'].includes(pr.checks),'con checks pendientes'],
    [pr => pr.reviewDecision === 'CHANGES_REQUESTED','con cambios pedidos'],
    [pr => pr.linkVerified === false,'sin vínculo confirmado'],
    [pr => pr.state === 'OPEN','abierto','abiertos'],
  ];
  for (const [match,label,plural = label] of flags) {
    const count = prs.filter(match).length;
    if (count) notes.push(count + ' ' + (count === 1 ? label : plural));
  }
  return notes.join(' · ');
}
function renderBoardControls() {
  const stale = Boolean(boardReport?.revision && boardMonitor?.revision && boardMonitor.revision !== boardReport.revision);
  const audit = boardAuditView();
  const pending = pendingBoardIds(), count = boardSelected.size;
  const visiblePending = visibleBoardItems().some(item => pending.has(item.id) && !boardSelected.has(item.id));
  boardNode('board-select').hidden = audit || !visiblePending;
  boardNode('board-clear').hidden = audit || !count;
  boardNode('board-refresh').disabled = boardBusy;
  boardNode('board-refresh').textContent = boardBusy ? 'Procesando…' : 'Actualizar tablero';
  for (const [id,label] of [['board-approve','Aprobar'],['board-reject','Rechazar']]) {
    const button = boardNode(id);
    button.hidden = audit || !count;
    button.disabled = audit || boardBusy || stale;
    button.textContent = label + ' ' + count;
  }
  for (const input of boardNode('board-items').querySelectorAll('input,button')) input.disabled = boardBusy || stale;
}
function renderBoardItem(item, pending, proposal) {
  const row = element('article',undefined,'card');
  const head = element('div',undefined,'board-item-summary');
  const ref = boardItemRef(item);
  if (pending) {
    const check = element('input');
    check.type = 'checkbox';
    check.checked = boardSelected.has(item.id);
    check.setAttribute('aria-label','Seleccionar ' + ref);
    check.onchange = () => {
      if (check.checked) boardSelected.add(item.id);
      else boardSelected.delete(item.id);
      renderBoardControls();
    };
    const label = element('label');
    label.append(check);
    head.append(label);
  }
  const title = element('h3');
  title.append(boardLink(item.url,[ref,item.title].filter(Boolean).join(' · ')));
  head.append(title);
  row.append(head);
  const added = boardChangeIds('added').has(item.id), changed = boardChangeIds('changed').has(item.id);
  const state = [item.ticket,item.status,proposal ? boardAuditKinds.get(proposal.kind) : boardCategoryLabel(item),
    added ? 'Nuevo' : changed ? 'Con cambios' : '',item.unevidenced ? 'Sin evidencia' : '',
    item.decision?.decision === 'approve' ? 'Aprobada' : item.decision?.decision === 'reject' ? 'Rechazada' : '']
    .filter(value => typeof value === 'string' && value).join(' · ');
  if (state) row.append(element('p',state,'board-meta'));
  const prSummary = boardPrSummary(item.prs);
  if (prSummary) row.append(element('p',prSummary,'board-meta'));
  const recommendation = item.recommendation;
  if (proposal) {
    row.append(element('p',proposal.action));
    if (proposal.owner) row.append(element('p','Responsable sugerido · ' + proposal.owner,'board-meta'));
    if (typeof item.ticket === 'string' && /^[A-Z][A-Z0-9]{0,19}-[1-9]\d{0,14}$/.exec(item.ticket)?.[0] === item.ticket) {
      const taskLink = element('a','Abrir tarea ' + item.ticket,'session-link');
      taskLink.dataset.auditTask = item.ticket;
      updateBoardTaskLink(taskLink);
      row.append(taskLink);
    }
    if (proposal.related?.length) {
      const hints = element('p','Posibles issues relacionados · ','board-meta');
      for (const [index, issue] of proposal.related.entries()) {
        if (index) hints.append(' · ');
        const url = 'https://github.com/' + issue.repo + '/issues/' + issue.number;
        hints.append(boardLink(issue.url === url ? url : null,boardItemRef(issue)));
      }
      row.append(hints);
    }
  } else if (recommendation?.action) {
    row.append(element('p',[boardActionLabel(item),recommendation.owner].filter(Boolean).join(' · '),'board-meta'));
  }
  const detail = element('details');
  detail.open = boardExpanded.has(item.id);
  detail.ontoggle = () => {
    if (detail.open) boardExpanded.add(item.id);
    else boardExpanded.delete(item.id);
  };
  detail.append(element('summary','Evidencia y detalles'));
  const dates = [item.lastActivityAt && 'Última actividad ' + boardDate(item.lastActivityAt), item.updatedAt && 'Actualizado ' + boardDate(item.updatedAt)].filter(Boolean);
  if (dates.length) detail.append(element('p',dates.join(' · '),'board-meta'));
  if (Array.isArray(item.assignees) && item.assignees.length) detail.append(element('p','Asignado a ' + item.assignees.join(', '),'board-meta'));
  const records = element('ul');
  if (item.decision?.at) detail.append(element('p','Decisión registrada ' + boardDate(item.decision.at),'board-meta'));
  if (item.ticket) {
    const line = element('li');
    line.append(boardLink(item.evidence?.find(row => row.kind === 'ticket')?.url,item.ticket));
    records.append(line);
  }
  for (const pr of Array.isArray(item.prs) ? item.prs : []) {
    const line = element('li');
    line.append(boardLink(pr.url,pr.number ? 'PR #' + pr.number : 'Pull request'));
    const notes = [pr.state,(pr.baseRefName ?? pr.base),boardDate(pr.mergedAt ?? pr.updatedAt),
      pr.linkVerified === false ? 'Referencia del cuerpo sin vínculo confirmado' : ''].filter(Boolean);
    if (notes.length) line.append(' · ' + notes.join(' · '));
    records.append(line);
  }
  for (const evidence of Array.isArray(item.evidence) ? item.evidence : []) {
    const line = element('li');
    const range = evidence.windowStart && evidence.windowEnd ?
      'Ventana ' + boardDate(evidence.windowStart) + ' a ' + boardDate(evidence.windowEnd) : '';
    const details = [boardDate(evidence.at),range].filter(Boolean).join(' · ');
    line.append(boardLink(evidence.url,evidence.label ?? evidence.kind ?? 'Evidencia'),details ? ' · ' + details : '');
    records.append(line);
  }
  detail.append(records.childElementCount ? records : element('p','Sin evidencia registrada.','board-meta'));
  row.append(detail);
  if (pending) {
    const actions = element('div',undefined,'board-actions');
    for (const [decision,label] of [['approve','Aprobar'],['reject','Rechazar']]) {
      const button = element('button',label,'pill line');
      button.type = 'button';
      button.onclick = event => { if (event.isTrusted) confirmBoardDecision(decision,[item.id]); };
      actions.append(button);
    }
    row.append(actions);
  }
  return row;
}
function renderBoardItems() {
  const list = boardNode('board-items');
  const pending = pendingBoardIds();
  const audit = boardAuditView() ? boardAuditProposals() : null;
  const matched = filteredBoardItems(), items = matched.slice(0,boardLimit);
  list.replaceChildren(...items.map(item => renderBoardItem(item,!audit && pending.has(item.id),audit?.get(item.id))));
  boardNode('board-audit-note').hidden = !audit || !boardReport?.revision;
  boardNode('board-more').hidden = items.length >= matched.length;
  boardNode('board-visible-count').textContent = items.length + ' de ' + matched.length;
  if (boardReport?.revision && !items.length)
    list.append(element('p',audit ? 'No hay propuestas de limpieza para este filtro.' : 'No hay ítems para este filtro.','muted'));
  renderBoardControls();
}
function renderBoardReview() {
  const panel = boardNode('board-pm');
  const review = boardReport?.review;
  panel.hidden = !review?.revision || review.revision !== boardReport?.revision ||
    Boolean(boardMonitor?.revision && review.revision !== boardMonitor.revision);
  if (panel.hidden) return;
  const signature = JSON.stringify(review);
  if (boardReviewSignature === signature) return;
  boardReviewSignature = signature;
  const at = boardDate(review.submittedAt);
  boardNode('board-pm-context').textContent = (at ? at + ' · ' : '') +
    'Informe consultivo. Las decisiones requieren confirmación del operador.';
  boardNode('board-pm-summary').textContent = review.summary ?? '';
  const itemsById = new Map(boardItems().map(item => [item.id,item]));
  const ref = row => {
    const item = itemsById.get(row?.id) ?? row;
    return item ? boardItemRef(item) : '';
  };
  const changeLabels = {added:'Nuevo',changed:'Cambio',removed:'Retirado',unchanged:'Sin cambios'};
  const sections = [
    ['Motivos de cambios',review.changes,row => [ref(row),changeLabels[row?.change],row?.reason]],
    ['Propuestas por ítem',review.decisions,row => [ref(row),boardCategoryLabels.get(row?.category),row?.reason,row?.next,row?.owner]],
    ['Fuentes sin verificar',review.unverified,value => [value]],
  ];
  const notes = boardNode('board-pm-notes');
  const expanded = new Set([...notes.children].filter(detail => detail.open).map(detail => detail.dataset?.section));
  notes.replaceChildren();
  for (const [title,rows,label] of sections) {
    if (!Array.isArray(rows) || !rows.length) continue;
    const list = element('ul');
    for (const row of rows) {
      const text = label(row).filter(value => typeof value === 'string' && value).join(' · ');
      if (text) list.append(element('li',text));
    }
    if (!list.childElementCount) continue;
    const detail = element('details');
    detail.dataset.section = title;
    detail.open = expanded.has(title);
    detail.append(element('summary',title + ' (' + list.childElementCount + ')'),list);
    notes.append(detail);
  }
}
function renderBoardReport() {
  const known = Boolean(boardReport?.revision);
  boardNode('board-checked').textContent = !known ? 'Todavía no hay un informe guardado.' :
    'Última verificación ' + boardDate(boardReport.checkedAt);
  for (const id of ['board-download','board-counts','board-controls']) boardNode(id).hidden = !known;
  boardNode('board-markdown').hidden = !known || !boardReport?.markdown;
  boardNode('board-annex').hidden = !boardReport?.markdown;
  boardNode('board-annex').querySelector('pre').textContent = boardReport?.markdown ?? '';
  const counts = boardNode('board-counts');
  counts.replaceChildren();
  for (const [key,label] of [['open','En el objetivo'],['unevidenced','Sin evidencia'],['pending','Por decidir']]) {
    const number = boardReport?.counts?.[key];
    if (!Number.isSafeInteger(number) || number < 0) continue;
    const cell = element('div');
    cell.append(element('dt',label),element('dd',String(number)));
    counts.append(cell);
  }
  const goal = boardReport?.goal, description = [
    Number.isSafeInteger(goal?.baseline) ? 'Base ' + goal.baseline : '',
    Number.isSafeInteger(goal?.target) ? 'Meta ' + goal.target + ' sin evidencia' : '',
    goal?.dueDate ? 'Hasta el ' + goal.dueDate : '',
    goal?.openStatuses?.length ? goal.openStatuses.join(', ') : ''
  ].filter(Boolean);
  const goalNode = boardNode('board-goal');
  goalNode.hidden = !description.length;
  goalNode.textContent = description.join(' · ');
  const extra = boardNode('board-extra');
  const secondary = [['total','en el tablero'],['unresolved','sin resolver'],['traceable','con ticket'],['delivered','con entrega verificada']]
    .flatMap(([key,label]) => Number.isSafeInteger(boardReport?.counts?.[key]) ? [boardReport.counts[key] + ' ' + label] : []);
  extra.hidden = !known || !secondary.length;
  extra.textContent = secondary.join(' · ');
  const changes = boardNode('board-changes');
  changes.hidden = !known;
  changes.textContent = [['added','nuevos'],['changed','con cambios'],['removed','retirados'],['unchanged','sin cambios']]
    .map(([key,label]) => boardChangeIds(key).size + ' ' + label).join(' · ');
  const count = pendingBoardIds().size;
  const badge = boardNode('board-nav-count');
  badge.hidden = !count;
  badge.textContent = String(count);
  renderBoardItems();
  renderBoardReview();
}
async function boardRequest(path, body) {
  const headers = {'X-Crew-Request':path === 'board-decision' ? 'approval' : 'project-session'};
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(path,{cache:'no-store',method:body ? 'POST' : 'GET',headers,
    ...(body ? {body:JSON.stringify(body)} : {})});
  const result = await response.json().catch(() => null);
  if (!response.ok) throw Object.assign(Error(result?.error || 'No se pudo consultar el tablero.'), {status:response.status,report:result?.report});
  if (!result || typeof result.enabled !== 'boolean') throw Error('El informe del tablero llegó incompleto.');
  return result;
}
function applyBoardReport(report) {
  boardReport = report;
  const pending = pendingBoardIds();
  for (const id of boardSelected) if (!pending.has(id)) boardSelected.delete(id);
  renderBoardReport();
}
const boardMonitorKey = () => JSON.stringify([boardMonitor?.revision,boardMonitor?.checkedAt,boardMonitor?.reviewAt]);
function showBoardReport() {
  renderBoardReview();
  // An archive or a new task can change the links without changing the board snapshot.
  if (boardAuditView()) for (const link of boardNode('board-items').querySelectorAll('[data-audit-task]')) updateBoardTaskLink(link);
  const key = boardMonitorKey();
  if (boardBusy || loadingBoardReview || key === boardLoadKey || boardDialog.open) return;
  const sameRevision = Boolean(boardReport?.revision && boardMonitor?.revision === boardReport.revision);
  const reviewChanged = sameRevision && (boardReport.review?.submittedAt ?? null) !== (boardMonitor?.reviewAt ?? null);
  const reviewOnly = reviewChanged && (boardSelected.size || boardReport.checkedAt === boardMonitor?.checkedAt);
  if (boardSelected.size && !reviewOnly) {
    if (boardReport?.revision && !sameRevision)
      boardNode('board-feedback').textContent = 'Cambió la evidencia del tablero. Actualiza el informe antes de confirmar decisiones.';
    renderBoardControls();
    return;
  }
  boardLoadKey = key;
  if (reviewOnly) loadingBoardReview = true;
  else {
    boardBusy = true;
    renderBoardControls();
  }
  return boardRequest('board-report').then(report => {
    if (reviewOnly) {
      if (boardReport?.revision === report.revision) {
        boardReport = {...boardReport,review:report.review};
        renderBoardReview();
      }
    } else if (!boardSelected.size) applyBoardReport(report);
  }).catch(error => {
    if (error.status === 404 && !reviewOnly) renderBoardReport();
    else boardNode('board-feedback').textContent = error.message;
  }).finally(() => {
    if (reviewOnly) loadingBoardReview = false;
    else {
      boardBusy = false;
      renderBoardControls();
    }
  });
}
boardNode('board-refresh').onclick = async event => {
  if (!event.isTrusted || boardBusy) return;
  boardBusy = true;
  boardNode('board-feedback').textContent = '';
  renderBoardControls();
  try {
    const report = await boardRequest('board-refresh',{});
    applyBoardReport(report);
    await reload();
  } catch (error) {
    boardNode('board-feedback').textContent = error.message;
  } finally {
    boardBusy = false;
    renderBoardControls();
  }
};
for (const id of ['board-filter','board-category']) {
  boardNode(id).onchange = () => { boardLimit = 12; renderBoardItems(); };
}
boardNode('board-more').onclick = () => { boardLimit += 12; renderBoardItems(); };
boardNode('board-select').onclick = () => {
  if (boardAuditView()) return;
  const pending = pendingBoardIds();
  for (const item of visibleBoardItems()) if (pending.has(item.id)) boardSelected.add(item.id);
  renderBoardItems();
};
boardNode('board-clear').onclick = () => { boardSelected.clear(); renderBoardItems(); showBoardReport(); };
function downloadBoardFile(content, type, extension) {
  downloadFile(content, type, 'crew-tablero-' + (boardReport.checkedAt?.slice(0,10) ?? 'informe') + '.' + extension);
}
function downloadFile(content, type, name) {
  const file = new Blob([content],{type});
  const url = URL.createObjectURL(file);
  const link = element('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url),1000);
}
boardNode('board-download').onclick = () => {
  if (boardReport?.revision) downloadBoardFile(JSON.stringify(boardReport,null,2) + '\n','application/json','json');
};
boardNode('board-markdown').onclick = () => {
  if (boardReport?.revision && boardReport.markdown) downloadBoardFile(boardReport.markdown,'text/markdown;charset=utf-8','md');
};
function confirmBoardDecision(decision, ids) {
  if (boardAuditView() || boardBusy || !boardReport?.revision || !ids.length || (boardMonitor?.revision && boardMonitor.revision !== boardReport.revision)) return;
  const pending = pendingBoardIds(), targets = boardItems().filter(item => ids.includes(item.id) && pending.has(item.id));
  if (targets.length !== ids.length) return;
  boardConfirmation = {revision:boardReport.revision,ids,decision};
  boardNode('board-confirm-title').textContent = (decision === 'approve' ? 'Aprobar' : 'Rechazar') +
    (targets.length === 1 ? ' esta recomendación' : ' estas ' + targets.length + ' recomendaciones');
  boardNode('board-confirm-list').replaceChildren(...targets.map(item => element('li',
    [boardItemRef(item),item.title,boardActionLabel(item)].filter(Boolean).join(' · '))));
  boardDialog.showModal();
}
boardNode('board-approve').onclick = event => { if (event.isTrusted) confirmBoardDecision('approve',[...boardSelected]); };
boardNode('board-reject').onclick = event => { if (event.isTrusted) confirmBoardDecision('reject',[...boardSelected]); };
boardNode('board-confirm-cancel').onclick = () => boardDialog.close();
boardDialog.onclose = () => {
  boardConfirmation = undefined;
  if (boardView()) void showBoardReport();
};
boardNode('board-confirm-submit').onclick = async event => {
  if (!event.isTrusted || boardAuditView() || boardBusy || !boardConfirmation || !boardDialog.open) return;
  const decision = boardConfirmation;
  boardBusy = true;
  boardDialog.close();
  renderBoardControls();
  try {
    const report = await boardRequest('board-decision',decision);
    applyBoardReport(report);
    boardNode('board-feedback').textContent = 'Decisión registrada localmente.';
    await reload();
  } catch (error) {
    if (error.status === 409) {
      if (error.report) applyBoardReport(error.report);
      else {
        const report = await boardRequest('board-report').catch(() => null);
        if (report) applyBoardReport(report);
      }
      await reload().catch(() => { /* The next poll retries and shows that the feed is unavailable. */ });
      boardNode('board-feedback').textContent = 'Cambió el estado del tablero. Revisa el informe antes de confirmar otra decisión.';
    } else boardNode('board-feedback').textContent = error.message;
  } finally {
    boardBusy = false;
    renderBoardControls();
  }
};
