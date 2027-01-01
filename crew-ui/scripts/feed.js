
threadBack.onclick = closeThread;
threadPane.oninput = () => { pickedThread = ''; };
openSupervisor.onclick = switchSupervisor.onclick = () => {
  if (etendo || !selected) return;
  chosenSession = 'supervisor';
  followThread = false;
  saveSelection({push:true});
  showThread();
  nativeHeading.focus();
};
threadPane.onkeydown = event => {
  if (event.key !== 'Escape' || event.isComposing) return;
  event.preventDefault();
  // A question half written is not left behind by a key: the button still leaves, and keeps it.
  if (supervisorForm.hidden || !supervisorDraft.value.trim()) closeThread();
};
activity.onchange = () => render();
conversationRole.onchange = () => { roleChoice = conversationRole.value; render(); };
live.onchange = () => saveSelection();
window.addEventListener('hashchange', event => {
  const priorThread = chosenSession;
  const held = document.activeElement;
  // On the way back, focus kept elsewhere on the page stays there.
  const free = !held || held === document.body || threadPane.contains(held);
  const returning = !!leaving;
  if (returning) writeList(due);
  const visited = history.state?.crew;   // already noted: reached with Back or Forward
  const ticket = ticketFromUrl();
  wayBack = visited ?? (sessionFromUrl() ? wayToList(hashOf(event.oldURL),wayBack,taskKey(ticket)) : {back:0});
  if (!visited) history.replaceState({...history.state,crew:wayBack},'');
  const changedTicket = taskKey(ticket) !== selected;
  selectTicket(ticket,sessionFromUrl());
  // An entry reached again shows what it showed: no conversation is picked for it.
  if (visited) followThread = false;
  if (ticket !== selected) {
    const hash = new URLSearchParams(location.hash.slice(1));
    hash.set('ticket',selected);
    history.replaceState(history.state,'','#' + hash);
  }
  const liveParam = new URLSearchParams(location.hash.slice(1)).get('live');
  // Leaving a conversation keeps the follow choice made in it.
  if (liveParam !== null && !returning) live.checked = liveParam !== '0';
  const closed = !!priorThread && !chosenSession;
  // Going back to a list keeps its scroll, even when it is another ticket's.
  render(changedTicket && !(closed && visited));
  if (returning) saveSelection();
  if (chosenSession && !threadPane.hidden) nativeHeading.focus();
  else if (closed && (visited ? free : !changedTicket) && !document.querySelector('#conversations').hidden) focusNarrative(priorThread);
  if (returning) arrive();
});
render();
// A conversation opened by its own link starts at its heading, where Escape works.
if (chosenSession && !threadPane.hidden) nativeHeading.focus();
function renderCrewBuild(info) {
  const box = document.querySelector('#crew-build');
  const title = 'Crew ' + (info?.version ?? '') + ' · ' + (info?.revision?.slice(0,10) ?? 'commit sin identificar');
  const summary = box.querySelector('summary'), detail = box.querySelector('p');
  if (summary.textContent !== title) summary.textContent = title;
  const text = info?.revision ? info.label : 'No se pudo identificar el commit de este Crew.';
  if (detail.textContent !== text) detail.textContent = text;
}
function renderRunnerVersion(info) {
  const box = document.querySelector('#runner-version');
  box.hidden = !info || !(info.different.length || info.unknown.length);
  if (box.hidden) return;
  const label = item => [item.version,item.revision?.slice(0,10)].filter(Boolean).join(' · ') || 'sin identificar';
  const summary = box.querySelector('summary');
  const title = (info.different.length ? 'Versiones de Crew distintas' : 'Versión de Crew sin verificar') +
    ' · Servidor ' + info.server.kind + ' ' + label(info.server) + ' · Runner ' + label(info.runner);
  if (summary.textContent !== title) summary.textContent = title;
  box.querySelector('p').textContent = [
    info.different.length && 'Diferencias en ' + info.different.join(', ') + '.',
    info.unknown.length && 'Sin verificar ' + info.unknown.join(', ') + '.',
    info.entry === 'entry.mjs' && 'El adaptador entry.mjs usa launch.py y delega en crew.mjs.',
    'Alinea la instalación de Etendo con el servidor antes de iniciar tickets. Una diferencia puede impedir que Crew valide el resultado.'
  ].filter(Boolean).join(' ');
}
let etag = '';
let observationFinished = false;
let observedTask = '';
function followObservation(payload) {
  document.querySelector('#run-report').hidden = !payload.reportReady;
  observationFinished = payload.finished === true;
  if (!payload.currentTask || observedTask === payload.currentTask) return;
  // Follow a transition only from the previous live list. Leave a conversation or another view open.
  if (observedTask && selected === observedTask && !chosenSession && live.checked &&
      !new URLSearchParams(location.hash.slice(1)).has('view')) {
    selectTicket(payload.currentTask);
    saveSelection();
  }
  observedTask = payload.currentTask;
  for (const flow of payload.flows) if (!flows?.some(old => old.task === flow.task)) stageOpen.add(flow.task);
}
// Data closed tickets. The one on screen is left when that is news (or a regroup put it into a closed one). It is
// no news in the first read, after a link or a reload, or once the person opened it: the server still takes messages.
function closeTickets(closed) {
  const before = closedTickets, key = taskKey(selected);
  closedTickets = closed;
  if (!hasLoaded || !closed.has(key) || (key === selected && before.has(key))) return;
  // A way back under way no longer finds the conversation to leave: the focus in it would go nowhere.
  const reading = !!leaving && threadPane.contains(document.activeElement);
  selectTicket('');
  forgetTicket(closed);
  // What moves it, once the list is drawn.
  if (reading) return () => document.querySelector('#narrative-heading').focus();
}
async function load() {
    const res = await fetch('events', {cache:'no-store', headers: etag ? {'If-None-Match':etag} : {}});
    const version = devVersion && res.headers.get('X-Crew-Dev');
    if (version && version !== devVersion && (res.ok || res.status === 304)) {
      const editing = approvalDrafts.size || deciding.size || noteDrafts.size || humanComments.size || humanQuestionDrafts.size || humanReview || unsentDesignText() || document.activeElement === noteInput || document.querySelector('dialog[open]') || savingStatus || changingScheduler || boardBusy || boardSelected.size || retryingFlows.size || operatorEditing() ||
        [...questionsByTicket.values()].some(state => state.sending || state.draft.trim());
      if (!editing) {
        history.replaceState({...history.state,taskFilter:taskFilter.value},'');
        location.reload();
        return;
      }
      devBadge.textContent = 'DEV · recarga pendiente';
    }
    if (res.status !== 304) {
      if (!res.ok) throw new Error();
      const payload = await res.json();
      if (document.documentElement?.dataset?.observer !== undefined) followObservation(payload);
      renderCrewBuild(payload.crewBuild);
      renderRunnerVersion(payload.runnerVersion);
      taskInspection = payload.taskInspection ?? null;
      repoPlans = payload.repoPlans ?? null;
      newTasks = payload.newTasks;
      designOff = payload.designOff === true;
      ({events:all, taskRetry = null, flowPolicy = {}, flowOwned = {}, sessionGroups = {}, completionRoles = null, flowAfter = {}, flows = [], flowTemplates = {}, flowVersions = {}, schedulerControl = null, schedulePreview = [], boardMonitor = null, humanActions = null, taskRequireEvidence = [], taskRoles = {}, taskHistory = {}, taskTransitions = {}, taskWorkflowError = null, taskStatuses = {}, taskStatusLabels = {}, taskKeys = {}, taskRefs = {}, taskStages = {}, taskStageHistory = {}, progress:progressData = [], queue:reviewQueue = [], queueControl = null, usage, optimization = {reports:[]}, limits = [], changes = [], instructions = {}, files = {purpose:null, roles:{}}, operatorReady = null, worktreeReady = null, placements = {}, taskLocks = [], archived = []} = payload);
      const activeApprovals = new Set((flows ?? []).filter(run => run.status === 'approval').map(run => run.approval?.requestId));
      for (const map of [approvalDrafts,approvalFeedback]) for (const key of map.keys()) if (flows && !activeApprovals.has(key)) map.delete(key);
      const closed = new Set(reviewQueue.filter(task => task.status === 'archived').map(task => task.ticket));
      reviewQueue = reviewQueue.filter(task => !closed.has(task.ticket));
      all = all.filter(event => !closed.has(event.session));
      progressData = progressData.filter(ticket => !closed.has(ticket.session));
      optimization.reports = optimization.reports.filter(report => !closed.has(report.ticket));
      const refocus = closeTickets(closed);
      threadSummaries = payload.threadSummaries ?? {};
      etag = res.headers.get('ETag') ?? '';
      hasLoaded = true;
      const editing = document.activeElement;
      render();
      refocus?.();
      if (editing?.dataset.approval && !editing.isConnected) {
        const next = [...document.querySelectorAll('textarea[data-approval]')].find(input =>
          input.dataset.approval === editing.dataset.approval && input.getClientRects().length);
        next?.focus({preventScroll:true});
        next?.setSelectionRange(editing.selectionStart,editing.selectionEnd);
      }
    } else if (flowsView()) {
      // A cached feed keeps the same jobs while their due times approach.
      renderScheduledWork();
    }
}
async function refresh() {
  try {
    await load();
    connection.textContent = observationFinished ? 'Finalizado' : 'Conectado';
    connection.dataset.state = 'ok';
    connection.setAttribute('role','status');
    void refreshQuestions();
  } catch {
    connection.textContent = 'Sin conexión · reintentando';
    connection.dataset.state = 'error';
    connection.setAttribute('role','alert');
  } finally { if (!observationFinished) setTimeout(refresh, 1000); }
}
