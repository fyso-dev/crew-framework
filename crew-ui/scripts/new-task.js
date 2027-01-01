
// Nueva tarea. One id per opened form, reused on every retry, so no click or lost reply creates a second issue.
let openTasks = {requests:[]}, newTaskRequest = null, newTaskLost = false, newTaskBlocked = null, requestSignature;
const requestControls = new Map();

/** Text a person typed and Crew has not taken: a reload of the page would lose it. */
function unsentDesignText() { return [...designDrafts.values(), newTaskText.value, newTaskIssue.value].some(text => text.trim()); }
window.addEventListener('beforeunload', event => {
  if (unsentDesignText()) { event.preventDefault(); event.returnValue = true; }
});

const interactiveFlows = () => Object.entries(flowTemplates ?? {})
  .filter(([, steps]) => steps.some(step => step.interactive)).map(([name]) => name);

function renderNewTask(data) {
  openTasks = data ?? {requests:[]};
  const count = openTasks.requests.length;
  document.querySelector('#new-task-button').hidden = !interactiveFlows().length && !count;
  const pending = document.querySelector('#new-task-pending');
  pending.hidden = !count;
  const stopped = openTasks.requests.filter(item => !item.running).length;
  pending.textContent = stopped ? (stopped === 1 ? '1 pedido sin terminar' : stopped + ' pedidos sin terminar')
    : count === 1 ? '1 pedido en curso' : count + ' pedidos en curso';
  if (newTaskDialog.open) paintNewTask();
}

const requestOf = id => openTasks.requests.find(item => item.requestId === id);
const trackerName = () => openTasks.tracker?.project ?? openTasks.tracker?.repo ?? 'el gestor de tickets del proyecto';

function requestCard(request) {
  const id = request.requestId, card = element('section', undefined, 'request-card');
  const title = element('h3', request.title);
  title.id = 'request-title-' + id;
  card.append(title);
  if (request.running) {
    card.append(element('p', 'En curso: la tarea se está creando. Espera a que termine.'));
    return card;
  }
  card.append(element('p', request.key
    ? 'El ticket ' + request.key + ' ya existe, pero la tarea no comenzó.'
    : 'No se sabe si el ticket se creó. Busca en ' + trackerName() + ' un ticket con este título antes de continuar.'));
  let key;
  // A repaint of the list gives the focus back to the control that had it.
  const focusable = (control, name) => {
    control.dataset.focus = id + ':' + name;
    requestControls.set(control.dataset.focus, control);
    card.first ??= control;
    return control;
  };
  if (!request.key && !designOff) {
    const label = element('label', 'Clave del ticket, si existe');
    key = focusable(element('input'), 'key');
    key.value = issueDrafts.get(id) ?? '';
    key.addEventListener('input', () => issueDrafts.set(id, key.value));
    label.append(key);
    card.append(label);
  }
  // Without browser decisions neither action is accepted.
  if (designOff) return card;
  const actions = element('div', undefined, 'design-actions');
  const button = (text, css, action) => {
    const control = focusable(element('button', text, css), action.name);
    control.type = 'button';
    control.setAttribute('aria-describedby', title.id);
    control.addEventListener('click', event => { if (event.isTrusted) action(); });
    actions.append(control);
  };
  button('Continuar', 'pill soft sm', function resume() { continueRequest(request); });
  button(request.key ? 'Abandonar' : 'No se creó el ticket', 'pill danger sm', function close() { dismissRequest(request); });
  const note = element('p', requestMessages.get(id) ?? '', 'design-note');
  note.setAttribute('role', 'alert');
  note.hidden = !requestMessages.has(id);
  card.append(actions, note);
  return card;
}

