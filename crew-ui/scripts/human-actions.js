
// human-actions:start
// Reviewing, confirming and asking a question are distinct interactions.
let humanActions = null, humanActionList = null, humanActionAttempt, humanActionLoading = false, humanActionBusy = false, humanActionSignature, humanActionRequest;
let humanReview, humanQuestion, humanQuestionSignature;
const humanQuestionDrafts = new Map(), humanQuestionsSending = new Set();
// Per card: the optional comment, what the last click could not do, and which ones were decided or seen running here.
const humanComments = new Map(), humanNotices = new Map(), humanNoticeNodes = new Map(), humanWatched = new Set();
const humanDismissed = new Set(), humanDismissedKey = 'crew-dismissed-actions';
try { for (const id of JSON.parse(localStorage.getItem(humanDismissedKey) ?? '[]')) humanDismissed.add(id); } catch { /* Browser storage may be blocked; the page works without it. */ }
// A handed-off action keeps its buttons off for as long as the server refuses a second terminal for it.
const humanActionOpened = new Map(), humanActionPause = 15000;
const humanActionStatus = {proposed:['Pendiente','warn'],approved:['Aprobada','warn'],running:['En ejecución','warn'],done:['Hecha','ok'],
  failed:['Falló','down'],rejected:['Rechazada',''],expired:['Vencida',''],
  resolved:['Resuelta por el piloto','ok']};
const humanActionKinds = {command:'Comando','crew-session':'Sesión de Crew','crew-flow':'Flujo de Crew',manual:'Tarea manual'};
// Spanish names for the stored fields. The exact stored name stays in parentheses where the CLI shows it.
const humanActionLabels = {argv:'Comando (argv)',cwd:'Directorio (cwd)',prompt:'Pedido (prompt)',instructions:'Instrucciones',session:'Sesión',agent:'Agente',
  model:'Modelo',flow:'Flujo',task:'Tarea',board:'Tablero',kind:'Tipo',sha:'Commit (sha)',expectedStdout:'Salida esperada (expectedStdout)'};
const humanActionCheckKinds = {'git-head':'Commit actual del repositorio (git-head)',command:'Comando de verificación (command)'};
const humanActionName = (table, key) => Object.hasOwn(table,key) ? table[key] : undefined;
const humanActionNode = id => document.querySelector('#' + id);
const hexEscape = character => '\\u' + character.charCodeAt(0).toString(16).padStart(4,'0');
// Control, direction and invisible characters are shown as \uXXXX so the text on screen is the text that would run.
const hiddenCharacters = /[\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2069\ufeff]/g;
const quoteExact = value => JSON.stringify(String(value)).replace(hiddenCharacters,hexEscape);
const showExact = value => String(value).replace(/[\u0000-\u0008\u000b-\u001f]/g,hexEscape).replace(hiddenCharacters,hexEscape);
const humanActionPending = (action, now = Date.now()) => action.status === 'proposed' && Date.parse(action.expiresAt) > now;
const humanActionView = () => humanActions !== null && new URLSearchParams(location.hash.slice(1)).get('view') === 'actions';
const humanActionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
let focusedHumanAction = '';
const humanActionScope = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
const shellWord = word => /^[\w./-]+$/.test(word) ? word : "'" + word.replaceAll("'", "'\\''") + "'";
const humanActionRecorded = id => humanActionList?.actions?.find(item => item.id === id);

async function requestHumanAction(path, body) {
  const response = await fetch('human-actions/' + path,{method:'POST',cache:'no-store',
    headers:{'Content-Type':'application/json','X-Crew-Request':'human-actions'},body:JSON.stringify(body)});
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw Object.assign(Error(result?.error || 'No se pudo confirmar la solicitud.'),{status:response.status});
  return result;
}

