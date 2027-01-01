// design-panel:start
// The design conversation, the plan and "Nueva tarea". The tracker is read when the panel opens, after each action and
// on request, never by the refresh of the feed.
const designPanel = document.querySelector('#design-panel');
const designText = document.querySelector('#design-text');
const planDialog = document.querySelector('#design-plan');
const confirmDialog = document.querySelector('#design-confirm');
const newTaskDialog = document.querySelector('#new-task');
const newTaskText = document.querySelector('#new-task-text');
const newTaskIssue = document.querySelector('#new-task-issue');
const newTaskFlow = document.querySelector('#new-task-flow');
const designDrafts = new Map(), designMessages = new Map(), issueDrafts = new Map(), requestMessages = new Map();
// What is running now, by task, by request id or ':new', with what to say about it.
const designBusy = new Map();
// The answer on its way, by task, shown as a bubble until the conversation has it.
const designSending = new Map();
// Answers sent whose reply never came, and the last designer message seen of each task.
const lostAnswers = new Map(), heard = new Map();
const progressOf = {answer:'Enviando…', approve:'Aprobando…', publish:'Publicando…', restore:'Restaurando…', discard:'Descartando…'};
const fieldNames = {title:'Título', type:'Tipo', labels:'Etiquetas', parent:'Padre'};
let designShown = {}, designSequence = 0, planShown = null, confirmed = null;
// A design is decided only in the browser, so a server that takes no decisions there starts none.
const designOffText = 'Las decisiones desde el navegador están desactivadas en este servidor, así que aquí no se puede ' +
  'empezar ni decidir un diseño. Quien administra el servidor puede habilitarlas con CREW_UI_APPROVALS=1.';

async function designRequest(path, body) {
  const response = await fetch(path, {cache:'no-store', method:body ? 'POST' : 'GET',
    headers:{'X-Crew-Request':'approval', ...(body ? {'Content-Type':'application/json'} : {})},
    ...(body ? {body:JSON.stringify(body)} : {})});
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(Error(result.error || 'No se pudo completar la acción.'), {result, status:response.status});
  return result;
}
// Without a reply nothing says whether the action happened.
const failureText = error => error.status ? error.message : 'No se recibió respuesta de Crew. Revisa el estado antes de repetir.';
const say = (node, text) => { node.textContent = text ?? ''; node.hidden = !text; };
// A live region is written only when its text changes, or every repaint would read it out again.
const tell = (node, text) => { if (node.textContent !== (text ?? '')) node.textContent = text ?? ''; };

function designRun() { return (flows ?? []).find(run => run.task === selected); }
function hasDesign(run) {
  if (!run || ['completed', 'approval', 'waiting-ci'].includes(run.status)) return false;
  return run.status === 'waiting-human' || Boolean(run.canRestorePlan) || Boolean(run.steps?.[run.step - 1]?.interactive);
}
const designKey = run => JSON.stringify([run.task, run.status, run.attemptId, run.humanWait?.round, run.humanWait?.planReady,
  Boolean(run.canRestorePlan), run.publishError]);

function loadDesign(run) {
  const task = run.task, key = designKey(run);
  const before = designShown.task === task ? designShown : {};
  // An earlier failure stands until a read succeeds.
  designShown = {task, key, view:before.view, error:before.error};
  paintDesign();
  designShown.read = readDesign(task, key, ++designSequence);
  return designShown.read;
}
async function readDesign(task, key, sequence) {
  let next;
  try { next = {task, key, view:await designRequest('flow-design?task=' + encodeURIComponent(task))}; }
  catch (error) { next = {task, key, error:failureText(error)}; }
  // A newer read, or another ticket, has taken its place.
  if (sequence !== designSequence) return;
  // What was read before stays to be read; nothing is answered or approved on it.
  if (next.error) next.view = designShown.view;
  designShown = next;
  paintDesign();
  paintPlanDialog();
}

