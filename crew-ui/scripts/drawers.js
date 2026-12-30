// drawer:start
// Without room for a column, the sidebar and the operator open over the ticket. Only a click or a key moves them.
const narrowScreen = screenQuery('(max-width:850px)'), mediumScreen = screenQuery('(max-width:1100px)');
const backdrop = document.querySelector('#drawer-backdrop');
const drawers = {
  nav:{panel:document.querySelector('#project-nav'), opener:document.querySelector('#open-nav'), close:document.querySelector('#close-nav'),
    first:document.querySelector('#sessions-nav'), column:() => !narrowScreen.matches},
  operator:{panel:document.querySelector('#operator-chat'), opener:document.querySelector('#open-operator'), close:document.querySelector('#close-operator'),
    first:document.querySelector('#operator-details > summary'), column:() => !mediumScreen.matches},
};
// Everything else is out of reach while one is open. A modal dialog escapes `inert` by itself.
const behindDrawer = ['.topbar','#project-nav','#nav-resizer','main','#operator-chat'].map(css => document.querySelector(css));
let drawer = '';
function setDrawer(name) {
  if (name && (drawers[name].column() || drawers[name].panel.hidden)) name = '';
  if (name !== drawer) {
    const before = drawers[drawer];
    drawer = name;
    for (const [key,{panel,opener}] of Object.entries(drawers)) {
      const open = key === name;
      panel.toggleAttribute('data-open',open);
      if (open) { panel.setAttribute('role','dialog'); panel.setAttribute('aria-modal','true'); }
      else { panel.removeAttribute('role'); panel.removeAttribute('aria-modal'); }
      opener.setAttribute('aria-expanded',String(open));
    }
    backdrop.hidden = !name;
    for (const node of behindDrawer) node.inert = !!name && node !== drawers[name].panel;
    if (name) {
      ticketMenu.open = false;
      if (projectPicker) projectPicker.open = false;
      drawers[name].close.focus({preventScroll:true});
    } else if (!before.column()) before.opener.focus({preventScroll:true});
  }
  operatorInView(drawers.operator.column() || drawer === 'operator');
}
for (const [name,{panel,opener,close}] of Object.entries(drawers)) {
  opener.onclick = () => setDrawer(name);
  close.onclick = () => setDrawer('');
  // Going somewhere from inside closes it: the ticket or view behind is what was asked for.
  panel.addEventListener('click',event => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (event.target.closest('a[href^="#"], button.navitem')) setDrawer('');
  });
}
backdrop.onclick = () => setDrawer('');
// Bubble phase: a reply box or a menu that used the key keeps it, and a dialog closes on its own.
addEventListener('keydown',event => {
  if (!drawer || event.key !== 'Escape' || event.defaultPrevented || event.isComposing || document.querySelector('dialog[open]')) return;
  event.preventDefault();
  setDrawer('');
});
// The browser's own Back or Forward shows the page behind. A conversation the page is leaving by itself does not.
addEventListener('popstate',() => { if (!leaving) setDrawer(''); });
const controlsBar = document.querySelector('.topbar .controls'), navTools = document.querySelector('#nav-tools');
const viewSwitches = ['.topbar .skin-choice','.topbar .zoom-choice','.topbar .seg','#total'].map(css => document.querySelector(css));
const primaryNav = document.querySelector('#primary-nav'), queuePanel = document.querySelector('#review-queue');
let inMenu = false;
// The operator button names what a closed drawer hides; its full name has all of it.
operatorActivity = ({unread,running,queued,notices,failed}) => {
  const {opener} = drawers.operator;
  const parts = [failed && 'con error',unread && unread + ' sin leer',running && running + ' en curso',queued && queued + ' en cola',
    notices && notices + (notices === 1 ? ' aviso' : ' avisos')].filter(Boolean);
  const text = ['Operador',parts[0]].filter(Boolean).join(', ');
  if (opener.textContent !== text) opener.textContent = text;
  // Jobs are counted over every ticket, unlike the news: the full name says so.
  const name = ['Operador',...parts.map(part => /en (curso|cola)$/.test(part) ? part + ' en todos los tickets' : part)].join(', ');
  if (name !== text) opener.setAttribute('aria-label',name);
  else opener.removeAttribute('aria-label');
  opener.toggleAttribute('data-pending',parts.length > 0);
};
const ticketsCount = document.querySelector('#tickets-count'), ticketsWhy = document.querySelector('#tickets-why');
let waiting = 0;
// The "Requieren atención" total, on the button of the sidebar that has it.
ticketsWaiting = total => {
  if (total === waiting) return;
  waiting = total;
  ticketsCount.textContent = total ? ', ' + total : '';
  ticketsWhy.hidden = !total;
  if (total) drawers.nav.opener.setAttribute('aria-label','Tickets, ' + total + ' por atender');
  else drawers.nav.opener.removeAttribute('aria-label');
};
function fitDrawers() {
  // Read before anything moves: a moved or hidden element drops the focus.
  const active = document.activeElement;
  const held = Object.values(drawers).find(item => !item.column() && item.panel.contains(active));
  // A panel that became a column loses its "Cerrar" and its button: the focus on either goes into it.
  const freed = Object.entries(drawers).find(([name,{close,opener,column}]) => column() &&
    (active === close || active === opener || (name === drawer && active === document.body)))?.[1];
  const moving = viewSwitches.some(node => node.contains(active));
  // The view switches and the token total live in the sidebar when the top bar has no room for them on one line.
  if (inMenu !== mediumScreen.matches) {
    inMenu = mediumScreen.matches;
    if (inMenu) navTools.append(...viewSwitches);
    else controlsBar.prepend(...viewSwitches);
  }
  // In the sidebar column they sit above ticket lists that may be long; in the drawer the tickets come first.
  if (narrowScreen.matches) queuePanel.before(navTools);
  else primaryNav.after(navTools);
  if (!drawer) held?.opener.focus({preventScroll:true});
  setDrawer('');
  if (freed) freed.first.focus({preventScroll:true});
  else if (moving && !drawers.nav.column()) drawers.nav.opener.focus({preventScroll:true});
  else if (moving) {
    active.focus({preventScroll:true});
    active.scrollIntoView({block:'nearest'});
  }
}
narrowScreen.onchange = mediumScreen.onchange = fitDrawers;
fitDrawers();
// drawer:end