function humanActionCliPrefix(value) {
  if (!Array.isArray(value) || value.length !== 5 || value[2] !== 'actions' || value[3] !== '--state-root') return null;
  const absolutePath = path => typeof path === 'string' && path.startsWith('/') && path.length <= 4096 &&
    !/[\u0000-\u001f]/.test(path) && showExact(path) === path;
  return [value[0],value[1],value[4]].every(absolutePath) ? value : null;
}
function humanActionCommand(action, decision) {
  const id = action?.id;
  if (typeof id !== 'string' || humanActionId.exec(id)?.[0] !== id || !['run','reject'].includes(decision) ||
      humanActionList?.revision !== humanActions?.revision || !humanActionPending(action)) return null;
  const recorded = humanActionRecorded(id);
  if (!recorded || !humanActionPending(recorded)) return null;
  const prefix = humanActionCliPrefix(humanActionList.cliPrefix) ?? ['crew','actions'];
  return [...prefix,decision,id].map(shellWord).join(' ');
}
function humanActionCopyRow(label,command,status,current) {
  const row = element('div',undefined,'action-command');
  const text = element('textarea');
  text.readOnly = true;
  text.rows = 2;
  text.spellcheck = false;
  text.value = command;
  text.setAttribute('aria-label',label);
  const controls = element('div');
  const button = element('button',label,'pill line sm action-copy');
  button.type = 'button';
  button.onclick = async event => {
    if (!event.isTrusted) return;
    if (!current()) { status.textContent = 'La propuesta ya no está vigente o la cola cambió.'; return; }
    try {
      await navigator.clipboard.writeText(command);
      status.textContent = 'Comando copiado. Pégalo en tu terminal.';
    } catch {
      if (!current()) { status.textContent = 'La propuesta ya no está vigente o la cola cambió.'; return; }
      text.focus();
      text.select();
      status.textContent = 'Comando seleccionado. Cópialo y pégalo en tu terminal.';
    }
  };
  controls.append(button);
  row.append(controls,text);
  return row;
}
function humanActionCommands(action) {
  const run = humanActionCommand(action,'run'), reject = humanActionCommand(action,'reject');
  if (!run || !reject) return null;
  const details = element('details',undefined,'action-commands');
  details.append(element('summary','Copiar comando'),element('p',humanActionCliPrefix(humanActionList.cliPrefix) ?
    'Pega el comando en una terminal del servidor de este proyecto, localmente o por SSH.' :
    'Pega el comando en una terminal abierta en la carpeta del proyecto y confirma allí.','action-note'));
  const status = element('p',undefined,'action-note action-copy-status');
  status.setAttribute('role','status');
  for (const [decision,label,command] of [['run','ejecutar',run],['reject','rechazar',reject]])
    details.append(humanActionCopyRow('Copiar para ' + label,command,status,() => humanActionCommand(action,decision) === command));
  details.append(status);
  return details;
}
// Stored values keep their exact form (strings quoted, argv as one inline array); only our own labels are plain text.
function actionValue(value) {
  if (Array.isArray(value) && value.every(item => typeof item === 'string')) return element('code','[' + value.map(quoteExact).join(', ') + ']');
  if (typeof value === 'string' && (value.length > 80 || value.includes('\n'))) return element('pre',showExact(value),'action-text');
  if (value && typeof value === 'object') return element('pre',showExact(JSON.stringify(value,null,2)),'action-text');
  return element('code',typeof value === 'string' ? quoteExact(value) : showExact(JSON.stringify(value) ?? 'null'));
}
function actionFields(entries) {
  const list = element('dl',undefined,'action-fields');
  for (const [key,value] of entries) {
    const detail = element('dd');
    detail.append(value instanceof Node ? value : actionValue(value));
    list.append(element('dt',humanActionName(humanActionLabels,key) ?? showExact(key)),detail);
  }
  return list;
}
const plainField = text => element('span',text);
function busyMark() {
  const mark = element('span',undefined,'busy-mark');
  mark.setAttribute('aria-hidden','true');
  return mark;
}
// A clicked button says at once that it is working, and takes no second click.
function markBusy(button, label) {
  if (!button) return;
  button.disabled = true;
  button.setAttribute('aria-busy','true');
  button.replaceChildren(busyMark(),label);
}
function humanActionButton(text, handler, css = 'pill line') {
  const button = element('button',text,css);
  button.type = 'button';
  button.onclick = handler;
  return button;
}
// The decision cookie is set only when the page itself is opened from this origin. After a login redirect or a link from
// another site, a browser reload can keep that origin; a new navigation started here does not.
function reloadToDecide() {
  const page = location.pathname + location.hash;
  // A target that differs only in the hash would not load again. The query is never requested: it just marks this entry.
  history.replaceState(history.state,'',location.pathname + '?reload' + location.hash);
  location.replace(page);
}
const decisionReloadButton = () => humanActionButton('Recargar para decidir',event => { if (event.isTrusted) reloadToDecide(); },'pill line sm');
function showDecisionBlocked(node) {
  if (humanActionList?.approvalsDisabled) node.textContent = 'Las decisiones desde el navegador están desactivadas en este servidor. ' +
    'Decide en la terminal del propietario con «crew actions» o activa las decisiones en el servidor.';
  else node.replaceChildren(element('span','Recarga la página con este botón para decidir. '),decisionReloadButton());
}
function humanActionLink(text,scope,sessionId) {
  if (!humanActionScope.test(scope ?? '')) return null;
  const hash = new URLSearchParams({ticket:taskKey(scope)});
  if (humanActionId.test(sessionId ?? '')) hash.set('session',sessionId);
  const link = element('a',text,'session-link');
  link.href = '#' + hash;
  return link;
}
function humanActionKnownTask(name) {
  const key = humanActionScope.test(name ?? '') ? taskKey(name) : '';
  return key && taskInspection && Object.hasOwn(taskInspection,key) ? key : '';
}
// The store records who decided as {user, uid}; both are shown as they are.
const humanActionActor = actor => actor?.user ? showExact(actor.user) + (actor.uid === null ? '' : ' · uid ' + actor.uid) : 'sin registrar';
function humanActionResult(result) {
  const fields = [['Quién',plainField(humanActionActor(result.actor))],['Cuándo',plainField(flowDate(result.at))],
    ['Código de salida',plainField(result.exitCode === null ? 'sin código' : String(result.exitCode))]];
  if (result.reason) fields.push(['Motivo',element('p',showExact(result.reason),'action-why')]);
  if (result.note) fields.push(['Nota',element('p',showExact(result.note),'action-why')]);
  if (result.sessionId) fields.push(['Sesión iniciada',element('code',showExact(result.sessionId),'action-id')]);
  const box = element('div');
  box.append(actionFields(fields));
  if (result.stdoutTail) {
    const tail = element('details');
    tail.append(element('summary','Últimas líneas de salida'),element('pre',showExact(result.stdoutTail),'action-text'));
    box.append(tail);
  }
  return box;
}
// Where a crew-session or crew-flow would act: the session (or the flow's task) is named by the agent in the payload, while the
// adapter and directory come from the record's own pinned sessionTarget, never from the payload. Other kinds have no destination here.
// The proposal's task and a new session name may legitimately differ, so a difference is only flagged for the owner to confirm.
function humanActionDestination(action) {
  const session = action.kind === 'crew-session', flow = action.kind === 'crew-flow';
  const name = session ? action.payload?.session : flow ? action.payload?.task : undefined;
  if (typeof name !== 'string') return null;
  const rows = [[session ? 'Sesión de destino' : 'Tarea de destino',name]];
  if (session) rows.push(...(action.sessionTarget ? [['Adaptador',action.sessionTarget.adapter],['Directorio canónico',action.sessionTarget.cwd]]
    : [['Adaptador y directorio',plainField('No quedaron registrados en esta propuesta')]]));
  const warning = name === action.task ? null : element('p','Atención: la propuesta es de la tarea ' + quoteExact(action.task) + ' pero ' +
    (session ? 'la sesión de destino es ' : 'el flujo actúa sobre la tarea ') + quoteExact(name) + '. ' +
    'Verifica el destino antes de confirmar.','action-warning');
  return {fields:actionFields(rows),warning};
}
const humanActionChecks = action => (action.preconditions ?? []).map(item => actionFields(Object.entries(item ?? {}).map(([key,value]) =>
  [key,key === 'kind' && typeof value === 'string' && humanActionName(humanActionCheckKinds,value) ? plainField(humanActionCheckKinds[value]) : value])));
