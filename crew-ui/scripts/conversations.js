let renderedSession = '';
// Land on the last message: now, after layout, and again once lazy content has settled.
function scrollToEnd(node) {
  const go = () => { node.scrollTop = node.scrollHeight; };
  go();
  requestAnimationFrame(() => { go(); requestAnimationFrame(go); });
  setTimeout(go,300);
}
// Compact stamp for list rows: today HH:MM, yesterday "ayer HH:MM", older dd/mm HH:MM.
function relativeStamp(value) {
  const date = new Date(value);
  if (!value || !Number.isFinite(date.getTime())) return '';
  const time = date.toLocaleTimeString('es-AR',{hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  const day = item => new Date(item.getFullYear(),item.getMonth(),item.getDate()).getTime();
  const diff = Math.round((day(new Date()) - day(date)) / 86400000);
  if (diff === 0) return time;
  if (diff === 1) return 'ayer ' + time;
  return date.toLocaleDateString('es-AR',{day:'2-digit',month:'2-digit'}) + ' ' + time;
}
// Plain one-line text for list rows: no markdown markers, links keep only their label.
function plainText(text) {
  return String(text ?? '').replace(/```[\s\S]*?```/g,' ').replace(/!?\[([^\]]*)\]\([^)]*\)/g,'$1').replace(/`+/g,'')
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm,'').replace(/(\*\*|__|~~)/g,'').replace(/(^|\s)[*_](\S[^*_]*)[*_](?=\s|$)/g,'$1$2')
    .replace(/\s+/g,' ').trim();
}
// The list a conversation was opened from: its ticket, its role filter and where it was scrolled.
let feedScroll = 0, feedWasPinned = true, feedTicket, feedRole = '', listKept = false;
/** Notes the list while it is still on screen, and gives it its filter back before it is drawn again. */
function followListPlace(opening = chosenSession || followThread) {
  if (!opening) {
    if (listKept && !threadPane.hidden && feedTicket === selected) roleChoice = feedRole;
  } else if (!listKept && threadPane.hidden) {
    listKept = true;
    feedTicket = selected;
    feedRole = roleChoice;
    feedScroll = feed.scrollTop;
    feedWasPinned = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 90;
  }
}
// The conversation on screen: the messages it has had, those that arrived above the reader and the feed's height.
let heardMessages, unseenMessages = 0, feedHeight = 0;
let nativeMascotName;
let visibleThreads = [];
let threadSummaries = {};
let supervisorMessages = [];
function showThread() {
  renderNative(visibleThreads);
  // Without a ticket nothing else renders the header, and the conversation's details are in its menu.
  if (!selected) showTicketMenu(sessionMenuVisible(), '');
}

function renderNative(threads, force = false) {
  visibleThreads = threads;
  operatorSelectionChanged();
  const supervisor = chosenSession === 'supervisor';
  const open = !!(chosenSession || followThread);
  // The agent conversation replaces the feed. Remember where the feed was to restore it on return.
  const wasOpen = !threadPane.hidden;
  followListPlace();
  if (!open) listKept = false;
  const active = chosenSession ? threads.find(thread => thread.sessionId === chosenSession) : undefined;
  const factoryRecord = !active && chosenSession?.startsWith('factory:') && selectedFactoryRecord(selected,chosenSession);
  const newTab = document.querySelector('#thread-new-tab');
  const threadTicket = supervisor || factoryRecord ? selected : active && taskKey(active.session);
  newTab.hidden = !threadTicket;
  if (threadTicket) newTab.href = '#' + new URLSearchParams({ticket:threadTicket,session:chosenSession});
  if (supervisor || active) rememberThread();
  threadPane.hidden = !open;
  openSupervisor.hidden = etendo || !selected || open;
  switchSupervisor.hidden = etendo || !selected || !open || supervisor;
  document.querySelector('#conversations').classList.toggle('with-thread',open);
  if (!open && wasOpen && feedTicket === selected) {
    feed.scrollTop = feedScroll;
    requestAnimationFrame(() => { feed.scrollTop = feedScroll; });
  }
  renderThreadList(threads);
  const opened = open && renderedSession !== chosenSession;
  const pinned = force || renderedSession !== chosenSession || (live.checked &&
    nativeFeed.scrollHeight - nativeFeed.scrollTop - nativeFeed.clientHeight < 120);
  // Only what this refresh draws moves the reader: an assignment or a tool group opened since the last one does not.
  const height = nativeFeed.scrollHeight;
  const agent = supervisor ? 'supervisor' : active?.agent ?? factoryRecord?.agent ?? null;
  const avatar = factoryRecord?.kind === 'check' ? 'factory-check' : agent;
  if (avatar !== nativeMascotName) {
    nativeMascotName = avatar;
    document.querySelector('#native-mascot').replaceChildren(...(agent ? [avatar === 'factory-check' ? gearMascot(24) : mascot(agent,24)] : []));
  }
  const heading = document.querySelector('#native-heading');
  const title = supervisor ? 'Conversación del supervisor' : agent ? roleLabel(agent) : 'Conversación del agente';
  if (heading.textContent !== title) heading.textContent = title;
  document.querySelector('#native-subtitle').textContent = supervisor ? '' : factoryRecord
    ? [selected,factoryRecord.label,factoryRecord.execution && 'Ejecución ' + factoryRecord.execution,
      'Intento ' + factoryRecord.attempt,factoryRecord.model,'Registro de Factory'].filter(Boolean).join(' · ')
    : [active?.session, active && 'Ejecución ' + active.run, active && formatTime(active.time),
    active && (active.provider ?? usage[active.sessionId]?.provider), active && placements[active.sessionId]?.state === 'outside' && 'Fuera del worktree: ' + placements[active.sessionId].path, 'Solo lectura'].filter(Boolean).join(' · ');
  const nativeStatus = document.querySelector('#native-status');
  const state = factoryRecord?.activeCheck ? ['En ejecución','live'] : active?.step ? executionState(active.step,stageOf(active.sessionId)) : null;
  const stamp = activityStamp(active?.step);
  nativeStatus.hidden = !state;
  // A live region: written only when what it says changes, or every refresh would announce it again.
  const said = JSON.stringify([state,stamp]);
  if (nativeStatus.dataset.said !== said) {
    nativeStatus.dataset.said = said;
    nativeStatus.replaceChildren(...(state ? [statusLabel(...state)] : []));
    if (stamp) nativeStatus.append(element('small',' ' + stamp));
  }
  const events = supervisor ? supervisorMessages : active?.events.filter(event => activity.checked || event.type === 'message').map(event =>
    event.agent === 'Usuario' ? event : {...event,agent:active.agent}) ?? [];
  const messages = supervisor ? bundleTools(events) : presentMessages(bundleTools(events));
  const display = factoryRecord ? [
    ...(factoryRecord.lines.length ? [{type:'factory-evidence',key:'text',text:factoryRecord.lines.join('\n\n')}] : []),
    ...(factoryRecord.checks ?? []).map((check,index) => ({type:'factory-evidence',key:'check:' + index,check})),
    ...(factoryRecord.technical.length ? [{type:'factory-evidence',key:'technical',technical:factoryRecord.technical}] : []),
  ] : globalThis.crewDecisionHistory?.native(messages,active,threads) ?? messages;
  sync(nativeTimeline, display, cache.native, supervisor ? 'Todavía no hay mensajes del supervisor en este ticket.'
    : factoryRecord ? 'Todavía no hay evidencia registrada.' : active ? 'Esta ejecución todavía no tiene mensajes para mostrar.'
    : !hasLoaded ? 'Buscando la conversación…' : 'Esta conversación no está disponible en el registro reciente.', renderNativeRecord,
    row => row.type === 'human-decision' ? 'decision:' + row.row.id
      : row.type === 'factory-evidence' ? chosenSession + ':' + row.key : recordKey(row));
  renderUsage(active?.sessionId, threads.map(thread => ({id:thread.sessionId})));
  renderInstructions(active && {id:active.sessionId});
  renderQuestions(!etendo && open ? selected : '');
  void refreshQuestions();
  renderedSession = chosenSession;
  const grew = nativeFeed.scrollHeight !== height || nativeFeed.clientHeight !== feedHeight;
  if (pinned) { if (opened || force) scrollToEnd(nativeFeed); else if (grew) nativeFeed.scrollTop = nativeFeed.scrollHeight; }
  feedHeight = nativeFeed.clientHeight;
  countNewMessages(events,opened,hasLoaded && !!(supervisor || active));
  updateNativeJump();
}

/** Counts the messages that arrive once the conversation has loaded; `updateNativeJump` forgets those the reader reaches. */
function countNewMessages(events,opened,loaded) {
  // Equal records are told apart by their place, as when they are drawn.
  const seen = new Map();
  const keys = events.filter(event => event.type === 'message').map(event => {
    const key = recordKey(event), place = seen.get(key) ?? 0;
    seen.set(key,place + 1);
    return key + '#' + place;
  });
  if (opened) heardMessages = undefined;
  if (!heardMessages) {
    unseenMessages = 0;
    if (loaded) heardMessages = new Set(keys);
  } else for (const key of keys) if (!heardMessages.has(key)) { heardMessages.add(key); unseenMessages++; }
}
// Floating jump to the last message when the agent thread is scrolled up.
const nativeJump = element('button','↓ Último mensaje','jump-latest');
nativeJump.type = 'button';
nativeJump.hidden = true;
nativeJump.onclick = () => {
  scrollToEnd(nativeFeed);
  // The button is hidden now: the focus stays in the conversation, where Escape works.
  nativeHeading.focus({preventScroll:true});
};
threadPane.append(nativeJump);
function updateNativeJump() {
  const above = nativeFeed.scrollHeight - nativeFeed.scrollTop - nativeFeed.clientHeight >= 120;
  nativeJump.hidden = threadPane.hidden || !above;
  if (!above) unseenMessages = 0;
  const label = !unseenMessages ? '↓ Último mensaje' : unseenMessages + (unseenMessages === 1 ? ' mensaje nuevo ↓' : ' mensajes nuevos ↓');
  if (nativeJump.textContent !== label) nativeJump.textContent = label;
}
nativeFeed.addEventListener('scroll',updateNativeJump,{passive:true});
const threadRows = new Map(), historyView = {};
// The middle column of a closed ticket has nothing left to show: say why, not that nothing happened yet.
function emptyColumn(text) {
  return closedTickets.has(taskKey(selected)) ? 'Ticket cerrado: su actividad ya no se muestra aquí.' : text;
}
// Level 1 of the ticket view: one row per agent run (plus the supervisor), newest last.
function renderThreadList(threads) {
  const list = document.querySelector('#thread-list');
  const toneStatus = {live:'running',down:'failed',warn:'queued'};
  const time = value => Date.parse(value) || 0;
  const flow = selected && flows?.find(run => run.task === taskKey(selected));
  const requests = flow?.factory ? [...(flow.factory.previous ?? []),flow.factory] : [];
  const factoryThreads = new Set(requests.flatMap(request => (request.sessions ?? []).map(session => session.id)));
  let entries = threads.filter(thread => !factoryThreads.has(thread.sessionId) && (!roleChoice || thread.agent === roleChoice)).map(thread => {
    const messages = thread.events.filter(event => event.type === 'message');
    const last = messages.at(-1);
    const [status,tone] = executionState(thread.step,stageOf(thread.sessionId));
    const mine = last && last.agent !== 'Usuario';
    const stage = stageAt(thread.session,thread.step?.start ?? time(thread.time));
    return {id:thread.sessionId, session:thread.session, agent:thread.agent, stage,
      title:roleLabel(thread.agent) + (stage ? ' · ' + stageLabel(stage) : '') + ' · Ejecución ' + thread.run,
      status, state:thread.step ? toneStatus[tone] ?? 'none' : 'none', count:messages.length,
      described:threadSummaries[thread.sessionId],
      author:last ? (mine ? roleLabel(thread.agent) : 'Usuario') : '', excerpt:plainText(last?.text), stamp:last?.time ?? thread.time,
      order:Math.max(time(last?.time),time(thread.time),Number(thread.step?.lastActivity) || 0,Number(thread.step?.end) || 0), label:roleLabel(thread.agent) + ', ejecución ' + thread.run};
  });
  // Main list: the newest run per role and stage. Older runs with a transcript go to the history, still openable.
  const roleStage = (agent,stage) => agent + '\n' + (stage ?? '');
  const newest = new Map();
  for (const item of entries) {
    const key = roleStage(item.agent,item.stage);
    if (!newest.has(key) || item.order >= newest.get(key).order) newest.set(key,item);
  }
  const past = entries.filter(item => newest.get(roleStage(item.agent,item.stage)) !== item);
  entries = entries.filter(item => newest.get(roleStage(item.agent,item.stage)) === item);
  const openRow = (event,item) => {
    if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    // The designer's own run is the design conversation, not its transcript.
    if (globalThis.crewDesignOpens?.(item)) return;
    if (item.id === 'supervisor') {
      if (etendo || !selected) return;
      chosenSession = 'supervisor';
      followThread = false;
      saveSelection({push:true});
      showThread();
    } else {
      const changedTicket = !etendo && taskKey(item.session) !== selected;
      if (changedTicket) selectTicket(item.session,item.id);
      else chosenSession = item.id;
      saveSelection({push:true});
      if (changedTicket) render(true); else showThread();
    }
    nativeHeading.focus();
  };
  // Steps with no readable transcript. The current run per role (the one the cards above show) is listed as a static row;
  // everything older goes into one collapsed disclosure at the end.
  const used = new Set(threads.map(thread => thread.step).filter(Boolean));
  const linked = new Set(threads.map(thread => thread.sessionId));
  const factorySessions = new Set((flow?.timeline ?? [])
    .filter(event => event.sessionId && flow.steps[event.step-1]?.engine === 'factory')
    .map(event => event.sessionId));
  const factoryActions = new Set([...factorySessions].map(id => 'claude-' + id.slice(0,8)));
  const latestRun = new Map(), orphans = [];
  for (const ticket of progressData) {
    if (!sessionMatches(ticket.session)) continue;
    for (const step of ticket.steps) {
      if (!isConversationActivity(step.action) || isAutopilot(step.agent)) continue;
      if (roleChoice && step.agent !== roleChoice) continue;
      if (factoryActions.has(step.action) || used.has(step) || (step.conversationId && (linked.has(step.conversationId) || factorySessions.has(step.conversationId)))) continue;
      const stage = stageAt(ticket.session,step.start), key = roleStage(step.agent,stage);
      orphans.push({step,stage,key});
      const prior = latestRun.get(key);
      if (!prior || Number(!!step.live) > Number(!!prior.live) || (!!step.live === !!prior.live && step.start >= prior.start)) latestRun.set(key,step);
    }
  }
  const history = [];
  for (const {step,stage,key} of orphans) {
    const [status,tone] = executionState(step,stepStage(step));
    const stamp = step.lastActivity ?? step.end ?? step.start;
    const title = roleLabel(step.agent) + (stage ? ' · ' + stageLabel(stage) : '');
    if (latestRun.get(key) === step && !step.end) {
      entries.push({id:'step:' + step.agent + ':' + step.start, step:true, agent:step.agent, stage, title,
        status, state:toneStatus[tone] ?? 'none', count:0, author:'', excerpt:'', stamp, order:Number(stamp) || 0, label:title});
    } else history.push({agent:step.agent, stamp:Number(stamp) || 0, status, state:toneStatus[tone] ?? 'none', title});
  }
  for (const item of past) history.push({id:item.id, session:item.session, agent:item.agent, stamp:item.order, status:item.status, state:item.state, count:item.count, title:item.title});
  history.sort((a,b) => b.stamp - a.stamp);
  const supervisorLast = supervisorMessages.at(-1);
  if (supervisorMessages.length && !etendo && (!roleChoice || isSupervisor(roleChoice))) entries.push({id:'supervisor', session:selected, agent:'supervisor',
    title:'Supervisor', status:'Conversación', state:'none', count:supervisorMessages.length, author:supervisorLast.agent === 'Usuario' ? 'Usuario' : roleLabel(supervisorLast.agent),
    excerpt:plainText(supervisorLast.text), stamp:supervisorLast.time, order:time(supervisorLast.time), label:'supervisor'});
  // A task with declared stages reads in stage order, then by time.
  const staged = entries.some(item => item.stage);
  entries.sort((a,b) => (staged ? stageRank(a.stage) - stageRank(b.stage) : 0) || a.order - b.order);
  const wanted = entries.map(item => {
    const signature = JSON.stringify([item.title,item.status,item.state,item.count,item.author,item.excerpt,item.stamp,item.id === chosenSession,item.described?.title,item.described?.summary]);
    let view = threadRows.get(item.id);
    if (!view) {
      const node = element(item.step ? 'div' : 'a',undefined,'thread-row');
      if (item.step) node.dataset.static = 'true';
      else node.dataset.thread = item.id;
      node.onclick = item.step ? null : event => openRow(event,item);
      view = {node};
      threadRows.set(item.id,view);
    }
    if (view.signature !== signature) {
      view.signature = signature;
      const {node} = view;
      if (!item.step) node.href = '#' + new URLSearchParams({ticket:item.id === 'supervisor' ? selected : taskKey(item.session),session:item.id});
      node.dataset.status = item.state;
      node.dataset.threadLabel = item.label;
      node.setAttribute('aria-label',(item.step ? 'Sin conversación para abrir: ' : 'Abrir conversación de ') + item.label + '. ' + item.status + '. ' + item.count + (item.count === 1 ? ' mensaje' : ' mensajes') +
        (item.excerpt ? '. Último de ' + item.author + ': ' + item.excerpt : ''));
      const head = element('span',undefined,'thread-row-head');
      head.append(mascot(item.agent,20),element('strong',item.described?.title ? item.title + ' — ' + item.described.title : item.title,'thread-row-title'),element('span',relativeStamp(item.stamp),'thread-row-time'),element('i',undefined,'thread-row-dot'));
      const line = element('span',undefined,'thread-row-line');
      line.append(element('span',item.status,'thread-row-status'),...(item.step ? [] : [element('span',item.count + (item.count === 1 ? ' mensaje' : ' mensajes'))]),
        element('span',item.described?.summary ? '· ' + item.described.summary : item.excerpt ? item.author + ': ' + item.excerpt : item.step ? 'sin conversación' : 'Sin mensajes todavía','thread-row-excerpt'));
      node.title = item.described?.title ? item.excerpt : '';
      node.replaceChildren(head,line);
    }
    return view.node;
  });
  for (const id of [...threadRows.keys()]) if (!entries.some(item => item.id === id)) threadRows.delete(id);
  // One collapsed history: past runs (openable when they have a transcript) and the raw technical events.
  const evidence = document.querySelector('#log-evidence');
  if (!historyView.node) {
    historyView.node = element('details',undefined,'thread-history');
    historyView.summary = element('summary');
    historyView.rows = element('div',undefined,'thread-history-rows');
    historyView.node.append(historyView.summary,historyView.rows,evidence);
  }
  const historySignature = JSON.stringify(history);
  if (historyView.signature !== historySignature) {
    historyView.signature = historySignature;
    historyView.summary.textContent = history.length ? 'Historial · ' + history.length + (history.length === 1 ? ' ejecución' : ' ejecuciones') : 'Historial · eventos técnicos';
    historyView.rows.replaceChildren(...history.map(item => {
      const row = element(item.id ? 'a' : 'div',undefined,'thread-row thread-row-compact');
      row.dataset.status = item.state;
      if (item.id) {
        row.dataset.thread = item.id;
        row.href = '#' + new URLSearchParams({ticket:taskKey(item.session),session:item.id});
        row.onclick = event => openRow(event,item);
      } else row.dataset.static = 'true';
      row.append(mascot(item.agent,16),element('strong',item.title,'thread-row-title'),element('span',relativeStamp(item.stamp),'thread-row-time'),
        element('span',item.status,'thread-row-badge'));
      if (item.id) row.append(element('span',item.count + (item.count === 1 ? ' mensaje' : ' mensajes'),'thread-row-count'));
      return row;
    }));
  }
  const showHistory = history.length > 0 || !evidence.hidden;
  if (!wanted.length && !showHistory && firstStepsEmpty.hidden) wanted.push(element('p',!hasLoaded ? 'Buscando conversaciones…' : emptyColumn('Todavía no hay conversaciones de agentes para mostrar.'),'empty'));
  // The node always stays in the document (it hosts #log-evidence, which renderNarrative looks up); it is just hidden when empty.
  historyView.node.hidden = !showHistory;
  wanted.push(historyView.node);
  wanted.forEach((node,index) => { if (list.children[index] !== node) list.insertBefore(node,list.children[index] ?? null); });
  while (list.children.length > wanted.length) list.lastElementChild.remove();
  globalThis.crewDesignThreads?.(entries,threads);
}

/** Volver and Escape: back to the list the way the browser goes, or in place when no entry leads there. */
function closeThread() {
  if (leaving) return;
  const {back, list} = history.state?.crew ?? {};
  if (back) {
    // The hashchange does the rest, as for the browser's own Back.
    const from = location.href;
    due = list;
    leaving = new Promise(resolve => { arrive = () => { leaving = undefined; resolve(); }; });
    // Going back onto this same address brings no hashchange: the arrival ends the leaving.
    window.addEventListener('popstate',() => {
      if (location.href !== from) return;
      arrive();
      closeInPlace(due);
    },{once:true});
    history.go(-back);
    return;
  }
  closeInPlace();
}
function closeInPlace(list = selected) {
  const id = chosenSession;
  const moved = list !== selected;
  if (moved) selectTicket(list);
  else chosenSession = '';
  followThread = false;
  saveSelection();
  if (moved) render();
  else showThread();
  focusNarrative(id);
}

function focusNarrative(id) {
  // The design conversation stands where the list was: there is no row to go back to.
  if (globalThis.crewDesignFocus?.()) return;
  // The operator's close takes the focus from nowhere or from the conversation it closes, never from elsewhere.
  const held = document.activeElement;
  if (operatorClosing && held && held !== document.body && !threadPane.contains(held)) return;
  const trigger = [...document.querySelectorAll('#thread-list [data-thread]')].find(link => link.dataset.thread === id);
  // A row of the closed history cannot take the focus until it is shown.
  const folded = trigger?.closest?.('details:not([open])');
  if (folded) folded.open = true;
  (trigger ?? (id === 'supervisor' && !openSupervisor.hidden ? openSupervisor : document.querySelector('#narrative-heading'))).focus();
}
