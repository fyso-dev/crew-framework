function element(tag, text, css) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (css) node.className = css;
  return node;
}
const projectRoles = new Map([['developer','Desarrollador'],['reviewer','Revisor'],['supervisor','Supervisor'],['qa','QA'],['autopilot','Piloto automático']]);
const roleLabel = agent => projectRoles.get(agent?.toLowerCase()) ?? agent;
// Mascot body paths adapted from OpenMausBot (Apache-2.0), see crew-ui/OPENMAUSBOT-LICENSE
// Each body is [path, fit transform, face x, face y].
const MASCOT_BODIES = {
  circle: ['M200 100C200 155.22847 155.22847 200 100 200C44.77153 200 0 155.22847 0 100C0 44.77153 44.77153 0 100 0C155.22847 0 200 44.77153 200 100Z', 'translate(0 0) scale(1.142705)', 113.82, 110.27],
  squircle: ['M50 0C83.33333 0 116.66667 0 150 0C177.61424 0 200 22.38576 200 50C200 83.33333 200 116.66667 200 150C200 177.61424 177.61424 200 150 200C116.66667 200 83.33333 200 50 200C22.38576 200 0 177.61424 0 150C0 116.66667 0 83.33333 0 50C0 22.38576 22.38576 0 50 0Z', 'translate(0 0) scale(1.142705)', 111.78, 111.79],
  capsule: ['M100 0C141.42136 0 175 33.57864 175 75C175 91.66667 175 108.33333 175 125C175 166.42136 141.42136 200 100 200C58.57864 200 25 166.42136 25 125C25 108.33333 25 91.66667 25 75C25 33.57864 58.57864 0 100 0Z', 'translate(0 0) scale(1.142705)', 113.82, 131.68],
  hexagon: ['M94.90777 4.94C98.30259 2.98 101.69741 2.98 105.09223 4.94C129.98757 19.31333 154.88292 33.68667 179.77826 48.06C183.17308 50.02 184.87049 52.96 184.87049 56.88C184.87049 85.62667 184.87049 114.37333 184.87049 143.12C184.87049 147.04 183.17308 149.98 179.77826 151.94C154.88292 166.31333 129.98757 180.68667 105.09223 195.06C101.69741 197.02 98.30259 197.02 94.90777 195.06C70.01243 180.68667 45.11708 166.31333 20.22174 151.94C16.82692 149.98 15.12951 147.04 15.12951 143.12C15.12951 114.37333 15.12951 85.62667 15.12951 56.88C15.12951 52.96 16.82692 50.02 20.22174 48.06C45.11708 33.68667 70.01243 19.31333 94.90777 4.94Z', 'translate(-4.1077 -4.1077) scale(1.183782)', 112.26, 110.7],
  drop: ['M100 3C160.84 78.2235 178 103.298 178 119C178 162.07821 143.07821 197 100 197C56.92179 197 22 162.07821 22 119C22 103.298 39.16 78.2235 100 3Z', 'translate(-3.5341 -3.5341) scale(1.178046)', 112.47, 138.8],
  shield: ['M57.25 38.475C85.75 12.825 114.25 12.825 142.75 38.475C153.89667 76.64167 165.04333 114.80833 176.19 152.975C188.73 184.325 179.325 200 147.975 200C115.99167 200 84.00833 200 52.025 200C20.675 200 11.27 184.325 23.81 152.975C34.95667 114.80833 46.10333 76.64167 57.25 38.475Z', 'translate(-12.1611 -24.3222) scale(1.264316)', 112.38, 170.61]
};
const MASCOT_COLORS = {green:'#009957', blue:'#377FE6', red:'#D94B52', orange:'#E78531', purple:'#8057C8', cyan:'#0EA5C6', pink:'#D84F8B', yellow:'#D8A729', teal:'#01A492', coral:'#E5634E'};
const MASCOT_SILVER = '#A8ADB4';
const MASCOT_AGENTS = {alex:['squircle','purple'], developer:['circle','blue'], supervisor:['hexagon','coral'], reviewer:['shield','teal'], workflow:['hexagon','teal'], 'schema-forge-developer':['capsule','orange'],
  qa:['circle','pink'], 'token-saver':['capsule','yellow'], coordinator:['drop','orange'], documentarian:['drop','cyan'], 'tenant-fixer':['shield','coral'], EtendoAgent:['shield','green']};