// An answer typed for a design that no longer waits for one stays in its ticket, to be copied or dropped.
const designLeftover = document.querySelector('#design-leftover');
let designVisible = false;
function paintLeftover() {
  const task = designVisible && designPanel.hidden ? selected : '';
  const text = designDrafts.get(task) ?? '';
  // One still on its way is not left behind yet.
  designLeftover.hidden = !text.trim() || designSending.has(task);
  const shown = designLeftover.hidden ? '' : JSON.stringify([task, text]);
  if (designLeftover.dataset.shown !== shown) tell(document.querySelector('#design-leftover-said'), '');
  designLeftover.dataset.shown = shown;
  if (designLeftover.hidden) return;
  document.querySelector('#design-leftover-why').textContent = lostAnswers.has(task)
    ? 'No se recibió respuesta de Crew al enviarla: puede que haya llegado.'
    : 'El diseño ya no espera una respuesta, así que no se envió.';
  document.querySelector('#design-leftover-text').textContent = text;
}
function forgetDraft(task) {
  designDrafts.delete(task); lostAnswers.delete(task);
  if (designText.dataset.task === task) designText.value = '';
}

/** Called by every render of the page. It reads only when the panel opens or the run moved. */
function renderDesignPanel(visible) {
  designVisible = visible;
  const run = visible ? designRun() : undefined;
  document.querySelector('#design-history-plan').hidden = !run?.steps?.some(step => step.interactive) || hasDesign(run);
  if (designHistoryTask !== run?.task) say(document.querySelector('#design-history-status'), '');
  if (!hasDesign(run)) {
    // The control that had the focus goes with the chat: the title of the ticket takes it.
    const held = visible && !designPanel.hidden && designPanel.contains(document.activeElement);
    designPanel.hidden = true;
    document.querySelector('#design-operator-note').hidden = true;
    delete designPanel.dataset.others;
    delete designPanel.dataset.task;
    designPlace = {task:'', top:0, end:true, follow:true};
    composerDue = '';
    if (held) document.querySelector('#heading').focus();
    if (planShown && (!planShown.readOnly || planShown.task !== run?.task)) planDialog.close();
    designShown = {}; designSequence++;
    paintLeftover();
    return;
  }
  const switched = designPanel.dataset.task !== run.task;
  if (switched) {
    designPanel.dataset.task = run.task;
    delete designPanel.dataset.others;
    composerDue = run.task;
    designPlace = {task:'', top:0, end:true, follow:true};
    // Nothing of the ticket before this one stays on screen while its design is read.
    for (const id of ['#design-turns', '#design-pending']) {
      const box = document.querySelector(id);
      box.replaceChildren(); delete box.dataset.signature; delete box.dataset.text;
    }
    planDialog.close(); confirmDialog.close();
    tell(document.querySelector('#design-said'), '');
  }
  if (switched || designText.dataset.task !== run.task) {
    designText.dataset.task = run.task;
    designText.value = designDrafts.get(run.task) ?? '';
  }
  designPanel.hidden = false;
  paintLeftover();
  if (designShown.task !== run.task || designShown.key !== designKey(run)) loadDesign(run);
  else paintDesign();
}

function approvable(run, view) {
  if (designOff) return designOffText;
  if (run?.status !== 'waiting-human' || !view?.plan || !view.planReady) return 'El diseñador todavía no ofreció un plan completo.';
  if (view.planError) return view.planError;
  if (view.missing?.length) return 'Faltan campos obligatorios en el plan: ' + view.missing.join(', ') + '.';
  if (view.issueError) return view.issueError;
  if (view.issue && !view.issueDigest) return 'No se pudo leer el ticket. Actualiza para volver a intentar.';
  if (view.publishError?.canRetry) return 'El plan ya está aprobado.';
  return '';
}

// Who designs, for the mascot of the thread list and for finding its runs among the others.
const designerOf = run => run?.steps?.find(step => step.interactive)?.agent ?? 'designer';

function turn(entry, {agent, unsent, sending, who} = {}) {
  const mine = entry.by === 'owner';
  const item = element('article', undefined, 'design-turn message' + (mine ? ' user' : ''));
  item.dataset.by = entry.by;
  if (!mine) item.append(mascot(agent, 26));
  const bubble = element('div', undefined, 'bubble'), meta = element('div', undefined, 'meta');
  meta.append(element('strong', who ?? (mine ? 'Tú' : 'Diseñador')), element('small',
    sending ? 'Enviando…' : relativeStamp(entry.at) + (unsent ? ' · No enviada' : '')));
  const body = element('div', undefined, 'design-body markdown');
  if (mine) body.textContent = entry.text;
  else body.append(...parseMarkdown(entry.text).map(buildMarkdown));
  bubble.append(meta, body);
  item.append(bubble);
  return item;
}

