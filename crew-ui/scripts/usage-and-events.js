
const number = new Intl.NumberFormat('es');
const tokens = value => Number.isFinite(value) ? number.format(value) : 'desconocido';
function table(rows) {
  const node = element('table');
  node.append(...rows.map((row, index) => {
    const tr = element('tr');
    tr.append(...row.map(cell => element(index ? 'td' : 'th', cell)));
    return tr;
  }));
  return node;
}
// Sums what is known; a missing value is reported instead of being read as zero.
function scopeSum(list, key) {
  const known = list.map(u => u?.[key]).filter(Number.isFinite);
  if (!known.length) return 'desconocido';
  const missing = list.length - known.length;
  return number.format(known.reduce((a,b) => a + b, 0)) + (missing ? ' (parcial: ' + missing + ' sin dato)' : '');
}
const columns = [['input','Entrada'],['cacheRead','Caché leída'],['cacheWrite','Caché escrita'],['output','Salida'],['thinking','Razonamiento (ya en salida)'],['total','Total']];
let usageSignature = '';
function renderUsage(activeId, ordered) {
  const box = document.querySelector('#usage');
  const current = usage[activeId];
  const allUsage = ordered.map(session => usage[session.id]);
  const list = allUsage.filter(Boolean);
  document.querySelector('#total').textContent = 'Tokens · ' + (allUsage.length ? scopeSum(allUsage, 'total') : 'sin datos')
    + ' · ' + (selected || 'sesiones visibles');
  const signature = JSON.stringify([activeId, current, list, selected, limits]);
  if (signature === usageSignature) return;
  usageSignature = signature;
  rebuildMenuBox(box, () => buildUsage(box, current, list));
}
function buildUsage(box, current, list) {
  box.hidden = !current && !limits.length;
  box.replaceChildren();
  if (!current && !limits.length) return;
  if (limits.length) {
    const quota = element('details');
    quota.dataset.section = 'quota';
    quota.append(element('summary', 'Cuota Codex · última lectura registrada'));
    for (const limit of limits) {
      quota.append(element('p', limit.bucket + ' · leído ' + clock.format(new Date(limit.time))));
      for (const w of limit.windows) {
        const reset = w.resetsAt === null ? '' : ' · reinicia ' + clock.format(new Date(w.resetsAt * 1000));
        quota.append(element('p', number.format(w.used) + '% usado · ventana de ' + w.minutes + ' min' + reset));
      }
    }
    quota.append(element('p', 'Cuota de la cuenta, no del ticket. Claude: cuota no disponible en el registro local.'));
    box.append(quota);
  }
  if (!current) return;
  const details = element('details');
  details.dataset.section = 'tokens';
  details.append(element('summary', 'Tokens · ' + current.provider + ' · total de la conversación: ' + tokens(current.total)));
  details.append(table([['Concepto','Conversación'], ...columns.map(([key,label]) =>
    [key === 'input' && current.provider === 'Codex' ? 'Entrada (incluye caché)' : key === 'input' ? 'Entrada (sin caché)' : label, tokens(current[key])])]));
  details.append(element('p', current.provider === 'Codex'
    ? 'Último acumulado informado por Codex. La caché ya está dentro de la entrada y el razonamiento dentro de la salida.'
    : 'Suma por respuesta de la API. Total = entrada + caché leída + caché escrita + salida.'));
  if (Number.isFinite(current.subagents)) details.append(element('p', 'Incluye subagentes de la sesión: ' + tokens(current.subagents) + ' tokens.'));
  if (current.inherited) details.append(element('p', current.inherited + ' respuestas heredadas de otra conversación no se vuelven a contar.'));
  if (current.partial) details.append(element('p', 'Registro muy grande: solo se leyó su parte final, los totales pueden ser menores a los reales.'));
  const providers = [...new Set(list.map(u => u.provider))].sort();
  details.append(element('p', 'Totales de las conversaciones visibles (' + (selected || 'todas las sesiones') + ', registros recientes):'));
  details.append(table([['Proveedor','Conversaciones',...columns.map(c => c[1])], ...providers.map(provider => {
    const group = list.filter(u => u.provider === provider);
    return [provider, String(group.length), ...columns.map(([key]) => scopeSum(group, key))];
  })]));
  if (providers.length > 1) details.append(element('p', 'Total combinado: ' + scopeSum(list, 'total') + '. Los desgloses de entrada no son comparables entre proveedores.'));
  box.append(details);
}
let instructionsSignature = '';
function renderInstructions(active) {
  document.querySelector('#info-hint').hidden = !!active;
  const box = document.querySelector('#instructions');
  const info = instructions[active?.id];
  const role = info?.role ?? null;
  const roleFile = role && Object.hasOwn(files.roles, role) ? files.roles[role] : null;
  const signature = JSON.stringify([active?.id, info, roleFile, files.purpose]);
  if (signature === instructionsSignature) return;
  instructionsSignature = signature;
  rebuildMenuBox(box, () => buildInstructions(box, active, info, role, roleFile));
}
function buildInstructions(box, active, info, role, roleFile) {
  box.hidden = !active;
  box.replaceChildren();
  if (!active) return;
  const details = element('details');
  details.dataset.section = 'instructions';
  details.append(element('summary', 'Instrucciones de Crew · ' + (role ? 'rol ' + roleLabel(role) : 'sin rol identificado')));
  const block = (title, note, text) => {
    details.append(element('h3', title), element('p', note));
    if (text === null) return;
    const body = element('div', undefined, 'markdown');
    body.append(...parseMarkdown(text).map(buildMarkdown));
    details.append(body);
  };
  const when = value => Number.isNaN(Date.parse(value)) ? value : clock.format(new Date(value));
  const changed = file => Date.parse(file.modified) > Date.parse(active.started)
    ? ' Se modificó después de iniciar la sesión: puede diferir de lo que se usó.'
    : ' No hay copia registrada de lo que la sesión leyó.';
  block('Real · primer encargo registrado en la sesión',
    info?.recorded ? 'Mensaje de usuario grabado en el registro local el ' + when(info.recorded.time) + '.' : 'No disponible: el registro no conserva el primer mensaje.',
    info?.recorded?.text ?? null);
  block('Actual · definición del rol' + (roleFile ? ' (.crew/agents/' + role + '.md)' : ''),
    roleFile ? 'Archivo en disco, modificado el ' + when(roleFile.modified) + '.' + changed(roleFile)
        + (etendo ? ' El vínculo sesión–rol proviene del inicio registrado.' : ' El vínculo sesión–rol proviene del hilo registrado por Crew.')
      : role ? 'No disponible: no existe .crew/agents/' + role + '.md.' : 'No disponible: ningún rol de Crew quedó vinculado a esta sesión.',
    roleFile?.text ?? null);
  block('Actual · propósito del proyecto (.crew/purpose.md)',
    files.purpose ? 'Archivo en disco, común a todas las sesiones.' + changed(files.purpose) : 'No disponible.',
    files.purpose?.text ?? null);
  details.append(element('p', 'Los mensajes de sistema o del proveedor y el razonamiento nunca se muestran.'));
  box.append(details);
}
// `special` may give the element of a node that is shown another way.
function buildMarkdown(node, special) {
  const other = typeof special === 'function' ? special(node) : undefined;
  if (other) return other;
  if (typeof node === 'string') return document.createTextNode(node);
  const [tag, attributes, children] = node;
  const result = document.createElement(tag);
  if (tag === 'a' && /^https?:\/\//.test(attributes.href)) {
    result.href = attributes.href;
    result.title = attributes.href;
    result.target = '_blank';
    result.rel = 'noopener noreferrer';
  }
  if (tag === 'ol' && attributes.start) result.start = Number(attributes.start);
  result.append(...children.map(child => buildMarkdown(child, special)));
  return result;
}
const statusLabels = {ok:'Correcto', error:'Falló', pending:'Sin resultado todavía', running:'En ejecución', aborted:'Interrumpido', unknown:'Resultado sin estado'};
function toolGroupTitle(summary,title,stats,calls) {
  const failures = calls.filter(call => call.status === 'error').length;
  summary.replaceChildren(element('strong',title));
  if (stats) summary.append(element('span',stats,'tool-stats'));
  if (failures) summary.append(element('span',failures + (failures === 1 ? ' error' : ' errores'),'tool-errors'));
}
function toolCard({name,status,crew,preview,elapsed,since,when,agent}) {
  if (!Object.hasOwn(statusLabels,status)) status = 'unknown';
  const entry = element('details',undefined,'activity tool ' + status + (crew ? ' crew' : ''));
  const summary = element('summary');
  const title = name || 'Herramienta';
  const short = title.replace(/^mcp__[^_]+__/,'');
  summary.append(element('strong',short),element('span',statusLabels[status],'badge'));
  if (crew) summary.append(element('span','.crew','crew-badge'));
  if (elapsed || since) {
    const clock = element('span',elapsed || chatDuration(Math.max(0,Date.now()-since)),'tool-clock');
    if (since) clock.dataset.since = since;
    summary.append(clock);
  }
  const detail = [agent,when,preview].filter(Boolean).join(' · ');
  if (detail) summary.append(element('span',detail,'tool-preview'));
  entry.append(summary);
  if (short !== title) entry.append(element('code',title));
  return entry;
}
function renderTool(e, when) {
  const entry = toolCard({name:e.action,status:e.status,crew:e.crew,agent:roleLabel(e.agent),when,
    elapsed:chatDuration(e.durationMs),preview:e.title});
  entry.append(element('small', [e.provider, e.callId && 'ID de llamada ' + e.callId].filter(Boolean).join(' · ')));
  if (e.title) entry.append(element('p',e.title));
  if (e.crew) {
    const list = element('ul');
    list.append(...e.crew.map(path => element('li', path)));
    entry.append(element('h4', 'Archivos .crew referenciados'), list);
  }
  entry.append(element('h4', 'Entrada'), element('pre', e.input || '(vacía)'),
    element('h4', 'Resultado'), element('pre', e.output === null ? '(sin resultado registrado)' : e.output || '(vacío)'));
  return entry;
}