const SVG_NS = 'http://www.w3.org/2000/svg';
let mascotCount = 0;
function mascotMix(hex, to, amount) {
  const value = parseInt(hex.slice(1), 16);
  return '#' + [value >> 16, (value >> 8) & 255, value & 255].map(channel => Math.round(channel + (to - channel) * amount).toString(16).padStart(2, '0')).join('');
}
function mascotLook(name) {
  if (Object.hasOwn(MASCOT_AGENTS, name)) return MASCOT_AGENTS[name];
  let hash = 2166136261;
  for (const char of name) hash = Math.imul(hash ^ char.codePointAt(0), 16777619) >>> 0;
  const bodies = Object.keys(MASCOT_BODIES), colors = Object.keys(MASCOT_COLORS);
  return [bodies[hash % bodies.length], colors[(hash >>> 8) % colors.length]];
}
function svgNode(tag, attributes, children = []) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  node.append(...children);
  return node;
}
// The autopilot is code, not an agent: a gray gear with no face. Eight teeth around a centered hole.
function gearPath() {
  const point = (degrees, radius) => (114.27 + radius * Math.cos(degrees * Math.PI / 180)).toFixed(2) + ' ' + (114.27 + radius * Math.sin(degrees * Math.PI / 180)).toFixed(2);
  const outline = [];
  for (let tooth = 0; tooth < 8; tooth++) {
    const at = tooth * 45;
    outline.push([at - 11, 78], [at - 7, 104], [at + 7, 104], [at + 11, 78], [at + 22.5, 78]);
  }
  const hole = 'M' + point(0, 32) + ['A32 32 0 1 0 ' + point(180, 32), 'A32 32 0 1 0 ' + point(0, 32)].join(' ') + 'Z';
  return 'M' + outline.map(([degrees, radius]) => point(degrees, radius)).join(' L') + ' Z ' + hole;
}
function gearMascot(size) {
  const id = 'mascot-' + (++mascotCount);
  const gradient = svgNode('linearGradient', {id, x1:'1', y1:'0', x2:'0', y2:'1'}, [
    svgNode('stop', {offset:'0%', 'stop-color':mascotMix(MASCOT_SILVER, 255, 0.55)}),
    svgNode('stop', {offset:'55%', 'stop-color':MASCOT_SILVER}),
    svgNode('stop', {offset:'100%', 'stop-color':mascotMix(MASCOT_SILVER, 0, 0.42)}),
  ]);
  return svgNode('svg', {width:String(size), height:String(size), viewBox:'-15 -15 258.541 258.541', role:'img', 'aria-label':roleLabel('autopilot'), class:'mascot'}, [
    svgNode('defs', {}, [gradient]),
    svgNode('path', {d:gearPath(), 'fill-rule':'evenodd', fill:'url(#' + id + ')'}),
  ]);
}
// Agent avatar built only with DOM APIs. The look depends on the name, so an agent keeps its face everywhere.
// dormant paints it silver.
function mascot(name, size = 32, dormant = false) {
  const label = String(name || 'Agente');
  if (isAutopilot(label)) return gearMascot(size);
  const [body, color] = mascotLook(label);
  const [path, fit, faceX, faceY] = MASCOT_BODIES[body];
  const tint = dormant ? MASCOT_SILVER : MASCOT_COLORS[color];
  const id = 'mascot-' + (++mascotCount);
  const gradient = svgNode('linearGradient', {id, x1:'1', y1:'0', x2:'0', y2:'1'}, [
    svgNode('stop', {offset:'0%', 'stop-color':mascotMix(tint, 255, 0.55)}),
    svgNode('stop', {offset:'55%', 'stop-color':tint}),
    svgNode('stop', {offset:'100%', 'stop-color':mascotMix(tint, 0, 0.42)}),
  ]);
  const face = svgNode('g', {transform:'translate(' + faceX + ' ' + faceY + ') scale(0.791)', fill:'#ffffff'}, [
    svgNode('rect', {x:'-37', y:'-28', width:'20', height:'47', rx:'10'}),
    svgNode('rect', {x:'17', y:'-28', width:'20', height:'47', rx:'10'}),
    svgNode('path', {d:'M-13 30 Q0 42 13 30', fill:'none', stroke:'#ffffff', 'stroke-width':'7', 'stroke-linecap':'round'}),
  ]);
  const svg = svgNode('svg', {width:String(size), height:String(size), viewBox:'-15 -15 258.541 258.541', role:'img', 'aria-label':roleLabel(label), class:'mascot'}, [
    svgNode('defs', {}, [gradient]),
    svgNode('path', {transform:fit, d:path, fill:'url(#' + id + ')'}),
    face,
  ]);
  return svg;
}
function icon(paths, size = 16) {
  return svgNode('svg', {width:String(size), height:String(size), viewBox:'0 0 24 24', fill:'none', stroke:'currentColor', 'stroke-width':'2.4', 'stroke-linecap':'round', 'aria-hidden':'true'},
    paths.map(d => svgNode('path', {d})));
}
// Keeps existing nodes across live updates so open details, focus and selection survive.
const cache = {timeline:new Map(), native:new Map(), evidence:new Map()};
function sync(container, events, nodes, emptyText, draw = renderEvent, identify = recordKey) {
  const used = new Set(), seen = new Map();
  const wanted = events.map(e => {
    const base = identify(e);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    const key = base + '#' + n, signature = JSON.stringify(e) + selected;
    let entry = nodes.get(key);
    if (entry?.signature !== signature) {
      const node = draw(e, entry?.node);
      if (entry?.node.open) node.open = true;
      entry = {signature, node};
      nodes.set(key, entry);
    }
    used.add(key);
    return entry.node;
  });
  for (const key of nodes.keys()) if (!used.has(key)) nodes.delete(key);
  if (!wanted.length && emptyText) wanted.push(element('p', emptyText, 'empty'));
  wanted.forEach((node, index) => {
    if (container.children[index] !== node) container.insertBefore(node, container.children[index] ?? null);
  });
  while (container.children.length > wanted.length) container.lastElementChild.remove();
}