// Where the reader is in the list. `end`: at its end or near it. `follow`: there, or where the page last put them.
let designPlace = {task:'', top:0, end:true, follow:true}, designPlaced = -1;
const designList = () => document.querySelector('#design-conversation');
const fromEnd = list => list.scrollHeight - list.scrollTop - list.clientHeight;
const newestTurn = () => document.querySelector('#design-pending').lastElementChild ??
  document.querySelector('#design-turns').lastElementChild;

/** The end of the newest message next to the composer or, when it is longer than the list, its first line. */
function showNewest() {
  const list = designList(), last = newestTurn();
  // A hidden list has no height: it is placed when it shows.
  if (!list.clientHeight) { designPlaced = -1; designPlace.end = designPlace.follow = true; return; }
  list.scrollTop = last && list.scrollHeight - last.offsetTop > list.clientHeight ? last.offsetTop : list.scrollHeight;
  designPlaced = designPlace.top = list.scrollTop;
  // The first line of a long message is not its end, however little is left below.
  designPlace.end = fromEnd(list) < 2;
  designPlace.follow = true;
}
function paintDesignJump() {
  const list = designList();
  document.querySelector('#design-jump').hidden = !list.clientHeight || fromEnd(list) < 120;
}
function designScrolled() {
  const list = designList();
  if (!list.clientHeight) return;
  const moved = Math.abs(list.scrollTop - designPlaced) >= 2;
  designPlace.top = list.scrollTop;
  // Near the end is at the end, except where the page itself put them, a little above it.
  designPlace.end = fromEnd(list) < (moved ? 120 : 2);
  designPlace.follow = !moved || fromEnd(list) < 120;
  paintDesignJump();
}

