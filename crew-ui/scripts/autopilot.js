// autopilot:start
let autopilotState = null, autopilotRead;
function loadAutopilot() {
  return autopilotRead ??= (async () => {
    try {
      const response = await fetch('human-actions/autopilot',{cache:'no-store',headers:{'X-Crew-Request':'human-actions'}});
      const body = await response.json().catch(() => null);
      if (!response.ok || !body) return;
      autopilotState = body.available ? {...body,needs:body.needs ?? [],resolved:body.resolved ?? [],log:body.log ?? []} : null;
      autopilotSettle();
      renderAutopilot();
      autopilotArrived();
    } catch { /* The next read tries again. */ }
    finally { autopilotRead = undefined; }
  })();
}
function renderAutopilot() {
  const pilot = autopilotState;
  humanActionNode('autopilot').hidden = !pilot;
  renderQueue();
  renderHumanActionsNav(humanActionView());
  if (!pilot) return;
  renderSwitch();
  humanActionNode('autopilot-now').textContent = 'Ahora: ' + (pilot.now ? showExact(pilot.now.task) + ' · ' + showExact(pilot.now.stage) : 'nada en curso');
  humanActionNode('autopilot-now').append(...[pilot.now && autopilotPullList(pilot.now.task)].filter(Boolean));
  humanActionNode('autopilot-needs').textContent = 'Necesitan algo de ti: ' + autopilotNeeds(pilot).length;
  humanActionNode('autopilot-check').textContent = [
    pilot.lastCheck ? 'Última revisión del tablero: ' + flowDate(pilot.lastCheck) : 'Todavía no revisó el tablero.',
    pilot.error ? 'Error: ' + showExact(pilot.error.message) + (pilot.error.until ? ' Se reintentará.' : '') : '',
    pilot.enabled && pilot.running === false ? 'El programador de este proyecto está detenido: no avanza.' : ''].filter(Boolean).join(' · ');
  humanActionNode('autopilot-log').replaceChildren(...pilot.log.slice(-20).reverse().map(line => element('li',flowDate(line.at) + ' · ' + showExact(line.text))));
  if (humanActionView()) renderHumanActions();
  renderStartControl();
}
// The queue as the last pass read it, also while the autopilot is off.
function autopilotTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toDateString() === new Date().toDateString() ?
    'las ' + date.toLocaleTimeString('es',{hour:'2-digit',minute:'2-digit',hourCycle:'h23'}) : flowDate(value);
}
// Every pull request of a task, as the last pass saw it. A later round goes by its task's.
function autopilotPulls(key) {
  const pulls = autopilotState?.pulls ?? {};
  return pulls[key] ?? pulls[String(key).replace(/-r\d+$/,'')] ?? [];
}
const autopilotPullStates = {ready:['listo','ok'],checks:['checks en curso','warn'],needs:['falta algo','down'],merged:['mergeado','ok'],
  excluded:['excluido','line'],open:['abierto','line']};
function autopilotPullState(state) {
  const [label,tone] = autopilotPullStates[state] ?? autopilotPullStates.open;
  return element('span',label,'pill sm ' + tone);
}
const autopilotPullUrl = url => /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(url ?? '');
function autopilotPullList(key) {
  const items = autopilotPulls(key).filter(item => autopilotPullUrl(item.url));
  if (!items.length) return null;
  const list = element('span',undefined,'autopilot-pulls');
  list.append(...items.map(item => {
    const entry = element('span',undefined,'autopilot-pull');
    const link = element('a',showExact(item.repo) + ' #' + item.number,'session-link');
    link.href = item.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
    entry.append(link,' ',autopilotPullState(item.state));
    return entry;
  }));
  return list;
}
function autopilotRow(item,why) {
  const row = element('li');
  const pulls = autopilotPullList(item.key);
  const name = item.repo ? showExact(item.repo) + ' #' + item.number + (item.pr && !pulls ? ' · PR ' + (item.prRepo ? showExact(item.prRepo) + ' ' : '') + '#' + item.pr : '') : showExact(item.key);
  if (/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/\d+$/.test(item.url ?? '')) {
    const link = element('a',name,'session-link');
    link.href = item.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
    row.append(link);
  } else row.append(name);
  if (item.title) row.append(element('span',showExact(item.title)));
  if (why) row.append(element('span',why));
  if (pulls) row.append(pulls);
  return row;
}
// What the autopilot recorded as needing a person, what it will ask for when it gets there and, per repository, what
// stops its merges.
const autopilotNeeds = pilot => [...pilot.needs,...(pilot.asks ?? []).filter(item => !pilot.needs.some(other => other.key === item.key)),
  ...(pilot.notices ?? [])];