function humanActionDetails(action) {
  const checks = humanActionChecks(action);
  const destination = humanActionDestination(action);
  const panel = element('div',undefined,'action-exact');
  const identity = element('span',action.id,'action-id');
  panel.append(actionFields([['ID',identity],['Tipo',plainField(humanActionName(humanActionKinds,action.kind) ?? showExact(action.kind))],
    ...(destination ? [['Destino',destination.fields]] : []),
    ...(action.kind === 'manual' ? [] : [['Orden exacta',actionFields(Object.entries(action.payload ?? {}))]]),
    ['Condiciones previas',checks.length ? checks.reduce((box,item) => (box.append(item),box),element('div')) : plainField('Ninguna')]]));
  return panel;
}
const actionVersion = action => JSON.stringify(action,(_, value) => value && typeof value === 'object' && !Array.isArray(value) ?
  Object.fromEntries(Object.keys(value).sort().map(key => [key,value[key]])) : value);
function paintHumanNotice(node, value) {
  if (value?.blocked) showDecisionBlocked(node);
  else node.textContent = value ?? '';
}
function humanNotice(id, value) {
  if (value) humanNotices.set(id,value); else humanNotices.delete(id);
  const node = humanNoticeNodes.get(id);
  if (node) paintHumanNotice(node,value);
}
// One decision at a time: the second click of a double click finds the first one and sends nothing.
async function withHumanDecision(event, id, work) {
  if (!event.isTrusted || !humanActionId.test(id)) return;
  if (humanReview) { if (humanReview !== id) humanNotice(id,'Hay otra decisión en curso. Espera a que termine.'); return; }
  humanReview = id;
  const trigger = event.currentTarget;
  if (trigger) trigger.disabled = true;
  try { await work(); }
  finally {
    humanReview = undefined;
    if (trigger) trigger.disabled = false;
    humanActionSignature = undefined;
    renderHumanActions();
  }
}
async function sendHumanDecision(action, decision, comment) {
  const id = action.id, note = (comment ?? '').trim().slice(0,500);
  const registered = humanActionRecorded(id);
  if (!registered || !humanActionPending(registered) || actionVersion(registered) !== actionVersion(action)) {
    await reloadHumanActions();
    humanNotice(id,'La propuesta cambió. Vuelve a revisarla.');
    return;
  }
  if (!humanActionList.decisionAvailable) { humanNotice(id,{blocked:true}); return; }
  humanNotice(id,'Comprobando la propuesta…');
  let sent = false;
  try {
    const result = await requestHumanAction('review',{id,decision,revision:humanActionList.revision});
    const snapshot = result.action;
    if (snapshot?.id !== id || snapshot.kind !== action.kind || !humanActionPending(snapshot) ||
        typeof result.token !== 'string' || !result.token) throw Error('La revisión llegó incompleta.');
    if (!(Date.parse(result.expiresAt) > Date.now())) throw Error('La revisión venció. Vuelve a intentarlo.');
    if (actionVersion(action) !== actionVersion(snapshot)) throw Object.assign(Error(),{status:409});
    const errors = decision === 'run' ? [result.targets?.action,...(result.targets?.checks ?? [])].filter(item => item?.error) : [];
    if (errors.length) { humanNotice(id,'No se puede ejecutar: ' + errors.map(item => showExact(item.error)).join(' · ')); return; }
    humanNotice(id,'Registrando decisión…');
    sent = true;
    const decided = await requestHumanAction('decide',{id,decision,token:result.token,...(note ? {note} : {})});
    if (decided.action?.id !== id || decided.action.status === 'proposed') throw Error('La decisión quedó sin confirmar. Revisa el historial.');
    if (humanActionList) humanActionList.actions = humanActionList.actions.map(row => row.id === id ? decided.action : row);
    humanComments.delete(id);
    humanNotice(id,'');
    humanWatched.add(id);
    humanActionSignature = undefined;
    renderHumanActions();
    await reloadHumanActions();
    humanActionNode('actions-feedback').textContent = decision === 'reject' ? 'Propuesta rechazada.' : 'Propuesta aceptada.';
  } catch (error) {
    if (sent || error.status === 409) await reloadHumanActions();
    humanNotice(id,error.status === 403 || error.status === 401 ? {blocked:true} :
      error.status === 409 ? error.message || 'La propuesta cambió. Vuelve a revisarla.' :
      error.message + (sent ? ' Revisa el estado antes de volver a decidir.' : ''));
  }
}
const decideHumanAction = (event, action, decision) => withHumanDecision(event,action.id,() =>
  sendHumanDecision(action,decision,humanComments.get(action.id)));
// A failed or expired manual action: the server files a copy, which is reviewed and accepted in the same click.
const retryHumanAction = (event, action, comment, button = event.currentTarget) => withHumanDecision(event,action.id,async () => {
  if (!humanActionList.decisionAvailable) { humanNotice(action.id,{blocked:true}); return; }
  const working = action.applied === 'needs-person' ? 'Retomando…' : 'Reintentando…';
  markBusy(button,working);
  humanNotice(action.id,working);
  try {
    const result = await requestHumanAction('retry',{id:action.id,revision:humanActionList.revision});
    await reloadHumanActions();
    const created = humanActionRecorded(result.action?.id);
    if (!created) throw Error('No se pudo confirmar el nuevo intento. Revisa la lista.');
    await sendHumanDecision(created,'run',comment);
  } catch (error) {
    if (error.status === 409) await reloadHumanActions();
    humanNotice(action.id,error.status === 403 || error.status === 401 ? {blocked:true} : error.message);
  }
});

const actionQuestionStates = {queued:'En cola',running:'Consultando al agente',done:'Respondida',failed:'La consulta falló',
  cancelled:'Cancelada',stale:'Interrumpida'};