function paintDesign() {
  const run = designRun();
  if (designPanel.hidden || !run) return;
  const view = designShown.task === run.task ? designShown.view : undefined;
  const stale = Boolean(designShown.task === run.task && designShown.error);
  const waiting = run.status === 'waiting-human', busy = designBusy.has(run.task);
  const interactive = Boolean(run.steps?.[run.step - 1]?.interactive);
  // An answer whose reply was lost did arrive if the conversation has it and its question is no longer open.
  const lost = lostAnswers.get(run.task);
  if (lost && view?.conversation?.some(entry => entry.by === 'owner' && entry.round === lost.round && entry.text === lost.text) &&
      !(waiting && run.humanWait?.round === lost.round)) {
    lostAnswers.delete(run.task); designMessages.delete(run.task); dropDraft(run.task, lost.text);
  }
  let message = designMessages.get(run.task);
  // A later question makes an earlier failure old news.
  if (message && run.humanWait?.round > message.round) { designMessages.delete(run.task); message = undefined; }
  // What is about the plan is said in its card, what is about the answer next to the box.
  const aboutPlan = ['approve', 'publish', 'restore'].includes(message?.action);
  tell(document.querySelector('#design-message'), (aboutPlan ? undefined : message?.text) ?? designShown.error ??
    (view ? undefined : 'Cargando el diseño…'));
  tell(document.querySelector('#design-plan-message'), (aboutPlan ? message.text : undefined) ??
    view?.publishError?.message ?? view?.issueError ?? view?.planError);
  const progress = document.querySelector('#design-progress'), sending = designSending.get(run.task);
  tell(progress, designBusy.get(run.task));
  // The bubble already shows it: the region only says it.
  progress.className = 'design-why' + (sending ? ' design-said' : '');
  if (view) announce(run.task, view.conversation);

  const list = designList();
  const following = designPlace.follow, atEnd = list.clientHeight > 0 && fromEnd(list) < 2;
  const turns = document.querySelector('#design-turns'), agent = designerOf(run);
  // What was just sent is the person's bubble at once, with "Enviando…" until Crew answers. A failed one that is sent
  // again is already in the conversation.
  const isSent = entry => Boolean(sending) && entry.by === 'owner' && entry.round === sending.round && entry.text === sending.text;
  const resent = view?.conversation?.some(isSent);
  const signature = JSON.stringify([run.task, agent, view?.requirement, view?.conversation, waiting && run.humanWait?.round,
    resent && sending]);
  let news = false;
  if (turns.dataset.signature !== signature) {
    turns.dataset.signature = signature;
    news = true;
    const asked = view?.requirement;
    turns.replaceChildren(...(asked ? [turn({by:'owner', text:asked.text, at:asked.at},
      asked.source === 'operator' ? {who:'Tú, por el operador'} : {})] : []),
      ...(view?.conversation ?? []).map(entry => {
        const open = entry.by === 'owner' && waiting && entry.round === run.humanWait?.round;
        return turn(entry, {agent, sending:open && isSent(entry), unsent:open});
      }));
  }
  const pending = document.querySelector('#design-pending'), pendingText = sending && !resent ? sending.text : '';
  const sent = (pending.dataset.text ?? '') !== pendingText;
  if (sent) {
    pending.dataset.text = pendingText;
    pending.replaceChildren(...(pendingText ? [turn({by:'owner', text:pendingText}, {sending:true})] : []));
  }
  tell(document.querySelector('#design-working'),
    interactive && (run.status === 'running' || run.status === 'queued') ? 'El diseñador está trabajando…' : '');

  // A draft stays on screen even when the design stopped waiting for it.
  const form = document.querySelector('#design-answer');
  form.hidden = !waiting && !interactive && !designDrafts.get(run.task);
  if (sending && designText.value === sending.text) form.dataset.sending = 'true';
  else delete form.dataset.sending;
  const send = document.querySelector('#design-send');
  send.disabled = !waiting || !view || stale || designOff;
  designText.readOnly = designOff;
  send.setAttribute('aria-disabled', String(busy));
  say(document.querySelector('#design-send-why'), designOff ? designOffText : send.disabled ? whyNoAnswer(run, view) : '');

  const plan = document.querySelector('#design-plan-row');
  plan.hidden = !view?.plan;
  document.querySelector('#design-plan-name').textContent = view?.approved ? 'Plan aprobado'
    : run.canRestorePlan ? 'Plan' : waiting && view?.planReady ? 'Plan listo para revisar' : 'Borrador del plan';
  const why = !view?.plan ? '' : stale ? 'Usa «Actualizar» para poder aprobar.' : approvable(run, view);
  const approve = document.querySelector('#design-approve');
  approve.hidden = designOff || !waiting || Boolean(view?.publishError?.canRetry);
  approve.disabled = Boolean(why);
  say(document.querySelector('#design-approve-why'), approve.hidden ? '' : why);

  const publish = document.querySelector('#design-publish'), restore = document.querySelector('#design-restore');
  publish.hidden = designOff || !(waiting && view?.publishError?.canRetry);
  publish.disabled = stale;
  restore.hidden = designOff || !(run.canRestorePlan ||
    (waiting && view?.publishError && !view.publishError.canRetry && !view.approved));
  document.querySelector('#design-discard').hidden = designOff || !(waiting || (run.status === 'blocked' && interactive));
  document.querySelector('#design-card').className = !plan.hidden || !publish.hidden || !restore.hidden ||
    document.querySelector('#design-plan-message').textContent ? 'design-card' : '';
  document.querySelector('#design-operator-note').hidden = designOff || !waiting;

  // Once everything has its height. A person who scrolled up to read is not moved.
  if (designPlace.task !== run.task) {
    if (view) { designPlace.task = run.task; showNewest(); }
  } else if ((sent && pendingText) || (following && news)) showNewest();
  // A card or the working bubble that grows the list, or a refused bubble that leaves it, keeps a reader who was at its
  // end there.
  else if (atEnd || (sent && designPlace.end)) list.scrollTop = list.scrollHeight;
  paintDesignJump();
  focusComposer(run, view);
}

/** Opening a ticket that waits for the person puts them in the box, unless they are somewhere else or on a small screen. */
let composerDue = '';
function focusComposer(run, view) {
  if (composerDue !== run.task || !view) return;
  composerDue = '';
  const active = document.activeElement;
  const elsewhere = active && active !== document.body && !['heading', 'design-title'].includes(active.id) &&
    !active.closest?.('.ticket-list');
  if (run.status !== 'waiting-human' || designOff || elsewhere || designPanel.dataset.others ||
      globalThis.matchMedia?.(zoomedQuery('(max-width:850px), (any-pointer:coarse)')).matches ||
      document.querySelector('#design-plan').open || document.querySelector('#design-confirm').open) return;
  designText.focus({preventScroll:true});
}