// The tasks the ticket list shows as «En cola», in the order they will be taken.
function autopilotQueued() {
  return autopilotState?.enabled ? (autopilotState.queued ?? []).map(item => item.key) : [];
}
// What the ticket list and a ticket's own view say of a task, as the last pass saw it.
function autopilotTicket(key) {
  if (autopilotState?.merged?.includes(key)) return {merged:true};
  const index = autopilotQueued().indexOf(key);
  return index < 0 ? undefined : {position:index + 1,title:autopilotState.queued[index].title};
}
function autopilotLists(pilot,queueTitle,shown = pilot.queued ?? []) {
  const part = (title,tag,items,why) => {
    if (!items.length) return [];
    const list = element(tag);
    list.append(...items.map(item => autopilotRow(item,why(item))));
    return [title ? element('h4',title) : null,list];
  };
  const needs = autopilotNeeds(pilot);
  return [
    pilot.enabled ? null : element('p','Piloto apagado. ' + (pilot.lastCheck ? 'Cola de la última lectura: ' + autopilotTime(pilot.lastCheck) + '.' : '')),
    pilot.queued?.length ? null : element('p',pilot.lastCheck ? 'No hay tareas en la cola.' : 'Todavía no leyó el tablero.'),
    ...part(queueTitle,'ol',shown,item => item.resumes ? 'Reanuda su flujo detenido' : ''),
    pilot.hold ? element('p',showExact(pilot.hold)) : null,
    ...part('En espera','ul',pilot.waiting ?? [],item => showExact(item.reason) +
      (autopilotTime(item.since) ? ' desde ' + autopilotTime(item.since) : '') + '.'),
    ...part('Necesitan algo de ti','ul',needs,item => showExact(item.reason ?? '')),
  ].filter(Boolean);
}
function renderQueue() {
  const pilot = autopilotState, section = humanActionNode('queue-nav');
  section.hidden = !pilot || (!pilot.enabled && !pilot.lastCheck);
  if (!pilot) return;
  const running = pilot.enabled && pilot.now ?
    element('p','En curso: ' + showExact(pilot.now.task) + ' · ' + showExact(pilot.now.stage)) : null;
  // While it is on, a queued task is a row of the ticket list: beside it only those the list leaves out, such as archived ones.
  const unlisted = pilot.enabled ? (pilot.queued ?? []).filter(item => typeof hiddenSession === 'function' &&
    (hiddenSession(item.key) || closedTickets.has(item.key))) : pilot.queued ?? [];
  const aside = [running,running && autopilotPullList(pilot.now.task),...autopilotLists(pilot,undefined,unlisted)].filter(Boolean);
  if (!aside.length) section.hidden = true;
  humanActionNode('queue-nav-list').replaceChildren(...aside);
  humanActionNode('autopilot-queue').replaceChildren(...autopilotLists(pilot,'En cola'));
  for (const node of [section,humanActionNode('autopilot-queue')]) node.toggleAttribute('data-off',!pilot.enabled);
}
async function postAutopilot(path,body) {
  const response = await fetch(path,{method:'POST',cache:'no-store',headers:{'Content-Type':'application/json','X-Crew-Request':'human-actions'},body:JSON.stringify(body)});
  const result = await response.json().catch(() => null);
  if (!response.ok) throw Object.assign(Error(result?.error || 'No se pudo completar la acción.'),{reload:result?.reload === true});
  return result ?? {};
}
// The button beside the tickets shows the same server state as the card.
let autopilotShape = '';
function renderStartControl() {
  const pilot = autopilotState;
  const shape = JSON.stringify(pilot && [pilot.enabled,pilot.now,pilot.queue,pilot.merged,pilot.pulls,
    (pilot.queued ?? []).map(item => [item.key,item.title])]);
  if (shape === autopilotShape) return;
  autopilotShape = shape;
  if (typeof hasLoaded !== 'undefined' && hasLoaded) render();
}
// «Iniciar» asks for one task. Only the answer to that click is opened: what starts later never moves the selection.
let autopilotAwait = null, autopilotPreparing = '', autopilotBusy = false;
const autopilotSay = text => { humanActionNode('session-feedback').textContent = text; };
const autopilotPlace = () => JSON.stringify([selected,chosenSession,new URLSearchParams(location.hash.slice(1)).get('view')]);
function renderPreparing() {
  if (autopilotPreparing && ((selected === autopilotPreparing && threadRows.size) ||
      // A stage run by Crew Factory has no agent conversation: its own panel takes this place.
      flows?.some(run => run.task === autopilotPreparing && (run.status === 'blocked' || run.factory)))) autopilotPreparing = '';
  humanActionNode('autopilot-preparing').hidden = !(autopilotPreparing ? selected === autopilotPreparing :
    autopilotAwait?.immediate && !selected);
}
async function toggleAutopilot(event) {
  // The second click of a double click would undo the first.
  if (!event?.isTrusted || event.detail > 1 || autopilotBusy) return;
  const enabled = autopilotState.enabled !== true, button = humanActionNode('open-start-session');
  autopilotBusy = button.disabled = true;
  autopilotAwait = null;
  autopilotPreparing = '';
  autopilotSay(enabled ? 'Buscando la próxima tarea…' : 'Deteniendo…');
  try {
    const result = await postAutopilot('human-actions/autopilot',{enabled});
    if (!enabled) autopilotSay('Detenido: no toma tareas nuevas. Si hay una en curso, termina.');
    else if (result.error?.waiting) autopilotSay(result.error.message + ' Se reintentará.');
    else {
      if (!result.immediate) autopilotSay('Encendido. La tarea se toma en la próxima revisión, en hasta un minuto.');
      autopilotAwait = {passes:result.passes ?? 0,from:autopilotPlace(),immediate:result.immediate === true,tries:0};
      followAutopilot(autopilotAwait);
    }
  } catch (error) {
    autopilotSay(error.message);
    if (error.reload) humanActionNode('session-feedback').append(' ',decisionReloadButton());
  } finally { autopilotBusy = button.disabled = false; }
  renderPreparing();
  await autopilotRead;
  await loadAutopilot();
}
function followAutopilot(waiting) {
  setTimeout(async () => {
    if (autopilotAwait !== waiting) return;
    await loadAutopilot();
    if (autopilotAwait !== waiting) return;
    if (++waiting.tries < 150) return followAutopilot(waiting);
    autopilotAwait = null;
    autopilotSay('Sigue buscando. La tarea aparecerá en la lista.');
    renderPreparing();
  },2000);
}
function autopilotArrived() {
  const waiting = autopilotAwait, pilot = autopilotState;
  if (!waiting || !pilot) return;
  const since = item => item?.pass > waiting.passes ? item : null;
  const started = since(pilot.started);
  if (!started && pilot.enabled && !(pilot.passes > waiting.passes)) return;
  autopilotAwait = null;
  if (started) return void openAutopilotTask(started.task,waiting.from);
  if (pilot.enabled) autopilotSay(since(pilot.failed)?.message ?? (pilot.error ? pilot.error.message + ' Se reintentará.' :
    pilot.now ? 'Ya hay una tarea en curso: ' + pilot.now.task + '.' :
    'No hay tareas para tomar en ' + pilot.queue + '.' + (pilot.needs.length ? ' Necesitan algo de ti: ' + pilot.needs.length + '.' : '')));
  renderPreparing();
}
async function openAutopilotTask(task,from) {
  // Having gone somewhere else meanwhile, the person stays there.
  const stayed = autopilotPlace() === from;
  if (stayed) {
    autopilotPreparing = task;
    selectTicket(task);
    saveSelection({push:true});
  }
  autopilotSay('Se inició ' + task + (stayed ? '.' : '. Está en la lista.'));
  await reload().catch(() => { /* The next poll retries and shows that the feed is unavailable. */ });
  render();
}
// What a click asked for and has not been seen through, by task ('' is the switch). It outlives redraws.
const autopilotAsked = new Map();
const autopilotTries = 90;
const autopilotReceived = 'Pedido recibido. El piloto la retoma en unos segundos.';
const autopilotSaved = 'Pedido guardado. El piloto está apagado: pulsa Iniciar para retomarla.';
function autopilotReply(entry,text) {
  if (entry.text === text) return;
  entry.text = text;
  humanActionNode('autopilot-announce').textContent = text;
}
// '' while the server state does not show what became of the request.
function autopilotResumeOutcome(key,entry,pilot) {
  const mine = task => task === key || String(task).startsWith(key + '-r');
  const need = pilot.needs.find(item => item.key === key);
  if (need && need.at !== entry.at) return 'El piloto vuelve a pedirte: ' + showExact(need.reason);
  const started = pilot.started?.pass > entry.passes && mine(pilot.started.task) ? pilot.started.task :
    pilot.now && mine(pilot.now.task) ? pilot.now.task : '';
  if (started) return 'Retomada: ' + showExact(started) + ' está en marcha.';
  // Still asked for, or no pass has ended since: the click is not applied yet.
  if (need || !(pilot.passes > entry.passes)) return '';
  const asks = pilot.asks?.find(item => item.key === key);
  if (asks) return 'El piloto vuelve a pedirte: ' + showExact(asks.reason);
  const waits = pilot.waiting?.find(item => item.key === key);
  if (waits) return 'Retomada: ' + showExact(waits.reason).replace(/\.$/,'') + '.';
  if (pilot.now) return 'Retomada: queda en cola detrás de ' + showExact(pilot.now.task) + '.';
  return pilot.passes > entry.passes + 1 ? 'Retomada: el piloto ya la revisó y todavía no la empezó.' : '';
}
function autopilotSwitchOutcome(entry,pilot) {
  if (!pilot.enabled) return 'El piloto quedó apagado desde otro lugar.';
  if (pilot.started?.pass > entry.passes) return 'Encendido: empezó ' + showExact(pilot.started.task) + '.';
  if (pilot.now) return 'Encendido: hay una tarea en curso, ' + showExact(pilot.now.task) + '.';
  if (pilot.error) return 'Encendido. No pudo revisar el tablero: ' + showExact(pilot.error.message) + ' Se reintentará.';
  if (!(pilot.passes > entry.passes)) return '';
  if (pilot.failed?.pass > entry.passes) return 'Encendido. ' + showExact(pilot.failed.message);
  return 'Encendido: no hay tareas para tomar.' + (pilot.needs.length ? ' Necesitan algo de ti: ' + pilot.needs.length + '.' : '');
}
function autopilotSettle() {
  const pilot = autopilotState;
  if (!pilot) return;
  for (const [key,entry] of autopilotAsked) {
    const need = key && pilot.needs.find(item => item.key === key);
    // Switched again from somewhere else: what was said about this switch is old.
    if (!key && entry.phase === 'done' && pilot.enabled !== entry.seen) autopilotAsked.delete(key);
    // Asked for again after what was already told: that answer is old.
    if (entry.phase === 'done' && need && need.at !== entry.answered) autopilotAsked.delete(key);
    if (entry.phase !== 'accepted') continue;
    if (key && !pilot.enabled) { autopilotReply(entry,autopilotSaved); continue; }
    const outcome = key ? autopilotResumeOutcome(key,entry,pilot) : autopilotSwitchOutcome(entry,pilot);
    if (outcome) { entry.phase = 'done'; entry.answered = need?.at; entry.seen = pilot.enabled; autopilotReply(entry,outcome); }
    else if (!entry.late) autopilotReply(entry,key ? autopilotReceived : 'Encendido. Buscando la próxima tarea…');
  }
}
function redrawAsked() {
  humanActionSignature = undefined;
  if (humanActionView()) renderHumanActions();
  if (autopilotState) renderSwitch();
}
// Asks more often than the page does until the outcome shows, and says so when it does not come.
function followAsked(key,entry) {
  const waiting = () => autopilotAsked.get(key) === entry && entry.phase === 'accepted' && autopilotState?.enabled === true;
  setTimeout(async () => {
    if (!waiting()) return;
    await loadAutopilot();
    if (!waiting()) return;
    if (++entry.tries < autopilotTries) return followAsked(key,entry);
    entry.late = true;
    autopilotReply(entry,'Sigue pendiente: el pedido está guardado y el piloto todavía no respondió.');
    redrawAsked();
  },2000);
}
async function askAutopilot(key,entry,path,body,accepted) {
  autopilotAsked.set(key,entry);
  redrawAsked();
  try {
    const result = await postAutopilot(path,body);
    entry.passes = result.passes ?? autopilotState?.passes ?? 0;
    accepted(result);
  } catch (error) {
    entry.phase = 'failed';
    entry.reload = error.reload === true;
    autopilotReply(entry,error.message);
  }
  redrawAsked();
  if (entry.phase === 'accepted') followAsked(key,entry);
  await autopilotRead;
  await loadAutopilot();
}
const autopilotPending = key => ['sending','accepted'].includes(autopilotAsked.get(key)?.phase);
function resumeAutopilot(item,button) {
  if (autopilotPending(item.key)) return;
  const entry = {phase:'sending',item,at:item.at,tries:0};
  // Said by the button that was clicked, before anything is read or drawn again.
  markBusy(button,'Retomando…');
  autopilotReply(entry,'Retomando…');
  return askAutopilot(item.key,entry,'human-actions/autopilot/continue',{key:item.key},result => {
    entry.phase = 'accepted';
    autopilotReply(entry,result.enabled === false ? autopilotSaved : autopilotReceived);
  });
}
function switchAutopilot(enabled) {
  if (autopilotAsked.get('')?.phase === 'sending') return;
  const entry = {phase:'sending',enabled,tries:0};
  autopilotReply(entry,enabled ? 'Encendiendo…' : 'Apagando…');
  return askAutopilot('',entry,'human-actions/autopilot',{enabled},() => {
    entry.phase = enabled ? 'accepted' : 'done';
    entry.seen = enabled;
    autopilotReply(entry,enabled ? 'Encendido. Buscando la próxima tarea…' : 'Apagado: no toma tareas nuevas. Si hay una en curso, termina.');
  });
}
function renderSwitch() {
  const entry = autopilotAsked.get(''), busy = entry?.phase === 'sending';
  const input = humanActionNode('autopilot-switch'), state = humanActionNode('autopilot-state');
  input.checked = autopilotState.enabled === true;
  input.disabled = busy;
  input.setAttribute('aria-busy',String(busy));
  if (busy) state.replaceChildren(busyMark(),entry.text);
  else state.textContent = autopilotState.enabled ? 'Encendido' : 'Apagado';
  const feedback = humanActionNode('autopilot-switch-feedback');
  feedback.textContent = entry && !busy ? entry.text : '';
  if (entry?.reload) feedback.append(' ',decisionReloadButton());
}
// Requests whose card the server no longer lists, kept to tell what became of them.
function autopilotAnswered() {
  return [...autopilotAsked].filter(([key]) => key && !autopilotState?.needs.some(item => item.key === key)).map(([,entry]) => entry.item);
}
const autopilotAskedShape = () => JSON.stringify([...autopilotAsked].map(([key,entry]) => [key,entry.phase,entry.text,entry.reload]));
function autopilotNeedCard(item) {
  const entry = autopilotAsked.get(item.key);
  const listed = autopilotState?.needs.some(other => other.key === item.key);
  const card = element('article',undefined,'action-card');
  const nodes = [element('h4','Tarea ' + showExact(item.key))];
  if (listed) nodes.push(element('p',showExact(item.reason),'action-why'),element('p','Paso: ' + showExact(item.step),'action-promise'));
  if (/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+$/.test(item.url ?? '')) {
    const link = element('a','Ver en GitHub','session-link');
    link.href = item.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
    nodes.push(link);
  }
  if (listed && entry?.phase !== 'accepted') {
    const button = humanActionButton('Ya lo hice, continuar',event => {
      if (event.isTrusted) void resumeAutopilot(item,button);
    },'pill line');
    if (entry?.phase === 'sending') markBusy(button,'Retomando…');
    nodes.push(button);
  }
  if (entry && entry.phase !== 'sending') nodes.push(element('p',entry.text,'action-asked'));
  if (entry?.reload) nodes.push(decisionReloadButton());
  if (!listed && ['done','failed'].includes(entry?.phase)) nodes.push(humanActionButton('Cerrar',event => {
    if (!event.isTrusted) return;
    autopilotAsked.delete(item.key);
    redrawAsked();
  },'pill line sm'));
  card.append(...nodes);
  return card;
}
humanActionNode('autopilot-switch').onchange = event => {
  const enabled = event.target.checked;
  // The box shows what the server holds, not what was clicked, until the server answers.
  event.target.checked = autopilotState?.enabled === true;
  if (event.isTrusted) void switchAutopilot(enabled);
};
if (document.documentElement?.dataset?.observer === undefined) {
  setInterval(() => { if (!document.hidden) void loadAutopilot(); },15000);
  setTimeout(() => void loadAutopilot(),0);
}
// autopilot:end