function bundleTools(events) {
  const records = [];
  for (const event of events) {
    if (event.type !== 'tool') {
      records.push(event);
    } else if (records.at(-1)?.type === 'tool-batch') {
      records.at(-1).calls.push(event);
    } else {
      records.push({type:'tool-batch', session:event.session, sessionId:event.sessionId, callId:event.callId, calls:[event]});
    }
  }
  return records;
}

const toolBatches = new WeakMap();
function renderNativeRecord(record, existing) {
  if (record.type === 'factory-evidence') {
    if (record.check) return renderFactoryCheck(record.check,existing);
    if (!record.technical) return messageBody(record.text);
    const details = element('details',undefined,'tool-batch');
    const summary = element('summary','Registro técnico');
    summary.prepend(gearMascot(16),' ');
    const block = element('pre');
    block.append(element('code',record.technical.join('\n')));
    details.append(summary,block);
    return details;
  }
  if (record.type === 'human-decision') return globalThis.crewDecisionHistory.render(record.row);
  if (record.type !== 'tool-batch') return renderEvent(record);
  const node = existing ?? element('details',undefined,'tool-batch tool-group');
  if (!existing) {
    node.append(element('summary'),element('div'));
    toolBatches.set(node,new Map());
  }
  const [summary,body] = node.children;
  const count = record.calls.length;
  const names = [...new Set(record.calls.map(call => call.action).filter(Boolean))];
  toolGroupTitle(summary,count === 1 ? '1 llamada a una herramienta' : count + ' llamadas a herramientas',
    names.slice(0,3).join(' · ') + (names.length > 3 ? ' · +' + (names.length - 3) : ''),record.calls);
  sync(body, record.calls, toolBatches.get(node),'');
  return node;
}