function paintHumanQuestion() {
  if (!humanQuestion || !humanActionNode('action-question').open) return;
  const turns = globalThis.crewActionOperator?.turns(humanQuestion.id) ?? [];
  const signature = JSON.stringify(turns);
  if (signature === humanQuestionSignature) return;
  humanQuestionSignature = signature;
  const log = humanActionNode('action-question-turns');
  const previous = new Map(Array.from(log.children, row => [row.dataset?.job,row]));
  log.replaceChildren(...(turns.length ? turns.map(job => {
    const row = element('article',undefined,'action-question-turn');
    row.dataset.job = job.id;
    row.append(element('strong','Tú'),element('p',showExact(job.text),'action-why'),
      element('small',humanActionName(actionQuestionStates,job.status) ?? 'Consulta al agente','action-meta'));
    const activity = globalThis.crewActionOperator.activity(job,previous.get(job.id));
    if (activity) row.append(activity);
    if (job.answer) row.append(element('strong','Agente de consulta'),element('p',showExact(job.answer),'action-why'));
    if (job.error) row.append(element('p',showExact(job.error),'action-warning'));
    return row;
  }) : [element('p','Todavía no hay preguntas para esta acción.','action-note')]));
}
globalThis.paintCrewActionQuestion = paintHumanQuestion;
function openHumanQuestion(event, action) {
  if (!event.isTrusted || !globalThis.crewActionOperator || !humanActionList?.helpAvailable ||
      !humanActionId.test(action.id) || humanReview || humanQuestion) return;
  humanQuestion = {id:action.id};
  humanQuestionSignature = undefined;
  humanActionNode('action-question-title').textContent = 'Preguntar sobre ' + showExact(action.title);
  humanActionNode('action-question-feedback').textContent = '';
  humanActionNode('action-question-draft').value = humanQuestionDrafts.get(action.id) ?? '';
  humanActionNode('action-question-send').disabled = humanQuestionsSending.has(action.id);
  humanActionNode('action-question').showModal();
  paintHumanQuestion();
}
humanActionNode('action-question-draft').oninput = event => {
  if (!humanQuestion) return;
  if (event.target.value) humanQuestionDrafts.set(humanQuestion.id,event.target.value);
  else humanQuestionDrafts.delete(humanQuestion.id);
};
humanActionNode('action-question-close').onclick = () => humanActionNode('action-question').close();
humanActionNode('action-question').onclose = () => { humanQuestion = undefined; };
humanActionNode('action-question-send').onclick = async event => {
  const question = humanQuestion;
  const draft = humanActionNode('action-question-draft'), send = humanActionNode('action-question-send');
  const feedback = humanActionNode('action-question-feedback');
  const text = draft.value.trim();
  if (!event.isTrusted || !question || humanQuestionsSending.has(question.id) || !text || !humanActionList?.helpAvailable) return;
  humanQuestionsSending.add(question.id);
  send.disabled = true;
  feedback.textContent = 'Enviando pregunta…';
  try {
    const job = await globalThis.crewActionOperator.send(question.id,text);
    if (job?.actionId !== question.id) throw Error('La consulta quedó sin confirmar.');
    if (humanQuestionDrafts.get(question.id)?.trim() === text) humanQuestionDrafts.delete(question.id);
    if (humanQuestion === question) {
      if (draft.value.trim() === text) draft.value = '';
      feedback.textContent = 'Pregunta enviada al agente de consulta.';
    }
  } catch (error) {
    if (humanQuestion === question) feedback.textContent = error.message + ' Revisa este hilo antes de reenviar.';
  } finally {
    humanQuestionsSending.delete(question.id);
    if (humanQuestion?.id === question.id) { send.disabled = false; paintHumanQuestion(); }
  }
};

// The store writes some reasons in English for the terminal; the page shows them in Spanish.
const humanActionReasons = {'Expired before the owner decided':'Venció antes de que la decidieras.','Rejected by the owner':'Sin comentario.',
  'Expired while the preconditions were being checked':'Venció mientras se comprobaban las condiciones.',
  'Expired before the action started':'Venció antes de empezar.','The owner confirmed completion':'Registrada como hecha.',
  'The owner did not confirm completion':'No se confirmó que estuviera hecha.','No confirmation was given':'No se dio la confirmación.',
  'The reviewed directories or programs changed after approval':'Las carpetas o los programas revisados cambiaron después de aceptar.'};