function paintNewTask() {
  if (newTaskBlocked && !requestOf(newTaskBlocked.requestId) && newTaskBlocked.seen) {
    // The person settled it, so the form may create again, as a new request.
    newTaskBlocked = null; newTaskRequest = crypto.randomUUID();
    say(document.querySelector('#new-task-message'), '');
  }
  if (newTaskBlocked && requestOf(newTaskBlocked.requestId)) newTaskBlocked = {...requestOf(newTaskBlocked.requestId), seen:true};
  const requests = [...openTasks.requests];
  if (newTaskBlocked && !newTaskBlocked.seen) requests.push(newTaskBlocked);
  const signature = JSON.stringify([designOff, requests.map(item => [item.requestId, item.step, item.key, item.running]),
    [...requestMessages]]);
  if (signature !== requestSignature) {
    requestSignature = signature;
    const list = document.querySelector('#new-task-open'), held = document.activeElement?.dataset?.focus;
    requestControls.clear();
    list.replaceChildren(...requests.map(requestCard));
    list.hidden = !requests.length;
    requestControls.get(held)?.focus();
  }
  const names = interactiveFlows();
  document.querySelector('#new-task-flow-row').hidden = names.length < 2;
  if (newTaskFlow.dataset.names !== names.join()) {
    newTaskFlow.dataset.names = names.join();
    const chosen = newTaskFlow.value;
    newTaskFlow.replaceChildren(...names.map(name => { const option = element('option', name); option.value = name; return option; }));
    newTaskFlow.value = names.includes(chosen) ? chosen : names[0] ?? '';
  }
  const submit = document.querySelector('#new-task-submit');
  submit.hidden = designOff || Boolean(newTaskBlocked) || !names.length;
  say(document.querySelector('#new-task-off'), designOff ? designOffText : '');
  // Read only, not disabled: what was already typed can still be selected and copied.
  newTaskText.readOnly = newTaskIssue.readOnly = designOff;
  submit.setAttribute('aria-disabled', String(designBusy.has(':new')));
  tell(document.querySelector('#new-task-progress'),
    designBusy.get(':new') ?? requests.map(item => designBusy.get(item.requestId)).find(Boolean));
}

/** `pending` opens it for the unfinished requests, so the keyboard starts there. */
function openNewTask(pending) {
  if (!newTaskRequest || (!newTaskLost && !newTaskBlocked && !designBusy.has(':new'))) {
    newTaskRequest = crypto.randomUUID();
    say(document.querySelector('#new-task-message'), '');
  }
  paintNewTask();
  newTaskDialog.showModal();
  const first = pending && Array.from(document.querySelector('#new-task-open').children).find(card => card.first)?.first;
  (first || (designOff ? document.querySelector('#new-task-close') : newTaskText)).focus();
}
document.querySelector('#new-task-button').addEventListener('click', () => openNewTask(false));
document.querySelector('#new-task-pending').addEventListener('click', () => openNewTask(true));
document.querySelector('#new-task-close').addEventListener('click', () => newTaskDialog.close());

function started(task) {
  newTaskDialog.close();
  setDrawer('');
  location.hash = 'ticket=' + encodeURIComponent(task);
  return reload().catch(() => { /* The next poll retries and shows that the feed is unavailable. */ });
}

// Crew asks before it ties a request to an issue that does not look like its own.
async function postNewTask(body) {
  try { return await designRequest('new-task', body); }
  catch (error) {
    const issue = error.result?.code === 'unconfirmed_issue' && error.result.issue;
    if (!issue || !await confirmInPage({title:'¿Usar el ticket ' + issue.key + '?',
      text:'El ticket ' + issue.key + ' («' + issue.title + '») no parece ser el de este pedido. Úsalo solo si lo confirmaste.',
      accept:'Usar ' + issue.key})) throw error;
    return designRequest('new-task', {...body, confirmedIssue:true});
  }
}