function renderFactoryCheck(check, existing) {
  const card = element('article',undefined,'factory-check');
  const status = {running:'En ejecución',passed:'Aprobado',failed:'Falló',unconfirmed:'Sin resultado registrado'};
  const head = element('header');
  head.append(gearMascot(16),element('strong',status[check.status]),element('code',check.name));
  card.dataset.status = check.status;
  const meta = element('small',[
    'Ejecuta Crew Factory', 'Configurado por el proyecto en .crew/factory.json',
    check.time && 'Inicio ' + formatTime(check.time), check.end && 'Fin ' + formatTime(check.end),
    Number.isInteger(check.exitCode) && 'Código ' + check.exitCode,
  ].filter(Boolean).join(' · '));
  const details = element('details',undefined,'tool-batch');
  details.open = existing?.querySelector('details')?.open ?? false;
  const command = element('pre');
  command.append(element('code',check.command));
  details.append(element('summary','Ver comando configurado'),command);
  card.append(head,meta,details);
  if (check.failures || check.outputTail) {
    const output = factoryCheckOutput(check,element,check.time);
    const tail = output.find(node => node.className === 'check-tail');
    if (tail) tail.open = existing?.querySelector('details.check-tail')?.open ?? false;
    card.append(...output);
  }
  return card;
}

