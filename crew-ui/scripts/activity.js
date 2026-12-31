
function formatTime(value) {
  const time = new Date(value);
  return Number.isNaN(+time) ? '' : clock.format(time);
}

const narrativeParts = new WeakMap();
const factoryConversationNodes = new Map();
const factoryRecordId = session => 'factory:' + session.key;
function selectedFactoryRecord(ticket, id) {
  if (!id?.startsWith('factory:') || !ticket) return null;
  const item = flows?.find(run => run.task === taskKey(ticket));
  return item?.factory ? factoryConversationSessions(item).find(session => factoryRecordId(session) === id) : null;
}

function renderFactoryConversation() {
  const panel = document.querySelector('#factory-conversation');
  const item = selected && flows?.find(run => run.task === taskKey(selected));
  const sessions = item?.factory ? factoryConversationSessions(item) : [];
  const system = item?.factory ? factorySystemActivity(item) : [];
  panel.hidden = !sessions.length && !system.length;
  const view = sessions.flatMap(session => {
    const ids = session.sessionIds?.length ? session.sessionIds : [null];
    return ids.map(id => {
      const readable = id && all.some(event => event.marker && event.sessionId === id && taskKey(event.session) === item.task);
      const reply = readable && all.findLast(event => event.sessionId === id && event.type === 'message' && event.agent !== 'Usuario');
      const summary = plainText((readable && threadSummaries[id]?.summary) || reply?.text || session.lines.join(' '));
      const target = readable ? id : factoryRecordId(session);
      return {...session,target,key:session.key + ':' + (id ?? 'record'),summary:summary.slice(0,240),
        current:chosenSession === target,lastActivity:reply?.time ?? session.time};
    });
  });
  for (const record of system) {
    const next = view.findIndex(session => session.execution === record.execution && session.kind !== 'scope' && session.kind !== 'system');
    view.splice(next < 0 ? view.length : next,0,record);
  }
  const focused = panel.contains(document.activeElement) && document.activeElement.dataset.factorySession;
  sync(panel,view,factoryConversationNodes,'',session => {
    if (session.kind === 'system') return renderFactorySystemActivity(session);
    const statuses = {completed:'Completado','changes-requested':'Cambios solicitados',approved:'Aprobado'};
    const row = element('a',undefined,'thread-row');
    row.dataset.factorySession = session.key;
    if (session.status === 'en curso') row.dataset.status = 'running';
    if (session.status === 'changes-requested') row.dataset.status = 'failed';
    const head = element('span',undefined,'thread-row-head');
    const label = session.kind === 'check' ? session.label : session.agent;
    head.append(session.kind === 'check' ? gearMascot(20) : mascot(session.agent,20),
      element('strong',label,'thread-row-title'),element('span',relativeStamp(session.lastActivity),'thread-row-time'),
      element('i',undefined,'thread-row-dot'));
    const info = element('span',undefined,'thread-row-line');
    const context = [
      session.execution && 'Ejecución ' + session.execution,
      session.attempt && 'Intento ' + session.attempt,
      session.model,
      statuses[session.status] ?? session.status,
    ].filter(Boolean).join(' · ');
    if (context) info.append(element('span',context));
    const excerpt = session.activeCheck?.name || session.summary || (session.kind === 'check' ? 'Ver controles registrados'
      : session.technical.length ? 'Ver actividad registrada' : 'Esperando actividad');
    info.append(element('span',excerpt,'thread-row-excerpt'));
    row.append(head,info);
    row.href = '#' + new URLSearchParams({ticket:item.task,session:session.target});
    row.dataset.thread = session.target;
    row.dataset.threadLabel = label + ' · ' + context;
    if (session.current) row.setAttribute('aria-current','true');
    row.onclick = event => {
      if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      openExecution(item.task,session.target);
    };
    return row;
  },session => session.key);
  if (focused && !panel.contains(document.activeElement))
    [...panel.querySelectorAll('[data-factory-session]')].find(row => row.dataset.factorySession === focused)?.focus({preventScroll:true});
}