function humanActionReason(reason) {
  if (reason.startsWith('Interrupted')) return 'Se interrumpió antes de terminar, por ejemplo por un reinicio del servidor. Puede haber quedado hecha en parte.';
  const check = /^Precondition (\d+) failed: /.exec(reason);
  if (check) return 'No se cumplió la condición previa ' + check[1] + ': ' + showExact(reason.slice(check[0].length));
  return humanActionName(humanActionReasons,reason) ?? showExact(reason);
}
function humanActionState(action, state) {
  if (action.kind === 'manual') {
    if (state === 'approved' || state === 'running') return ['Un agente lo está aplicando','warn'];
    if (state === 'done') return action.applied === 'applied' ? ['Aplicada','ok'] : ['Registrada como hecha','ok'];
    if (state === 'failed') return action.applied === 'needs-person' ? ['Necesita algo de ti','warn'] : ['No se pudo aplicar','down'];
  }
  if (state === 'done' && action.kind === 'crew-session') return ['Sesión iniciada','ok'];
  if (state === 'done' && action.kind === 'crew-flow') return ['Flujo iniciado','ok'];
  return humanActionName(humanActionStatus,state) ?? [showExact(state),''];
}
function humanActionPromise(action) {
  const payload = action.payload ?? {}, name = value => showExact(value ?? '');
  const promise = action.kind === 'manual' ? 'un agente lo aplica y te informa el resultado aquí.' :
    action.kind === 'command' ? 'Crew ejecuta este comando y guarda el resultado aquí.' :
    action.kind === 'crew-session' ? 'Crew inicia un agente (' + name(payload.agent) + ') en la sesión «' + name(payload.session) + '».' :
    'Crew inicia el flujo «' + name(payload.flow) + '» para la tarea «' + name(payload.task) + '».';
  return 'Si aceptas: ' + promise + (action.preconditions?.length ? ' Antes se comprueban las condiciones previas.' : '');
}
// The same decision filed again, or still open, takes over from a manual action that failed.
function humanActionSuperseded(action, actions) {
  return actions.some(other => other !== action && other.kind === 'manual' && other.task === action.task && other.title === action.title &&
    other.payload?.instructions === action.payload?.instructions &&
    (Date.parse(other.createdAt) > Date.parse(action.createdAt) || ['proposed','approved','running'].includes(other.status)));
}
function humanActionText(label, text, css = 'action-why') {
  const box = element('div',undefined,'action-report');
  box.append(element('strong',label),element('p',text,css));
  return box;
}
function humanActionOutcome(card, action, state) {
  const result = action.result, manual = action.kind === 'manual';
  const answer = showExact(result?.stdoutTail ?? '');
  if (manual && state === 'done' && action.applied === 'applied') {
    if (answer) card.append(humanActionText('Respuesta del agente',answer));
  } else if (manual && state === 'done') {
    if (result?.note) card.append(humanActionText('Nota',showExact(result.note)));
  } else if (manual && action.applied === 'needs-person') {
    card.append(humanActionText('Lo que tienes que hacer',answer || 'El agente no explicó el paso. Mira qué hizo antes de continuar.'));
  } else if (state !== 'done') {
    if (result?.reason) card.append(humanActionText('Motivo',humanActionReason(result.reason)));
    if (manual && answer) card.append(humanActionText('Respuesta del agente',answer));
  }
  if (state === 'done' && ['crew-session','crew-flow'].includes(action.kind)) {
    card.append(element('p','Consulta el destino para seguir el trabajo y comprobar el resultado.','action-note'));
    if (action.kind === 'crew-session' && humanActionId.test(result?.sessionId ?? '')) {
      const link = humanActionLink('Abrir conversación iniciada',action.payload?.session,result.sessionId);
      if (link) card.append(link);
    } else if (action.kind === 'crew-flow' && humanActionScope.test(action.payload?.task ?? '')) {
      const link = humanActionLink('Abrir tarea del flujo',action.payload.task);
      if (link) card.append(link);
      card.append(humanActionButton('Ver flujo',event => { if (event.isTrusted) showFlowRun(action.payload.task); },'pill line sm'));
    }
  }
}
// What a manual action offers after it was accepted: its thread, another attempt, or putting it away.
function humanActionFollowUp(action, state) {
  if (action.kind !== 'manual' || !humanActionId.test(action.id)) return [];
  const buttons = [], running = state === 'approved' || state === 'running';
  const applied = running || (['done','failed'].includes(state) && (action.applied || state === 'failed'));
  if (applied && humanActionList?.helpAvailable && globalThis.crewActionOperator &&
      (running || action.applied || globalThis.crewActionOperator.hasApply?.(action.id))) {
    buttons.push(humanActionButton(running ? 'Ver qué está haciendo' : 'Ver qué hizo',event => {
      if (event.isTrusted && !globalThis.crewActionOperator.openApply(action.id))
        humanNotice(action.id,'El hilo del agente no está disponible.');
    },'pill line sm'));
  }
  if (['failed','expired'].includes(state) && !humanActionSuperseded(action,humanActionList?.actions ?? [])) {
    const needs = action.applied === 'needs-person';
    buttons.push(humanActionButton(needs ? 'Ya lo hice, continuar' : 'Volver a intentar',
      event => retryHumanAction(event,action,needs ? 'Ya hice el paso que me pidieron.' : ''),'pill soft'));
    if (state === 'failed' && !humanDismissed.has(action.id)) buttons.push(humanActionButton('Descartar',event => {
      if (!event.isTrusted) return;
      humanDismissed.add(action.id);
      try { localStorage.setItem(humanDismissedKey,JSON.stringify([...humanDismissed].slice(-200))); } catch { /* Browser storage may be blocked; the page works without it. */ }
      humanWatched.delete(action.id);
      humanActionSignature = undefined;
      renderHumanActions();
    },'pill line action-secondary'));
  }
  return buttons;
}
function humanActionCard(action, pending, byPilot = false) {
  const card = element('article',undefined,'action-card');
  if (humanActionId.test(action.id)) card.id = 'human-action-' + action.id;
  // What the autopilot carried out is still proposed on record: it is shown, with nothing to run or decide.
  const state = byPilot ? 'resolved' : pending ? 'proposed' : action.status === 'proposed' ? 'expired' : action.status;
  const [label,tone] = humanActionState(action,state);
  const title = element('div',undefined,'action-title');
  title.append(element('h4',showExact(action.title)),element('span',label,'pill ' + tone));
  card.append(title,element('p',showExact(action.why),'action-why'));
  const eligible = pending && humanActionId.test(action.id) && humanActionName(humanActionKinds,action.kind);
  const destination = humanActionDestination(action);
  if (eligible) card.append(element('p',humanActionPromise(action),'action-promise'));
  if (pending) {
    if (destination?.warning) card.append(destination.warning);
    if (action.kind === 'command') card.append(actionFields(['argv','cwd'].map(key => [key,action.payload?.[key]])));
    if (action.preconditions?.length) card.append(element('strong','Condiciones previas'),...humanActionChecks(action));
  } else humanActionOutcome(card,action,state);

  const buttons = element('div',undefined,'action-buttons');
  if (eligible) {
    const editor = element('details',undefined,'action-comment');
    const comment = element('textarea');
    comment.rows = 2;
    comment.maxLength = 500;
    comment.className = 'action-decision-note';
    comment.setAttribute('aria-label','Comentario (opcional)');
    comment.value = humanComments.get(action.id) ?? '';
    comment.oninput = () => { if (comment.value) humanComments.set(action.id,comment.value); else humanComments.delete(action.id); };
    editor.open = Boolean(comment.value);
    editor.append(element('summary','Añadir un comentario'),comment);
    card.append(editor);
    buttons.append(humanActionButton('Aceptar',event => decideHumanAction(event,action,'run'),'pill soft'),
      humanActionButton('Rechazar',event => decideHumanAction(event,action,'reject'),'pill line action-secondary'));
  } else if (!pending) buttons.append(...humanActionFollowUp(action,state));
  for (const button of buttons.children) if (humanReview === action.id) button.disabled = true;
  if (buttons.children.length) card.append(buttons);
  const notice = element('p',undefined,'action-notice');
  notice.setAttribute('role','status');
  paintHumanNotice(notice,humanNotices.get(action.id));
  humanNoticeNodes.set(action.id,notice);
  card.append(notice);

  const details = element('details',undefined,'action-details');
  details.append(element('summary','Ver detalles'));
  const by = action.createdBy ?? {};
  const identity = element('div',undefined,'action-links');
  identity.append(element('small',['Propuesta por ' + showExact(roleLabel(by.role) || 'un rol sin registrar'),
    by.session && by.session !== action.task ? 'sesión ' + showExact(by.session) : '',
    flowDate(action.createdAt),'vence ' + flowDate(action.expiresAt)].filter(Boolean).join(' · '),'action-meta'));
  if (humanActionId.test(by.threadId ?? '') && globalThis.crewActionOperator) {
    identity.append(humanActionButton('Ver hilo de origen',event => {
      if (event.isTrusted && !globalThis.crewActionOperator.openOrigin(by.threadId)) {
        humanActionNode('actions-feedback').textContent = 'El hilo de origen no está disponible.';
      }
    },'pill line sm'));
  } else {
    const native = humanActionId.test(by.sessionId ?? '');
    const opaque = humanActionId.test(by.session ?? '');
    const verified = native && by.session !== by.sessionId && humanActionKnownTask(by.session);
    const source = !opaque || verified ? humanActionLink(native ? 'Ver conversación de origen' : 'Ver tarea de origen',by.session,by.sessionId) :
      humanActionLink('Ver tarea relacionada',humanActionKnownTask(action.task));
    if (source) identity.append(source);
  }
  details.append(identity,actionFields([
    ...(action.kind === 'manual' ? [['Instrucciones',element('p',showExact(action.payload?.instructions ?? ''),'action-why')]] : []),
    ['Prueba esperada',element('p',showExact(action.expectedProof),'action-why')],
  ]));
  if (!pending && destination?.warning) details.append(destination.warning);
  details.append(humanActionDetails(action));
  if (action.result) details.append(actionFields([['Resultado de la acción',humanActionResult(action.result)]]));
  if (humanActionList?.helpAvailable && globalThis.crewActionOperator && humanActionId.test(action.id)) {
    const question = humanActionButton('Preguntar al agente',event => openHumanQuestion(event,action),'pill line sm');
    question.setAttribute('aria-haspopup','dialog');
    details.append(question);
  }
  if (eligible && action.kind !== 'manual') {
    const fallback = element('details');
    const terminal = element('div',undefined,'action-buttons');
    for (const [decision,text] of [['run','Abrir terminal para ejecutar'],['reject','Abrir terminal para rechazar']]) {
      const button = humanActionButton(text,event => requestHumanTerminal(event,action,decision));
      button.disabled = humanActionBusy || humanActionOpened.has(action.id);
      terminal.append(button);
    }
    fallback.append(element('summary','Terminal y copia'),terminal);
    const commands = humanActionCommands(action);
    if (commands) fallback.append(commands);
    details.append(fallback);
  }
  card.append(details);
  return card;
}
function renderHumanActions() {
  const actions = humanActionList?.actions ?? [], now = Date.now();
  const pilot = typeof autopilotState === 'undefined' ? null : autopilotState;
  const answered = typeof autopilotAnswered === 'function' ? autopilotAnswered() : [];
  const signature = JSON.stringify([typeof autopilotAskedShape === 'function' ? autopilotAskedShape() : '',pilot?.needs,pilot?.resolved,humanActions?.revision,humanActionList?.revision,humanActionList?.cliPrefix,humanActionList?.helpAvailable,
    humanActionList?.decisionAvailable,actions.map(action => [action.status,humanActionPending(action,now),
      humanActionKnownTask(action.task),humanActionKnownTask(action.createdBy?.session)])]);
  if (signature === humanActionSignature) return;
  humanActionSignature = signature;
  humanNoticeNodes.clear();
  // A request the autopilot already carried out stops asking for a decision, and stays where it can be read.
  const byPilot = new Set(pilot?.resolved ?? []), waiting = pilot?.needs ?? [];
  const handled = actions.filter(action => humanActionPending(action,now) && byPilot.has(action.id));
  const pending = actions.filter(action => humanActionPending(action,now) && !byPilot.has(action.id));
  const active = actions.filter(action => action.status === 'approved' || action.status === 'running');
  const attention = actions.filter(action => action.kind === 'manual' && action.status === 'failed' &&
    !humanDismissed.has(action.id) && !humanActionSuperseded(action,actions));
  for (const action of active) humanWatched.add(action.id);
  const open = new Set([...pending,...active,...attention,...handled]);
  // What was decided or ran while the page was open stays where it can be read.
  const recent = actions.filter(action => !open.has(action) && humanWatched.has(action.id));
  const rest = actions.filter(action => !open.has(action) && !recent.includes(action));
  humanActionNode('actions-summary').textContent = [pending.length + (pending.length === 1 ? ' pendiente' : ' pendientes'),
    attention.length + waiting.length ? attention.length + waiting.length + (attention.length + waiting.length === 1 ? ' necesita atención' : ' necesitan atención') : '',
    active.length ? active.length + ' en curso' : '',rest.length + ' en el historial'].filter(Boolean).join(' · ');
  const section = (heading,items,isPending,byPilot) => {
    const group = element('section',undefined,'card action-group');
    group.append(element('h3',heading),...items.map(action => humanActionCard(action,isPending,byPilot)));
    return group;
  };
  const groups = new Map();
  for (const action of pending) groups.set(action.task,[...(groups.get(action.task) ?? []),action]);
  const needing = attention.length || waiting.length || answered.length ? section('Necesitan tu atención',attention,false) : null;
  const asking = [...waiting,...answered];
  if (asking.length) needing.append(...asking.map(autopilotNeedCard));
  const sections = [...(needing ? [needing] : []),
    ...[...groups].map(([task,items]) => section(task ? 'Tarea ' + showExact(task) : 'Sin tarea',items,true)),
    ...(active.length ? [section('En curso',active,false)] : []),
    ...(recent.length ? [section('Decididas ahora',recent,false)] : []),
    ...(handled.length ? [section('Resueltas por el piloto automático: no necesitan tu decisión',handled,false,true)] : [])];
  humanActionNode('actions-pending').replaceChildren(...sections);
  const history = humanActionNode('actions-history');
  history.hidden = !rest.length;
  humanActionNode('actions-history-summary').textContent = 'Historial (' + rest.length + ')';
  const omitted = humanActionList?.omitted > 0 ? [element('p','Se muestran las ' + rest.length + ' más recientes; hay ' + humanActionList.omitted + ' anteriores en el almacén.','action-note')] : [];
  humanActionNode('actions-history-list').replaceChildren(...omitted,...rest.map(action => humanActionCard(action,false)));
}
async function fetchHumanActions() {
  humanActionLoading = true;
  humanActionAttempt = humanActions.revision;
  try {
    const response = await fetch('human-actions',{cache:'no-store',headers:{'X-Crew-Request':'human-actions'}});
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.enabled !== true || !Array.isArray(body.actions)) throw Error();
    humanActionList = {revision:body.revision,actions:body.actions,omitted:Number.isInteger(body.omitted) ? body.omitted : 0,
      cliPrefix:humanActionCliPrefix(body.cliPrefix),helpAvailable:body.helpAvailable === true,decisionAvailable:body.decisionAvailable === true,
      approvalsDisabled:body.approvalsDisabled === true};
    const feedback = humanActionNode('actions-feedback');
    feedback.textContent = '';
    if (body.decisionAvailable === false && humanActionList.actions.some(action => humanActionPending(action))) showDecisionBlocked(feedback);
  } catch {
    humanActionNode('actions-feedback').textContent = 'No se pudo leer la cola de acciones. Se reintentará.';
    setTimeout(() => { humanActionAttempt = undefined; if (humanActionView()) void loadHumanActions(); },5000);
  } finally {
    humanActionLoading = false;
    renderHumanActions();
    focusLinkedHumanAction();
  }
}
function loadHumanActions() {
  if (humanActionLoading || !humanActions || humanActionAttempt === humanActions.revision) return humanActionRequest;
  return humanActionRequest = fetchHumanActions();
}
// A reload after a decision waits for a read already on its way, which may be older than the decision.
async function reloadHumanActions() {
  await humanActionRequest;
  humanActionAttempt = undefined;
  await loadHumanActions();
}
function focusLinkedHumanAction() {
  if (!humanActionView() || humanActionLoading) return;
  const id = new URLSearchParams(location.hash.slice(1)).get('action') ?? '';
  if (!humanActionId.test(id)) {
    focusedHumanAction = '';
    return;
  }
  if (focusedHumanAction === id) return;
  const card = document.getElementById('human-action-' + id);
  if (!card) return;
  focusedHumanAction = id;
  const history = card.closest('#actions-history');
  if (history) history.open = true;
  card.tabIndex = -1;
  card.focus();
}
function showHumanActions() {
  void loadHumanActions();
  renderHumanActions();
  focusLinkedHumanAction();
}
function renderHumanActionsNav(show) {
  const link = humanActionNode('actions-nav'), count = humanActionNode('actions-nav-count');
  const pilot = typeof autopilotState === 'undefined' ? null : autopilotState;
  link.hidden = !(humanActions?.total > 0 || pilot);
  link.setAttribute('aria-current',show ? 'page' : 'false');
  const answered = new Set(pilot?.resolved ?? []);
  const asking = Math.max(0,(humanActions?.pending ?? 0) - (humanActionList?.actions ?? []).filter(action => humanActionPending(action) && answered.has(action.id)).length) +
    (pilot?.needs.length ?? 0);
  count.hidden = !asking;
  count.textContent = String(asking);
  humanActionNode('actions').hidden = !show;
}
async function requestHumanTerminal(event, action, decision) {
  if (!event.isTrusted || humanActionBusy || humanActionOpened.has(action.id) || !humanActionPending(action) || !['run','reject'].includes(decision)) return;
  humanActionBusy = true;
  humanActionSignature = undefined;
  const feedback = humanActionNode('actions-feedback');
  feedback.replaceChildren();
  renderHumanActions();
  try {
    const response = await fetch('human-actions/terminal',{method:'POST',cache:'no-store',
      headers:{'Content-Type':'application/json','X-Crew-Request':'human-actions'},body:JSON.stringify({id:action.id,decision})});
    const body = await response.json().catch(() => null);
    if (!response.ok) throw Object.assign(Error(),{shown:typeof body?.error === 'string' ? body.error : 'No se pudo abrir la terminal.'});
    humanActionOpened.set(action.id,Date.now());
    setTimeout(() => { humanActionOpened.delete(action.id); humanActionSignature = undefined; renderHumanActions(); },humanActionPause);
    feedback.textContent = 'Se abrió una terminal local. Revisa allí la acción completa y confirma o cancela; esta página no decide nada.';
  } catch (error) {
    // Whatever went wrong, nothing was run, approved or rejected from this page.
    feedback.textContent = (error.shown ?? 'No se pudo pedir la terminal.') + ' No se ejecutó nada.';
    if (humanActionCommand(action,decision)) feedback.append(' Usa «Copiar comando» en la tarjeta para continuar desde tu terminal.');
  } finally {
    humanActionBusy = false;
    humanActionSignature = undefined;
    renderHumanActions();
  }
}
// human-actions:end

