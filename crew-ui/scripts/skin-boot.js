
// skin:start
// The one list of skins. This runs before the styles, so the page never shows the other skin first.
const crewSkins = {crew:'Crew', vscode:'VS Code'}, crewSkinKey = 'crew-skin';
function showSkin(name) {
  const skin = Object.hasOwn(crewSkins, name) ? name : 'crew';
  document.documentElement.dataset.skin = skin;
  const select = document.querySelector('#skin');
  if (select) select.value = skin;
  return skin;
}
function setSkin(name) {
  const skin = showSkin(name);
  try { localStorage.setItem(crewSkinKey, skin); } catch { /* Not remembered: it still applies here. */ }
}
function mountSkin(select) {
  for (const [value, label] of Object.entries(crewSkins)) select.append(new Option(label, value));
  select.value = document.documentElement.dataset.skin;
  select.onchange = () => setSkin(select.value);
}
let storedSkin;
try { storedSkin = localStorage.getItem(crewSkinKey); } catch { /* Blocked storage means the default. */ }
showSkin(storedSkin);
// Another tab chose: follow it. A null key is storage being cleared.
addEventListener('storage', event => { if (event.key === crewSkinKey || event.key === null) showSkin(event.newValue); });
// skin:end
// zoom:start
// The page's own zoom, in percent. At 100 nothing is set, so the page is as it always was.
const crewZooms = [80, 90, 100, 110, 125, 150], crewZoomKey = 'crew-zoom', zoomWatchers = [];
let crewZoom = 1;
function pageZoom() { return crewZoom; }
// Media features see the window without the zoom: a query written in page pixels is scaled to match.
function zoomedQuery(query) { return query.replace(/(\d+)px/g, (_, size) => Math.round(size * crewZoom * 100) / 100 + 'px'); }
function zoomMediaRules() {
  for (const sheet of document.styleSheets ?? []) for (const rule of sheet.cssRules) {
    if (!rule.media) continue;
    rule.crewQuery ??= rule.media.mediaText;
    const query = zoomedQuery(rule.crewQuery);
    if (rule.media.mediaText !== query) rule.media.mediaText = query;
  }
}
/** matchMedia for a query in page pixels whose `onchange` follows both the window and the zoom. */
function screenQuery(query) {
  let list;
  const screen = {onchange:null, get matches() { return list.matches; }};
  const watch = () => {
    const next = matchMedia(zoomedQuery(query)), changed = list && next.matches !== list.matches;
    if (list) list.onchange = null;
    list = next;
    list.onchange = event => screen.onchange?.(event);
    if (changed) screen.onchange?.();
  };
  watch();
  zoomWatchers.push(watch);
  return screen;
}
function showZoom(value) {
  const percent = crewZooms.includes(Number(value)) ? Number(value) : 100;
  const changed = percent / 100 !== crewZoom;
  crewZoom = percent / 100;
  const style = document.documentElement.style;
  if (percent === 100) { style.removeProperty('zoom'); style.removeProperty('--ui-zoom'); }
  else { style.setProperty('zoom', crewZoom); style.setProperty('--ui-zoom', crewZoom); }
  const select = document.querySelector('#zoom');
  if (select) select.value = String(percent);
  if (!changed) return percent;
  zoomMediaRules();
  for (const watch of zoomWatchers) watch();
  // What measures the window does it again.
  globalThis.dispatchEvent?.(new Event('resize'));
  return percent;
}
function setZoom(value) {
  const percent = showZoom(value);
  try { localStorage.setItem(crewZoomKey, percent); } catch { /* Not remembered: it still applies here. */ }
}
function mountZoom(select) {
  for (const percent of crewZooms) select.append(new Option(percent + ' %', String(percent)));
  select.value = String(Math.round(crewZoom * 100));
  select.onchange = () => setZoom(select.value);
}
let storedZoom;
try { storedZoom = localStorage.getItem(crewZoomKey); } catch { /* Blocked storage means the default. */ }
showZoom(storedZoom);
addEventListener('storage', event => { if (event.key === crewZoomKey || event.key === null) showZoom(event.newValue); });
// zoom:end