function renderFactorySystemActivity(record) {
  const details = element('details',undefined,'factory-system-activity');
  const summary = element('summary',undefined,'thread-row');
  const line = element('span',undefined,'thread-row-head');
  line.append(gearMascot(20),element('strong','Sistema · ' + record.label,'thread-row-title'),
    element('span',relativeStamp(record.time),'thread-row-time'));
  summary.append(line);
  const meta = [
    record.execution && 'Ejecución ' + record.execution,
    record.status === 'compressed' ? 'Contexto resumido' : 'Se usó el contexto original',
  ].filter(Boolean).join(' · ');
  summary.append(element('span',meta,'thread-row-line'));
  const pre = element('pre');
  const sizes = ['Entrada: ' + record.inputBytes + ' bytes',
    ...(record.outputBytes === undefined ? [] : ['Salida: ' + record.outputBytes + ' bytes'])];
  pre.append(element('code',sizes.join('\n')));
  details.append(summary,pre);
  return details;
}

function renderNarrative(view) {
  const focusedThread = document.activeElement?.dataset.thread;
  const heading = document.querySelector('#narrative-heading');
  heading.textContent = view.supervised ? 'Conversación del supervisor' : 'Conversación de Crew';
  const roles = [...new Set(view.groups.flatMap(group =>
    [group.anchor, ...group.replies].filter(Boolean).map(record => record.agent)).filter(agent => agent && agent !== 'Usuario' && !isAutopilot(agent)))];
  roles.sort((a,b) => Number(isSupervisor(b)) - Number(isSupervisor(a)) || roleLabel(a).localeCompare(roleLabel(b),'es'));
  const options = JSON.stringify(roles);
  if (options !== roleOptions) {
    roleOptions = options;
    if (!roles.includes(roleChoice)) roleChoice = '';
    conversationRole.replaceChildren(...['',...roles].map(agent => {
      const option = element('option',roleLabel(agent) || 'Todo el equipo');
      option.value = agent;
      return option;
    }));
  }
  conversationRole.hidden = roles.length < 2;
  conversationRole.value = roleChoice;
  const shown = record => (!roleChoice || record.agent === roleChoice) && (activity.checked || record.type !== 'execution');
  // Rows are redrawn only when their data changes, so the stage result travels with the record.
  const staged = record => record.type === 'thread' ? {...record, stageResult:stageOf(record.sessionId)}
    : record.type === 'execution' ? {...record, stageResult:stepStage(record)} : record;
  const groups = view.groups.flatMap(group => {
    const replies = group.replies.filter(shown).map(staged);
    const anchor = group.anchor && (shown(group.anchor) ||
      (replies.length && isSupervisor(group.anchor.agent) && (activity.checked || group.anchor.type !== 'execution')))
      ? group.anchor : null;
    return anchor || replies.length ? [{...group, anchor:anchor && staged(anchor), replies,
      key:group.anchor ? recordKey(group.anchor) : group.session}] : [];
  });
  sync(timeline, groups, cache.timeline, emptyColumn('Todavía no hay mensajes ni actividad para mostrar.'), renderNarrativeGroup, group => group.key);
  const evidence = activity.checked ? view.evidence.filter(shown) : [];
  document.querySelector('#log-evidence').hidden = !evidence.length;
  sync(document.querySelector('#log-events'), evidence, cache.evidence, '', renderLogEvidence);
  if (focusedThread && !document.querySelector('#thread-list').contains(document.activeElement)) focusNarrative(focusedThread);
}

function renderNarrativeGroup(group, existing) {
  const section = existing ?? element('section',undefined,'narrative-group' + (group.system ? ' system-group' : ''));
  if (!existing) {
    const anchor = element('div');
    const replies = element('div',undefined,'replies');
    section.append(anchor,replies);
    narrativeParts.set(section,{anchor,replies,main:new Map(),nested:new Map()});
  }
  const {anchor,replies,main,nested} = narrativeParts.get(section);
  const records = group.anchor ? [group.anchor] : [];
  sync(anchor, records, main, '', renderNarrativeRecord);
  if (!records.length) anchor.replaceChildren(element('p',
    selected || !group.session ? 'Actividad del equipo' : 'Actividad del equipo · ' + group.session, 'context-heading'));
  replies.hidden = !group.replies.length;
  sync(replies, group.replies, nested, '', renderReply);
  return section;
}