// human-decision-history:start
const decisionScopes = new Map(), taskDecisionNodes = new Map(), olderDecisionNodes = new Map();
const decisionTime = value => typeof value === 'number' ? value : Date.parse(value ?? '');

function readHumanDecisions(scope, key, updated, receiver = scope) {
  const revision = humanActions?.revision, old = decisionScopes.get(receiver);
  const validKey = (scope === 'task' ? humanActionScope : humanActionId).exec(key ?? '')?.[0] === key && !!key;
  if (old && old.key === key && old.revision === revision) return old.rows;
  old?.controller.abort();
  if (old?.retry) clearTimeout(old.retry);
  decisionScopes.delete(receiver);
  if (!revision || !humanActions?.total || !validKey) return [];
  const entry = {key,revision,rows:old?.key === key ? old.rows : [],controller:new AbortController()};
  const active = () => decisionScopes.get(receiver) === entry && humanActions?.revision === revision;
  decisionScopes.set(receiver,entry);
  async function load(retried = false) {
    try {
      const response = await fetch('human-actions/decisions?' + new URLSearchParams({[scope]:key}),{
        cache:'no-store',headers:{'X-Crew-Request':'human-actions'},signal:entry.controller.signal,
      });
      if (!response.ok) throw Error();
      const result = await response.json();
      if (!active()) return;
      if (!Array.isArray(result?.decisions)) throw Error();
      const rows = new Map();
      for (const row of result.decisions) {
        if (!humanActionId.test(row?.id ?? '') || !Number.isFinite(decisionTime(row.at)) || !['approved','rejected'].includes(row.decision)) continue;
        // The task endpoint also knows historical aliases that this page may never have seen.
        if ((scope === 'session' && row.createdBy?.sessionId !== key) ||
            (scope === 'thread' && row.createdBy?.threadId && row.createdBy.threadId !== key)) continue;
        rows.set(row.id,row);
      }
      const before = JSON.stringify(entry.rows);
      entry.rows = [...rows.values()].sort((a,b) => decisionTime(a.at) - decisionTime(b.at) || a.id.localeCompare(b.id));
      if (JSON.stringify(entry.rows) !== before) updated();
    } catch {
      if (active() && !retried) entry.retry = setTimeout(() => { if (active()) void load(true); },1500);
    }
  }
  void load();
  return entry.rows;
}

