
const operatorPane = document.querySelector('#operator-chat');
// Keep stored preferences intact while the viewport temporarily limits the side columns.
{
  const shell = document.querySelector('.shell');
  const project = document.documentElement.dataset.project || location.pathname;
  const withChat = Boolean(document.documentElement.dataset.operator);
  const nav = {bar:document.querySelector('#nav-resizer'), key:'crew.nav.width.' + project, css:'--nav-w', min:180, def:220, max:480, direction:1};
  const chat = {bar:document.querySelector('#operator-resizer'), key:chatWidthKey(project), css:'--operator-w', ...chatWidthRange, direction:-1};
  const panes = withChat ? [nav,chat] : [nav];
  const split = document.querySelector('#conversations');
  const conversation = {bar:document.querySelector('#conversation-resizer'), key:'crew.conversation.ratio.' + project,
    css:'--conversation-w', min:280, max:Infinity, def:0.5, direction:1};
  function sizePane(pane, container) {
    container.style.setProperty(pane.css,pane.width + 'px');
    pane.bar.setAttribute('aria-valuemin',pane.min);
    pane.bar.setAttribute('aria-valuemax',pane.limit);
    pane.bar.setAttribute('aria-valuenow',pane.width);
    pane.bar.setAttribute('aria-valuetext',pane.width + ' píxeles');
  }
  function layoutConversations() {
    const room = split.clientWidth - parseFloat(getComputedStyle(split).columnGap);
    const stacked = room < 2 * conversation.min || matchMedia(zoomedQuery('(max-width:850px)')).matches;
    split.classList.toggle('stacked',stacked);
    if (stacked) return;
    conversation.room = room;
    conversation.limit = room - conversation.min;
    conversation.width = clamp(conversation,conversation.wanted * room,conversation.limit);
    sizePane(conversation,split);
  }
  function read(pane) {
    try {
      const width = Number(localStorage.getItem(pane.key));
      if (Number.isFinite(width) && width > 0) return width;
    } catch { /* Browser storage may be blocked; the page works without it. */ }
    return pane.def;
  }
  const clamp = (pane, value, limit) => Math.round(Math.max(pane.min, Math.min(value,pane.max,limit)));
  function layout() {
    if (matchMedia(zoomedQuery('(max-width:850px)')).matches) return;
    // The operator is a column above 1100px only; as a drawer it takes no room, and its saved width waits.
    const docked = withChat && !matchMedia(zoomedQuery('(max-width:1100px)')).matches;
    const shown = docked ? panes : [nav];
    const css = getComputedStyle(shell);
    const free = shell.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight)
      - shown.length * parseFloat(css.columnGap) - chat.mainMin;
    nav.width = clamp(nav, nav.wanted, free - (docked ? chat.min : 0));
    chat.viewport = free - nav.width + chat.fixed + chat.mainMin;
    chat.width = docked ? clampChatWidth(chat.wanted,chat.viewport) : 0;
    nav.limit = clamp(nav, nav.max, free - chat.width);
    chat.limit = chatWidthLimits(chat.viewport).max;
    for (const pane of shown) sizePane(pane,shell);
  }
  for (const pane of [...panes,conversation]) {
    const refreshPane = pane === conversation ? layoutConversations : layout;
    pane.wanted = read(pane);
    const {bar} = pane;
    const save = () => { try { localStorage.setItem(pane.key,String(pane.wanted)); } catch { /* Browser storage may be blocked; the page works without it. */ } };
    function set(value, persist = true) {
      const width = clamp(pane,value,pane.limit);
      pane.wanted = pane === conversation ? width / pane.room : width;
      refreshPane();
      if (persist) save();
    }
    let drag;
    bar.addEventListener('pointerdown',event => {
      if (event.button !== 0 || drag) return;
      event.preventDefault();
      drag = {id:event.pointerId,x:event.clientX,width:pane.width};
      bar.setPointerCapture(drag.id);
      bar.classList.add('dragging');
      document.body.classList.add('operator-resizing');
    });
    bar.addEventListener('pointermove',event => {
      if (drag?.id === event.pointerId) set(drag.width + pane.direction * (event.clientX - drag.x) / pageZoom(),false);
    });
    function finish(event) {
      if (drag?.id !== event.pointerId) return;
      drag = null;
      bar.classList.remove('dragging');
      document.body.classList.remove('operator-resizing');
      if (bar.hasPointerCapture(event.pointerId)) bar.releasePointerCapture(event.pointerId);
      save();
    }
    for (const type of ['pointerup','pointercancel','lostpointercapture']) bar.addEventListener(type,finish);
    const reset = () => { pane.wanted = pane.def; refreshPane(); save(); };
    bar.addEventListener('dblclick',reset);
    bar.addEventListener('keydown',event => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'Enter' || event.key === 'Escape') { event.preventDefault(); reset(); return; }
      const delta = event.shiftKey ? chat.bigStep : chat.step;
      const next = pane === chat ? chatWidthForKey(event.key,pane.width,chat.viewport,event.shiftKey)
        : ({ArrowLeft:pane.width-delta,ArrowRight:pane.width+delta,ArrowUp:pane.width+delta,
          ArrowDown:pane.width-delta,Home:pane.min,End:pane.limit})[event.key];
      if (!Number.isFinite(next)) return;
      event.preventDefault();
      set(next);
    });
    addEventListener('storage',event => {
      if (event.key === pane.key || event.key === null) { pane.wanted = read(pane); refreshPane(); }
    });
  }
  addEventListener('resize',layout);
  layout();
  layoutConversations();
  new ResizeObserver(layoutConversations).observe(split);
}