function dropDraft(task, text) {
  // Only what was sent is cleared: whatever was typed meanwhile stays.
  if (designDrafts.get(task) !== text) return;
  designDrafts.delete(task);
  if (designText.dataset.task === task) designText.value = '';
  paintLeftover();
}

// The first read of a conversation is not news; what the designer adds afterwards is.
function announce(task, conversation) {
  const last = (conversation ?? []).filter(entry => entry.by !== 'owner').at(-1);
  const mark = last ? last.round + ' ' + last.at : '', before = heard.get(task);
  if (mark === before) return;
  heard.set(task, mark);
  if (before !== undefined && last) tell(document.querySelector('#design-said'), 'Nuevo mensaje del diseñador: ' + last.text.slice(0, 300));
}

function whyNoAnswer(run, view) {
  if (!view) return designShown.error ? 'No se pudo leer el diseño. Usa «Actualizar».' : '';
  if (designShown.error) return 'Usa «Actualizar» para poder enviar.';
  if (run.status === 'queued' || run.status === 'running') return 'Podrás enviar cuando el diseñador pregunte.';
  return run.status === 'blocked' ? 'El diseño está detenido.' : 'El diseño no está esperando una respuesta.';
}

// After an action its control may be gone. Focus moves only if the person has not gone somewhere else meanwhile.
function restoreFocus(task) {
  const active = document.activeElement;
  const inBox = !designPanel.hidden && !document.querySelector('#design-answer').hidden;
  if (selected !== task || (active === designText && (inBox || designText.value.trim()))) return;
  if (active && active !== document.body && ![designPanel, planDialog, confirmDialog].some(area => area.contains(active))) return;
  document.querySelector(designPanel.hidden ? '#heading' : '#design-title').focus();
}

// Every action is for what is on screen: the attempt that was shown, not the newest one of the feed.
async function decide(action, extra = {}) {
  const run = designRun();
  if (!run || designBusy.has(run.task)) return;
  // What could not be read again does not name the attempt.
  const task = run.task, view = designShown.task === task && !designShown.error ? designShown.view : undefined;
  const attemptId = extra.attemptId ?? view?.attemptId ?? run.attemptId ?? null;
  const round = run.humanWait?.round;
  designBusy.set(task, progressOf[action]); designMessages.delete(task);
  if (action === 'answer') designSending.set(task, {text:extra.text, round});
  paintDesign(); paintPlanDialog();
  let result, failure;
  try {
    result = await designRequest('flow-design-decision', {task, attemptId, action, ...extra});
    if (result.status === 'blocked') failure = result.reason || 'El flujo quedó bloqueado.';
    else if (result.publishError) failure = result.publishError.message;
  } catch (error) {
    failure = failureText(error);
    if (!error.status && action === 'answer') lostAnswers.set(task, {text:extra.text, round});
  }
  designBusy.delete(task);
  // The person was told that discarding the design takes the unsent answer with it.
  if (!failure && action === 'discard') forgetDraft(task);
  // Refused or lost, the answer is in the box, not in a bubble.
  if (failure) { designSending.delete(task); designMessages.set(task, {text:failure, round, action}); }
  // Read it again, keeping what is on screen until the answer arrives. The reload may start that read itself. The read
  // of another ticket, if one is on its way, is left alone.
  if (designShown.task === task) { designShown = {task, view:designShown.view, error:designShown.error}; designSequence++; }
  await reload().catch(() => { /* The next poll retries and shows that the feed is unavailable. */ });
  const current = designRun();
  if (current?.task === task && !designPanel.hidden) await (designShown.read ?? (hasDesign(current) ? loadDesign(current) : undefined));
  designSending.delete(task);
  paintDesign();
  paintPlanDialog();
  paintLeftover();
  return {result, failure, task};
}