function renderNarrativeRecord(record) {
  return record.type === 'message' ? renderEvent(record) : renderReply(record);
}

function renderReply(record) {
  const row = element('article',undefined,'reply');
  const copy = element('div',undefined,'reply-copy');
  const meta = element('div',undefined,'meta');
  const label = roleLabel(record.agent);
  const thread = record.type === 'thread';
  const stamp = [(!selected || sharedTask(selected)) && record.session, thread && 'Ejecución ' + record.run, formatTime(record.time)].filter(Boolean).join(' · ');
  const state = thread ? executionState(record.step,record.stageResult)
    : record.type === 'execution' ? executionState(record,record.stageResult)
    : [record.type === 'message' ? 'Mensaje registrado' : milestoneLabel(record), ''];
  const lastActivity = activityStamp(thread ? record.step : record.type === 'execution' ? record : undefined);
  meta.append(element('strong',label), element('small',stamp), statusLabel(...state));
  if (lastActivity) meta.append(element('small',lastActivity));
  copy.append(meta);
  if (record.type === 'execution') {
    const title = executionTitle(record.action);
    if (title) copy.append(element('p',title));
  }
  if (thread) {
    if (record.reply && !isSupervisor(record.agent)) copy.append(messageBody(record.reply));
    // The full timeline is a collapsed disclosure; the thread list (renderThreadList) is the primary entry point.
    const link = element('a','Abrir conversación','thread-link');
    link.href = '#' + new URLSearchParams({ticket:taskKey(record.session),session:record.sessionId});
    link.dataset.thread = record.sessionId;
    link.dataset.threadLabel = label + ', ejecución ' + record.run + ' · ' + formatTime(record.time);
    const place = placements[record.sessionId];
    if (place?.state === 'outside') {
      const flag = element('span', 'Fuera del worktree · ' + place.path, 'placement-flag');
      flag.dataset.placement = 'outside';
      copy.append(flag);
    } else if (place?.state === 'unknown') {
      const note = element('small', 'Directorio de ejecución sin registrar', 'placement-unknown');
      note.dataset.placement = 'unknown';
      copy.append(note);
    }
    link.onclick = event => {
      if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (chosenSession === record.sessionId) {
        closeThread();
        return;
      }
      const changedTicket = !etendo && taskKey(record.session) !== selected;
      if (changedTicket) selectTicket(record.session,record.sessionId);
      else chosenSession = record.sessionId;
      saveSelection({push:true});
      if (changedTicket) render(true);
      else showThread();
      nativeHeading.focus();
    };
    const newTab = element('a','Abrir en otra pestaña ↗','session-link');
    newTab.href = link.href;
    newTab.target = '_blank';
    newTab.rel = 'noopener noreferrer';
    newTab.setAttribute('aria-label','Abrir conversación de ' + label + ' en otra pestaña');
    copy.append(link, newTab);
  } else if (record.type === 'message') {
    copy.append(messageBody(record.text));
  } else {
    const details = element('details');
    details.append(element('summary','Ver evidencia'), element('pre', record.type === 'execution'
      ? [record.action, record.end && formatTime(record.end), record.exit && 'Código de salida ' + record.exit].filter(Boolean).join(' · ')
      : record.text));
    copy.append(details);
  }
  row.append(mascot(record.agent,28),copy);
  return row;
}

function executionTitle(action) {
  if (/(?:^|-)ci-watch(?:-|$)/.test(action)) return 'Seguimiento de CI';
  if (/(?:^|-)tests?(?:-|$)/.test(action)) return 'Pruebas';
  if (/(?:^|-)build(?:-|$)/.test(action)) return 'Compilación';
  if (/(?:^|-)review(?:-|$)/.test(action)) return 'Revisión';
  if (/^verify(?:-|$)/.test(action)) return 'Verificación';
  return '';
}

function milestoneLabel(record) {
  if (record.text.startsWith('COMMIT ')) return 'Commit registrado';
  if (record.text.startsWith('PUBLISHED ')) return 'Publicación registrada';
  return 'Ejecución bloqueada';
}