function renderHumanDecision(row) {
  const notice = element('article',undefined,'human-decision');
  const approved = row.decision === 'approved';
  const manual = approved && row.kind === 'manual' && row.status === 'done' && !row.applied;
  const head = element('header');
  head.append(element('small','Decisión registrada por Crew'), element('span',manual ? 'Registrada como hecha' : approved ? 'Aprobada' : 'Rechazada',
    'pill sm ' + (approved ? 'ok' : 'down')));
  const stamp = element('time',flowDate(row.at));
  stamp.dateTime = row.at;
  const signature = element('small',showExact(row.actor?.user ?? '') || 'Responsable sin registrar');
  signature.append(' · ',stamp);
  notice.append(head,element('strong',showExact(row.title)),signature);
  if (row.note && row.note !== row.reason) notice.append(element('p','Observación · ' + showExact(row.note)));
  const result = approved && !manual ? row.status === 'done' ? row.applied ? 'Aplicada por un agente' : row.kind === 'crew-session' ? 'Sesión iniciada' :
    row.kind === 'crew-flow' ? 'Flujo iniciado' : 'Ejecución completada' : row.status === 'failed' ? 'La ejecución falló' :
    row.status === 'expired' ? 'Venció antes de ejecutarse' : row.status === 'running' ? 'Ejecución en curso' : 'Ejecución pendiente' : '';
  if (result) {
    const outcome = element('p',result);
    if (row.finishedAt && row.finishedAt !== row.at && Number.isFinite(decisionTime(row.finishedAt))) {
      const finished = element('time',flowDate(row.finishedAt));
      finished.dateTime = row.finishedAt;
      outcome.append(' · ',finished);
    }
    notice.append(outcome);
  }
  if (row.reason) notice.append(element('p','Motivo · ' + showExact(row.reason)));
  return notice;
}

