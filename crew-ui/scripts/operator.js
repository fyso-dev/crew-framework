if (document.documentElement.dataset.operator) {
  // The operator belongs to the project: independent threads, always available, whatever ticket (or none) the page shows.
  const feedback = document.querySelector('#operator-feedback'), error = document.querySelector('#operator-error');
  const hint = document.querySelector('#operator-hint');
  const project = document.documentElement.dataset.project;   // workspace id stamped by the server; actions for another one are refused
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const ticketOk = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/;
  const ticketNow = () => ticketOk.test(selected ?? '') ? selected : '';
  // The tickets the sidebar lists: the ones with events or progress in this project.
  const knownTickets = () => [...new Set([...all.map(event => event.session), ...progressData.map(item => item.session)]
    .filter(name => typeof name === 'string' && ticketOk.test(name)).flatMap(name => [name,taskKey(name)]))];
  const operatorIds = new Set();   // the operator's own conversations: never shown to it as sessions to continue
  const acks = [];                 // outcome of the latest UI actions, reported with the next state
  // Keep the pre-queue history readable, independent of the current jobs.
  const thread = {messages:[], session:''};
  const operatorHeaders = {'X-Crew-Request':'operator'};
  const historyBox = document.querySelector('#operator-history');
  const composer = document.querySelector('#operator-compose');
  const replies = new Map();
  const alerts = document.querySelector('#operator-alerts');
  const widget = document.querySelector('#operator-widget');
  const control = document.querySelector('#operator-destination');
  const toTicket = document.querySelector('#operator-to-ticket'), toGlobal = document.querySelector('#operator-to-global');
  const loose = control.querySelector('select');
  const recipient = document.querySelector('#operator-ticket');
  const panels = new Map(), jobViews = new Map(), jobs = new Map(), changing = new Set(), own = new Set();
  const ordinaryJobs = () => [...jobs.values()].filter(job => !job.actionId);
  globalThis.crewActionOperator = {
    hasApply:actionId => ordinaryJobs().some(job => job.appliesAction === actionId),
    openApply(actionId) {
      const job = ordinaryJobs().findLast(row => row.appliesAction === actionId);
      if (!job) return false;
      if (typeof setDrawer === 'function') setDrawer('operator');
      reveal(job);
      return true;
    },
    turns:actionId => [...jobs.values()].filter(job => job.actionId === actionId).sort((a,b) => (a.at ?? 0) - (b.at ?? 0)),
    send:(actionId,text) => writeJob({scope:'thread',actionId,text}),
    activity(job,previous) {
      if (job.status !== 'running' && !job.tools?.length && !job.usage && job.ms == null) return null;
      const details = activityDetails(job,job.status === 'running');
      keepToolState(previous?.querySelector('.operator-activity'),details);
      return details;
    },
    openOrigin(id) {
      const job = ordinaryJobs().find(row => threadKey(row) === id);
      if (!job) return false;
      reveal(job);
      return true;
    },
  };
  // `target` is who receives the next message: the label shows it and Enviar reads it.
  // `choice` is what the person picked over the ticket on screen; `ticketSeen` the last ticket opened;
  // `held` the ticket the operator opened while the global operator was being written to.
  let target = 'global', choice = '', ticketSeen = '', held = '', openTicket = '', epoch = 0, writes = 0, historySignature, loaded = false;
  let decisionOrigin;
  const operatorDecisionNodes = new Map();
  // Discord-style threads: the global channel shows each root; one thread at a time opens in place of the channel.
  const threadKeyName = 'crew.operator-thread.' + project;
  let openThread = '', settleUntil = 0;
  try { openThread = sessionStorage.getItem(threadKeyName) || ''; } catch { /* Browser storage may be blocked; the page works without it. */ }
  const saveThread = () => { try { openThread ? sessionStorage.setItem(threadKeyName,openThread) : sessionStorage.removeItem(threadKeyName); } catch { /* Browser storage may be blocked; the page works without it. */ } };
  const activePanel = () => panels.get('global');
  // The one global box shows the draft of the open thread ('' is a new message); the others wait here.
  const drafts = new Map();
  // The open thread the server dropped while there was text for it: it stays the destination until the person leaves it.
  let lost = '';
  // What happened to the ticket of a chat: regrouped, closed in the review queue, archived, or nothing ('').
  const ticketState = key => {
    if (!key.startsWith('task:')) return '';
    const ticket = key.slice(5);
    return taskKey(ticket) !== ticket ? 'movido' : closedTickets.has(ticket) ? 'cerrado' : hiddenSession(ticket) ? 'archivado' : '';
  };
  // In view: the chat the next message goes to, and the open ticket's, a click away.
  const inView = key => key === target || key === 'task:' + openTicket;
  // Out of view with its ticket gone, a chat cannot be reached: a notice hands its drafts over.
  const stranded = key => !inView(key) && !!ticketState(key);
  const retired = new Set(), handovers = new Map();
  // The state of the destination at the last paint: if it changed, the page moved the box, not the person.
  let targetState = '';
  // What arrived while the panel was out of sight (a closed drawer), and what the button that opens it says.
  const missed = new Set();
  let outOfSight = false;
  function paintActivity() {
    const count = status => ordinaryJobs().filter(job => job.status === status).length;
    // News is what the panel can show: Global, the threads without a ticket and the chat of the open ticket. So the
    // chat of another ticket does not count, nor one that data took away.
    const listed = key => !key.startsWith('task:') || key === 'task:' + openTicket;
    const news = [...missed,...[...panels.values()].filter(panel => panel.unread).map(panel => panel.key)];
    operatorActivity({unread:new Set(news.filter(listed)).size,running:count('running'),queued:count('queued'),
      notices:alerts.children.length,failed:!error.hidden});
  }
  operatorInView = shown => {
    outOfSight = !shown;
    if (shown) missed.clear();
    paintActivity();
  };
  const unsent = item => item.draft.value && !stranded(item.key);
  operatorEditing = () => writes > 0 || [...replies.values()].some(unsent) || [...panels.values()].some(unsent) || drafts.size > 0 || !!alerts.querySelector('[data-unsent]');
  const atBottom = () => {
    const {log} = activePanel();
    return log.scrollHeight - log.scrollTop - log.clientHeight < (openThread ? 120 : 45);
  };
  const actionButton = (title,action) => {
    const button = element('button',title);
    button.type = 'button';
    button.onclick = action;
    return button;
  };
  // The list ends on whole notices: its height shrinks to the newest ones that fit.
  const fitAlerts = () => {
    alerts.style.maxHeight = '';
    const limit = alerts.clientHeight, lines = [...alerts.children];
    if (!lines.length || alerts.scrollHeight <= limit) return;
    const end = lines.at(-1).offsetTop + lines.at(-1).offsetHeight;
    const first = lines.find(line => end - line.offsetTop <= limit) ?? lines.at(-1);
    alerts.style.maxHeight = end - first.offsetTop + 'px';
    alerts.scrollTop = alerts.scrollHeight;
  };
  // Only a new width rewraps the notices; a height change may be a draft being shown.
  let paneWidth;
  if (typeof ResizeObserver === 'function') new ResizeObserver(([entry]) => {
    if (entry.contentRect.width === paneWidth) return;
    paneWidth = entry.contentRect.width;
    fitAlerts();
  }).observe(operatorPane);
  const dismiss = line => { line.remove(); fitAlerts(); paintActivity(); };
  const note = (text,action) => {
    const line = element('div',undefined,'operator-notice'), actions = element('div',undefined,'operator-notice-actions');
    line.append(element('span',text));
    if (action) actions.append(action);
    actions.append(actionButton('Cerrar',() => dismiss(line)));
    line.append(actions);
    alerts.append(line);
    paintActivity();
    fitAlerts();
    alerts.scrollTop = alerts.scrollHeight;
    return line;
  };
  // Text the page could not leave in a box: it stays readable in its notice until the person closes it.
  const showText = (button,text) => {
    const copy = element('textarea');
    copy.readOnly = true;
    copy.value = text;
    copy.dataset.unsent = 'true';
    const line = button.closest('.operator-notice');
    button.remove();
    line.append(copy);
    alerts.style.maxHeight = line.offsetHeight + 'px';
    line.scrollIntoView({block:'nearest'});
    copy.select();
  };
  const draftButton = text => {
    const button = actionButton('Ver borrador',() => showText(button,button.unsentText));
    button.unsentText = text;
    button.dataset.unsent = 'true';
    return button;
  };
  // A notice the person is in is not replaced: it says the new thing where it stands.
  const rewrite = (line,message,text) => {
    setText(line.querySelector('span'),message);
    const copy = line.querySelector('textarea'), button = line.querySelector('button[data-unsent]');
    if (copy) {
      if (copy.value !== text) copy.value = text;
      alerts.style.maxHeight = line.offsetHeight + 'px';
      return;
    }
    if (!text) button?.remove();
    else if (button) button.unsentText = text;
    else line.querySelector('.operator-notice-actions').prepend(draftButton(text));
    fitAlerts();
  };
  const threadKey = job => job.threadId || job.id;
  const destinationName = key => key === 'global' ? 'Operador global' : key.startsWith('task:') ? 'Ticket ' + key.slice(5) : 'Hilo sin tarea #' + key.slice(0,8);
  // Writing what is already there would drop a text selection on every refresh.
  const setText = (node,text) => { if (node.textContent !== text) node.textContent = text; };
  // Separate DOM for each log and composer preserves drafts, scroll and disclosures.
  function chatPanel(key) {
    if (panels.has(key)) return panels.get(key);
    const global = key === 'global';
    const log = global ? document.querySelector('#operator-global') : element('div',undefined,'operator-log');
    const list = global ? document.querySelector('#operator-jobs') : element('div');
    const form = global ? composer.querySelector('form') : panels.get('global').form.cloneNode(true);
    const draft = form.querySelector('textarea');
    const panel = {key,log,list,form,draft};
    panels.set(key,panel);
    if (!global) {
      log.tabIndex = 0;
      panel.empty = element('p','Todavía no hay mensajes en este chat.','muted');
      panel.empty.hidden = true;
      log.append(panel.empty,list);
      log.hidden = form.hidden = true;
      widget.append(log);
      composer.append(form);
      draft.value = '';
    }
    draft.maxLength = chatMaxLength;
    form.querySelector('button').disabled = false;
    form.onsubmit = event => submitChat(event,panel);
    draft.onkeydown = event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        form.requestSubmit();
      }
    };
    return panel;
  }
  // A hidden log forgets its scroll: keep the place, or the end if that is where the reader was.
  function showPanel(panel,visible) {
    const {log,form} = panel;
    if (log.hidden === !visible) return;
    if (!visible) panel.place = log.scrollHeight - log.scrollTop - log.clientHeight < 45 ? null : log.scrollTop;
    log.hidden = form.hidden = !visible;
    if (visible) log.scrollTop = panel.place ?? log.scrollHeight;
  }
  function paintDestination() {
    const groups = new Map();
    for (const job of ordinaryJobs()) {
      const key = chatPanelKey(job);
      if (!groups.has(key)) groups.set(key,[]);
      groups.get(key).push(job);
    }
    const inTasks = !factoryConfigurationView() && !humanActionView() && !flowsView() && !improvementView() && !progressView() && !optimizationView() && !costsView() && !catalogView();
    const before = target, left = openTicket && taskKey(openTicket);
    openTicket = inTasks && selected ? taskKey(selected) : '';
    // A regrouped ticket is the same ticket: what was chosen over it still holds.
    ticketSeen = ticketSeen && taskKey(ticketSeen);
    held = held && taskKey(held);
    // The hold ends when its ticket is left, or another one is opened.
    if (held && openTicket !== held && (openTicket || left === held)) held = '';
    // Opening another ticket selects its chat, whatever was chosen over the one before.
    if (openTicket && openTicket !== ticketSeen) { ticketSeen = openTicket; choice = ''; }
    if (choice && choice !== 'global' && !panels.has(choice)) choice = '';
    target = openTicket ? (choice === 'global' || held === openTicket ? 'global' : 'task:' + openTicket) : choice || 'global';
    if (target !== before && globalThis.crewDecisionHistory) {
      if (decisionOrigin?.panel !== target) decisionOrigin = undefined;
      globalThis.crewDecisionHistory.read('thread','');
      void Promise.resolve().then(paintJobs);
    }
    const refocus = retireTickets(before);
    targetState = ticketState(target);
    control.dataset.value = target;
    chatPanel(target).unread = false;
    // The thread of the global box, or what a ticket opened on purpose has become.
    const detail = target === 'global' ? openThread ? 'hilo #' + openThread.slice(0,8) : 'hilo nuevo' : targetState;
    setText(recipient,'Para: ' + destinationName(target) + (detail && ' · ' + detail));
    const news = panel => panel.unread ? ' · sin leer' : panel.draft.value || (panel.key === 'global' && drafts.size) ? ' · borrador' : '';
    for (const [button,key,name] of [[toTicket,'task:' + openTicket,'Ticket'],[toGlobal,'global','Global']]) {
      const panel = panels.get(key);
      setText(button,name + (panel && key !== target ? news(panel) : ''));
      button.setAttribute('aria-pressed',String(key === target));
    }
    toTicket.disabled = !openTicket;
    toTicket.title = openTicket ? 'Ticket ' + openTicket : 'Abre un ticket para escribirle';
    // Threads without a ticket are offered while no ticket is open, and over a ticket while one has something unread.
    const rows = [];
    for (const [key,panel] of panels) {
      if (key === 'global' || key.startsWith('task:')) continue;
      const group = groups.get(key) ?? [];
      const state = group.find(job => chatJobActions(job.status).length) ?? group.at(-1);
      rows.push([key,'Hilo sin tarea #' + key.slice(0,8) + (key === target ? '' : news(panel)) + ' · ' +
        (chatJobLabels[state?.status] || 'No disponible') + ' · ' + (group[0]?.text.slice(0,64) || '')]);
    }
    const unread = rows.filter(([key]) => panels.get(key).unread).length;
    const signature = JSON.stringify(rows);
    if (signature !== loose.dataset.options) {
      loose.replaceChildren(new Option('Elegir hilo sin tarea (' + rows.length + ')' + (unread ? ' · ' + unread + ' sin leer' : ''),''),
        ...rows.reverse().map(([key,title]) => new Option(title,key)));
      loose.dataset.options = signature;
    }
    const picked = rows.some(([key]) => key === target) ? target : '';
    if (loose.value !== picked) loose.value = picked;
    loose.hidden = !rows.length || (!!openTicket && !unread);
    for (const [key,panel] of panels) {
      const global = key === 'global';
      const group = groups.get(key) ?? [];
      const busy = group.find(job => job.status === 'running') ?? group.find(job => job.status === 'queued');
      const title = global ? 'Operador global' : key.startsWith('task:') ? key.slice(5) : '#' + key.slice(0,8);
      showPanel(panel,key === target);
      panel.log.setAttribute('aria-label',title);
      panel.draft.placeholder = global ? (openThread ? 'Responder en el hilo…' : 'Nuevo hilo para el operador global…') : 'Mensaje para ' + title + '…';
      panel.draft.setAttribute('aria-label',panel.draft.placeholder);
      if (panel.empty) panel.empty.hidden = !loaded || !!panel.count;
      if (!global && key === target) setText(panel.form.querySelector('small'),busy ? 'En espera hasta que termine el encargo activo.' : 'Mayús + Enter para otra línea');
    }
    paintReplyBar();
    updateJump();
    paintActivity();
    refocus?.();
  }
  // The global box moves to a new message; the open thread keeps its draft.
  const newMessage = () => {
    if (!openThread) return;
    setThread('');
    activePanel().place = null;
    paintThreadView();
  };
  // The person archived the ticket on screen: a box that was writing to it must not land on a thread left open.
  operatorTicketArchived = () => { if (target.startsWith('task:')) newMessage(); };
  // A ticket chat that data closed, archived or regrouped out of view: say so, and keep its drafts within reach.
  // Returns what puts the focus back into a draft that was carried to another box.
  function retireTickets(before) {
    const forced = ticketState(before) !== targetState;
    let refocus;
    // The box's own chat first: when two tickets become one, it is the one that carries.
    for (const [key,panel] of [...panels].sort(([a],[b]) => (b === before) - (a === before))) {
      if (!key.startsWith('task:')) continue;
      const state = ticketState(key);
      // Back in view, so is its draft: what the notice said no longer holds. But one being read is not taken away
      // by the page: the person leaves it, or asks for the chat.
      const line = handovers.get(key), reading = !!line && line.contains(document.activeElement);
      if (line && inView(key) && !reading) { dismiss(line); handovers.delete(key); }
      // Once the box is on that ticket, a notice kept for being read no longer says where the box went.
      else if (reading && key === target) setText(line.querySelector('span'),line.lead);
      if (inView(key) || !state) { retired.delete(key); continue; }
      if (retired.has(key)) continue;
      retired.add(key);
      const ticket = key.slice(5), now = taskKey(ticket), nextKey = 'task:' + now;
      const blocked = state === 'movido' && !inView(nextKey) ? ticketState(nextKey) : '';
      const texts = [...replies.values()].filter(reply => reply.key === key && reply.draft.value).map(reply => reply.draft.value);
      let carried = false;
      const next = state === 'movido' && !blocked ? chatPanel(nextKey) : null;
      // The box follows its ticket, keeping the focus and the selection. Another ticket's draft never appears in
      // the box the person is on: it goes to the notice.
      const follows = !!next && !next.draft.value && (key === before || nextKey !== target);
      const box = panel.draft, held = document.activeElement === box;
      const {selectionStart,selectionEnd,selectionDirection} = box;
      if (box.value && !follows) texts.unshift(box.value);
      else if (box.value) {
        next.draft.value = box.value;
        box.value = '';
        carried = true;
      }
      if (follows && held) refocus = () => {
        next.draft.focus({preventScroll:true});
        next.draft.setSelectionRange(selectionStart,selectionEnd,selectionDirection);
      };
      const why = state === 'movido' ? ' ahora es parte de ' + now + (blocked && ', que está ' + blocked)
        : state === 'cerrado' ? ' se cerró' : ' se archivó';
      let message = '', lead;
      if (forced && before === key) {
        lead = ticket + why + '.';
        message = lead + ' Ahora escribes ' + (target === 'global' ? 'al operador global.' : 'a ' + destinationName(target) + '.');
        // Never on a thread that was left open.
        if (target === 'global') newMessage();
      } else if (carried) message = 'El borrador de ' + ticket + ' pasó a ' + now + '.';
      else if (texts.length || reading) message = ticket + why + '.';
      if (!message) continue;
      if (reading) rewrite(line,message,texts.join('\n'));
      else {
        if (line) dismiss(line);
        handovers.set(key,note(message,texts.length ? draftButton(texts.join('\n')) : undefined));
      }
      handovers.get(key).lead = lead ?? message;
    }
    return refocus;
  }
  // Who receives the next message. A ticket, or a thread without one, that is not on screen is opened first.
  function setDestination(key) {
    if (key !== 'global') {
      chatPanel(key);
      const task = key.startsWith('task:') ? key.slice(5) : '';
      if (task ? task !== openTicket : openTicket) {
        selectTicket(task);
        saveSelection();
        render(true);
      }
    }
    // Picking the global operator over a ticket lasts until another ticket is opened.
    choice = key.startsWith('task:') ? '' : key !== 'global' ? key : openTicket || choice === 'global' ? 'global' : '';
    held = '';
    paintDestination();
  }
  function compose(key) {
    setDestination(key);
    chatPanel(key).draft.focus();
  }
  // Asking for the chat is being done with its notice: the draft it offers is there.
  toTicket.onclick = () => {
    const key = 'task:' + openTicket, line = handovers.get(key);
    if (line) { dismiss(line); handovers.delete(key); }
    setDestination(key);
  };
  toGlobal.onclick = () => setDestination('global');
  loose.onchange = () => { if (loose.value) compose(loose.value); };
  operatorTicketOpened = () => { held = ''; };
  chatPanel('global');
  function activityDetails(turn,pending) {
    const box = element('details',undefined,'operator-activity tool-group');
    box.setAttribute('aria-label', 'Actividad de la respuesta');
    const rows = turnRows(turn,{pending});
    const calls = (turn.tools ?? []).filter(tool => typeof tool?.name === 'string');
    const active = pending && calls.findLast(tool => tool.status === 'pending');
    const summary = element('summary');
    toolGroupTitle(summary,active ? active.name : 'Actividad',rows.stats,calls);
    box.append(summary);
    rows.tools.forEach(([name,,crew],index) => {
      const call = calls[index];
      const status = call.status === 'pending' ? pending ? 'running' : 'pending' : call.status;
      // Calls recorded with their input and result render like the session's (renderTool); older ones keep the summary lines only.
      const detailed = typeof call.input === 'string' || typeof call.output === 'string';
      const meta = Array.isArray(call.meta) ? call.meta.filter(item => typeof item === 'string' && !(detailed && /\(no se muestra\)$/.test(item))).slice(0,4) : [];
      const entry = toolCard({name,status,crew,preview:crew || call.title || meta[0],elapsed:chatDuration(call.ms),
        since:pending && !Number.isInteger(call.ms) ? rows.since[index] : null});
      // Completed calls drop their start time. Their position within the turn stays stable.
      entry.dataset.call = JSON.stringify([index,name]);
      if (Number.isSafeInteger(call.at)) entry.append(element('small',new Date(call.at).toLocaleString('es-AR')));
      if (crew) entry.append(element('p',crew,'tool-source'));
      for (const item of meta) entry.append(element('p',item));
      if (call.title) entry.append(element('p',call.title));
      if (detailed) {
        const pending = call.status === 'pending';
        entry.append(element('h4','Entrada'),element('pre',call.input || '(vacía)'),
          element('h4','Resultado'),element('pre',typeof call.output !== 'string' ? (pending ? '(sin resultado registrado)' : '(sin resultado guardado)') : call.output || '(vacío)'));
      } else if (!crew && !meta.length && !call.at) entry.append(element('p','Sin más detalles registrados.'));
      box.append(entry);
    });
    if (rows.toolsNote) box.append(element('p',rows.toolsNote));
    const list = element('dl');
    box.append(element('strong','Tokens'),list);
    for (const [name,value] of rows.usage) list.append(element('dt',name),element('dd',value));
    if (rows.usageNote) box.append(element('p',rows.usageNote));
    return box;
  }
  function keepToolState(before,after) {
    if (!before) return;
    after.open = before.open;
    const open = new Set([...before.querySelectorAll('.tool[open]')].map(row => row.dataset.call));
    for (const row of after.querySelectorAll('.tool')) row.open = open.has(row.dataset.call);
  }
  function operatorMessage(text,me = false,author = me ? chatRoles.me : chatRoles.operator) {
    const row = element('div',undefined,me ? 'message user' : 'message');
    const bubble = element('div',undefined,'bubble');
    const meta = element('div',undefined,'meta');
    meta.append(element('strong',author));
    bubble.append(meta,me ? element('p',text,'operator-request') : messageBody(text));
    if (!me) row.append(mascot('operator',26));
    row.append(bubble);
    return row;
  }
  const legacyPending = element('div');
  function paintHistory(server) {
    const messages = Array.isArray(server.messages) ? server.messages : [];
    if (server.pending) {
      const previous = legacyPending.querySelector('details');
      const activity = activityDetails(server.pending,true);
      keepToolState(previous,activity);
      legacyPending.replaceChildren(operatorMessage(server.pending.text,true),activity);
    } else legacyPending.replaceChildren();
    const signature = JSON.stringify([messages,!!server.pending,server.session]);
    if (historySignature === signature) return;
    historySignature = signature;
    if (loaded && messages.length > thread.messages.length && target !== 'global') chatPanel('global').unread = true;
    thread.messages = messages.map(item => ({me:item.role === 'user',text:item.text,turn:item.turn}));
    const previous = [...historyBox.children].slice(1);
    const entries = thread.messages.map((item,index) => {
      const row = element('div');
      if (item.me) row.append(operatorMessage(item.text,true));
      else {
        if (item.turn) {
          row.append(activityDetails(item.turn,false));
          keepToolState(previous[index]?.querySelector('.operator-activity'),row.firstElementChild);
        }
        row.append(operatorMessage(item.text));
      }
      return row;
    });
    if (server.pending) entries.push(legacyPending);
    if (uuid.test(server.session ?? '')) { thread.session = server.session; operatorIds.add(server.session); }
    historyBox.hidden = !entries.length;
    historyBox.replaceChildren(element('summary','Historial anterior · ' + messages.length),...entries);
    if (server.pending || (!loaded && !server.jobs?.length)) historyBox.open = true;
  }
  function replyTo(job) {
    const key = chatPanelKey(job);
    let reply = replies.get(job.id);
    if (!reply) {
      const panel = chatPanel(key);
      const form = panel.form.cloneNode(true);
      form.hidden = false;
      form.className = 'operator-inline';
      const draft = form.querySelector('textarea');
      const label = chatReplyLabel(job);
      draft.value = '';
      draft.placeholder = 'Escribe tu respuesta…';
      draft.setAttribute('aria-label',label);
      form.prepend(element('strong',label));
      form.querySelector('small').remove();
      form.querySelector('button').textContent = 'Responder';
      form.querySelector('button').disabled = false;
      const close = () => {
        const focused = form.contains(document.activeElement);
        form.hidden = true;
        const button = jobViews.get(job.id)?.node.querySelector('.operator-reply');
        if (!button) return;
        button.hidden = false;
        button.toggleAttribute('data-draft',!!draft.value);
        button.textContent = draft.value ? 'Continuar borrador' : '↩ Responder';
        if (focused) button.focus({preventScroll:true});
      };
      form.querySelector('footer').prepend(actionButton('Cancelar',close));
      reply = {key,form,draft,log:panel.log,replying:job.id,close};
      replies.set(job.id,reply);
      form.onsubmit = event => submitChat(event,reply);
      draft.onkeydown = event => {
        if (event.isComposing) return;
        if (event.key === 'Escape') { event.preventDefault(); close(); }
        if (event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault();
          form.requestSubmit();
        }
      };
      jobViews.get(job.id).node.append(form);
    }
    reply.form.hidden = false;
    jobViews.get(job.id).node.querySelector('.operator-reply').hidden = true;
    reply.draft.focus();
    reply.form.scrollIntoView({block:'nearest'});
    return reply;
  }
  function paintJob(job,info = {}) {
    const mode = info.mode ?? 'flat';
    let view = jobViews.get(job.id);
    if (!view) {
      const node = element('article',undefined,'operator-job');
      node.tabIndex = -1;
      node.dataset.job = job.id;
      const content = element('div');
      node.append(content);
      view = {node,content};
      jobViews.set(job.id,view);
    }
    const {node,content} = view;
    const parent = jobs.get(job.parentId);
    const signature = JSON.stringify([job,changing.has(job.id),parent && chatReplyLabel(parent),mode,info.replies]);
    if (signature === view.signature) return node;
    view.signature = signature;
    const previous = node.querySelector('.operator-activity');
    const oldStatus = node.dataset.status;
    node.dataset.status = job.status;
    node.toggleAttribute('data-reply',!!job.parentId);
    const head = element('div',undefined,'operator-job-head');
    const time = Number.isFinite(job.at) ? new Date(job.at).toLocaleTimeString('es-AR',{hour:'2-digit',minute:'2-digit'}) : '';
    head.append(element('strong',chatJobLabels[job.status] ?? job.status),element('small',time));
    const input = operatorMessage(job.text,!job.delegated && !job.scheduled && !job.autopilot,chatRequestAuthor(job));
    const label = element('div',chatThreadLabel(job),'operator-thread-label');
    label.title = threadKey(job);
    content.replaceChildren();
    node.dataset.view = mode;
    // Threaded modes need neither label nor quote: the thread view already says where the turn belongs.
    if (mode === 'flat') {
      if (!parent) content.append(label);
      else {
        const quote = actionButton(chatReplyLabel(parent),() => jobViews.get(parent.id)?.node.focus());
        quote.className = 'operator-quote';
        content.append(quote);
      }
    }
    content.append(input,head);
    if (job.status === 'running' || job.tools?.length || job.usage || job.ms != null) {
      const details = activityDetails(job,job.status === 'running');
      keepToolState(previous,details);
      content.append(details);
    }
    if (job.answer) content.append(operatorMessage(job.answer));
    if (job.error) content.append(element('p',job.error,'operator-failure'));
    const actions = element('div',undefined,'operator-actions');
    const inline = replies.get(job.id);
    if (mode === 'flat') {
      const respond = actionButton(inline?.draft.value ? 'Continuar borrador' : '↩ Responder',() => replyTo(job));
      respond.className = 'operator-reply';
      respond.hidden = !!inline && !inline.form.hidden;
      respond.toggleAttribute('data-draft',!!inline?.draft.value);
      actions.append(respond);
    }
    for (const action of chatJobActions(job.status)) {
      const button = actionButton(action === 'cancel' ? 'Cancelar' : 'Priorizar',() => changeJob(job,action));
      button.disabled = changing.has(job.id);
      actions.append(button);
    }
    content.append(actions);
    // Something new for a destination that is not on screen: a message nobody here wrote, or an answer.
    const key = chatPanelKey(job), active = chatJobActions(job.status).length;
    const arrived = loaded && !oldStatus && !own.has(job.id);
    const answered = oldStatus && oldStatus !== job.status && !active;
    if ((arrived || answered) && key !== target) chatPanel(key).unread = true;
    if ((arrived || answered) && outOfSight) missed.add(key);
    if (answered || (arrived && !active && key !== target)) {
      note(chatThreadLabel(job) + ' · ' + chatJobLabels[job.status],actionButton('Ver',() => reveal(job)));
    }
    return node;
  }
  const threadTurns = new Map(), threadOf = new Map(), rows = new Map();
  const oneLine = (text,max) => { const flat = plainText(text); return flat.length > max ? flat.slice(0,max) + '…' : flat; };
  const clockOf = job => Number.isFinite(job.at) ? relativeStamp(job.at) : '';
  // Level 2: only the open thread's turns replace the channel list inside the same scroll container.
  const threadView = element('div',undefined,'operator-thread-view');
  threadView.hidden = true;
  const back = actionButton('← Volver',() => closeThreadView());
  back.className = 'operator-thread-back';
  const threadTitle = element('strong',undefined,'operator-thread-title'), threadMeta = element('small',undefined,'operator-thread-meta');
  const threadBody = element('div',undefined,'operator-thread-turns');
  const threadBar = element('div',undefined,'operator-thread-bar');
  const threadHead = element('div');
  threadHead.append(threadTitle,threadMeta);
  threadBar.append(back,threadHead);
  threadView.append(threadBar,threadBody);
  document.querySelector('#operator-jobs').after(threadView);
  const replyBar = element('div',undefined,'operator-replying');
  replyBar.hidden = true;
  const replyText = element('span',undefined,'operator-replying-text');
  const replyExit = actionButton('×',() => closeThreadView());
  replyExit.setAttribute('aria-label','Salir del hilo');
  replyExit.title = 'Salir del hilo';
  // For a dropped thread: the person, not the page, turns its text into a new message.
  const renew = actionButton('Usar en un hilo nuevo',() => {
    const {draft} = activePanel(), text = draft.value;
    draft.value = '';
    closeThreadView();
    draft.value = [draft.value,text].filter(Boolean).join('\n');
  });
  renew.className = 'operator-renew';
  renew.hidden = true;
  replyBar.append(replyText,renew,replyExit);
  composer.insertBefore(replyBar,composer.querySelector('form'));
  // The bar belongs to the global composer: under another destination it would name a second recipient.
  const paintReplyBar = () => {
    const gone = !!openThread && lost === openThread;
    replyBar.hidden = target !== 'global' || !(gone || threadTurns.has(openThread));
    replyBar.toggleAttribute('data-lost',gone);
    renew.hidden = !gone;
    if (gone) setText(replyText,'El hilo ya no está disponible.');
    activePanel().form.querySelector('button').disabled = gone;
  };
  // Floating jump when the channel list or the open thread is scrolled away from its last message.
  const jump = actionButton('↓ Último mensaje',() => scrollToEnd(activePanel().log));
  jump.className = 'jump-latest';
  jump.hidden = true;
  document.querySelector('#operator-widget').append(jump);
  const updateJump = () => {
    const {log} = activePanel();
    jump.hidden = log.hidden || log.scrollHeight - log.scrollTop - log.clientHeight < 120;
  };
  activePanel().log.addEventListener('scroll',updateJump,{passive:true});
  paintDestination();
  // Each thread keeps its own draft: changing thread swaps what the box holds.
  function setThread(id) {
    if (id === openThread) return;
    const {draft} = activePanel(), from = openThread;
    if (draft.value) drafts.set(from,draft.value);
    openThread = id;
    draft.value = drafts.get(id) ?? '';
    drafts.delete(id);
    lost = '';
    saveThread();
    if (threadTurns.has(from)) paintRow(from,threadTurns.get(from));
  }
  // After a wait, the focus moves only if the person left it in that composer or nowhere.
  const mayFocus = form => {
    const active = document.activeElement;
    return !active || active === document.body || form.contains(active);
  };
  function openThreadView(id,focus = true) {
    const panel = activePanel(), {log,draft} = panel;
    panel.place = null;
    setThread(id);
    paintJobs();
    scrollToEnd(log);
    if (focus) draft.focus({preventScroll:true});
  }
  function closeThreadView() {
    if (!openThread) return;
    const {log,draft} = activePanel();
    setThread('');
    paintJobs();
    // Back to the channel: land on the newest thread, and keep following it while polling re-renders settle.
    settleUntil = Date.now() + 1000;
    scrollToEnd(log);
    updateJump();
    draft.focus({preventScroll:true});
  }
  globalThis.crewFactoryConfigDraft = text => {
    if (typeof text !== 'string' || !text.trim() || text.length > chatMaxLength) return false;
    const {draft} = activePanel();
    // Preserve a draft in the global root and in every other thread. No automatic submit.
    if (openThread ? drafts.get('') : draft.value) return false;
    setDestination('global');
    openThreadView('',false);
    draft.value = text;
    setDrawer('operator');
    draft.focus();
    return true;
  };
  // A notice's "Ver" opens the job's thread (global) or its ticket chat.
  function reveal(job) {
    const key = chatPanelKey(job);
    if (key !== 'global') {
      decisionOrigin = {panel:key,thread:threadKey(job)};
      compose(key);
      if (globalThis.crewDecisionHistory) paintJobs();
      jobViews.get(job.id)?.node.focus();
      return;
    }
    setDestination('global');
    const id = threadOf.get(job.id);
    if (id) openThreadView(id);
    jobViews.get(job.id)?.node.focus();
  }
  // Level 1: one row per thread, no message content beyond a one-line plain-text excerpt.
  function paintRow(id,turns) {
    const first = turns[0], latest = turns.at(-1);
    const described = turns.findLast(turn => turn.summary?.title)?.summary;
    const title = oneLine(described?.title || first.text,80);
    const author = latest.answer ? 'Operador' : chatRequestAuthor(latest);
    const excerpt = oneLine(described?.summary || latest.answer || latest.text,140);
    const status = chatJobLabels[latest.status] ?? latest.status;
    const count = turns.length + (turns.length === 1 ? ' turno' : ' turnos');
    const time = clockOf(latest), waiting = drafts.has(id);
    const signature = JSON.stringify([title,author,excerpt,status,count,time,waiting,latest.status,Boolean(described),first.text.slice(0,200)]);
    let view = rows.get(id);
    if (!view) {
      const node = element('button',undefined,'thread-row');
      node.type = 'button';
      node.onclick = () => openThreadView(id);
      view = {node};
      rows.set(id,view);
    }
    if (view.signature === signature) return view.node;
    view.signature = signature;
    const {node} = view;
    node.dataset.status = latest.status;
    node.title = oneLine(first.text,300);
    node.setAttribute('aria-label','Abrir hilo: ' + title + '. ' + status + '. ' + count + '. ' + (described ? excerpt : 'Última de ' + author + ': ' + excerpt));
    const head = element('span',undefined,'thread-row-head');
    head.append(element('i',undefined,'thread-row-dot'),element('strong',title,'thread-row-title'),element('span',time,'thread-row-time'));
    const line = element('span',undefined,'thread-row-line');
    line.append(element('span',status,'thread-row-status'),element('span','· ' + count),...(waiting ? [element('span','· borrador')] : []),
      element('span',described?.summary ? '· ' + excerpt : author + ': ' + excerpt,'thread-row-excerpt'));
    node.replaceChildren(head,line);
    return node;
  }
  function operatorDecisionNode(entry) {
    const row = entry.row, signature = JSON.stringify(row);
    const old = operatorDecisionNodes.get(row.id);
    if (old?.signature === signature) return old.node;
    const node = globalThis.crewDecisionHistory.render(row);
    if (operatorDecisionNodes.size >= 512) operatorDecisionNodes.delete(operatorDecisionNodes.keys().next().value);
    operatorDecisionNodes.set(row.id,{signature,node});
    return node;
  }
  function paintThreadView() {
    const {log,draft} = activePanel();
    // Nothing is judged gone before the first read arrives (it brings the history, even with no jobs).
    const read = loaded || jobs.size || historySignature !== undefined;
    if (threadTurns.has(openThread)) lost = '';
    else if (openThread && lost !== openThread && read) {
      // With text for it the thread stays; an empty box moves to a new message, and says so.
      if (draft.value) lost = openThread;
      else {
        if (loaded) note('El hilo ya no está disponible.' + (target === 'global' ? ' Ahora escribes un mensaje nuevo.' : ''));
        setThread('');
      }
    }
    if (read) for (const [id,text] of drafts) if (id && !threadTurns.has(id)) {
      drafts.delete(id);
      note('El hilo ya no está disponible.',draftButton(text));
    }
    const turns = openThread ? threadTurns.get(openThread) : null;
    const history = globalThis.crewDecisionHistory;
    const decisions = target === 'global' ? history?.read('thread',turns ? openThread : '',paintThreadView) ?? [] : [];
    if (!turns) {
      const gone = !!openThread && lost === openThread;
      if (gone) {
        log.dataset.thread = 'open';
        threadBody.replaceChildren();
        threadTitle.textContent = 'El hilo ya no está disponible';
        threadTitle.title = openThread;
        threadMeta.textContent = '';
      } else log.removeAttribute('data-thread');
      threadView.hidden = !gone;
      paintReplyBar();
      updateJump();
      return;
    }
    log.dataset.thread = 'open';
    threadView.hidden = false;
    paintReplyBar();
    threadTitle.textContent = oneLine(turns[0].text,80);
    threadTitle.title = openThread;
    threadMeta.textContent = turns.length + (turns.length === 1 ? ' turno' : ' turnos') + ' · ' + chatThreadLabel(turns[0]);
    replyText.textContent = 'Respondiendo en hilo · ' + oneLine(turns[0].text,48);
    const displayed = decisions.length ? history.merge(turns,decisions,job => job.at) : turns;
    displayed.forEach((item,index) => {
      const node = item.type === 'human-decision' ? operatorDecisionNode(item) : jobViews.get(item.id).node;
      const before = threadBody.children[index];
      if (before !== node) threadBody.insertBefore(node,before ?? null);
    });
    while (threadBody.children.length > displayed.length) threadBody.lastElementChild.remove();
    updateJump();
  }
  function paintJobs() {
    for (const [id,reply] of replies) {
      if (jobs.has(id)) continue;
      replies.delete(id);
      if (!reply.draft.value) continue;
      note('El hilo ya no está disponible.',draftButton(reply.draft.value));
    }
    const when = job => Number.isFinite(job.at) ? job.at : 0;
    const groups = chatJobThreads(ordinaryJobs()).map(group => group.map((job,i) => [job,i])
      .sort((a,b) => when(a[0]) - when(b[0]) || a[1] - b[1]).map(item => item[0]));
    const history = globalThis.crewDecisionHistory;
    const flat = target !== 'global' ? ordinaryJobs().findLast(job => chatPanelKey(job) === target) : undefined;
    const explicit = decisionOrigin?.panel === target && groups.some(turns => chatPanelKey(turns[0]) === target && threadKey(turns[0]) === decisionOrigin.thread);
    const flatThread = explicit ? decisionOrigin.thread : flat ? threadKey(flat) : '';
    const decisions = target !== 'global' ? history?.read('thread',flatThread,paintJobs) ?? [] : [];
    for (const panel of panels.values()) panel.count = 0;
    const place = (panel,node) => {
      const before = panel.list.children[panel.count ?? 0];
      if (before !== node) panel.list.insertBefore(node,before ?? null);
      panel.count = (panel.count ?? 0) + 1;
    };
    threadTurns.clear();
    threadOf.clear();
    // Ticket chats and unattached threads stay flat.
    for (const turns of groups.filter(turns => chatPanelKey(turns[0]) !== 'global')) {
      const panel = chatPanel(chatPanelKey(turns[0]));
      const displayed = decisions.length && target === panel.key && threadKey(turns[0]) === flatThread ? history.merge(turns,decisions,job => job.at) : turns;
      for (const job of displayed) {
        if (job.type === 'human-decision') { place(panel,operatorDecisionNode(job)); continue; }
        const node = paintJob(job);
        node.toggleAttribute('data-root',job === turns[0]);
        node.toggleAttribute('data-last',job === turns.at(-1));
        place(panel,node);
      }
    }
    // Global channel = list of threads ordered by last activity (newest last). Turns only render inside an open thread.
    const channel = chatPanel('global');
    const live = new Set();
    const last = turns => Math.max(...turns.map(when));
    for (const turns of groups.filter(turns => chatPanelKey(turns[0]) === 'global').sort((a,b) => last(a) - last(b))) {
      const id = threadKey(turns[0]);
      live.add(id);
      threadTurns.set(id,turns);
      for (const job of turns) { threadOf.set(job.id,id); paintJob(job,{mode:'turn'}); }
      place(channel,paintRow(id,turns));
    }
    for (const id of [...rows.keys()]) if (!live.has(id)) rows.delete(id);
    paintThreadView();
    for (const [key,panel] of panels) {
      while (panel.list.children.length > panel.count) panel.list.lastElementChild.remove();
      if (!writes && !panel.count && !panel.draft.value && !['global',target,choice].includes(key)) {
        panel.form.remove();
        panel.log.remove();
        panels.delete(key);
        missed.delete(key);
      }
    }
    paintDestination();
    const active = [...jobs.values()].filter(job => job.scope === 'global' && job.status === 'running').length;
    const waiting = [...jobs.values()].filter(job => job.scope === 'global' && job.status === 'queued').length;
    feedback.textContent = [active && active + ' en curso',waiting && waiting + ' en cola',writes && 'Enviando…'].filter(Boolean).join(' · ');
    document.querySelector('#operator-empty').hidden = !!panels.get('global').count || !historyBox.hidden;
    globalThis.paintCrewActionQuestion?.();
  }
  // Exactly one outstanding read. A write invalidates the in-flight response,
  // not the cursor: the next read still covers changes from other tabs.
  let cursor = '', reading, readTimer, readFailures = 0, markRead;
  const firstRead = new Promise(resolve => { markRead = resolve; });
  function pauseUpdates() {
    clearTimeout(readTimer);
    reading?.abort();
  }
  function scheduleUpdates(delay = 0) {
    clearTimeout(readTimer);
    if (!document.hidden && !writes && !reading) readTimer = setTimeout(sync,delay);
  }
  async function sync() {
    if (reading || writes || document.hidden) return;
    const started = epoch;
    const controller = reading = new AbortController();
    const stale = () => started !== epoch || controller.signal.aborted || document.hidden;
    let delay = 0;
    try {
      const url = 'operator-updates' + (cursor ? '?' + new URLSearchParams({cursor}) : '');
      const response = await fetch(url,{cache:'no-store',headers:operatorHeaders,
        signal:AbortSignal.any([controller.signal,AbortSignal.timeout(35000)])});
      if (stale()) return;
      if (!response.ok) throw Error();
      if (response.status !== 204) {
        const update = await response.json();
        if (stale()) return;
        if (!update.cursor || typeof update.cursor !== 'string') throw Error();
        if (update.actionsPending) await pull();
        if (stale()) return;
        const editing = document.activeElement?.closest?.(".operator-inline");
        const settling = Date.now() < settleUntil;
        const follow = !editing && (!loaded || settling || atBottom());
        const local = target === 'global' ? null : panels.get(target)?.log;
        const followTask = !editing && local && local.scrollHeight - local.scrollTop - local.clientHeight < 45;
        if (update.reset) jobs.clear();
        for (const id of update.removed ?? []) jobs.delete(id);
        // The closing line a job asked its agent for is read by Crew, not by a person.
        for (const job of update.jobs ?? []) jobs.set(job.id,(job.appliesAction || job.autopilot) && job.answer ?
          {...job,answer:job.answer.replace(/(?:^|\n)[ \t]*CREW_ACTION: (?:DONE|FAILED|NEEDS_PERSON)\s*$/,'')
            // The autopilot reads these lines too.
            .replace(job.autopilot ? /(?:^|\n)[ \t*]*PASO\**:[^\n]*\s*$/ : /$^/,'')
            .replace(job.autopilot ? /(?:^|\n)[ \t*`]*CREW_CASE\b[^\n]*/g : /$^/,'').trimEnd()} : job);
        if (update.reset || update.thread) {
          const server = update.thread ?? {};
          paintHistory(server);
          serverDetails = server.details ?? {};
        }
        if (update.reset || update.jobs || update.removed || update.thread) {
          for (const id of jobViews.keys()) if (!jobs.has(id)) jobViews.delete(id);
          paintJobs();
          if (followTask) local.scrollTop = local.scrollHeight;
          if (follow) openThread || settling ? scrollToEnd(activePanel().log) : (activePanel().log.scrollTop = activePanel().log.scrollHeight);
          updateJump();
          paintDetails();
        }
        loaded = true;
        markRead();
        cursor = update.cursor;
      }
      error.hidden = true;
      readFailures = 0;
      paintActivity();
    } catch {
      if (stale()) return;
      delay = Math.min(30000,1000 * 2 ** Math.min(5,readFailures++));
      error.hidden = false;
      error.textContent = 'No se pudo actualizar el operador. Reintentando…';
      paintActivity();
    } finally {
      reading = null;
      scheduleUpdates(delay);
    }
  }
  async function writeJob(body) {
    writes++; epoch++;
    pauseUpdates();
    paintJobs();
    try {
      const response = await fetch('operator-job',{method:'POST',cache:'no-store',signal:AbortSignal.timeout(15000),
        headers:{...operatorHeaders,'Content-Type':'application/json'},body:JSON.stringify(body)});
      const result = await response.json();
      if (!response.ok || !result.job?.id || (body.actionId && body.actionId !== result.job.actionId))
        throw Error(result.error || 'No se confirmó el encargo.');
      own.add(result.job.id);
      jobs.set(result.job.id,result.job);
      return result.job;
    } finally {
      writes--; epoch++;
      paintJobs();
      scheduleUpdates();
    }
  }
  async function changeJob(job,action) {
    if (changing.has(job.id)) return;
    if (action === 'cancel' && !confirm('¿Cancelar este encargo? Las acciones ya realizadas no se deshacen.\n' + job.text.slice(0,120))) return;
    changing.add(job.id);
    try { await writeJob({id:job.id,action}); }
    catch (failure) { note(failure.message); }
    finally { changing.delete(job.id); paintJobs(); }
  }
  async function submitChat(event,panel) {
    event.preventDefault();
    // Read once, from what the label shows as Enviar is pressed: nothing that happens later can redirect the message.
    const key = target;
    if (panel.key !== key) return;
    const {draft} = panel;
    const text = draft.value.trim();
    if (!text || (panel.replying && !jobs.has(panel.replying))) return;
    // In an open thread the composer replies to the thread's last turn; the server inherits scope and thread from the parent.
    const parentId = panel.replying || (key === 'global' ? openThread && threadTurns.get(openThread)?.at(-1)?.id || '' : ordinaryJobs().findLast(job => chatPanelKey(job) === key)?.id);
    if (key === 'global' && openThread && !parentId) return note('El hilo ya no está disponible.');
    if (key !== 'global' && !key.startsWith('task:') && !parentId) return note('El hilo ya no está disponible.');
    draft.value = '';
    draft.focus();
    try {
      const job = await writeJob(chatJobRequest(text,key,parentId));
      if (panel.replying) {
        if (draft.value || panel.form.hidden) return;
        const focused = panel.form.contains(document.activeElement);
        panel.close();
        if (focused && !panel.log.hidden) jobViews.get(job.id)?.node.scrollIntoView({block:'nearest'});
        return;
      }
      paintDestination();
      panel.place = null;
      panel.log.scrollTop = panel.log.scrollHeight;
      // A message from the channel starts a new thread: open it, unless the person has moved on.
      if (key === 'global' && !openThread && target === 'global' && !draft.value) openThreadView(job.threadId || job.id,mayFocus(panel.form));
    } catch (failure) {
      const restore = actionButton('Recuperar texto',() => {
        // With its thread dropped, or its ticket closed or regrouped, there is no box to put it back in.
        const gone = parentId && !jobs.has(parentId) && (panel.replying || !key.startsWith('task:'));
        if (gone || stranded(key)) return showText(restore,text);
        compose(key);
        if (target !== key) return showText(restore,text);
        // Text written in a global thread, or for a new one, goes back there and not into the thread now open.
        if (key === 'global' && !panel.replying) threadOf.has(parentId) ? openThreadView(threadOf.get(parentId)) : closeThreadView();
        const restored = panel.replying ? replyTo(jobs.get(parentId)).draft : chatPanel(key).draft;
        restored.value = [restored.value,text].filter(Boolean).join('\n');
        dismiss(restore.closest('.operator-notice'));
      });
      restore.dataset.unsent = 'true';
      note('Envío sin confirmar (' + destinationName(key) + '). Revisa el hilo antes de reenviar. ' + failure.message,restore);
    }
  }
  // "Primeros pasos" asks the operator for a setup guide, once. Keep the message under 600 characters: that much of it
  // reaches the later turns of the thread.
  const guideText = 'Guíame para configurar Crew en este proyecto, un paso por vez. Primero revisa, sin modificar nada: objetivo (.crew/goal.md), departamento y roles de Crew, flujos, repositorio Git, comandos permitidos a los agentes y aprobaciones en el navegador. Resume en palabras simples qué está listo y qué falta, y propón el siguiente paso con una sola pregunta. Sin mi sí explícito para ese paso, no cambies archivos ni ajustes, no ejecutes flujos, no instales nada ni habilites permisos. Nunca me pidas secretos en el chat. Si no puedes hacer algo, dime dónde se hace en el panel de Fyso o en la terminal.';
  let guiding = false, guideNotice;
  globalThis.crewStartGuide = async () => {
    if (typeof setDrawer === 'function') setDrawer('operator');
    setDestination('global');
    if (guiding) return;
    guiding = true;
    if (guideNotice) dismiss(guideNotice);
    try {
      await firstRead;   // after a reload, only the job list says whether the guide is already there
      const all = ordinaryJobs();
      const sent = all.findLast(job => job.scope === 'global' && !job.delegated && !job.scheduled && job.text === guideText);
      const turns = sent ? all.filter(job => threadKey(job) === threadKey(sent)) : [];
      // With every turn failed or cancelled, the guide never got going: send it again, in the same thread.
      if (turns.some(job => !['failed','cancelled'].includes(job.status))) return openThreadView(threadKey(sent));
      const {draft} = activePanel(), typed = draft.value, from = openThread;
      const job = await writeJob(chatJobRequest(guideText,'global',turns.at(-1)?.id));
      // Opening the thread keeps each draft with its own. Not if the person has moved on meanwhile.
      if (target === 'global' && openThread === from && draft.value === typed) openThreadView(job.threadId || job.id);
    } catch (failure) {
      guideNotice = note('Envío sin confirmar (Operador global). Pulsa «Primeros pasos» para reintentar. ' + failure.message);
    } finally { guiding = false; }
  };
  let painted = null;
  const paint = () => {
    const ticket = ticketNow();
    // A ticket with no worktree does not block the chat; it only limits the development actions on that ticket.
    const missing = etendo && /^ETP-\d+$/.test(ticket) && Array.isArray(operatorReady) && !operatorReady.includes(ticket);
    const state = ticket + '|' + missing;
    if (state === painted) return;
    painted = state;
    hint.hidden = !missing;
    hint.textContent = 'El ticket ' + ticket + ' todavía no tiene worktree: el operador sigue disponible para el proyecto, pero no puede iniciar ni continuar sesiones del ticket hasta que exista (bin/worktree ' + ticket + ').';
  };
  operatorPane.hidden = false;
  // Collapsed details: only what the page or the server really has. Nothing here is estimated.
  const detailRows = document.querySelector('#operator-detail-rows');
  let serverDetails = {cwd:'', sessions:null}, detailsSignature = '';
  const paintDetails = () => {
    const rows = chatDetails({project:serverDetails.name, cwd:serverDetails.cwd, ticket:ticketNow(), session:thread.session, sessions:serverDetails.sessions, messages:thread.messages});
    const visible = ordinaryJobs();
    if (visible.length) rows.push(['Encargos',String(visible.length)],['Hilos',String(chatJobThreads(visible).length)]);
    const next = JSON.stringify(rows);
    if (next === detailsSignature) return;
    detailsSignature = next;
    detailRows.replaceChildren(...rows.flatMap(([name, value]) => { const term = document.createElement('dt'), definition = document.createElement('dd'); term.textContent = name; definition.textContent = value; return [term, definition]; }));
  };
  // Claude conversations of the selected ticket that the page is showing, without the operator's own.
  const claudeThreads = () => !ticketNow() ? [] : visibleThreads.filter(item => uuid.test(item.sessionId) && !operatorIds.has(item.sessionId) &&
    (!item.session || sessionMatches(item.session)) && String(item.provider ?? usage[item.sessionId]?.provider ?? 'Claude').toLowerCase() === 'claude');
  const call = (path, ticket, body) => fetch('operator-ui/' + path + '?' + new URLSearchParams(ticket ? {ticket} : {}), {method:'POST', cache:'no-store',
    signal:AbortSignal.timeout(5000), headers:{'Content-Type':'text/plain', 'X-Crew-Request':'operator'}, body});
  let lastSignature = '', lastSent = 0, publishing = false, publishAgain = false, stateTimer, stateFailures = 0;
  function scheduleState(delay = 0) {
    clearTimeout(stateTimer);
    if (document.hidden) return;
    if (publishing) { publishAgain = true; return; }
    stateTimer = setTimeout(publish,delay);
  }
  operatorSelectionChanged = () => { paintDestination(); scheduleState(); };
  async function publish() {
    if (document.hidden) return;
    paint();
    paintDetails();
    const ticket = ticketNow();
    const available = knownTickets();
    const priority = ticket ? [ticket,...taskMembers(ticket)].filter(name => available.includes(name)) : [];
    const body = JSON.stringify({ticket, tickets:[...new Set([...priority,...available.slice().reverse()])].slice(0,60),
      session:uuid.test(chosenSession) && !operatorIds.has(chosenSession) ? chosenSession : '', live:live.checked, acks:acks.slice(-10),
      threads:claudeThreads().slice(-40).map(item => ({session:item.session, sessionId:item.sessionId, agent:String(item.agent ?? ''), run:String(item.run ?? ''), time:String(item.time ?? ''),
        provider:String(item.provider ?? usage[item.sessionId]?.provider ?? 'Claude')}))});
    const remaining = 30000 - (Date.now() - lastSent);
    if (body === lastSignature && remaining > 0) return scheduleState(remaining);
    publishing = true;
    try {
      const response = await call('state', '', body);
      if (!response.ok) throw Error();
      for (const id of (await response.json()).chat ?? []) if (uuid.test(id)) operatorIds.add(id);
      lastSignature = body;
      lastSent = Date.now();
      stateFailures = 0;
    } catch { stateFailures++; }
    finally {
      publishing = false;
      const retry = Math.min(30000,1000 * 2 ** Math.min(5,stateFailures-1));
      scheduleState(stateFailures ? retry : publishAgain ? 0 : 30000);
      publishAgain = false;
    }
  }
  // Every action is checked again here, then applied with the page's own functions. Nothing else can be asked of the page.
  function apply(action) {
    const id = String(action?.id ?? '');
    const result = (ok, reason = '') => ({id, ok, reason});
    if (action?.project !== project) return result(false, 'wrong-project');
    if (action?.type === 'set_live' && typeof action.enabled === 'boolean') {
      live.checked = action.enabled;
      saveSelection();
      note('«Seguir mensajes nuevos» ' + (action.enabled ? 'activado' : 'desactivado') + ' por el operador.');
      return result(true);
    }
    if (action?.type === 'select_ticket' && typeof action.ticket === 'string') {
      const known = knownTickets().includes(action.ticket) || (etendo && !!operatorReady?.includes(action.ticket));
      if (action.ticket !== '' && (!ticketOk.test(action.ticket) || !known)) return result(false, 'unknown-ticket');
      let moved = '';
      if (action.ticket !== selected) {
        const before = target;
        // The operator opening a ticket is not the person choosing it: what is being written to the global operator stays there.
        const stays = target === 'global';
        if (stays && action.ticket) held = taskKey(action.ticket);
        selectTicket(action.ticket); saveSelection({push:true}); render(true);
        if (target !== before) moved = ' Ahora escribes a ' + destinationName(target) + '.';
        else if (stays && action.ticket) moved = ' Sigues escribiendo al operador global.';
      }
      note((action.ticket ? 'Ticket abierto por el operador: ' + action.ticket + '.' : 'Vista general del proyecto abierta por el operador.') + moved);
      return result(true);
    }
    if (action?.type === 'select_session' && typeof action.sessionId === 'string') {
      if (action.ticket !== ticketNow()) return result(false, 'ticket-changed');
      if (action.sessionId === '') {
        if (history.state?.crew?.back) closeThread();
        else { chosenSession = ''; followThread = false; saveSelection(); showThread(); }
        note('Conversación cerrada por el operador.');
        return result(true);
      }
      const found = claudeThreads().find(item => item.sessionId === action.sessionId);
      if (!found) return result(false, 'not-visible');
      chosenSession = found.sessionId;
      saveSelection({push:true}); showThread();
      note('Conversación abierta por el operador: ' + roleLabel(found.agent) + ', ejecución ' + found.run + '.');
      return result(true);
    }
    return result(false, 'unsupported');
  }
  async function pull() {
    const response = await call('actions', '', '');
    if (!response.ok) throw Error();
    const {actions = []} = await response.json();
    for (const action of actions.slice(0,8)) {
      operatorClosing = true;
      try {
        if (!acks.some(ack => ack.id === action.id)) acks.push(apply(action));
        // A conversation left by going back is closed only once the browser arrives.
        await leaving;
      } finally { operatorClosing = false; }
    }
    acks.splice(0,Math.max(0,acks.length - 10));
    scheduleState();
  }
  // Update local elapsed labels without making network requests.
  setInterval(() => {
    if (document.hidden) return;
    for (const node of document.querySelectorAll('.operator-log:not([hidden]) [data-since]')) node.textContent = chatDuration(Math.max(0,Date.now()-Number(node.dataset.since)));
  },1000);
  document.addEventListener('visibilitychange',() => {
    if (document.hidden) {
      pauseUpdates();
      clearTimeout(stateTimer);
    } else {
      scheduleUpdates();
      scheduleState();
    }
  });
  scheduleUpdates();
  scheduleState();
  if (globalThis.crewDecisionHistory) globalThis.crewDecisionHistory.redrawOperator = paintJobs;
}