function renderLogEvidence(event) {
  const entry = element('details',undefined,'activity');
  const label = event.text.startsWith('FAIL') ? 'La ejecución falló' : event.text.startsWith('END')
    ? 'Terminó' : 'Ejecución registrada';
  entry.append(element('summary',[roleLabel(event.agent),label,formatTime(event.time)].join(' · ')),
    element('pre',event.action + '\n' + event.text));
  return entry;
}

function messageBody(text) {
  const body = element('div', undefined, 'markdown');
  body.append(...parseMarkdown(text).map(buildMarkdown));
  return body;
}

// Notices written by code, not by an agent: a compact muted row, never a chat bubble.
function renderSystemRow(event) {
  const row = element('article',undefined,'system-row');
  const copy = element('div',undefined,'system-copy');
  const meta = element('div',undefined,'meta');
  meta.append(element('strong',roleLabel(event.agent)),
    element('small',[(!selected || sharedTask(selected)) && event.session,formatTime(event.time)].filter(Boolean).join(' · ')));
  copy.append(meta,messageBody(event.text));
  row.append(mascot(event.agent,20),copy);
  return row;
}

// Open assignments live outside the nodes, so a redraw keeps them open.
const expandedAssignments = new Set();
// The collapsed text of an assignment, or nothing when it would not leave anything out.
function assignmentSummary(text) {
  const plain = plainText(text), source = plain || text;
  const summary = excerpt(source,320);
  const cut = summary !== excerpt(source,Infinity);
  if (cut) return summary;
  // Plain text skips code blocks: say so when the rest fits.
  return plain && /```[\s\S]*?```/.test(text) ? summary + '…' : '';
}
function assignmentParts(event, summary) {
  const key = recordKey(event);
  const body = element('div',undefined,'markdown');
  const toggle = element('button',undefined,'pill sm ghost');
  toggle.type = 'button';
  const paint = () => {
    const open = expandedAssignments.has(key);
    toggle.textContent = open ? 'Ver menos' : 'Ver encargo completo';
    toggle.setAttribute('aria-expanded',String(open));
    body.replaceChildren(...(open ? parseMarkdown(event.text).map(buildMarkdown) : [element('p',summary)]));
  };
  toggle.onclick = () => {
    const closing = expandedAssignments.delete(key);
    if (!closing) expandedAssignments.add(key);
    paint();
    // Collapsing a long text would otherwise leave the reader far below it.
    if (closing) toggle.scrollIntoView?.({block:'nearest'});
  };
  paint();
  return [body,toggle];
}

function renderEvent(event) {
  const when = formatTime(event.time);
  if (event.type === 'tool') return renderTool(event,when);
  if (event.type !== 'message') return renderLogEvidence(event);
  if (isAutopilot(event.agent)) return renderSystemRow(event);
  const user = event.agent === 'Usuario';
  const entry = element('article',undefined,'message' + (user ? ' user' : isSupervisor(event.agent) ? ' lead-message' : '') + (event.continued ? ' continued' : ''));
  const bubble = element('div',undefined,'bubble');
  const meta = element('div',undefined,'meta');
  const summary = event.assignment ? assignmentSummary(event.text) : '';
  if (!event.continued) meta.append(element('strong',roleLabel(event.agent)));
  meta.append(element('small',[(!selected || sharedTask(selected)) && event.session,when].filter(Boolean).join(' · ')));
  bubble.append(meta,...(summary ? assignmentParts(event,summary) : [messageBody(event.text)]));
  entry.append(...(user || event.continued ? [bubble] : [mascot(event.agent,32),bubble]));
  return entry;
}
