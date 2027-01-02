function recordKey(e) {
  return JSON.stringify([e.type,e.session,e.sessionId,e.callId ?? (e.type === 'thread' ? null : e.time),e.agent,e.action]);
}
function renderTaskPullRequests(ticket, inspectionUrls = []) {
  const panel = document.querySelector('#task-pull-requests');
  const links = {pull:new Map(), issues:new Map()};
  const add = (url, repository, type, number) => {
    if (repository.split('/').some(part => part === '.' || part === '..')) return;
    links[type].set(url.toLowerCase(), {url,label:repository + ' #' + number});
  };
  if (ticket) for (const event of all) {
    if (taskKey(event.session) !== ticket || event.type !== 'message') continue;
    for (const match of event.text.matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\b/g)) {
      const [url, repository, number] = match;
      add(url, repository, 'pull', number);
    }
  }
  const task = ticket && reviewQueue.find(item => item.ticket === ticket);
  for (const [type, urls] of [['pull', task?.pullRequests], ['pull', inspectionUrls], ['issues', task?.githubIssues]]) {
    if (!Array.isArray(urls)) continue;
    for (const url of urls) {
      if (typeof url !== 'string') continue;
      const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(pull|issues)\/([1-9]\d*)$/.exec(url);
      if (match?.[0] === url && match[2] === type) add(url, match[1], type, match[3]);
    }
  }
  // What the autopilot follows for this task, each with how it stands.
  const states = new Map();
  if (ticket && typeof autopilotPulls === 'function') for (const item of autopilotPulls(ticket)) {
    if (!autopilotPullUrl(item.url)) continue;
    add(item.url, item.url.split('/').slice(3, 5).join('/'), 'pull', item.number);
    states.set(item.url.toLowerCase(), item.state);
  }
  const signature = JSON.stringify([...links.pull.keys(), ...links.issues.keys(), ...states]);
  if (panel.dataset.signature === signature) return;
  panel.dataset.signature = signature;
  const groups = [];
  for (const [label, group] of [['PR vinculados', links.pull], ['Issues de GitHub', links.issues]]) {
    if (!group.size) continue;
    if (groups.length) groups.push(' · ');
    groups.push(label + ' ');
    for (const [key, {url, label}] of group) {
      const link = element('a', label, 'pill soft session-link');
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      groups.push(link, ' ');
      if (states.has(key)) groups.push(autopilotPullState(states.get(key)), ' ');
    }
  }
  panel.hidden = !groups.length;
  panel.replaceChildren(...groups);
}

