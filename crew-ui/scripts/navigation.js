function boardView() {
  return boardMonitor?.enabled === true && new URLSearchParams(location.hash.slice(1)).get('view') === 'board';
}
function optimizationView() {
  return new URLSearchParams(location.hash.slice(1)).get('view') === 'token-saver';
}
function costsView() {
  return new URLSearchParams(location.hash.slice(1)).get('view') === 'costs';
}
// conversation-history:start
// history.state.crew: `back`, how many entries behind a conversation's entry its list is (0 when there is none to go
// back to), and `list`, that list's ticket ('' for all tasks).
if (!history.state?.crew) history.replaceState({...history.state,crew:{back:0}},'');
let wayBack = history.state?.crew ?? {back:0};   // of the entry on screen: the one a new navigation leaves behind
let leaving, arrive, due;                        // set while the browser goes back to the list `due`
let operatorClosing = false;                     // the conversation being closed is closed by the operator
const hashOf = url => new URLSearchParams(new URL(url).hash.slice(1));
/** The way back of a conversation entry just added after `prior`, whose own way back was `known`. */
function wayToList(prior, known, ticket) {
  const from = taskKey(prior.get('ticket') ?? '');
  if (prior.get('session')) return {back:known.back && from === ticket ? known.back + 1 : 0, list:known.list};
  // Another view, or another ticket's list, is not the list this conversation belongs to.
  return {back:!prior.get('view') && (!from || from === ticket) ? 1 : 0, list:from};
}
/** An entry written over since the conversation was opened shows another list: write the expected one there. */
function writeList(list) {
  const hash = hashOf(location.href);
  if (!hash.get('session') && !hash.get('view') && taskKey(hash.get('ticket') ?? '') === list) return;
  history.replaceState(history.state,'','#' + (list ? new URLSearchParams({ticket:list}) : ''));
}
function saveSelection({push = false} = {}) {
  // Every conversation the person opens is pushed: from then on the choice is theirs.
  if (push) pickedThread = '';
  const url = new URL(location.href);
  const prior = hashOf(url);
  const hash = new URLSearchParams();
  if (selected) hash.set('ticket',selected);
  if (chosenSession) hash.set('session',chosenSession);
  if (!live.checked) hash.set('live','0');
  url.hash = hash.toString();
  // Opening what the address already names adds no entry.
  if (url.href === location.href) push = false;
  if (!chosenSession) wayBack = {back:0};
  else if (push) wayBack = wayToList(prior,wayBack,selected);
  else wayBack = taskKey(prior.get('ticket') ?? '') === selected ? history.state?.crew ?? {back:0} : {back:0};
  history[push ? 'pushState' : 'replaceState']({...history.state,crew:wayBack},'',url);
  operatorSelectionChanged();
}
/** Data took the ticket on screen away: its address goes too, so that nothing but the person's Back leads to it. */
function forgetTicket(closed) {
  // A way back under way writes its list on arrival: all tasks, not the closed ticket.
  if (leaving) { if (closed.has(taskKey(due))) due = ''; return; }
  const hash = hashOf(location.href);
  // The person may already be going elsewhere, their hashchange still to come: that address is not ours to clear.
  if (!closed.has(taskKey(hash.get('ticket') ?? ''))) return;
  hash.delete('ticket');
  hash.delete('session');
  wayBack = {back:0};
  history.replaceState({...history.state,crew:wayBack},'','#' + hash);
}
// conversation-history:end
function rememberThread() {
  if (etendo || !selected || !chosenSession || lastThreads.get(selected) === chosenSession) return;
  lastThreads.set(selected,chosenSession);
  try { sessionStorage.setItem('crew.thread.' + projectPath + selected,chosenSession); } catch { /* Browser storage may be blocked; the page works without it. */ }
}
function rememberedThread(ticket) {
  if (lastThreads.has(ticket)) return lastThreads.get(ticket);
  try { return sessionStorage.getItem('crew.thread.' + projectPath + ticket) || ''; } catch { return ''; }
}
function selectTicket(ticket, session = '') {
  ticket = taskKey(ticket);
  followThread = !etendo && !!ticket && ticket !== selected && !session && !!(chosenSession || followThread);
  if (session) followListPlace(session);
  if (ticket !== selected) roleChoice = '';
  selected = ticket;
  chosenSession = session;
  pickedThread = '';
}
