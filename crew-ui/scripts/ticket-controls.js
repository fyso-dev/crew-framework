let flowPolicy = {}, flowOwned = {};
const isFlowOwned = key => !!key && Object.hasOwn(flowOwned,taskKey(key)) && flowOwned[taskKey(key)] === true;
const standaloneDenied = () => flowPolicy?.strict && !flowPolicy.allowStandalone;
let taskRequireEvidence = [], taskRoles = {}, taskHistory = {};
let taskTransitions = {}, taskWorkflowError = null, savingStatus = false;
let taskRetry = null, sessionGroups = {}, taskStatuses = {}, taskKeys = {}, taskStatusLabels = {};
let taskRefs = {}, taskStages = {}, taskStageHistory = {};
// The full reference of a task declared by its sessions, else the key itself.
const taskRef = key => Object.hasOwn(taskRefs,key) ? taskRefs[key] : key;
const sessionStage = session => Object.hasOwn(taskStages,session) ? taskStages[session] : '';
// The stage a session had when a run started (time in ms): a later change never relabels an earlier run.
const stageAt = (session,time) => (Object.hasOwn(taskStageHistory,session) &&
  taskStageHistory[session].findLast(([since]) => since <= time)?.[1]) || '';
// A stage is a status code; `plan` and `doc` are the usual short names of two of them.
const stageStatus = stage => stage === 'plan' ? 'planned' : stage === 'doc' ? 'docs' : stage;
const stageLabel = stage => taskStatusLabels[stageStatus(stage)] ?? stage;
const stageRank = stage => {
  const codes = Object.keys(taskStatusLabels), index = codes.indexOf(stageStatus(stage));
  return index < 0 ? codes.length : index;
};
const devVersion = document.documentElement.dataset.devVersion;
let operatorEditing = () => false, operatorSelectionChanged = () => {}, operatorTicketOpened = () => {}, operatorTicketArchived = () => {};
let operatorActivity = () => {}, operatorInView = () => {}, ticketsWaiting = () => {};
const devBadge = devVersion && element('span','DEV','pill soft');
if (devBadge) connection.before(devBadge);
const taskFilter = document.querySelector('#task-filter');
const taskEditor = document.querySelector('#task-status');
const taskKey = key => Object.hasOwn(taskKeys,key) ? taskKeys[key] : key;
const taskStatus = key => Object.hasOwn(taskStatuses,key) ? taskStatuses[key] : 'unset';
const taskMembers = key => Object.hasOwn(sessionGroups,key) ? sessionGroups[key] : [key];
const sessionMatches = key => !selected || taskKey(key) === selected;
const sharedTask = key => taskMembers(key).some(session => session !== key);
// Keep note text outside all shared UI state, including the operator snapshot.
const personalNote = document.querySelector('#personal-note');
const noteInput = personalNote.querySelector('textarea');
const noteFeedback = personalNote.querySelector('[role=status]');
const noteDelete = document.querySelector('#note-delete');
const noteRetry = document.querySelector('#note-retry');
const noteWarning = document.querySelector('#note-warning');
const noteDrafts = new Map();
let noteKey, noteFailed = false;
// The note is in the menu: a failure is also said outside it.
function showNoteWarning() { noteWarning.hidden = personalNote.hidden || !noteFailed; }
noteWarning.onclick = () => {
  ticketMenu.open = personalNote.open = true;
  placeTicketMenu();
  (noteInput.disabled ? noteRetry : noteInput).focus();
};
function noteState(message, failed = false) {
  noteFeedback.textContent = message;
  noteRetry.hidden = !failed;
  noteDelete.disabled = !noteInput.value;
  personalNote.querySelector('summary').textContent = 'Nota personal' +
    (failed ? ' · Sin guardar' : noteInput.value ? ' · Ver nota' : '');
  noteFailed = failed;
  noteWarning.textContent = noteInput.disabled ? 'Nota no disponible' : 'Nota sin guardar';
  showNoteWarning();
}
function saveNote() {
  if (!noteKey) return;
  try {
    localStorage.setItem(noteKey,noteInput.value);
    noteDrafts.delete(noteKey);
    noteState('Guardada');
  } catch {
    noteDrafts.set(noteKey,noteInput.value);
    noteState('No se pudo guardar. Copia el texto antes de salir.',true);
  }
}
function readNote() {
  try {
    noteInput.value = localStorage.getItem(noteKey) ?? '';
    noteInput.disabled = false;
    noteState(noteInput.value ? 'Guardada' : '');
  } catch {
    noteInput.value = '';
    noteInput.disabled = true;
    noteState('No se pudo acceder a las notas de este navegador.',true);
  }
}
noteInput.oninput = saveNote;
noteRetry.onclick = () => noteInput.disabled ? readNote() : saveNote();
noteDelete.onclick = () => {
  if (!noteKey || !confirm('¿Borrar la nota personal de ' + taskKey(selected) + ' en este navegador?')) return;
  try {
    localStorage.removeItem(noteKey);
    noteDrafts.delete(noteKey);
    noteInput.value = '';
    noteState('Nota borrada');
    noteInput.focus();
  } catch { noteFeedback.textContent = 'No se pudo borrar. Vuelve a intentarlo.'; }
};
window.addEventListener('beforeunload',event => {
  if (noteDrafts.size) { event.preventDefault(); event.returnValue = true; }
});
function renderNote(visible) {
  personalNote.hidden = !visible || !selected || !hasLoaded;
  showNoteWarning();
  if (personalNote.hidden) return;
  const project = document.documentElement.dataset.project || location.pathname;
  const key = 'crew.personal-note.' + JSON.stringify([project,taskKey(selected)]);
  if (noteKey === key) return;
  noteKey = key;
  personalNote.open = noteDrafts.has(key);
  if (!noteDrafts.has(key)) return readNote();
  noteInput.disabled = false;
  noteInput.value = noteDrafts.get(key);
  noteState('No se pudo guardar. Copia el texto antes de salir.',true);
}
function normalizeSelection() {
  const task = taskKey(selected);
  if (task === selected) return;
  selected = task;
  const hash = new URLSearchParams(location.hash.slice(1));
  if (hash.has('ticket')) {
    hash.set('ticket',task);
    history.replaceState(history.state,'','#' + hash);
  }
}
taskFilter.onchange = () => render();
function updateTaskEditor() {
  taskEditor.disabled = savingStatus || !!taskWorkflowError || isFlowOwned(selected) || standaloneDenied();
  if (savingStatus) return;
  const current = taskStatus(selected);
  taskEditor.value = current;
  const allowed = taskTransitions?.[current];
  for (const option of taskEditor.options) {
    const evidence = taskRequireEvidence.includes(option.value) && option.value !== current;
    const terminal = flowPolicy?.strict && option.value === 'done' && option.value !== current;
    option.hidden = !!terminal;
    option.disabled = terminal || evidence || (Array.isArray(allowed) && option.value !== current && !allowed.includes(option.value));
    option.textContent = taskStatusLabels[option.value] + (evidence ? ' · requiere evidencia del operador' : '');
  }
}
const verifyMerge = document.querySelector('#verify-merge');
function eligibleMerge() {
  if (!flowPolicy?.strict || !isFlowOwned(selected) || taskStatus(selected) === 'done' ||
      !taskTransitions[taskStatus(selected)]?.includes('done') || taskWorkflowError) return null;
  return flows?.find(item => item.task === selected && item.status === 'completed' && item.step === item.steps.length &&
    item.board?.type === 'PullRequest' && item.board.status === 'synced' && item.attemptId &&
    item.timeline?.some(event => event.event === 'completed' && event.step === item.step && event.jobId === item.attemptId));
}
verifyMerge.onclick = () => {
  const item = eligibleMerge();
  if (item && !savingStatus && window.confirm('¿Verificar el merge de ' + item.board.ref + ' y cerrar la tarea local si coincide? No se modifica GitHub.')) {
    void saveStatus('done');
  }
};
taskEditor.onchange = () => saveStatus(taskEditor.value);
async function saveStatus(status) {
  const session = selected;
  verifyMerge.disabled = true;
  savingStatus = true;
  taskEditor.disabled = true;
  sessionFeedback.textContent = '';
  try {
    await sessionRequest('task-status', {session,status});
    await reload();
  } catch (error) {
    sessionFeedback.textContent = error.message;
  } finally {
    savingStatus = false;
    verifyMerge.disabled = false;
    updateTaskEditor();
  }
}
/** The keys the filter shows. `above` are listed under attention: not counted, only mentioned when they are all there is. */
function filterSessions(keys,above = []) {
  const labels = Object.entries(taskStatusLabels);
  const approvals = new Set((flows ?? []).filter(item => item.status === 'approval').map(item => item.task));
  const filterStatus = key => approvals.has(taskKey(key)) ? 'approval' : taskStatus(key);
  const filterLabels = approvals.size && !Object.hasOwn(taskStatusLabels,'approval') ? [...labels,['approval','Por aprobar']] : labels;
  const warning = document.querySelector('#task-workflow-error');
  warning.hidden = !taskWorkflowError;
  warning.textContent = taskWorkflowError ?? '';
  const elsewhere = document.querySelector('#sessions-above');
  elsewhere.hidden = true;
  taskFilter.hidden = !labels.length;
  if (!labels.length) return keys;
  const tasks = new Map(keys.map(key => [taskKey(key), filterStatus(key)]));
  const totals = new Map();
  for (const status of tasks.values()) totals.set(status, (totals.get(status) ?? 0) + 1);
  const unfinished = tasks.size - (totals.get('done') ?? 0);
  const options = [[':open','Sin finalizar (' + unfinished + ')'], [':all','Todas las tareas (' + tasks.size + ')'],
    ...filterLabels.map(([code,label]) => [code,label + ' (' + (totals.get(code) ?? 0) + ')'])];
  const signature = JSON.stringify(options);
  if (taskFilter.dataset.options !== signature) {
    const previous = taskFilter.dataset.options ? taskFilter.value : devVersion ? history.state?.taskFilter : undefined;
    taskFilter.replaceChildren(...options.map(([code,label]) => new Option(label,code)));
    taskFilter.value = options.some(([code]) => code === previous) ? previous : ':open';
    taskFilter.dataset.options = signature;
    taskEditor.replaceChildren(...labels.map(([code,label]) => new Option(label,code)));
  }
  document.querySelector('#task-key').textContent = 'Estado';
  document.querySelector('#task-editor').title = 'Estado local de ' + taskKey(selected);
  updateTaskEditor();
  const matches = key => taskFilter.value === ':open' ? filterStatus(key) !== 'done'
    : taskFilter.value === ':all' || filterStatus(key) === taskFilter.value;
  const shown = keys.filter(matches);
  elsewhere.hidden = shown.length > 0 || !above.some(matches);
  return shown;
}
// ticket-menu:start
// Secondary ticket details, in one floating panel.
const ticketMenu = document.querySelector('#ticket-menu');
const ticketMenuButton = document.querySelector('#ticket-menu-button');
const ticketMenuPanel = document.querySelector('#ticket-menu-panel');
/** Under its button, or above it without room below; always inside the viewport. */
function placeTicketMenu() {
  if (!ticketMenu.open) return;
  // The rectangle and the window are in screen pixels; the panel is placed in page pixels, which the zoom scales.
  const zoom = pageZoom(), rect = ticketMenuButton.getBoundingClientRect();
  const button = {top:rect.top / zoom, bottom:rect.bottom / zoom, right:rect.right / zoom}, height = innerHeight / zoom;
  const gap = 4, edge = 16, content = ticketMenuPanel.scrollHeight + 2;
  const below = height - edge - button.bottom - gap, above = button.top - gap - edge;
  const top = Math.max(edge, below >= Math.min(content,320) || below >= above ? button.bottom + gap : button.top - gap - Math.min(content,above));
  const width = ticketMenuPanel.offsetWidth;
  ticketMenuPanel.style.left = Math.max(edge, Math.min(button.right - width, document.documentElement.clientWidth / zoom - edge - width)) + 'px';
  ticketMenuPanel.style.top = top + 'px';
  ticketMenuPanel.style.maxHeight = (height - edge - top) + 'px';
}
/** Once the render under way is done: what it drew can move the button or make the panel taller. */
function placeTicketMenuSoon() {
  if (ticketMenu.open) Promise.resolve().then(placeTicketMenu);
}
/** Why the stage cannot be changed by hand, or nothing. */
function stageLock() {
  if (isFlowOwned(selected)) return 'El flujo controla esta tarea. No se permiten cambios manuales de etapa.';
  return (standaloneDenied() ? 'El proyecto requiere un flujo para iniciar tareas.' : taskWorkflowError) || '';
}
/** On Sesiones the menu is there for a ticket, for an open conversation or to explain a lock. */
function sessionMenuVisible() { return !!(selected || chosenSession || stageLock()); }
/** The menu belongs to one ticket: it leaves with it, and stays as it is while the page refreshes. */
function showTicketMenu(visible, key) {
  ticketMenu.hidden = !visible;
  if (!visible || ticketMenu.dataset.ticket !== key) ticketMenu.open = false;
  ticketMenu.dataset.ticket = key;
  placeTicketMenuSoon();
}
/** Rebuilds a part of the menu without closing what was opened in it or dropping the focus. */
function rebuildMenuBox(box, build) {
  const all = css => [...box.querySelectorAll(css)];
  // By name, not by place: a section can appear above another between two renders.
  const name = node => node.tagName === 'A' ? 'link ' + node.href :
    (node.tagName === 'SUMMARY' ? node.parentElement : node).dataset.section;
  const open = new Map(all('details').map(details => [name(details),details.open]));
  const held = all('summary,a').find(node => node === document.activeElement);
  const focused = held && name(held);
  build();
  for (const details of all('details')) if (open.has(name(details))) details.open = open.get(name(details));
  if (focused) all('summary,a').find(node => name(node) === focused)?.focus({preventScroll:true});
  placeTicketMenuSoon();
}
ticketMenu.ontoggle = placeTicketMenu;
// The sections inside: their toggle does not bubble.
ticketMenuPanel.addEventListener('toggle',placeTicketMenu,true);
// Captured first: Escape closes the menu, not also the conversation behind it.
addEventListener('keydown',event => {
  if (!ticketMenu.open || event.key !== 'Escape' || event.isComposing) return;
  event.preventDefault();
  event.stopPropagation();
  ticketMenu.open = false;
  ticketMenuButton.focus();
},true);
addEventListener('pointerdown',event => {
  if (!ticketMenu.open || ticketMenu.contains(event.target)) return;
  ticketMenu.open = false;
  // After the press has moved the focus: only one on nothing focusable sends it back to the button.
  setTimeout(() => {
    if (!document.activeElement || document.activeElement === document.body) ticketMenuButton.focus({preventScroll:true});
  });
},true);
addEventListener('resize',placeTicketMenu);
addEventListener('scroll',event => { if (!ticketMenu.contains(event.target)) placeTicketMenu(); },true);
// ticket-menu:end
function renderHandoff() {
  const panel = document.querySelector('#task-handoff');
  const key = taskKey(selected);
  const entries = Object.hasOwn(taskHistory,key) ? taskHistory[key] : [];
  const status = taskStatus(selected);
  const role = taskRoles[status];
  const changed = panel.dataset.task !== key;
  if (changed) {
    panel.open = false;
    panel.dataset.task = key;
    delete panel.dataset.signature;
    panel.lastElementChild.replaceChildren();
  }
  panel.hidden = factoryConfigurationView() || projectStatusView() || boardView() || humanActionView() || flowsView() || improvementView() || optimizationView() || costsView() || catalogView() || !selected || (!role && !entries.length);
  if (panel.hidden) return;
  const signature = JSON.stringify([key,entries,status,role,taskStatusLabels]);
  if (panel.dataset.signature === signature) return;
  panel.dataset.signature = signature;
  const latest = entries.at(-1);
  const summary = panel.firstElementChild;
  const body = panel.lastElementChild;
  const historyOpen = !changed && !!body.querySelector('details[open]');
  const focused = body.contains(document.activeElement) && document.activeElement.tagName === 'SUMMARY';
  summary.replaceChildren(element('span','Entrega','disclosure-title'),
    element('span',[taskStatusLabels[status] ?? status,latest?.role || role,
      latest?.at && flowDate(latest.at)].filter(Boolean).join(' · '),'disclosure-meta'));
  body.replaceChildren();
  function show(entry, target) {
    for (const [field,label] of [['summary','Resumen'],['evidence','Evidencia'],['blocker','Bloqueo'],['next','Siguiente paso'],['attempt','Devolución']]) {
      const value = field === 'evidence' ? entry.fullEvidence ?? entry.evidence : entry[field];
      if (!value) continue;
      const line = element('div',undefined,'handoff-field');
      const excerptOnly = field === 'evidence' && entry.fullEvidence == null && value.length === 1000;
      line.append(element('strong',excerptOnly ? 'Evidencia · extracto disponible' : label),messageBody(String(value)));
      target.append(line);
    }
  }
  if (!latest) body.append(element('p','Todavía no hay entregas registradas.'));
  else {
    if (latest.session) body.append(element('small','Sesión · ' + latest.session));
    show(latest,body);
  }
  if (entries.length > 1) {
    const details = element('details');
    details.open = historyOpen;
    details.append(element('summary','Cambios anteriores (' + (entries.length - 1) + ')'));
    for (const entry of entries.slice(0,-1).reverse()) {
      const block = element('div');
      block.append(element('strong',[taskStatusLabels[entry.status] ?? entry.status,entry.role,
        flowDate(entry.at),entry.session].filter(Boolean).join(' · ')));
      show(entry,block);
      details.append(block);
    }
    body.append(details);
    if (focused) details.querySelector('summary').focus({preventScroll:true});
  }
}
function renderSessionControls(showSessions, keys = []) {
  renderHandoff();
  uuidCount = keys.filter(key => uuidName.test(key) && !isFlowOwned(key)).length;
  const archiveUuid = document.querySelector('#archive-uuid-sessions');
  archiveUuid.hidden = !showSessions || !uuidCount;
  archiveUuid.textContent = 'Archivar sesiones UUID (' + uuidCount + ')';
  document.querySelector('#restore-uuid-sessions').hidden = !archived.some(item => uuidName.test(item.session));
  const operator = Boolean(document.documentElement.dataset.operator);
  // Etendo tickets are archived from the review queue; every other session from here.
  const generic = showSessions && !!selected && !(etendo && /^ETP-\d+$/.test(selected));
  const stored = generic && archived.some(item => item.session === selected);
  const archive = document.querySelector('#archive-session');
  const managed = isFlowOwned(selected);
  const lock = document.querySelector('#flow-lock');
  verifyMerge.hidden = !showSessions || !eligibleMerge();
  // The stage selector is offered only when it can change something; otherwise the menu says why not.
  const locked = stageLock();
  document.querySelector('#task-editor').hidden = !showSessions || !selected || taskFilter.hidden || !!locked;
  lock.hidden = !showSessions || !locked;
  lock.textContent = locked;
  // Seguimiento has no conversation: its menu is only there for the last delivery.
  document.querySelector('#info').hidden = !showSessions;
  const delivery = !showSessions && progressView() && !!selected && !document.querySelector('#task-handoff').hidden;
  // With the autopilot, «Iniciar» turns it on and the manual form moves to this menu, under the same conditions.
  const pilot = typeof autopilotState === 'undefined' ? null : autopilotState;
  const manual = operator && showSessions && !managed && !taskWorkflowError;
  showTicketMenu(showSessions ? sessionMenuVisible() || Boolean(pilot && manual) : delivery, selected);
  archive.hidden = !generic || sharedTask(selected) || managed;
  archive.textContent = stored ? 'Restaurar' : 'Archivar';
  archive.onclick = managed || sharedTask(selected) ? null : () => setArchived(selected, !stored);
  labelQueueArchive();
  const start = document.querySelector('#open-start-session');
  start.hidden = pilot ? !operator || !showSessions : !manual;
  start.textContent = pilot ? (pilot.enabled ? 'Detener' : 'Iniciar') : standaloneDenied() ? 'Iniciar supervisor' : 'Iniciar';
  if (pilot) {
    start.removeAttribute('aria-haspopup');
    const hint = document.querySelector('#autopilot-hint'), other = document.querySelector('#open-manual-session');
    hint.hidden = start.hidden;
    hint.textContent = !pilot.enabled ? 'Toma las tareas de ' + pilot.queue + ' del tablero, de a una.' :
      pilot.now ? 'Trabajando en ' + pilot.now.task + ' · ' + pilot.now.stage : 'Esperando tareas';
    other.hidden = !manual;
    other.textContent = standaloneDenied() ? 'Sesión manual (supervisor)…' : 'Sesión manual…';
  }
  document.querySelector('#session-controls').hidden = !showSessions;
  const box = document.querySelector('#archived-sessions');
  const signature = JSON.stringify(archived);
  box.hidden = !archived.length;
  if (signature === archivedSignature) return;
  archivedSignature = signature;
  document.querySelector('#archived-summary').textContent = 'Archivadas (' + archived.length + ')';
  document.querySelector('#archived-list').replaceChildren(...archived.map(item => {
    const row = element('li');
    const name = element('span', item.session + (item.active ? ' · en curso' : ''));
    name.title = item.session;
    const restore = element('button', 'Restaurar', 'pill line');
    restore.type = 'button';
    restore.setAttribute('aria-label', 'Restaurar ' + item.session);
    restore.onclick = () => setArchived(item.session, false);
    row.append(name, restore);
    return row;
  }));
}
const startDialog = document.querySelector('#start-session');
{
  const form = document.querySelector('#start-form'), error = document.querySelector('#start-error');
  const submit = document.querySelector('#submit-start');
  const openStartForm = async () => {
    error.textContent = '';
    startDialog.showModal();
    try {
      const response = await sessionRequest('project-sessions');
      const roles = response.roles.filter(role => !standaloneDenied() || role === 'supervisor');
      const choice = form.elements.agent.value;
      form.elements.agent.replaceChildren(new Option('Elige un rol', ''), ...roles.map(role => new Option(role, role)));
      form.elements.agent.value = standaloneDenied() && roles.length ? 'supervisor' : roles.includes(choice) ? choice : '';
      if (!roles.length) error.textContent = standaloneDenied() ? 'El proyecto no tiene un supervisor configurado.' : 'Este proyecto no tiene roles en .crew/agents.';
    } catch (failure) { error.textContent = failure.message; }
  };
  document.querySelector('#open-start-session').onclick = event =>
    typeof autopilotState !== 'undefined' && autopilotState ? toggleAutopilot(event) : openStartForm();
  document.querySelector('#open-manual-session').onclick = () => { ticketMenu.open = false; return openStartForm(); };
  document.querySelector('#cancel-start').onclick = () => startDialog.close();
  form.onsubmit = async event => {
    event.preventDefault();
    error.textContent = '';
    submit.disabled = true;
    const body = Object.fromEntries(['session', 'agent', 'model', 'prompt'].map(name => [name, form.elements[name].value]));
    try {
      if ((standaloneDenied() && body.agent !== 'supervisor') || isFlowOwned(body.session)) throw Error('El flujo debe iniciar esta sesión.');
      await sessionRequest('project-sessions/start', body);
      startDialog.close();
      form.reset();
      selectTicket(body.session);
      saveSelection();
      sessionFeedback.textContent = body.session + ' iniciada.';
      await reload();
    } catch (failure) { error.textContent = failure.message; }
    finally { submit.disabled = false; }
  };
}