const ticketFeedback = Object.create(null);
let ticketPanelSignature;
async function ticketAction(path, params) {
  const response = await fetch('ticket-actions/' + path + '?' + new URLSearchParams(params), {method:'POST', headers:{'X-Crew-Request':'ticket-action'}});
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(Error(body.error || 'No se pudo completar la acción'), {body});
  return body;
}
function renderTicketPlacement(repositoryPlan = false) {
  const panel = document.querySelector('#ticket-worktree');
  const outside = Object.entries(placements).filter(([, place]) => place.ticket === selected && place.state === 'outside');
  const unknown = Object.values(placements).filter(place => place.ticket === selected && place.state === 'unknown').length;
  const missing = etendo && /^ETP-\d+$/.test(selected) && Array.isArray(worktreeReady) && !worktreeReady.includes(selected);
  const locks = etendo && selected ? taskLocks.filter(lock => lock.ticket === selected && lock.state === 'stale') : [];
  const signature = JSON.stringify([etendo, selected, missing, outside, unknown, locks, ticketFeedback[selected], repositoryPlan]);
  if (signature === ticketPanelSignature) return;
  ticketPanelSignature = signature;
  panel.replaceChildren();
  panel.hidden = !etendo || !selected || !(missing || outside.length || locks.length || ticketFeedback[selected]);
  if (panel.hidden) return;
  const report = (text, tone) => { ticketFeedback[selected] = {text, tone}; ticketPanelSignature = undefined; renderTicketPlacement(repositoryPlan); };
  if (missing) {
    const row = element('div', undefined, 'wt-row bad');
    row.append(element('strong', 'Sin worktree'), element('span', selected + ' no tiene un worktree utilizable: no se puede iniciar una sesión hasta crearlo.'));
    const create = element('button', 'Crear worktree', 'pill line');
    create.type = 'button';
    create.onclick = async () => {
      create.disabled = true;
      report('Creando el worktree con bin/worktree… puede tardar unos minutos.', 'warn');
      try {
        const result = await ticketAction('worktree', {ticket:selected});
        report(result.status === 'created' ? 'Worktree creado: ' + result.cwd : result.status === 'exists' ? 'El worktree ya existía y se conservó.'
          : result.note || ('Estado: ' + result.status), result.status === 'created' || result.status === 'exists' ? 'ok' : 'bad');
        await reload().catch(() => { /* The next poll retries and shows that the feed is unavailable. */ });
      } catch (error) { report(error.message, 'bad'); }
    };
    if (repositoryPlan) {
      const preview = element('button', 'Ver plan de repositorios', 'pill line');
      preview.type = 'button';
      preview.setAttribute('aria-haspopup','dialog');
      preview.onclick = () => showTaskInspection('repositories');
      row.append(preview);
    }
    row.append(create);
    panel.append(row);
  }
  const taskName = {session:'La sesión', create_worktree:'La creación del worktree', relocate:'El traslado'};
  const causeText = {pid_not_found:'su proceso (pid ' , pid_reused:'su pid ya pertenece a otro proceso (pid '};
  for (const lock of locks) {
    const row = element('div', undefined, 'wt-row bad');
    row.append(element('span', 'Obsoleta', 'placement-flag stale-badge'),
      element('span', (taskName[lock.kind] ?? 'La tarea') + (lock.sessionId ? ' ' + lock.sessionId.slice(0, 8) : '') + ' ya no está en ejecución: ' + (causeText[lock.cause] ?? '') + (lock.pid ?? '') + (lock.cause === 'pid_not_found' ? ') ya no existe.' : ').') + ' Sigue bloqueando el ticket hasta que se libere.'));
    const release = element('button', 'Liberar', 'pill line release-stale'); release.type = 'button';
    release.onclick = async () => {
      release.disabled = true;
      try {
        const result = await ticketAction('clear-stale', {ticket:selected});
        report(result.status === 'released' ? 'Bloqueo liberado.' : result.status === 'no_lock' ? 'No había ningún bloqueo.' : 'No se liberó: ' + (result.locks.find(item => item.action !== 'released')?.reason ?? result.status), result.status === 'released' || result.status === 'no_lock' ? 'ok' : 'bad');
        await reload().catch(() => { /* The next poll retries and shows that the feed is unavailable. */ });
      } catch (error) { report(error.message, 'bad'); }
    };
    row.append(release);
    row.title = row.textContent;
    panel.append(row);
  }
  for (const [sessionId, place] of outside) {
    const row = element('div', undefined, 'wt-row warn');
    row.append(element('span', 'Fuera del worktree', 'placement-flag'), element('span', 'Sesión ' + sessionId.slice(0, 8) + ' se ejecutó en'), element('code', place.path));
    const agent = element('input'); agent.value = String(all.find(event => event.sessionId === sessionId && event.marker)?.agent ?? ''); agent.placeholder = 'agente'; agent.setAttribute('aria-label', 'Agente de la sesión de reemplazo'); agent.size = 18;
    const model = element('select'); model.setAttribute('aria-label', 'Modelo de la sesión de reemplazo');
    for (const name of ['sonnet', 'opus', 'haiku']) model.append(new Option(name, name));
    const plan = element('button', 'Ver plan de traslado', 'pill line'); plan.type = 'button';
    const move = element('button', 'Trasladar al worktree', 'pill line'); move.type = 'button';
    const detail = element('pre'); detail.hidden = true;
    plan.onclick = async () => {
      plan.disabled = true;
      try {
        const result = await ticketAction('relocate', {ticket:selected, session:sessionId});
        detail.hidden = false;
        detail.textContent = JSON.stringify({estado:result.status, origen:result.source, cambios:result.changes, proceso:result.process, bloqueos:result.blockers, continuacion:result.continuation}, null, 2);
      } catch (error) { detail.hidden = false; detail.textContent = error.message; }
      finally { plan.disabled = false; }
    };
    move.onclick = async () => {
      if (!confirm('Se detendrá la sesión ' + sessionId.slice(0, 8) + ' (solo el proceso que lanzó Crew), se guardarán sus cambios y contexto en un artefacto recuperable y se continuará en ' + selected + ' con una sesión nueva. El directorio original no se modifica. ¿Continuar?')) return;
      move.disabled = true;
      report('Trasladando la sesión…', 'warn');
      try {
        const result = await ticketAction('relocate', {ticket:selected, session:sessionId, apply:'1', agent:agent.value, model:model.value});
        report(result.status === 'done' ? 'Traslado completo. Nueva sesión ' + result.newSession.sessionId.slice(0, 8) + ' verificada en ' + result.newSession.cwd
          : (result.reason || 'Estado: ' + result.status) + (result.where ? ' Cambios en: ' + JSON.stringify(result.where) : ''), result.status === 'done' ? 'ok' : 'bad');
        await reload().catch(() => { /* The next poll retries and shows that the feed is unavailable. */ });
      } catch (error) { report(error.message + (error.body?.recovery?.where ? ' Cambios en: ' + JSON.stringify(error.body.recovery.where) : ''), 'bad'); }
    };
    row.append(agent, model, plan, move, detail);
    panel.append(row);
  }
  if (unknown && !missing) {
    const note = element('div', undefined, 'wt-row');
    note.append(element('span', unknown + ' sesión(es) sin registro del directorio de ejecución: se conservan y siguen siendo consultables, pero no se pueden marcar.', 'placement-unknown'));
    panel.append(note);
  }
  const feedback = ticketFeedback[selected];
  if (feedback) {
    const row = element('div', undefined, 'wt-row ' + (feedback.tone === 'bad' ? 'bad' : feedback.tone === 'warn' ? 'warn' : ''));
    row.setAttribute('role', 'status');
    row.append(element('span', feedback.text));
    panel.append(row);
  }
}