function decisionProposalReceipt(output) {
  if (typeof output !== 'string') return null;
  try {
    let value = JSON.parse(output);
    if (value?.isError === true) return null;
    if (Array.isArray(value?.content)) value = value.content;
    if (Array.isArray(value) && value.length === 1 && value[0]?.type === 'text' && typeof value[0].text === 'string')
      value = JSON.parse(value[0].text);
    return value?.queued === true && value.status === 'proposed' ? value : null;
  } catch { return null; }
}

function legacyNativeDecisions(rows, active, threads) {
  return rows.filter(row => {
    const {sessionId,threadId,session,role} = row.createdBy ?? {};
    if (sessionId || threadId || !session || !role || active.session !== session || active.agent !== role) return false;
    let match;
    for (const thread of threads) {
      if (thread.session !== session || thread.agent !== role || !humanActionId.test(thread.sessionId ?? '')) continue;
      for (const event of thread.events) {
        if (event.type !== 'tool' || event.action !== 'mcp__crew__human_action_propose' || event.status !== 'ok' ||
            event.session !== session || event.sessionId !== thread.sessionId || !event.callId) continue;
        const receipt = decisionProposalReceipt(event.output);
        if (receipt?.id !== row.id || receipt.task !== row.task || receipt.kind !== row.kind) continue;
        if (match) return false;
        match = thread.sessionId;
      }
    }
    return match === active.sessionId;
  });
}

// Interleave notices in a view without changing the provider events or their order.
function mergeHumanDecisions(items, rows, timeOf) {
  const unique = new Map(rows.map(row => [row.id,row]));
  const sorted = [...unique.values()].sort((a,b) => decisionTime(a.at) - decisionTime(b.at) || a.id.localeCompare(b.id));
  const result = [];
  let next = 0;
  const take = () => result.push({type:'human-decision', row:sorted[next++]});
  for (const item of items) {
    while (next < sorted.length && decisionTime(sorted[next].at) < decisionTime(timeOf(item))) take();
    result.push(item);
  }
  while (next < sorted.length) take();
  return result;
}

function renderTaskDecisions(ticket) {
  const rows = readHumanDecisions('task',ticket,() => {
    renderTaskDecisions(ticket);
    if (chosenSession && chosenSession !== 'supervisor') showThread();
  });
  const panel = document.querySelector('#task-decisions');
  const history = document.querySelector('#task-decision-history');
  if (panel.dataset.ticket !== ticket) {
    panel.dataset.ticket = ticket;
    history.open = false;
  }
  panel.hidden = !rows.length;
  const older = rows.slice(0,-1);
  history.hidden = !older.length;
  const summary = document.querySelector('#task-decision-summary');
  const label = 'Ver decisiones anteriores (' + older.length + ')';
  if (summary.textContent !== label) summary.textContent = label;
  sync(document.querySelector('#task-decision-list'),rows.slice(-1),taskDecisionNodes,'',renderHumanDecision,row => row.id);
  sync(document.querySelector('#task-decision-older'),older,olderDecisionNodes,'',renderHumanDecision,row => row.id);
}

function nativeDecisionNotices(items, active, threads) {
  const rows = readHumanDecisions('session',active?.sessionId,showThread);
  const task = decisionScopes.get('task');
  const nativeTask = active && taskKey(active.session);
  const shared = nativeTask && task?.key === nativeTask;
  const source = readHumanDecisions('task',shared ? '' : nativeTask,showThread,'native-task');
  if (!active) return items;
  const legacy = legacyNativeDecisions(shared ? task.rows : source,active,threads);
  return mergeHumanDecisions(items,[...legacy,...rows],item => item.time ?? item.calls?.[0]?.time);
}

let operatorDecisionRevision;
function syncOperatorDecisionRevision() {
  if (operatorDecisionRevision === humanActions?.revision) return;
  operatorDecisionRevision = humanActions?.revision;
  globalThis.crewDecisionHistory.redrawOperator?.();
}
globalThis.crewDecisionHistory = {read:readHumanDecisions,render:renderHumanDecision,merge:mergeHumanDecisions,native:nativeDecisionNotices};
// human-decision-history:end