async function sendAnswer() {
  const run = designRun(), text = designText.value;
  if (designOff || !run || run.status !== 'waiting-human' || designBusy.has(run.task) || designShown.task !== run.task || !designShown.view || designShown.error) return;
  if (!text.trim() || new TextEncoder().encode(text).length > 4000) {
    designMessages.set(run.task, {text:text.trim() ? 'La respuesta supera los 4000 bytes. Acórtala.' : 'Escribe una respuesta.',
      round:run.humanWait?.round});
    paintDesign(); designText.focus();
    return;
  }
  const done = await decide('answer', {text});
  if (!done || done.failure) return;
  lostAnswers.delete(done.task);
  dropDraft(done.task, text);
  restoreFocus(done.task);
}

designText.addEventListener('input', () => { designDrafts.set(designText.dataset.task, designText.value); });
// As in the operator chat: Enter sends and Shift+Enter is a new line. Never while an input method is composing.
designText.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
  if (!event.shiftKey || event.ctrlKey || event.metaKey) { event.preventDefault(); sendAnswer(); }
});
document.querySelector('#design-answer').addEventListener('submit', event => { event.preventDefault(); sendAnswer(); });
document.querySelector('#design-refresh').addEventListener('click', () => {
  const run = designRun();
  if (!run) return;
  designMessages.delete(run.task);
  loadDesign(run);
});

designList().addEventListener('scroll', designScrolled, {passive:true});
document.querySelector('#design-jump').addEventListener('click', () => {
  const list = designList();
  list.scrollTop = list.scrollHeight;
  designPlaced = list.scrollTop;
  designScrolled();
  list.focus({preventScroll:true});
});
// The keyboard, the composer's note or a resize change its height: a reader at the end stays there, and anyone else
// stays where they are.
if (typeof ResizeObserver === 'function') new ResizeObserver(() => {
  const list = designList();
  if (!list.clientHeight || designPanel.hidden) return;
  if (designPlaced < 0 && designPlace.follow) showNewest();
  else list.scrollTop = designPlace.end ? list.scrollHeight : designPlace.top;
  paintDesignJump();
}).observe(designList());

// The other conversations of the ticket, the designer's transcript and the way back.
let designTranscript = null;
function showOthers(shown) {
  if (shown) designPanel.dataset.others = 'true';
  else delete designPanel.dataset.others;
}
function openDesignChat() {
  showOthers(false);
  document.querySelector('#design-title').focus();
}
document.querySelector('#design-others').addEventListener('click', () => {
  showOthers(true);
  document.querySelector('#narrative-heading').focus();
});
document.querySelector('#design-back').addEventListener('click', openDesignChat);
document.querySelector('#design-activity').addEventListener('click', () => {
  if (!designTranscript) return;
  chosenSession = designTranscript.sessionId;
  followThread = false;
  saveSelection({push:true});
  showThread();
  document.querySelector('#native-heading').focus();
});
const ofDesigner = (item, run) => item.agent === designerOf(run) && (!item.session || taskKey(item.session) === taskKey(run.task));
// Called by the list of conversations: it counts the others and finds the designer's transcript.
globalThis.crewDesignThreads = (entries, threads) => {
  const run = designPanel.hidden ? undefined : designRun();
  const others = run ? entries.filter(item => !ofDesigner(item, run)).length : 0;
  document.querySelector('#design-others').textContent = 'Otras conversaciones' + (others ? ' (' + others + ')' : '');
  designTranscript = run ? threads.filter(thread => ofDesigner(thread, run)).at(-1) ?? null : null;
  document.querySelector('#design-activity').hidden = !designTranscript;
  document.querySelector('#thread-back').textContent = run && !designPanel.dataset.others ? '← Diseño' : '← Conversaciones';
};
// A click on the designer's run in the list. Its older runs, in the history, still open their transcript.
globalThis.crewDesignOpens = item => {
  const run = designPanel.hidden ? undefined : designRun();
  if (!run || !item.label || !ofDesigner(item, run)) return false;
  openDesignChat();
  return true;
};
// From the ticket notice, when a transcript covers the design.
globalThis.crewDesignShow = () => {
  chosenSession = '';
  followThread = false;
  saveSelection({push:true});
  showThread();
  openDesignChat();
};
/** Where focus lands when a conversation closes onto the design chat. */
globalThis.crewDesignFocus = () => {
  if (designPanel.hidden || designPanel.dataset.others) return false;
  document.querySelector('#design-title').focus();
  return true;
};