let queueSignature;
let pausedQueueOpen = false;
let reviewResultSignature;
function reviewVerdict(item) {
  return item.verdict === 'approved' ? 'Aprobada'
    : item.verdict === 'changes-requested' ? 'Cambios solicitados' : 'Sin veredicto';
}
function renderReviewResult(task) {
  const result = document.querySelector('#task-review-result');
  const signature = JSON.stringify([task?.ticket, task?.status, task?.verdict, task?.note]);
  if (signature === reviewResultSignature) return;
  reviewResultSignature = signature;
  const keepOpen = result.dataset.ticket === task?.ticket && result.querySelector('details')?.open;
  result.dataset.ticket = task?.ticket ?? '';
  result.hidden = !task;
  if (!task) { result.replaceChildren(); return; }
  const verdict = task.status === 'waiting' ? 'Requiere intervención' : reviewVerdict(task);
  result.replaceChildren(element('strong','Revisión local · ' + verdict));
  const note = task.note?.trim();
  if (!note) return;
  const plain = note.replace(/[`*]/g, '').replace(/\s+/g, ' ').trim() || note;
  const firstSentence = plain.split(/(?<=[.!?])\s+/u, 1)[0];
  const brief = firstSentence.length > 220 ? firstSentence.slice(0,219).trimEnd() + '…' : firstSentence;
  const detail = element('details');
  detail.open = Boolean(keepOpen);
  detail.append(element('summary','Ver conclusión completa'), element('p',task.note));
  result.append(element('p',brief,'review-brief'), detail);
}
/** Beside the session's own archive button, the queue one says where it archives from. */
function labelQueueArchive() {
  const queued = document.querySelector('#task-queue-archive').querySelector('button');
  if (queued) queued.textContent = document.querySelector('#archive-session').hidden ? 'Archivar' : 'Archivar de la cola';
}
function renderReviewQueue() {
  const panel = document.querySelector('#review-queue');
  const taskView = !factoryConfigurationView() && !projectStatusView() && !boardView() && !humanActionView() && !flowsView() && !improvementView() && !progressView() && !optimizationView() && !costsView() && !catalogView();
  const signature = JSON.stringify([selected,taskView,reviewQueue,queueControl,queueFeedback,taskFeedback]);
  if (signature === queueSignature) return;
  queueSignature = signature;
  panel.hidden = !reviewQueue.length;
  const labels = {
    running:'En curso', waiting:'Requiere intervención', checkpoint:'En punto de control', queued:'En pausa', paused:'Detenida', done:'Revisión cerrada',
  };
  const renderEntry = item => {
    const link = element('a', undefined, 'navitem');
    link.href = '#' + new URLSearchParams({ticket:item.ticket});
    link.setAttribute('aria-current', String(selected === item.ticket));
    const label = item.stopRequested && item.status === 'running' ? 'Deteniéndose' : item.status === 'queued' && item.priority === 0 ? 'Próximo turno' : labels[item.status] || item.status;
    if (item.status === 'running') {
      const icon = element('span', undefined, 'queue-motion');
      icon.setAttribute('aria-hidden', 'true');
      link.append(icon);
    }
    const entry = element('span', undefined, 'queue-entry');
    entry.append(element('strong',item.ticket), element('small',label + ' · ' + reviewVerdict(item)));
    link.append(entry);
    const row = element('div');
    row.append(link);
    if (item.note && item.status === 'waiting') {
      const detail = element('details', undefined, 'queue-note');
      detail.append(element('summary','Motivo del bloqueo'), element('p',item.note));
      row.append(detail);
    }
    return row;
  };
  const isPaused = item => item.status === 'paused' || (item.status === 'queued' && item.priority !== 0);
  const paused = reviewQueue.filter(isPaused);
  panel.replaceChildren(element('h2','Cola de revisión','side-title'),
    ...reviewQueue.filter(item => !isPaused(item)).map(renderEntry));
  if (paused.length) {
    const group = element('details');
    group.open = pausedQueueOpen;
    group.ontoggle = () => { pausedQueueOpen = group.open; };
    group.append(element('summary','En pausa (' + paused.length + ')'), ...paused.map(renderEntry));
    panel.append(group);
  }
  if (queueControl) {
    const action = queueControl.paused ? 'continue' : 'pause';
    const button = element('button', queueControl.paused ? 'Continuar' : 'Detener cola', queueControl.paused ? 'pill line' : 'pill danger');
    button.type = 'button';
    const feedback = element('small', queueFeedback || (queueControl.paused ? 'Cola detenida' : ''));
    feedback.setAttribute('role','status');
    button.onclick = async () => {
      button.disabled = true;
      try {
        const response = await fetch('review-queue/' + action,{
          method:'POST',headers:{'X-Crew-Request':'review-queue'},
        });
        if (!response.ok) throw Error();
        queueControl = await response.json();
        queueFeedback = queueControl.paused ? 'Se detendrá en el próximo punto de control.' : 'Cola habilitada.';
      } catch { queueFeedback = 'No se pudo actualizar la cola.'; }
      finally { button.disabled = false; renderReviewQueue(); }
    };
    const controls = element('div');
    controls.className = 'queue-actions';
    controls.append(button, feedback);
    panel.insertBefore(controls,panel.children[1] ?? null);
  }
  const taskControls = document.querySelector('#task-queue-controls');
  taskControls.replaceChildren();
  const menuArchive = document.querySelector('#task-queue-archive');
  const archiveFocused = !!document.activeElement && menuArchive.querySelector('button') === document.activeElement;
  menuArchive.replaceChildren();
  menuArchive.hidden = true;
  const task = taskView ? reviewQueue.find(row => row.ticket === selected) : undefined;
  renderReviewResult(task);
  taskControls.hidden = !queueControl || !task;
  if (!taskControls.hidden && task.status !== 'done') {
    const continuing = task.stopRequested || task.status !== 'running';
    const action = continuing ? 'continue-task' : 'pause-task';
    const button = element('button', undefined, 'pill line');
    const icon = element('span', continuing ? '▶' : '⏸', 'control-icon');
    icon.setAttribute('aria-hidden','true');
    button.append(icon, element('span', continuing ? 'Continuar' : 'Detener'));
    button.type = 'button';
    const feedback = element('small', taskFeedback[task.ticket] || '');
    feedback.setAttribute('role','status');
    button.onclick = async () => {
      button.disabled = true;
      try {
        const response = await fetch('review-queue/' + action + '/' + encodeURIComponent(task.ticket),{
          method:'POST',headers:{'X-Crew-Request':'review-queue'},
        });
        if (!response.ok) throw Error();
        taskFeedback[task.ticket] = continuing ? 'Prioridad para el próximo turno.' :
          task.status === 'running' ? 'Se detendrá al terminar el turno.' : 'Tarea detenida.';
        await reload().catch(() => { /* The next poll retries and shows that the feed is unavailable. */ });
      } catch { taskFeedback[task.ticket] = 'No se pudo actualizar la tarea.'; }
      finally { button.disabled = false; renderReviewQueue(); }
    };
    taskControls.append(feedback,button);
  }
  if (!taskControls.hidden && task.status !== 'running') {
    const archive = element('button', 'Archivar', 'pill line');
    archive.type = 'button';
    archive.onclick = async () => {
      archive.disabled = true;
      try {
        const response = await fetch('review-queue/archive-task/' + encodeURIComponent(task.ticket), {
          method:'POST', headers:{'X-Crew-Request':'review-queue'},
        });
        if (!response.ok) throw Error();
        await reload().catch(() => { /* The next poll retries and shows that the feed is unavailable. */ });
      } catch {
        taskControls.append(element('small', 'No se pudo archivar la tarea.'));
      } finally { archive.disabled = false; }
    };
    menuArchive.hidden = false;
    menuArchive.append(archive);
    labelQueueArchive();
    if (archiveFocused) archive.focus({preventScroll:true});
  }
}

const hiddenSession = key => archived.some(item => item.session === key && !item.active);
const sessionFeedback = document.querySelector('#session-feedback');
async function sessionRequest(path, body) {
  const response = await fetch(path, {cache:'no-store', method:body ? 'POST' : 'GET',
    headers:{'X-Crew-Request':['flow-approval','flow-factory','flow-stop','flow-relaunch'].includes(path) ? 'approval' : 'project-session', ...(body ? {'Content-Type':'application/json'} : {})}, ...(body ? {body:JSON.stringify(body)} : {})});
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Error(result.error || 'No se pudo completar la acción.');
  return result;
}
// The next answer must not be a cached one: the archive changed.
async function reload() { etag = ''; await load(); }
async function setArchived(session, value) {
  sessionFeedback.textContent = '';
  try {
    await sessionRequest('session-archive/' + (value ? 'archive' : 'restore'), {session});
    if (value) {
      sessionFeedback.textContent = session + ' archivada. Puedes restaurarla desde «Archivadas».';
      if (selected === session) { operatorTicketArchived(); selectTicket(''); saveSelection(); }
    } else sessionFeedback.textContent = session + ' restaurada.';
    await reload();
  } catch (error) { sessionFeedback.textContent = error.message; render(); }
}
// Sessions named by a bare UUID can be archived (and restored) in one step; named ones are never part of it.
const uuidName = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
async function bulkUuid(action, count) {
  if (action === 'archive' && !confirm('Se van a ocultar ' + count + ' sesiones con nombre UUID. Las sesiones con nombre propio no se tocan y puedes restaurarlas desde «Archivadas». ¿Archivarlas?')) return;
  sessionFeedback.textContent = '';
  try {
    const result = await sessionRequest('session-archive/' + action + '-uuid', {});
    if (action === 'archive') {
      const skipped = result.skipped?.length ? ' ' + result.skipped.length + ' no se archivaron (en curso o archivo lleno).' : '';
      sessionFeedback.textContent = result.archived + ' sesiones UUID archivadas.' + skipped;
      if (uuidName.test(selected)) { operatorTicketArchived(); selectTicket(''); saveSelection(); }
    } else sessionFeedback.textContent = result.restored + ' sesiones UUID restauradas.';
    await reload();
  } catch (error) { sessionFeedback.textContent = error.message; render(); }
}
let uuidCount = 0;
document.querySelector('#archive-uuid-sessions').onclick = () => bulkUuid('archive', uuidCount);
document.querySelector('#restore-uuid-sessions').onclick = () => bulkUuid('restore', 0);
let archivedSignature = '';
let completionRoles = null, flowAfter = {};
let newTasks, designOff = false, flows = [], flowTemplates = {}, flowVersions = {}, templateSignature, runSignature;
let stageIndex = {};
let schedulerControl = null, changingScheduler = false;
const schedulerToggle = document.querySelector('#scheduler-toggle');
const schedulerFeedback = document.querySelector('#scheduler-feedback');
function renderScheduler() {
  document.querySelector('#flows-dev').hidden = !devVersion;
  if (!devVersion) return;
  const state = !hasLoaded ? 'Consultando programador…' : !schedulerControl?.available ? 'Control del programador no disponible'
    : schedulerControl.running ? 'Programador activo' : 'Programador pausado';
  const chip = document.querySelector('#scheduler-state');
  chip.textContent = (schedulerControl?.available && hasLoaded ? '● ' : '') + state;
  chip.className = 'pill ' + (schedulerControl?.available && hasLoaded ? schedulerControl.running ? 'ok' : 'warn' : '');
  chip.title = 'Programador de trabajos de este entorno DEV';
  schedulerToggle.hidden = !schedulerControl?.available;
  schedulerToggle.disabled = changingScheduler;
  schedulerToggle.textContent = schedulerControl?.running ? 'Pausar' : 'Reanudar';
  schedulerToggle.title = schedulerControl?.running ? 'Pausar: no interrumpe los trabajos ya iniciados' : 'Reanudar: revisa los trabajos vencidos de este proyecto';
}
schedulerToggle.onclick = async () => {
  if (!devVersion || changingScheduler || !schedulerControl?.available) return;
  const enabled = !schedulerControl.running;
  if (enabled && !window.confirm('¿Reanudar el programador de este proyecto? Se revisarán todos los trabajos vencidos, incluso los que no pertenecen a un flujo. Los diferidos seguirán en espera.')) return;
  changingScheduler = true;
  schedulerFeedback.textContent = '';
  renderScheduler();
  try {
    await sessionRequest('scheduler-control',{enabled});
    schedulerControl = null;
    await reload();
  } catch (error) {
    schedulerFeedback.textContent = error.message;
  } finally {
    changingScheduler = false;
    renderScheduler();
  }
};
let schedulePreview = [], scheduleSignature;
const scheduleKinds = {'new-session':'Sesión nueva','claude-session':'Reanudación','claude-operator':'Turno del operador',
  'flow-stage':'Paso de flujo','flow-completion':'Acción posterior al flujo'};
function renderScheduledWork() {
  const panel = document.querySelector('#scheduled-work');
  const jobs = Array.isArray(schedulePreview) ? schedulePreview : [];
  const now = Date.now();
  const activeAttempts = new Set((flows ?? []).filter(flow => ['queued','running','paused'].includes(flow.status)).map(flow => flow.attemptId));
  const overdue = jobs.filter(job => job.status === 'pending' && Date.parse(job.dueAt) <= now);
  const stale = overdue.filter(job => job.kind === 'flow-stage' && !activeAttempts.has(job.id));
  const warning = document.querySelector('#scheduler-warning');
  warning.hidden = !schedulerControl?.available || schedulerControl.running || !overdue.length;
  warning.textContent = warning.hidden ? '' : overdue.length + (overdue.length === 1 ? ' trabajo vencido en espera.' : ' trabajos vencidos en espera.') +
    (stale.length ? ' ' + stale.length + (stale.length === 1 ? ' paso de flujo sin reserva activa.' : ' pasos de flujo sin reserva activa.') : '');
  panel.hidden = !jobs.length;
  if (panel.hidden) return;
  const signature = JSON.stringify([jobs,overdue.map(job => job.id),[...activeAttempts]]);
  if (scheduleSignature === signature) return;
  scheduleSignature = signature;
  document.querySelector('#schedule-count').textContent = jobs.length + ' en cola';
  const groups = [['Vencidas',overdue],['Próximas o en despacho',jobs.filter(job => !overdue.includes(job))]];
  const sections = groups.filter(([, entries]) => entries.length).map(([title, entries]) => {
    const group = element('section');
    const list = element('ul');
    group.append(element('h3',title),list);
    for (const job of entries) {
      const row = element('li');
      if (job.kind === 'flow-chain') {
        const dependency = job.after ? 'Después de ' + job.after : 'Primera tarea';
        row.append(element('strong',job.session + ' · En cola'),element('small',
          [job.blocked && 'Cadena detenida',dependency,job.flow].filter(Boolean).join(' · ')));
        list.append(row);
        continue;
      }
      const meta = [job.kind === 'flow-stage' && !activeAttempts.has(job.id) ? 'Sin reserva activa' : '',
        job.status === 'dispatching' ? 'En despacho' : '',job.agent && roleLabel(job.agent),
        job.recurrence && (job.recurrence.frequency === 'weekly' ? 'Semanal' : 'Diaria') + ' hasta ' + job.recurrence.until,
        job.onlyIfBoardChanged ? 'Solo si cambia el tablero' : ''].filter(Boolean);
      row.append(element('strong',[job.session,scheduleKinds[job.kind] ?? 'Ejecución programada'].filter(Boolean).join(' · ')),
        element('small',[flowDate(job.dueAt),...meta].join(' · ')),element('code',job.id));
      list.append(row);
    }
    return group;
  });
  document.querySelector('#schedule-jobs').replaceChildren(...sections);
}
