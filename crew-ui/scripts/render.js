
function render(force = false) {
  followListPlace();
  normalizeSelection();
  operatorSelectionChanged();
  renderReviewQueue();
  // While an agent conversation replaces the feed, it cannot be measured: use the state saved on opening.
  const pinned = force || (live.checked && (threadPane.hidden ? feed.scrollHeight - feed.scrollTop - feed.clientHeight < 90 : feedWasPinned));
  const sessionEvents = all.filter(event => event.type !== 'activity' || isConversationActivity(event.action));
  // Static order: newest start first. A session's start never moves later, so rows do not jump while it runs.
  // Source, best first: flow run createdAt (persisted by the server), else its first handoff in the task history,
  // else its earliest event. Only the minimum ever seen is kept (see sessionStarts), so a sliding window is harmless.
  const startsKey = 'crew.session-starts.' + (document.documentElement.dataset.project || location.pathname);
  if (sessionStartsKey !== startsKey) {
    sessionStartsKey = startsKey;
    sessionStarts.clear();
    try {
      for (const [key,at] of Object.entries(JSON.parse(localStorage.getItem(startsKey) ?? '{}'))) {
        if (Number.isFinite(at)) sessionStarts.set(key,at);
      }
    } catch { /* A missing or corrupt copy only loses stability across reloads. */ }
  }
  const noteStart = (key, time) => {
    const at = Date.parse(time);
    if (Number.isFinite(at) && at < (sessionStarts.get(key) ?? Infinity)) { sessionStarts.set(key,at); sessionStartsDirty = true; }
  };
  const flowTasks = new Set();
  for (const run of flows ?? []) {
    if (Number.isFinite(Date.parse(run.createdAt))) { flowTasks.add(taskKey(run.task)); noteStart(taskKey(run.task), run.createdAt); }
  }
  for (const [task,entries] of Object.entries(taskHistory ?? {})) {
    if (!flowTasks.has(taskKey(task))) for (const entry of entries ?? []) noteStart(taskKey(task), entry.at);
  }
  for (const event of sessionEvents) if (!flowTasks.has(taskKey(event.session))) noteStart(taskKey(event.session), event.time);
  const started = sessionStarts;
  // Both queues can name a task before its first conversation event.
  const queued = [...queuedChainTasks(),...(typeof autopilotQueued === 'function' ? autopilotQueued() : [])];
  // The review queue and the task locks also name tickets that need attention, with or without events.
  const named = [...new Set([...sessionEvents].map(e => taskKey(e.session))
    .concat(optimization.reports.map(report => taskKey(report.ticket)),
      (flows ?? []).filter(run => etendo || ['approval','paused','waiting-ci','blocked','waiting-human'].includes(run.status) ||
        ['stopping','stopped'].includes(run.status) ||
        (run.steps?.some(step => step.engine === 'factory') && ['starting','queued','running','advancing'].includes(run.status))).map(run => run.task),
      reviewQueue.filter(item => item.status === 'waiting').map(item => item.ticket),
      taskLocks.filter(lock => lock.state === 'unknown').map(lock => lock.ticket), queued))]
    // What was archived stays out, whatever still names it; the selected one is listed.
    .filter(key => key && (key === selected || !(hiddenSession(key) || closedTickets.has(key))));
  const keys = orderTickets(named,started,queued);
  if (sessionStartsDirty) {
    sessionStartsDirty = false;
    // Keep the newest 1000 so the stored copy stays small.
    const kept = [...sessionStarts].sort((a,b) => b[1] - a[1]).slice(0,1000);
    try { localStorage.setItem(startsKey, JSON.stringify(Object.fromEntries(kept))); } catch { /* Private mode or quota. */ }
  }
  if (selected && !keys.includes(selected) && !hiddenSession(selected)) keys.unshift(selected);
  const counts = new Map();
  for (const event of sessionEvents) {
    const key = taskKey(event.session);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const flowByTask = new Map((flows ?? []).map(run => [run.task,run]));
  renderSidebar(keys,flowByTask,counts,sessionEvents.length);
  const showImprove = improvementView();
  document.querySelector('#improve-nav').setAttribute('aria-current', showImprove ? 'page' : 'false');
  document.querySelector('#improve').hidden = !showImprove;
  const showProjectStatus = projectStatusView();
  const enteringProjectStatus = showProjectStatus && projectStatusPane.hidden;
  projectStatusPane.hidden = !showProjectStatus;
  document.querySelector('#project-status-nav').setAttribute('aria-current',showProjectStatus ? 'page' : 'false');
  const showFactoryConfiguration = factoryConfigurationView();
  const factoryPane = document.querySelector('#factory-configuration');
  const enteringFactoryConfiguration = showFactoryConfiguration && factoryPane.hidden;
  factoryPane.hidden = !showFactoryConfiguration;
  document.querySelector('#factory-configuration-nav').setAttribute('aria-current',showFactoryConfiguration ? 'page' : 'false');
  const showBoard = boardView();
  const boardNav = document.querySelector('#board-nav');
  boardNav.hidden = boardMonitor?.enabled !== true;
  boardNav.setAttribute('aria-current', showBoard ? 'page' : 'false');
  document.querySelector('#board').hidden = !showBoard;
  const showActions = humanActionView();
  renderHumanActionsNav(showActions);
  if (!showActions) focusedHumanAction = '';
  const showFlows = flowsView();
  document.querySelector('#flows-nav').setAttribute('aria-current', showFlows ? 'page' : 'false');
  document.querySelector('#flows').hidden = !showFlows;
  const showProgress = progressView();
  document.querySelector('#progress-nav').setAttribute('aria-current', showProgress ? 'page' : 'false');
  document.querySelector('#progress').hidden = !showProgress;
  const showOptimization = optimizationView();
  document.querySelector('#optimization-nav').setAttribute('aria-current', showOptimization ? 'page' : 'false');
  const showCosts = costsView();
  document.querySelector('#costs-nav').setAttribute('aria-current', showCosts ? 'page' : 'false');
  document.querySelector('#costs').hidden = !showCosts;
  if (!showCosts) closeCosts();
  const showCatalog = catalogView();
  document.querySelector('#catalog-nav').setAttribute('aria-current', showCatalog ? 'page' : 'false');
  document.querySelector('#catalog').hidden = !showCatalog;
  if (showCatalog && !catalogController) mountCatalogController();
  if (catalogController) catalogController.update();
  const showSessions = !(showFactoryConfiguration || showProjectStatus || showBoard || showActions || showFlows || showImprove || showProgress || showOptimization || showCosts || showCatalog);
  const welcome = renderFirstSteps(showSessions,keys);
  document.querySelector('#conversations').hidden = !showSessions;
  document.querySelector('#optimization').hidden = !showOptimization;
  document.querySelector('#sessions-nav').setAttribute('aria-current', showSessions ? 'page' : 'false');
  renderSessionControls(showSessions, keys);
  renderNote(showSessions);
  renderTicketNotice(showSessions || showProgress);
  renderTicketStop(showSessions || showProgress);
  // Before the first read there is nothing to show, and the design section below has not run yet.
  if (hasLoaded) {
    renderDesignPanel(showSessions || showProgress);
    renderStagePlan(showSessions || showProgress);
    renderNewTask(newTasks);
  }
  renderTaskGantt(showSessions || showProgress);
  const improveCount = document.querySelector('#improve-count');
  improveCount.textContent = String((optimization.improvements ?? []).length);
  improveCount.hidden = !(optimization.improvements ?? []).length;
  const inspectionTask = showSessions ? selected : '';
  renderTaskPullRequests(inspectionTask,renderTaskInspection(inspectionTask));
  renderTaskDecisions(inspectionTask);
  if (!showSessions) nativeDecisionNotices([],null,[]);
  syncOperatorDecisionRevision();
  renderTicketPlacement(Boolean(inspectionContext.plan));
  document.querySelector('#heading').textContent = showFactoryConfiguration ? 'Configuración de Factory' : showProjectStatus ? 'Estado del proyecto' : showBoard ? 'Tablero' : showActions ? 'Acciones' : showFlows ? 'Flujos' : showImprove ? 'Mejora continua' : showProgress ? 'Seguimiento' : showCatalog ? 'Mi Crew' : showOptimization ? 'Token Saver' : showCosts ? 'Costos' : welcome ? 'Sesiones' : (selected && taskRef(selected)) || 'Tu equipo está en marcha';
  const detail = document.querySelector('#heading-detail');
  detail.textContent = detail.title = showSessions && selected ? boardItemTitle(taskKey(selected)) ||
    (typeof autopilotTicket === 'function' && autopilotTicket(taskKey(selected))?.title) || '' : '';
  detail.hidden = !detail.textContent;
  document.querySelector('#lead').textContent = showFactoryConfiguration ? 'Repositorios, parámetros y controles que se aplican a las próximas ejecuciones.' : showProjectStatus || showBoard || showActions ? '' : showFlows ? flowGuideText().lead : showImprove ? 'Crew aprende de cada ticket: detecta lo que costó de más, propone un cambio chico y comprueba si ayudó.'
    : showProgress ? 'Cómo avanza cada ticket, paso a paso, y quién del equipo se encargó.'
    : showCatalog ? 'Tu equipo: agentes, skills, herramientas y conocimiento, con lo que hizo cada uno.'
    : showOptimization ? 'Reviso cuánto contexto lee tu equipo y te propongo un ahorro concreto, sin aflojar ningún control de entrega.'
    : showCosts ? 'Cuánto costó cada tarea, por etapa y por intento, para ver en qué se va el dinero.'
    : selected || welcome ? '' : 'Elige una sesión para ver qué hizo cada agente.';
  if (!showSessions) {
    document.querySelector('#crew-strip').hidden = true;
    renderQuestions('');
  }
  for (const control of [activity, live]) control.closest('label').hidden = !showSessions;
  document.querySelector('#total').hidden = !showSessions;
  if (showFactoryConfiguration) {
    if (enteringFactoryConfiguration) void loadFactoryConfiguration();
    return;
  }
  if (showProjectStatus) {
    if (enteringProjectStatus) void loadProjectStatus();
    return;
  }
  if (showBoard) { showBoardReport(); return; }
  if (showActions) { showHumanActions(); return; }
  if (showFlows) { renderProjectFlows(); return; }
  if (showImprove) { renderImprovements(); return; }
  if (showProgress) { renderProgress(); return; }
  if (showCatalog) return;
  if (showCosts) { renderCosts(); return; }
  if (showOptimization) {
    if (etendo) renderOptimization();
    else renderProjectOptimization();
    return;
  }
  const scoped = all.filter(e => sessionMatches(e.session));
  const tickets = progressData.filter(ticket => sessionMatches(ticket.session));
  const taskMode = !!selected && (sharedTask(selected) || flows?.some(item => item.task === selected));
  const view = conversationView(scoped, tickets, instructions,{chronological:taskMode});
  if (followThread && hasLoaded) {
    const exact = new Set(tickets.flatMap(ticket => [
      ...ticket.steps.filter(step => step.exact).map(step => step.conversationId),
      ...(ticket.conversations ?? []).map(conversation => conversation.id),
    ]));
    const remembered = rememberedThread(selected);
    chosenSession = flows?.some(run => run.task === selected && hasDesign(run)) ? '' :
      (view.threads.some(thread => thread.sessionId === remembered) && remembered) ||
      view.threads.findLast(thread => exact.has(thread.sessionId))?.sessionId || 'supervisor';
    pickedThread = chosenSession;
    followThread = false;
    saveSelection();
  } else if (pickedThread && pickedThread === chosenSession &&
      flows?.some(run => run.task === selected && hasDesign(run) && !run.canRestorePlan)) {
    // The page picked it before it knew of the design, and it would hide it: the design takes its place.
    chosenSession = pickedThread = '';
    saveSelection();
    if (threadPane.contains(document.activeElement)) document.querySelector('#heading').focus();
  }
  supervisorMessages = selected ? view.groups.map(group => group.anchor)
    .filter(event => event?.type === 'message' && sessionMatches(event.session) && (isSupervisor(event.agent) || isAutopilot(event.agent))) : [];
  renderFactoryConversation();
  renderNarrative(view);
  renderCrewStrip(scoped, view.threads);
  renderProjectActivity(scoped);
  renderNative(view.threads, force);
  if (typeof renderPreparing === 'function') renderPreparing();
  if (pinned) feed.scrollTop = feed.scrollHeight;
}