let stripSignature = '';
function renderCrewStrip(scoped, threads) {
  const strip = document.querySelector('#crew-strip');
  const latest = new Map();
  const observe = (agent,time,label,tone) => {
    if (!agent || agent === 'Usuario' || isAutopilot(agent)) return;
    if (!latest.has(agent) || String(time) >= String(latest.get(agent).time)) latest.set(agent,{agent,time,label,tone});
  };
  for (const event of scoped) {
    if (event.sessionId) continue;
    if (event.type === 'message') observe(event.agent,event.time,'Mensaje registrado');
    else if (/^(COMMIT|PUBLISHED|BLOCKED)\b/.test(event.text)) observe(event.agent,event.time,milestoneLabel(event));
    else if (event.type === 'activity' && isConversationActivity(event.action)) {
      if (event.text.startsWith('END')) observe(event.agent,event.time,'Terminó');
      if (event.text.startsWith('FAIL')) observe(event.agent,event.time,/\bexit=143\b/.test(event.text) ? 'Interrumpido' : 'La ejecución falló');
    }
  }
  for (const thread of threads) {
    const last = thread.events.at(-1);
    const end = thread.step?.end && new Date(thread.step.end).toISOString();
    const time = end && end >= (last?.time ?? thread.time) ? end : last?.time ?? thread.time;
    const [label,tone] = end && time === end ? executionState(thread.step,stageOf(thread.sessionId))
      : last?.type === 'message' && last.agent !== 'Usuario' ? ['Mensaje registrado'] : ['Conversación registrada'];
    observe(thread.agent,time,label,tone);
  }
  const runs = new Map();
  for (const ticket of progressData) {
    if (!sessionMatches(ticket.session)) continue;
    for (const step of ticket.steps) {
      if (!isConversationActivity(step.action)) continue;
      const prior = runs.get(step.agent);
      if (!prior || Number(!!step.live) > Number(!!prior.live) ||
          (!!step.live === !!prior.live && step.start >= prior.start)) runs.set(step.agent,step);
    }
  }
  for (const [agent,step] of runs) {
    if (step.end || isAutopilot(agent)) continue;
    const [label,tone] = executionState(step,stepStage(step));
    latest.set(agent,{agent,time:new Date(step.lastActivity ?? step.start).toISOString(),label,tone,stamp:activityStamp(step)});
  }
  const recent = [...latest.values()].sort((a,b) =>
    Number(isSupervisor(b.agent)) - Number(isSupervisor(a.agent)) ||
    Number(b.tone === 'live') - Number(a.tone === 'live') || String(b.time).localeCompare(String(a.time))).slice(0,4);
  strip.hidden = !recent.length;
  const signature = JSON.stringify(recent);
  if (signature === stripSignature) return;
  stripSignature = signature;
  strip.replaceChildren(...recent.map(({agent,label,tone,stamp}) => {
    const card = element('div',undefined,'who' + (isSupervisor(agent) ? ' lead-agent' : ''));
    const text = element('div');
    text.append(element('strong',roleLabel(agent)), tone ? statusLabel(label,tone,'pill sm') : element('small',label));
    if (stamp) text.append(element('small',stamp));
    card.append(mascot(agent,36),text);
    return card;
  }));
}
let crewSignature = '';
function renderProjectActivity(scoped) {
  const accesses = scoped.filter(e => e.crew?.some(path => /(?:^|\/)\.crew\/(?:skills|agents|knowledge|tools)(?:\/|$)/.test(path)));
  const recent = [
    ...accesses.slice(-10).map(e => ({time:Date.parse(e.time), label:roleLabel(e.agent) + ' · ' + e.action + ' · ' + e.crew.join(', ') + ' · ' + (statusLabels[e.status] ?? 'referenciado')})),
    ...changes.map(e => ({time:e.time, label:e.kind + ' · ' + e.path + ' · sin atribución'})),
  ].sort((a,b) => b.time-a.time).slice(0,10);
  const signature = JSON.stringify(recent);
  if (signature === crewSignature) return;
  crewSignature = signature;
  document.querySelector('#crew-events').replaceChildren(...(recent.length ? recent.map(e => element('li', e.label)) :
    [element('li','Todavía no se vio que el equipo use o cambie skills, roles, herramientas ni conocimiento.')]));
}