async function createTask() {
  if (designOff || designBusy.has(':new') || newTaskBlocked) return;
  const requirement = newTaskText.value, issue = newTaskIssue.value.trim(), message = document.querySelector('#new-task-message');
  const refused = !requirement.trim() ? 'Escribe el requerimiento.'
    : requirement.length > 20000 ? 'El requerimiento supera los 20000 caracteres. Acórtalo.' : '';
  if (refused) { say(message, refused); newTaskText.focus(); return; }
  designBusy.set(':new', 'Creando la tarea…'); say(message, ''); paintNewTask();
  try {
    const result = await postNewTask({requestId:newTaskRequest, requirement, ...(issue ? {issue} : {}),
      ...(interactiveFlows().length > 1 ? {flow:newTaskFlow.value} : {})});
    // What was typed while the request was on its way stays.
    if (newTaskText.value === requirement) newTaskText.value = '';
    if (newTaskIssue.value.trim() === issue) newTaskIssue.value = '';
    newTaskRequest = null; newTaskLost = false;
    await started(result.task);
  } catch (error) {
    // A busy reply says nothing about the outcome either: the same id finds what that request did.
    const busy = error.result?.code === 'busy';
    newTaskLost = !error.status || busy;
    newTaskBlocked = busy ? null : error.result?.request ?? null;
    if (error.result?.tracker) openTasks = {...openTasks, tracker:error.result.tracker};
    say(message, error.status ? error.message
      : 'No se recibió respuesta de Crew. Puedes volver a enviar: no se creará un segundo ticket.');
    await reload().catch(() => { /* The next poll retries and shows that the feed is unavailable. */ });
  }
  designBusy.delete(':new');
  if (newTaskDialog.open) paintNewTask();
}
document.querySelector('#new-task-form').addEventListener('submit', event => { event.preventDefault(); createTask(); });

async function continueRequest({requestId, key}) {
  if (designBusy.has(requestId)) return;
  designBusy.set(requestId, 'Continuando…'); requestMessages.delete(requestId);
  const issue = key ? '' : (issueDrafts.get(requestId) ?? '').trim(), typed = newTaskText.value;
  paintNewTask();
  try {
    const result = await postNewTask({requestId, continue:true, ...(issue ? {issue} : {})});
    issueDrafts.delete(requestId);
    if (requestId === newTaskRequest) {
      if (newTaskText.value === typed) newTaskText.value = '';
      newTaskRequest = null; newTaskBlocked = null; newTaskLost = false;
    }
    designBusy.delete(requestId);
    await started(result.task);
  } catch (error) {
    designBusy.delete(requestId);
    requestMessages.set(requestId, failureText(error));
    await reload().catch(() => { /* The next poll retries and shows that the feed is unavailable. */ });
    if (newTaskDialog.open) paintNewTask();
  }
}

async function dismissRequest({requestId, key, title}) {
  if (designBusy.has(requestId)) return;
  if (!await confirmInPage(key
    ? {title:'Abandonar el pedido', text:'Crew no iniciará la tarea de «' + title + '». El ticket ' + key + ' se conserva.',
      accept:'Abandonar'}
    : {title:'No se creó el ticket', text:'Confirma solo si revisaste ' + trackerName() +
      ' y no existe un ticket para «' + title + '». Crew cerrará este pedido.', accept:'No se creó el ticket'})) return;
  designBusy.set(requestId, 'Cerrando el pedido…'); requestMessages.delete(requestId);
  paintNewTask();
  try {
    await designRequest('new-task-dismiss', {requestId, ...(key ? {issue:key} : {})});
    openTasks = {...openTasks, requests:openTasks.requests.filter(item => item.requestId !== requestId)};
    if (newTaskBlocked?.requestId === requestId) newTaskBlocked = {...newTaskBlocked, seen:true};
  } catch (error) { requestMessages.set(requestId, failureText(error)); }
  designBusy.delete(requestId);
  await reload().catch(() => { /* The next poll retries and shows that the feed is unavailable. */ });
  if (newTaskDialog.open) { paintNewTask(); newTaskText.focus(); }
}
// design-panel:end
