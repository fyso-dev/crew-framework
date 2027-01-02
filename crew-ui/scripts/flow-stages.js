const ganttClock = new Intl.DateTimeFormat('es-AR',{hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
const ganttLabels = {...flowStates,succeeded:'Completado',rejected:'Rechazado',pending:'Pendiente',
  failed:'La ejecución falló',interrupted:'Interrumpido',finished:'Terminó',unconfirmed:'Sin confirmar'};
const ganttUpdates = new WeakMap();
function ganttIntervals(item) {
  const rows = item.steps.map(() => ({spans:[],status:'pending'}));
  for (const event of item.timeline ?? []) {
    // A changed template may have moved the stage an older event belongs to.
    const moved = item.steps.findIndex(step => step.status === event.status);
    const row = rows[event.event === 'relaunched' || moved < 0 ? event.step-1 : moved];
    // A relaunch runs its stage and the later ones again.
    if (event.event === 'relaunched') for (const later of rows.slice(event.step-1)) later.status = 'pending';
    if (!row || !['queued','running','waiting-ci','waiting-human','succeeded','rejected','blocked','approval','approval-requested','completed','stopped'].includes(event.event)) continue;
    const at = Date.parse(event.at);
    const previous = row.spans.at(-1);
    const status = event.event === 'completed' ? 'succeeded' : event.event;
    if (previous && previous.end === undefined && Number.isFinite(at) && at >= previous.start) {
      previous.end = at;
      if (previous.kind === 'running') previous.result = status;
    }
    if (Number.isFinite(at) && ['queued','running'].includes(status)) row.spans.push({kind:status,start:at});
    row.status = status;
    row.session = event.session || row.session;
    if (event.event === 'queued') row.sessionId = undefined;
    if (event.sessionId) row.sessionId = event.sessionId;
  }
  rows.forEach((row,index) => {
    if (index+1 === item.step) {
      row.status = item.status === 'completed' ? 'succeeded' : item.status;
      row.session ||= item.session;
    }
    row.spans = row.spans.filter(span => span.end !== undefined || (index+1 === item.step && item.status === span.kind));
  });
  return rows;
}
function ganttDuration(ms) {
  if (ms < 1000) return '<1 s';
  const seconds = Math.floor(ms/1000);
  return seconds < 60 ? seconds + ' s' : seconds < 3600 ? Math.floor(seconds/60) + ' min ' + seconds%60 + ' s'
    : Math.floor(seconds/3600) + ' h ' + Math.floor(seconds/60)%60 + ' min';
}
function relatedExecutions(item) {
  // Only display observed legacy runs outside the template. Never manufacture a session from a stage name.
  const rows = [];
  for (const ticket of progressData) {
    if (ticket.session === item.task || taskKey(ticket.session) !== item.task) continue;
    const suffix = ticket.session.slice(item.task.length + 1);
    const status = suffix === 'doc' ? 'docs' : suffix;
    if (item.steps.some(step => step.status === status)) continue;
    const runs = ticket.steps.filter(step => step.exact || /^(claude|codex)-/.test(step.action)).sort((a,b) => a.start-b.start);
    if (!runs.length) continue;
    const last = runs.at(-1);
    rows.push({stage:{status,agent:last.agent},session:ticket.session,sessionId:last.exact ? last.conversationId : undefined,
      status:last.end ? last.exit === '143' ? 'interrupted' : last.failed ? 'failed' : 'finished' : last.live ? 'running' : 'unconfirmed',
      spans:runs.filter(run => run.end || run.live).map(run => ({kind:'running',start:run.start,end:run.end,
        result:run.end ? run.exit === '143' ? 'interrupted' : run.failed ? 'blocked' : 'succeeded' : undefined}))});
  }
  return rows;
}
/** What the ticket shows per stage: runs outside the template first, then the template stages in order. */
function stageRows(item) {
  const related = relatedExecutions(item);
  return [...related,...ganttIntervals(item)].map((row,index) => {
    const step = index-related.length;
    const stage = row.stage ?? item.steps[step];
    const id = row.sessionId || (row.session && row.session !== item.task && progressData
      .find(ticket => ticket.session === row.session)?.steps.findLast(run => run.exact && run.agent === stage.agent)?.conversationId);
    // Only a conversation this ticket can show is linked.
    const readable = id && all.some(event => event.sessionId === id && taskKey(event.session) === item.task);
    // What Crew pinned for the stage. Costos shows what was measured.
    const pinned = row.stage ? null : item.routes?.[step];
    const route = pinned ? [pinned.provider,pinned.model,pinned.effort].filter(Boolean).join(' · ') : '';
    return {...row,name:flowStageName(stage.status),agent:stage.agent,route,sessionId:readable ? id : '',
      attempts:row.spans.filter(span => span.kind === 'running').length,outside:!!row.stage,
      current:step+1 === item.step && item.status !== 'completed'};
  });
}
function factoryGanttRows(item) {
  const factory = item.factory;
  const requests = [...(factory?.previous ?? []),...(factory ? [factory] : [])];
  const progress = factoryFlowProgress(factory,item.status);
  const statuses = {done:'succeeded',active:'running',waiting:'approval',paused:'paused',failed:'blocked',pending:'pending'};
  return factoryFlowStages.map(([kind,name],index) => {
    const spans = requests.flatMap(request => (request.timing ?? []).filter(row => row.kind === kind && (row.end || request.live))
      .map(({start,end,result}) => ({start:Date.parse(start),end:end ? Date.parse(end) : undefined,result,kind:kind === 'approval' ? 'queued' : 'running'})));
    const status = statuses[progress[index].state];
    return {kind,name,agent:'Crew Factory',spans,status,current:!['pending','succeeded'].includes(status),attempts:spans.length};
  });
}
function flowGantt(item,known,compact = false,revealPlan) {
  const chart = element('div',undefined,'gantt');
  chart.setAttribute('aria-label','Cronología de ' + item.task);
  const factory = item.steps[item.step-1]?.engine === 'factory' || item.steps.every(step => step.engine === 'factory');
  const rows = factory ? factoryGanttRows(item) : stageRows(item);
  const spans = rows.flatMap(row => row.spans);
  const first = Math.min(...spans.map(span => span.start));
  const live = spans.some(span => span.end === undefined);
  const axis = element('div',undefined,'gantt-row gantt-axis');
  const times = element('div',undefined,'gantt-times');
  const start = element('span'), end = element('span');
  times.append(start,end);
  axis.append(element('span','Etapa'),times,element('span','Estado · tiempo'));
  chart.append(axis);
  rows.forEach(row => {
    const line = element('div',undefined,'gantt-row');
    if (row.current) line.setAttribute('aria-current','step');
    line.dataset.status = row.status;
    const name = element('div');
    const linked = row.sessionId || (row.session && known.has(row.session));
    const opensPlan = revealPlan && row.kind === 'plan';
    const title = element(opensPlan ? 'button' : linked ? 'a' : 'strong',
      row.name, opensPlan ? 'gantt-plan-link' : linked ? 'session-link' : '');
    if (opensPlan) {
      title.type = 'button';
      title.setAttribute('aria-controls','stage-plan');
      title.setAttribute('aria-label','Planificación · Abrir plan de implementación');
      title.onclick = revealPlan;
    } else if (linked) title.href = '#' + new URLSearchParams({ticket:item.task,...(row.sessionId ? {session:row.sessionId} : {})});
    name.append(title);
    if (row.outside) name.append(element('small','Fuera del flujo'));
    if (!compact) name.append(element('small',row.agent));
    if (!compact && row.route) name.append(element('small',row.route,'stage-route'));
    const track = element('div',undefined,'gantt-track');
    for (const span of row.spans) {
      span.node = element('span',undefined,'gantt-piece');
      span.node.dataset.tone = span.kind === 'queued' ? 'queued' : span.end === undefined ? 'running'
        : ['interrupted','stopped'].includes(span.result) ? 'interrupted' : ['rejected','blocked'].includes(span.result) ? 'failed' : 'succeeded';
      track.append(span.node);
    }
    row.time = element('small');
    const info = element('div');
    info.append(element('strong',(ganttLabels[row.status] ?? row.status) + (row.attempts > 1 ? ' ×' + row.attempts : '')),row.time);
    line.append(name,track,info);
    chart.append(line);
  });
  if (!compact && spans.length) {
    const legend = element('div',undefined,'gantt-key');
    for (const [tone,label] of [['queued','Cola'],['running','En curso'],['succeeded','Éxito'],['failed','Rechazo o bloqueo'],
      ...(spans.some(span => span.result === 'interrupted') ? [['interrupted','Interrumpido']] : [])]) {
      const item = element('span');
      const swatch = element('i',undefined,'gantt-piece');
      swatch.dataset.tone = tone;
      item.append(swatch,label);
      legend.append(item);
    }
    chart.append(legend);
  }
  if (!spans.length) {
    times.textContent = 'Sin horarios registrados';
    return chart;
  }
  const update = () => {
    const now = Date.now();
    const last = Math.max(first,...spans.map(span => span.end ?? now));
    const range = Math.max(1,last-first);
    const format = new Date(first).toDateString() === new Date(last).toDateString() ? value => ganttClock.format(value) : flowDate;
    start.textContent = format(first);
    end.textContent = format(last);
    for (const row of rows) {
      let running = 0, waiting = 0;
      for (const span of row.spans) {
        const until = span.end ?? Math.max(now,span.start);
        const elapsed = until - span.start;
        if (span.kind === 'running') running += elapsed;
        else waiting += elapsed;
        span.node.style.left = 'min(calc(100% - 3px),' + (100*(span.start-first)/range) + '%)';
        span.node.style.width = 100*elapsed/range + '%';
        const text = (ganttLabels[span.result ?? span.kind] ?? span.kind) + ' · ' + format(span.start) + ' – ' + format(until) + ' · ' + ganttDuration(elapsed);
        span.node.title = text;
        span.node.setAttribute('role','img');
        span.node.setAttribute('aria-label',text);
      }
      const labels = [];
      if (row.spans.some(span => span.kind === 'running')) labels.push(ganttDuration(running));
      if (row.spans.some(span => span.kind === 'queued') && (!compact || row.status === 'queued' || !labels.length)) labels.push('Cola ' + ganttDuration(waiting));
      row.time.textContent = labels.join(' · ');
    }
  };
  update();
  if (live) ganttUpdates.set(chart,update);
  return chart;
}
setInterval(() => {
  if (document.hidden) return;
  for (const chart of document.querySelectorAll('.gantt')) {
    if (chart.getClientRects().length) ganttUpdates.get(chart)?.();
  }
},1000);
function boardSync(board) {
  const states = {linked:'Vinculado',pending:'Sincronización pendiente',syncing:'Sincronizando',
    synced:'Sincronizado',blocked:'Sincronización bloqueada',unknown:'Sin confirmar'};
  const panel = element('div',undefined,'board-sync');
  panel.dataset.sync = board.status;
  panel.append(element('span','GitHub Projects'));
  if (board.projectId) panel.title = 'Proyecto · ' + board.projectId;
  const target = board.ref || board.itemId;
  if (target && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/\d+\/?$/.test(board.url)) {
    const link = element('a',target,'session-link');
    link.href = board.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    panel.append(link);
  } else if (target) panel.append(element('span',target));
  panel.append(element('strong',states[board.status] ?? states.unknown));
  if (board.current) panel.append(element('span','Actual · ' + board.current));
  if (board.target) panel.append(element('span','Destino · ' + board.target));
  if (board.checkedAt) panel.append(element('small',flowDate(board.checkedAt)));
  if (board.reason) panel.append(element('span',flowReason(board.reason),'board-reason'));
  return panel;
}
const approvalDrafts = new Map(), deciding = new Set(), approvalFeedback = new Map();
// Inside the ticket notice, its title and its "Ver flujo" button replace the card's heading and link.
function approvalCard(item,inNotice = false) {
  const {task,approval} = item;
  const {requestId,attemptId,action,target,commit,summary,risk} = approval;
  const box = element('section',undefined,'flow-approval');
  box.dataset.request = requestId;
  const fields = element('dl');
  if (!inNotice) {
    const destination = element('a',flowsView() ? 'Ver tarea · ' + task : 'Ver flujos','session-link');
    destination.href = flowsView() ? '#' + new URLSearchParams({ticket:task}) : '#view=flows';
    box.append(element('h4','Por aprobar · ' + action),destination);
  }
  box.append(fields);
  for (const [label,value] of [['Acción',action],['Destino',target],['Commit',commit],['Resumen',summary],['Riesgo',risk]]) {
    const field = element('dd');
    if (label === 'Destino' && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull|issues)\/\d+\/?$/.test(value)) {
      const link = element('a',value);
      link.href = value;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      field.append(link);
    } else field.textContent = value;
    fields.append(element('dt',label),field);
  }
  const label = element('label','Comentario opcional · queda en el historial');
  const input = element('textarea');
  input.rows = 2;
  input.maxLength = 500;
  input.dataset.approval = requestId;
  input.value = approvalDrafts.get(requestId) ?? '';
  input.oninput = () => {
    if (input.value) approvalDrafts.set(requestId,input.value);
    else approvalDrafts.delete(requestId);
    // Both views can be mounted while only one is visible.
    for (const other of document.querySelectorAll('textarea[data-approval]'))
      if (other !== input && other.dataset.approval === requestId) other.value = input.value;
  };
  label.append(input);
  const feedback = element('span',approvalFeedback.get(requestId) ?? '');
  feedback.setAttribute('role','status');
  const yes = element('button','Autorizar','pill soft'), no = element('button','Rechazar','pill line');
  const disable = pending => { input.disabled = yes.disabled = no.disabled = pending; };
  disable(deciding.has(requestId));
  // Both views can be mounted: a card built while the other one was deciding must not stay locked.
  box.fail = message => { disable(false); feedback.textContent = message; };
  for (const [button,decision] of [[yes,'authorize'],[no,'reject']]) {
    button.type = 'button';
    button.onclick = async event => {
      if (!event.isTrusted || deciding.has(requestId) || !box.isConnected) return;
      if (!window.confirm([button.textContent + ' para ' + task + ' · paso ' + item.step + '?',
        action,target,commit,decision === 'authorize' ? 'Solo para este destino y commit. Se podrá encolar la ejecución.' : 'La acción no quedará autorizada.'].join('\n'))) return;
      deciding.add(requestId);
      disable(true);
      feedback.textContent = 'Registrando decisión…';
      try {
        await sessionRequest('flow-approval',{task,requestId,attemptId,decision,comment:input.value});
        approvalDrafts.delete(requestId);
        approvalFeedback.delete(requestId);
        feedback.textContent = 'Solicitud procesada. Consulta el estado actualizado.';
      } catch (error) {
        const message = flowReason(error.message);
        approvalFeedback.set(requestId,message);
        for (const card of document.querySelectorAll('section[data-request]'))
          if (card.dataset.request === requestId) card.fail(message);
      } finally {
        deciding.delete(requestId);
        disable(false);
        await reload().catch(() => { feedback.textContent = 'No se pudo actualizar. Verifica el estado antes de repetir.'; });
      }
    };
  }
  box.append(label,yes,no,feedback);
  return box;
}
const stageOpen = new Set(), foldedPlans = new Set();
let stageNodes, stageLineSignature, taskGanttSignature;
// The ticket, stage and width the line was last scrolled for, and where that left it.
let stageTicket, stageShown, stageWidth, stageScroll = 0;
// Set by the person's own scrolling only: a resize also moves the line, and must not stop it from following.
let stageScrolled = false;
// States that share the current stage's dot.
const stageDotStates = ['running','approval','paused','waiting-human','waiting-ci','queued'];
// Built once: the line keeps its scroll and the toggle its focus across polls.
function stagePanel(panel) {
  if (stageNodes) return stageNodes;
  const bar = element('div',undefined,'stage-bar');
  const line = element('ol',undefined,'stage-line');
  const scrolled = () => { stageScrolled = true; };
  line.addEventListener('wheel',event => { if (event.deltaX || event.shiftKey) scrolled(); },{passive:true});
  line.addEventListener('touchmove',scrolled,{passive:true});
  // On the line itself is its scrollbar; on a stage it is a click.
  line.addEventListener('pointerdown',event => { if (event.target === line) scrolled(); });
  const toggle = element('button',undefined,'pill line sm stage-toggle');
  toggle.type = 'button';
  toggle.setAttribute('aria-controls','stage-timeline');
  toggle.append(element('span','Ver cronología','stage-toggle-label'));
  const count = element('span',undefined,'stage-count');
  count.setAttribute('aria-hidden','true');
  bar.append(count,line,toggle);
  const timeline = element('div',undefined,'stage-timeline');
  timeline.id = 'stage-timeline';
  const board = element('div',undefined,'stage-board');
  const work = element('div',undefined,'stage-work');
  const chartPanel = element('div',undefined,'stage-work-chart');
  const planPanel = element('div',undefined,'stage-plan');
  planPanel.id = 'stage-plan';
  work.append(chartPanel,planPanel);
  panel.append(bar,work,timeline,board);
  return stageNodes = {bar,count,line,toggle,timeline,board,work,chartPanel,planPanel};
}
function stageMark(row) {
  if (['blocked','rejected','failed'].includes(row.status)) return '!';
  return row.current ? '●' : row.status === 'succeeded' ? '✓' : '○';
}
// Names are untrusted text: they are only ever set as textContent.
function stageItem(task,row) {
  const entry = element('li');
  entry.dataset.status = row.status;
  if (row.current) entry.dataset.current = 'true';
  const step = element(row.sessionId ? 'a' : 'span',undefined,'stage-step');
  const hash = row.sessionId ? new URLSearchParams({ticket:task,session:row.sessionId}).toString() : '';
  if (hash) step.href = '#' + hash;
  const label = ganttLabels[row.status] ?? row.status;
  const repeated = row.attempts > 1;
  step.title = row.name + ' · ' + label + (repeated ? ' · ' + row.attempts + ' intentos' : '') + (row.route ? ' · ' + row.route : '');
  const mark = element('span',stageMark(row),'stage-mark');
  mark.setAttribute('aria-hidden','true');
  step.append(mark,element('span',row.name,'stage-name'));
  if (repeated) {
    const count = element('span','×' + row.attempts,'stage-attempts');
    count.setAttribute('aria-hidden','true');
    step.append(count);
  }
  if (row.current && stageDotStates.includes(row.status)) {
    const state = element('span',label,'stage-state');
    state.setAttribute('aria-hidden','true');
    step.append(state);
  }
  // Following a link to the conversation already open changes no address: go to it instead.
  if (hash) step.onclick = event => {
    if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || location.hash.slice(1) !== hash) return;
    event.preventDefault();
    openExecution(task,row.sessionId);
  };
  step.append(element('span',', ' + [label,repeated && row.attempts + ' intentos',row.current && 'etapa actual'].filter(Boolean).join(', '),'stage-said'));
  entry.append(step);
  return entry;
}
/** Replaces the content without dropping the focus of the link the person was on. */
function replaceKeepingFocus(box,children,fallback) {
  const active = document.activeElement;
  const href = active && box.contains(active) ? active.href : undefined;
  box.replaceChildren(...children);
  if (href) ([...box.querySelectorAll('a')].find(link => link.href === href) ?? fallback)?.focus({preventScroll:true});
}
function renderTaskGantt(visible) {
  const panel = document.querySelector('#task-gantt');
  const item = visible && selected && flows?.find(run => run.task === taskKey(selected));
  panel.hidden = !item;
  const dagu = document.querySelector('#menu-dagu');
  dagu.textContent = item && !progressView() && item.dagu ? daguRunDetails(item.dagu) : '';
  dagu.hidden = !dagu.textContent;
  if (!item) { stageTicket = undefined; return; }
  const {bar,count,line,toggle,timeline,board,work,chartPanel,planPanel} = stagePanel(panel);
  const showFactory = item.steps[item.step - 1]?.engine === 'factory' || item.steps.every(step => step.engine === 'factory');
  const factoryStages = showFactory ? factoryFlowProgress(item.factory,item.status) : null;
  const completedFactoryStages = factoryStages?.filter(stage => stage.state === 'done').length;
  count.textContent = showFactory ? completedFactoryStages + '/' + factoryStages.length : item.step + '/' + item.steps.length;
  // Seguimiento keeps its compact timeline; the ticket shows one line, with the full timeline behind the toggle.
  const compact = progressView();
  const expanded = stageOpen.has(item.task);
  const open = compact || expanded || (showFactory && !!item.factory?.decisions.includes('approve'));
  bar.hidden = compact;
  timeline.hidden = !open;
  const plan = showFactory && item.factory?.plan;
  work.hidden = !plan;
  panel.dataset.open = String(open || !!plan);
  toggle.setAttribute('aria-expanded',String(expanded));
  toggle.hidden = showFactory && open && !!item.factory?.decisions.includes('approve');
  const action = showFactory ? (expanded ? 'Ocultar detalle' : 'Ver detalle') : (expanded ? 'Ocultar cronología' : 'Ver cronología');
  if (toggle.firstElementChild.textContent !== action) toggle.firstElementChild.textContent = action;
  toggle.onclick = () => {
    if (!stageOpen.delete(item.task)) stageOpen.add(item.task);
    renderTaskGantt(true);
  };

  // Read before the line changes: a scroll or focus of the person's own is left alone.
  const untouched = (!stageScrolled || Math.abs(line.scrollLeft - stageScroll) <= 1) && !line.contains(document.activeElement);
  const stages = stageRows(item).filter(row => !row.outside);
  const lineSignature = JSON.stringify([item.task,item.flow,item.step,
    factoryStages ?? stages.map(({name,status,sessionId,attempts,current}) => [name,status,sessionId,attempts,current])]);
  if (lineSignature !== stageLineSignature) {
    const scroll = line.scrollLeft;
    line.className = showFactory ? 'stage-line run-factory-stages' : 'stage-line';
    line.setAttribute('aria-label',showFactory ? 'Etapas de Crew Factory' : 'Etapas del flujo ' + item.flow + ' · Paso ' + item.step + ' de ' + item.steps.length);
    const entries = showFactory ? factoryStageEntries(factoryStages,element) : stages.map(row => stageItem(item.task,row));
    replaceKeepingFocus(line,entries,toggle);
    line.scrollLeft = scroll;
    stageLineSignature = lineSignature;
  }
  // A newly shown line starts with its current stage, or the last one, in view, and follows it.
  const current = line.querySelector('li[data-current]') ?? line.lastElementChild;
  if (compact) stageTicket = undefined;
  else if (current && line.clientWidth) {
    // The stage and its state: a longer state label can push the current stage out of view.
    const shown = [...line.children].indexOf(current) + ':' + current.dataset.status;
    if (item.task !== stageTicket || ((shown !== stageShown || line.clientWidth !== stageWidth) && untouched)) {
      line.scrollLeft = Math.max(0,current.offsetLeft + current.offsetWidth - line.clientWidth);
      stageScroll = line.scrollLeft;
      stageWidth = line.clientWidth;
      stageScrolled = false;
    }
    stageTicket = item.task;
    stageShown = shown;
  }

  board.hidden = !item.board || !(open || ['blocked','unknown'].includes(item.board.status) || item.board.reason);
  const known = new Set(all.map(event => event.session));
  const signature = JSON.stringify([compact,item,relatedExecutions(item),taskStatusLabels,known.has(item.session),item.timeline?.map(event => [known.has(event.session),!!event.sessionId && all.some(e => e.sessionId === event.sessionId)])]);
  if (signature === taskGanttSignature) return;
  const planSignature = plan ? JSON.stringify([item.task,plan,item.factory.approvalMode]) : '';
  if (planPanel.dataset.plan !== planSignature) {
    const disclosure = plan ? factoryPlan(item.factory,element,{collapsible:true}) : null;
    if (disclosure) {
      disclosure.open = !foldedPlans.has(item.task);
      disclosure.addEventListener('toggle',() => {
        if (disclosure.open) foldedPlans.delete(item.task);
        else foldedPlans.add(item.task);
      });
    }
    planPanel.replaceChildren(...(disclosure ? [disclosure] : []));
    planPanel.dataset.plan = planSignature;
  }
  const revealPlan = plan ? () => {
    const disclosure = planPanel.firstElementChild;
    disclosure.open = true;
    disclosure.firstElementChild.focus();
  } : undefined;
  const chartHolder = plan ? chartPanel : timeline;
  const scroll = chartHolder.querySelector('.gantt')?.scrollTop ?? 0;
  const chart = flowGantt(item,known,compact,revealPlan);
  const focusedPlanLink = document.activeElement === chartPanel.querySelector('.gantt-plan-link');
  replaceKeepingFocus(chartPanel,plan ? [chart] : [],toggle);
  if (focusedPlanLink) chartPanel.querySelector('.gantt-plan-link')?.focus({preventScroll:true});
  const detail = showFactory
    ? [
      ...(compact ? [element('ol',undefined,'run-factory-stages')] : []),
      ...(!plan ? [chart] : []),
      ...(item.factory ? [factoryCard(item,{element,request:sessionRequest,reload,showPlan:false})] : []),
    ]
    : [element('strong',item.flow + ' · Paso ' + item.step + ' de ' + item.steps.length),chart];
  if (showFactory && compact) {
    detail[0].setAttribute('aria-label','Etapas de Crew Factory');
    detail[0].append(...factoryStageEntries(factoryStages,element));
  }
  replaceKeepingFocus(timeline,[...detail,
    ...compact && item.dagu ? [element('small',daguRunDetails(item.dagu),'muted')] : []],toggle);
  replaceKeepingFocus(board,item.board ? [boardSync(item.board)] : [],toggle);
  if (chart) chart.scrollTop = scroll;
  taskGanttSignature = signature;
}
