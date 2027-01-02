// ticket-notice:start
function ticketInput(key,flow) {
  return {flow, locks:taskLocks.filter(lock => lock.ticket === key), queue:reviewQueue.find(item => item.ticket === key),
    chainPosition:flow ? 0 : queuedChainTasks().indexOf(key) + 1,
    autopilot:typeof autopilotTicket === 'function' ? autopilotTicket(key) : undefined,
    taskStatus:taskStatus(key), taskLabel:taskStatusLabels[taskStatus(key)],
    steps:progressData.filter(ticket => taskKey(ticket.session) === key).flatMap(ticket => ticket.steps)};
}
function queuedChainTasks() {
  return typeof schedulePreview !== 'undefined' && Array.isArray(schedulePreview)
    ? schedulePreview.filter(job => job.kind === 'flow-chain').map(job => job.session) : [];
}
/** The latest execution with a conversation to read: the flow's own stage runs come first. */
function latestExecution(ticket) {
  const readable = new Map();
  for (const event of all) {
    if (!event.sessionId || event.type === 'activity' || taskKey(event.session) !== ticket) continue;
    readable.set(event.sessionId,Math.max(readable.get(event.sessionId) ?? 0,Date.parse(event.time) || 0));
  }
  const timeline = flows?.find(run => run.task === ticket)?.timeline ?? [];
  return timeline.findLast(event => readable.has(event.sessionId))?.sessionId ??
    [...readable].sort((a,b) => a[1] - b[1]).at(-1)?.[0] ?? '';
}
function openExecution(ticket,session) {
  const hash = new URLSearchParams({ticket,session}).toString();
  if (location.hash.slice(1) !== hash) { location.hash = hash; return; }
  // Already open: the address does not change, so move there.
  threadPane.scrollIntoView({block:'nearest'});
  nativeHeading.focus();
}
function showFlowRun(task) {
  flowOpen.set('r:' + task,true);
  flowReveal = task;
  runSignature = undefined;
  location.hash = 'view=flows';
}
let ticketNoticeNodes, ticketNoticeVisible = false;
// Built once and updated in place: a poll must not move focus or announce the same notice again.
function noticeNodes(panel) {
  if (ticketNoticeNodes) return ticketNoticeNodes;
  const title = element('strong',undefined,'notice-title');
  title.setAttribute('role','status');
  const body = element('p',undefined,'notice-body'), note = element('p',undefined,'notice-note'), approval = element('div',undefined,'notice-approval'), details = element('ul',undefined,'notice-details');
  const actions = element('div',undefined,'notice-actions'), feedback = element('p',undefined,'notice-feedback');
  // Never hidden: a status line must exist before its text changes to be announced.
  feedback.setAttribute('role','status');
  const retry = element('button',undefined,'pill soft'), thread = element('button','Ver conversación','pill line'), run = element('button','Ver flujo','pill line');
  const design = element('button','Ir al diseño','pill line notice-design');
  const discard = element('button','Descartar flujo','pill danger');
  for (const button of [retry,discard,design,thread,run]) button.type = 'button';
  actions.append(retry,discard,design,thread,run);
  panel.append(title,body,note,approval,details,actions,feedback);
  return ticketNoticeNodes = {title,body,note,approval,details,actions,feedback,retry,discard,design,thread,run,shown:{}};
}
function setText(node,text) {
  if (node.textContent !== text) node.textContent = text;
  node.hidden = !text;
}
function renderTicketNotice(visible) {
  ticketNoticeVisible = visible;
  const key = visible && selected ? taskKey(selected) : '';
  const flow = key ? flows?.find(run => run.task === key) : undefined;
  const input = key && ticketInput(key,flow);
  const status = input && ticketStatus(input);
  // Seguimiento is not titled with the ticket, so its status would have nothing to qualify.
  const pill = document.querySelector('#ticket-state');
  setText(pill,status && !progressView() ? status.label : '');
  pill.className = 'pill' + (status?.tone ? ' ' + (status.tone === 'live' ? 'soft' : status.tone) : '');
  const stage = flow?.steps?.[flow.step - 1];
  // Stage labels such as "En revisión" already carry the preposition of the title.
  const notice = input ? ticketNotice({...input, stageName:stage ? flowStageName(stage.status).replace(/^En /,'') : ''}) : null;
  // The notice quotes the queue's note: the header keeps its verdict line and the full conclusion.
  const excerpt = document.querySelector('#task-review-result').querySelector('.review-brief');
  if (excerpt) excerpt.hidden = !!notice && input.queue?.status === 'waiting' && !!input.queue.note;
  const panel = document.querySelector('#ticket-notice');
  panel.hidden = !notice;
  if (!notice) return;
  const nodes = noticeNodes(panel);
  const {shown} = nodes;
  panel.dataset.tone = notice.tone;
  panel.dataset.pill = String(!pill.hidden);
  setText(nodes.title,notice.title);
  setText(nodes.body,notice.body);
  setText(nodes.note,notice.note ?? '');

  const approval = flow?.status === 'approval' && flow.approval ? JSON.stringify([key,flow.step,flow.approval]) : '';
  if (approval !== shown.approval) {
    shown.approval = approval;
    nodes.approval.replaceChildren(...approval ? [approvalCard(flow,true)] : []);
  }
  nodes.approval.hidden = !approval;

  const details = JSON.stringify(notice.details);
  if (details !== shown.details) {
    shown.details = details;
    nodes.details.replaceChildren(...notice.details.map(({title,body}) => {
      const item = element('li');
      item.append(element('strong',title),body ? ' · ' + body : '');
      return item;
    }));
  }
  nodes.details.hidden = !notice.details.length;

  const quiet = notice.tone === 'quiet';
  setText(nodes.retry,notice.retry?.label ?? '');
  // Not `disabled`, which would drop the focus; retryFlowStep ignores repeated clicks.
  nodes.retry.setAttribute('aria-disabled',String(retryingFlows.has(key)));
  nodes.retry.onclick = () => retryFlowStep(flow);
  nodes.discard.hidden = !flow?.canDiscard;
  nodes.discard.setAttribute('aria-disabled',String(retryingFlows.has(key)));
  nodes.discard.onclick = () => discardBlockedFlow(flow);
  nodes.design.hidden = !flow?.canRestorePlan;
  nodes.design.onclick = () => globalThis.crewDesignShow?.();
  const session = latestExecution(key);
  nodes.thread.hidden = !session;
  nodes.thread.onclick = () => openExecution(key,session);
  nodes.run.hidden = !flow;
  nodes.run.onclick = () => showFlowRun(key);
  nodes.actions.hidden = quiet;
  const outcome = flow && !quiet ? retryFeedback(flow) : '';
  if (nodes.feedback.textContent !== outcome) nodes.feedback.textContent = outcome;
}
// ticket-notice:end
function flowAudit(item) {
  const details = element('details');
  details.dataset.step = JSON.stringify(['audit',item.task]);
  const events = item.timeline ?? [];
  details.append(element('summary','Historial · ' + events.length));
  if (!events.length) details.append(element('p','Sin eventos registrados.'));
  const list = element('ol',undefined,'flow-audit');
  const labels = {starting:'Iniciando','approval-requested':'Autorización solicitada','approval-authorized':'Autorizado','factory-approve':'Plan de Crew Factory aprobado','factory-reject':'Plan de Crew Factory rechazado','factory-accept':'Resultado sin cambios aceptado','factory-return':'Resultado sin cambios devuelto','factory-pause':'Crew Factory en pausa','factory-resume':'Crew Factory reanudado','approval-rejected':'Autorización rechazada',queued:'En cola',running:'En curso',succeeded:'Paso completado','stop-requested':'Se pidió detener',stopped:'Detenido',relaunched:'Relanzado con indicaciones',rejected:'Rechazado',blocked:'Bloqueado',
    'waiting-ci':'Esperando CI','ci-result':'Resultado de CI','waiting-human':'Espera tu respuesta','human-answer':'Respuesta enviada',
    'plan-approved':'Plan aprobado','plan-published':'Plan publicado en el issue','plan-restored':'Plan restaurado',discarded:'Diseño descartado',
    'exit-recovered':'Salida original revalidada','dagu-reconciled':'Ejecución de Dagu reemplazada','record-published':'Publicación existente verificada','return-rejected':'Rechazo de QA recuperado',
    'retry-authorized':'Reintento autorizado por el supervisor',retry:'Relanzamiento',escalated:'Se sube el modelo o el esfuerzo para el reintento','base-refresh':'La base cambió: la etapa se repite antes de revisar',undecided:'El comando no pudo decidir: sigue el agente',returned:'Retorno a un paso previo',completed:'Flujo completado'};
  for (const event of events) {
    const row = element('li');
    const after = event.event.startsWith('completion-');
    const label = after ? completionStates[event.event.slice('completion-'.length)]
      : event.smallFix ? 'Rechazado · vuelve por última vez para ajustes menores'
      : event.event === 'relaunched' && event.cause && !event.reason ? 'Relanzado con la plantilla actual' : labels[event.event];
    row.append(element('small',[flowDate(event.at),event.session,event.source].filter(Boolean).join(' · ')),
      element('strong',label ?? event.event),after ? ' · Acción posterior · ' + (completionNames[event.agent] ?? event.agent)
        : ' · Paso ' + event.step + ' · ' + event.agent);
    if (event.attemptId) row.append(element('small','Intento · ' + event.attemptId));
    if (event.supervisor) row.append(element('small','Supervisor · ' + event.supervisor));
    const ciResult = event.event === 'ci-result' && {passed:'Check aprobado',failed:'Check finalizado sin éxito',timeout:'Se alcanzó el límite de espera'}[event.reason];
    if (event.reason) row.append(element('p',ciResult || flowReason(event.reason)));
    if (event.cause) row.append(element('p','Causa · ' + event.cause));
    if (event.blockCode) row.append(element('small','Causa · ' + event.blockCode + ' · en manos de ' + event.blockedOn));
    list.append(row);
  }
  details.append(list);
  return details;
}
function flowRunRow(item,serial,known) {
  const key = 'r:' + item.task;
  if (!flowOpen.has(key)) flowOpen.set(key,['approval','paused'].includes(item.status));
  const stage = item.steps[item.step - 1];
  const total = item.steps.length;
  const factoryOnly = item.steps.every(step => step.engine === 'factory');
  const showFactory = stage?.engine === 'factory' || factoryOnly;
  const card = element('article',undefined,'card flow-compact flow-run');
  card.dataset.status = item.status;
  card.dataset.task = item.task;
  const bodyId = 'flow-run-body-' + serial;
  const head = element('div',undefined,'run-head');
  const toggle = flowToggle('Detalle de ' + item.task);
  toggle.setAttribute('aria-controls',bodyId);
  const linked = known.has(item.session);
  const id = element(linked ? 'a' : 'strong',item.task,'run-id' + (linked ? ' session-link' : ''));
  if (linked) {
    id.href = '#' + new URLSearchParams({ticket:item.session});
    id.title = 'Ver sesión · ' + item.session;
  }
  const template = element('span',item.flow,'run-tpl');
  template.title = 'Plantilla · ' + item.flow;
  const progress = element('div',undefined,'run-prog');
  const done = item.status === 'completed';
  if (showFactory) {
    const stages = element('ol',undefined,'run-factory-stages');
    stages.setAttribute('aria-label','Etapas de Crew Factory');
    stages.append(...factoryStageEntries(factoryFlowProgress(item.factory,item.status),element));
    progress.append(stages);
  } else {
    const label = element('span');
    label.append(element('b',(done ? total : item.step) + '/' + total),' ' + (done ? 'Completado' : stage ? flowStageName(stage.status) + (stage.agent ? ' · ' + stage.agent : '') : 'Paso ' + item.step));
    label.title = label.textContent;
    const bar = element('div',undefined,'run-bar');
    bar.dataset.status = item.status;
    bar.setAttribute('aria-hidden','true');
    item.steps.forEach((_,index) => bar.append(element('i',undefined,done || index < item.step - 1 ? 'done' : index === item.step - 1 ? 'now' : '')));
    progress.append(label,bar);
  }
  const tone = item.status === 'running' ? 'soft' : flowTones[item.status] ?? '';
  const status = element('span',flowStates[item.status] ?? item.status,'pill' + (tone ? ' ' + tone : ''));
  const when = element('span',flowAgo(item.updatedAt ?? item.createdAt),'run-when');
  when.title = 'Creación · ' + flowDate(item.createdAt) + ' · Actualización · ' + flowDate(item.updatedAt);
  head.append(toggle,id,template,progress,status,when);
  card.append(head);

  // Alerts and actions stay visible while the row is collapsed.
  const notice = element('div',undefined,'run-alert');
  if (item.reason) notice.append(element('p',flowReason(item.reason),'flow-reason'));
  if (item.status === 'waiting-ci' && item.ciWait) notice.append(element('p',flowCiNotice(item.ciWait),'muted'));
  if (item.canAuthorizeRetry) {
    notice.append(element('p','Límite de retornos alcanzado. Se requiere autorización excepcional de un supervisor iniciado desde la interfaz.', 'flow-reason'),
      element('small','Intento · ' + item.attemptId));
  }
  const retry = retryAction(item);
  const actions = element('div',undefined,'run-actions');
  const action = (label,css,run) => {
    const button = element('button',label,css);
    button.type = 'button';
    button.disabled = retryingFlows.has(item.task);
    button.onclick = () => run(item);
    actions.append(button);
  };
  if (retry) action(retry.label,'pill soft',retryFlowStep);
  else if (retryBlocker(item)) notice.append(element('small',retryBlocker(item)));
  if (item.canDiscard) action('Descartar flujo','pill danger',discardBlockedFlow);
  if (retry || item.canDiscard) notice.append(actions);
  const feedback = element('p',retryFeedback(item),'flow-feedback');
  feedback.setAttribute('role','status');
  notice.append(feedback);
  if (item.status === 'waiting-human') {
    const answer = element('a','Responder en la tarea','session-link');
    answer.href = '#' + new URLSearchParams({ticket:item.task});
    notice.append(answer);
  }
  card.append(notice);

  const body = element('div',undefined,'run-body');
  body.id = bodyId;
  if (item.dagu) body.append(element('small',daguRunDetails(item.dagu),'muted'));
  body.append(flowGantt(item,known));
  if (item.status === 'approval' && item.approval) body.append(approvalCard(item));
  if (item.factory) body.append(factoryCard(item,{element,request:sessionRequest,reload}));
  if (item.board) body.append(boardSync(item.board));
  const historical = item.version && item.version !== flowVersions[item.flow];
  const version = !item.version || !flowVersions[item.flow] ? 'Versión de ejecución' : historical ? 'Versión histórica' : 'Versión actual';
  body.append(element('small',['Sesión · ' + item.session,version + ' · ' + flowVersionLabel(item.version),
    'Creación · ' + flowDate(item.createdAt),'Actualización · ' + flowDate(item.updatedAt)].filter(Boolean).join(' · ')));
  const changedAfter = Array.isArray(item.after) && JSON.stringify(item.after) !== JSON.stringify(flowAfter?.[item.flow] ?? Object.keys(completionNames));
  if (!factoryOnly && (historical || !item.version || changedAfter)) {
    const frozen = element('details');
    frozen.dataset.step = JSON.stringify(['frozen',item.task]);
    frozen.append(element('summary','Diagrama usado en esta ejecución'),flowDiagram(item.steps,item.task,item.step,item.after));
    body.append(frozen);
  }
  if (item.status === 'completed' || item.completionJobs?.length)
    body.append(completionSummary(item.completionJobs,known,item.after));
  const authorization = item.retryAuthorization;
  if (authorization) {
    body.append(element('p','Autorización de ' + authorization.supervisor + ' · ' + flowDate(authorization.at) + ' · ' + authorization.reason),
      element('small','Intento autorizado · ' + authorization.attemptId));
  }
  body.append(flowAudit(item));
  card.append(body);
  const sync = () => {
    const open = flowOpen.get(key) === true;
    body.hidden = !open;
    toggle.setAttribute('aria-expanded',String(open));
  };
  toggle.onclick = () => { flowOpen.set(key,flowOpen.get(key) !== true); sync(); };
  sync();
  return card;
}
function flowsView() {
  return new URLSearchParams(location.hash.slice(1)).get('view') === 'flows';
}
function renderProjectFlows() {
  renderScheduler();
  renderScheduledWork();
  const policy = document.querySelector('#flow-policy');
  policy.hidden = !flowPolicy?.strict;
  const notes = [];
  if (!policy.hidden) {
    const limit = taskRetry?.globalFlowLimit && 'Bloqueo al acumular ' + taskRetry.limit + ' rechazos entre ' +
      taskRetry.from.map(flowStageName).join(', ');
    const rules = ['Modo estricto',flowPolicy.requireBoard && 'GitHub Projects obligatorio',
      flowPolicy.allowStandalone ? 'Se admiten tareas independientes' : 'Solo se admiten flujos',limit].filter(Boolean);
    policy.textContent = 'Modo estricto' + (taskRetry?.globalFlowLimit ? ' · bloqueo tras ' + taskRetry.limit + ' rechazos' : '');
    policy.title = rules.join(' · ');
    notes.push(element('p','Modo estricto: ' + (rules.slice(1).join(' · ') || 'activo') + '.'));
  }
  if (devVersion) notes.push(element('p','Programador: Reanudar revisa los trabajos vencidos de este proyecto. Los diferidos siguen en espera. Pausar no interrumpe los trabajos ya iniciados.'));
  const daguHelp = element('p','Dagu habilita cada etapa. El programador inicia el motor cuando hay un flujo pendiente. Para iniciarlo manualmente, ejecuta ');
  daguHelp.append(element('code','crew dagu'),' en la raíz del proyecto antes de reanudar el programador.');
  notes.push(daguHelp);
  notes.push(element('p','Relanzamiento manual: requiere un bloqueo o rechazo explícito y que la etapa siga vigente. Un fallo sin resultado verificable requiere intervención.'));
  document.querySelector('#flows-help-body').replaceChildren(...notes);
  const templates = document.querySelector('#flow-templates');
  const runs = document.querySelector('#flow-runs');
  const expanded = box => new Set([...box.querySelectorAll('details[open]')].map(node => node.dataset.step));
  const restore = (box,open) => {
    for (const detail of box.querySelectorAll('details')) detail.open = open.has(detail.dataset.step);
  };
  const signature = JSON.stringify([flowPolicy,completionRoles,flowAfter,flowTemplates,flowVersions,flows?.map(({flow,status,createdAt,updatedAt,version}) => [flow,status,createdAt,updatedAt,version]),taskStatusLabels,hasLoaded,Math.floor(Date.now() / 60000)]);
  if (signature !== templateSignature) {
    templates.replaceChildren();
    let serial = 0;
    for (const [name,steps] of Object.entries(flowTemplates ?? {})) templates.append(flowTemplateCard(name,steps,serial++));
    document.querySelector('#flow-templates-count').textContent = serial ? '· ' + serial : '';
    if (!templates.childElementCount) templates.append(element('p',!hasLoaded ? 'Cargando…' : flowTemplates
      ? flowGuideText().empty : 'No se pudieron leer las plantillas. Revisa .crew/flows.json.','muted'));
    templateSignature = signature;
  }
  const known = new Set(all.map(event => event.session));
  const current = JSON.stringify([flows,flowAfter,flowVersions,[...retryingFlows],[...flowFeedback],taskStatusLabels,hasLoaded,flows?.map(item => [relatedExecutions(item),known.has(item.session),item.timeline?.map(event => [known.has(event.session),!!event.sessionId && all.some(e => e.sessionId === event.sessionId)]),item.completionJobs?.map(job => known.has(job.session))]),approvalDrafts.size ? 0 : Math.floor(Date.now() / 300000)]);
  if (current === runSignature) return;
  const openRuns = expanded(runs);
  // Someone may be writing the instructions of a relaunch: a refresh keeps them where they are.
  const typing = document.activeElement?.closest?.('.flow-halt');
  const focused = typing && document.activeElement;
  runs.replaceChildren();
  (flows ?? []).forEach((item,serial) => {
    const card = flowRunRow(item,serial,known), halt = flowStopPanel(item,'flows');
    if (halt) card.querySelector('.run-alert')?.append(halt);
    runs.append(card);
  });
  if (focused?.isConnected) focused.focus({preventScroll:true});
  document.querySelector('#flow-runs-count').textContent = flows?.length ? '· ' + flows.length : '';
  if (!runs.childElementCount) runs.append(element('p',!hasLoaded ? 'Cargando…' : flows
    ? 'Todavía no se inició ningún flujo.' : 'No se pudieron leer las ejecuciones.','muted'));
  restore(runs,openRuns);
  runSignature = current;
  if (flowReveal && flowsView()) {
    const card = [...runs.children].find(node => node.dataset.task === flowReveal);
    card?.scrollIntoView({block:'nearest'});
    card?.querySelector('button')?.focus({preventScroll:true});
    flowReveal = '';
  }
}
