
function duration(ms) {
  const seconds = Math.max(0, Math.floor(ms/1000));
  return Math.floor(seconds/60) + ' min ' + seconds%60 + ' s';
}
let improvementSignature = '';
// Four-step strip and number panels shared by the Etendo and project improvement views.
function howStrip() {
  const how = element('section', undefined, 'how');
  how.setAttribute('aria-label', 'Cómo funciona');
  for (const [index, [title, text]] of [['Detecta','Demoras, reintentos y trabajo repetido.'],['Propone','La mejora más chica que pueda servir.'],
    ['Verifica','La mide en el próximo ticket parecido.'],['Decide','La mantiene, la ajusta o la retira.']].entries()) {
    const step = element('div');
    step.append(element('span', String(index + 1), index < 2 ? 'n' : 'n soft'), element('b', title), element('span', text, 't'));
    how.append(step);
  }
  return how;
}
function statCell(value, label, tone) {
  const cell = element('div');
  cell.append(element('div', String(value), 'num' + (tone ? ' ' + tone : '')), element('div', label, 'lbl'));
  return cell;
}
function samplePanel(title, value) {
  const card = element('div', undefined, 'panel');
  const nums = element('div', undefined, 'nums');
  nums.append(statCell(value.runs, 'corridas'), statCell(value.hits, 'con la señal'), statCell(value.failures, 'fallos', value.failures ? 'down' : ''),
    statCell((value.seconds / 60).toLocaleString('es-AR', {maximumFractionDigits:1}), 'min de media'));
  const bar = element('div', undefined, 'bar');
  const fill = element('i');
  fill.style.width = (value.runs ? Math.round(100 * value.hits / value.runs) : 0) + '%';
  bar.append(fill);
  card.append(element('b', title), nums, bar, element('small', value.hits + ' de ' + value.runs + ' con esta señal · ' + duration(value.seconds*1000) + ' de media'));
  return card;
}
function renderProjectImprovements(box, plans, proposals) {
  box.replaceChildren(element('small', optimization.observedAt
    ? 'Última actividad observada · ' + clock.format(new Date(optimization.observedAt))
    : 'Sin actividad registrada.'), howStrip());
  const coverage = optimization.coverage;
  if (coverage) {
    const card = element('section', undefined, 'card');
    card.append(element('h2', 'Cobertura del registro reciente'),
      element('p', coverage.events + ' eventos en ' + coverage.sessions + ' sesiones · ' + coverage.completed + ' ejecuciones con inicio y cierre'),
      element('p', coverage.contextRuns + ' ejecuciones de contexto · ' + coverage.groupedRuns + ' con agente y operación · ' +
        coverage.largeOutputs + ' salidas de al menos ' + formatBytes(coverage.largeOutputBytes)),
      element('p', coverage.handoffs + ' traspasos con siguiente acción en la misma sesión · ' + coverage.pendingHandoffs +
        ' sesiones con un cierre aún sin acción posterior registrada'),
      element('small', 'Busco al menos dos salidas grandes por agente y operación, o dos traspasos de ' + coverage.handoffMinutes +
        ' minutos o más entre los mismos agentes. La espera se mide entre eventos registrados.'));
    box.append(card);
  }
  if (!plans.length) {
    const none = element('section', undefined, 'card');
    const head = element('div', undefined, 'card-head');
    head.append(mascot('coordinator', 56), element('p', 'Aún no hay evidencia de patrones repetidos en el registro reciente. Cuando el equipo repita una demora o un reintento, te propongo un cambio aquí.', 'muted'));
    none.append(head);
    box.append(none);
  }
  for (const plan of plans) {
    const card = element('article');
    const head = element('div', undefined, 'card-head');
    const agent = plan.key.split('/')[0];
    const text = element('div');
    const title = element('p');
    const labels = {candidate:'Pendiente de verificar',trial:'Prueba activa',review:'Requiere validar calidad',verified:'Verificada',
      withdrawn:'Retirada',expired:'Sin muestra suficiente',unverified:'Sin verificación'};
    title.append(element('h2', plan.title), ' ', element('span', labels[plan.status] ?? labels.candidate, 'pill warn'));
    text.append(title, element('p', plan.action));
    if (agent) head.append(mascot(agent, 56));
    head.append(text);
    card.append(head);
    if (plan.evidence) {
      const output = plan.kind === 'large-output';
      const handoff = plan.kind === 'handoff';
      const finding = output ? 'salidas de al menos ' + formatBytes(coverage.largeOutputBytes) :
        handoff ? 'traspasos de al menos ' + coverage.handoffMinutes + ' minutos' : 'ejecuciones con este patrón';
      card.append(element('p', plan.before.hits + ' de ' + plan.before.runs + ' · ' + finding));
      const list = element('ul', undefined, 'project-evidence');
      for (const row of plan.evidence) {
        const item = element('li');
        if (row.session) item.append(projectSessionLink(row.session), ' · ');
        if (output) {
          if (row.time) item.append(new Date(row.time).toLocaleString('es-AR'), ' · ');
          item.append(row.filter + ' · ' + formatBytes(row.raw) + ' originales · ' + formatBytes(row.sent) +
            ' entregados · ' + formatBytes(row.recovered) + ' recuperados');
        } else if (handoff) {
          item.append(row.completion + ' (' + new Date(row.from).toLocaleString('es-AR') + ') → ' +
            row.action + ' (' + new Date(row.to).toLocaleString('es-AR') + ') · ' +
            (row.elapsedMs / 1000).toLocaleString('es-AR') + ' s');
        } else {
          item.append(row.action + ' · ' + new Date(row.time).toLocaleString('es-AR') + ' · ' +
            (row.elapsedMs / 1000).toLocaleString('es-AR') + ' s' + (row.exit ? ' · exit=' + row.exit : ''));
        }
        list.append(item);
      }
      card.append(element('strong', 'Evidencia reciente'), list);
    } else {
      const compare = element('div', undefined, 'compare');
      compare.append(samplePanel('Antes', plan.before));
      if (plan.after?.runs) compare.append(samplePanel('Con el consejo', plan.after));
      card.append(compare);
    }
    if (plan.command) card.append(copyContextCommand(plan.command));
    if (plan.check) {
      const check = element('div', undefined, 'note');
      check.append(element('strong','Cómo verificar'), element('p',plan.check));
      card.append(check);
    }
    const foot = element('div', undefined, 'card-foot');
    foot.append('Alcance: ');
    for (const part of plan.key.split('/')) foot.append(element('span', part, 'pill line key'));
    if (plan.tickets.length) foot.append(' Sesiones: ');
    for (const session of plan.tickets) foot.append(projectSessionLink(session, 'session-link pill soft'));
    card.append(foot);
    box.append(card);
  }
  if (proposals.length) box.append(element('h2', 'Propuestas del equipo', 'sec-title'));
  for (const event of proposals.reverse()) {
    const card = element('article');
    const head = element('div', undefined, 'card-head');
    const link = element('a', event.session, 'session-link');
    link.href = '#' + new URLSearchParams({ticket:event.session});
    const who = element('strong', event.agent);
    const text = element('div');
    const byline = element('p');
    byline.append(who, ' · ', link);
    text.append(byline, element('p', event.text.slice(8)));
    head.append(mascot(event.agent, 40), text);
    card.append(head);
    box.append(card);
  }
}
function projectSessionLink(session, style = 'session-link') {
  const link = element('a', session, style);
  link.href = '#' + new URLSearchParams({view:'progress',ticket:session});
  return link;
}
function renderImprovements() {
  const plans = optimization.improvements ?? [];
  const proposals = all.filter(event=>event.type === 'message' && event.text.startsWith('IMPROVE '));
  const signature = JSON.stringify([plans,proposals,optimization.checkedAt,optimization.observedAt,optimization.coverage]);
  if (signature === improvementSignature) return;
  improvementSignature = signature;
  const box = document.querySelector('#improve');
  if (!etendo) return renderProjectImprovements(box,plans,proposals);
  box.replaceChildren(element('small',optimization.checkedAt ? 'Última evaluación · ' + clock.format(new Date(optimization.checkedAt)) : 'Esperando la primera evaluación'));
  box.append(howStrip());
  const labels = {trial:'Prueba activa',review:'Requiere validar calidad',withdrawn:'Retirada',expired:'Sin muestra suficiente',
    unverified:'Medición anterior sin repositorio verificado'};
  const tones = {trial:'soft', review:'warn'};
  if (!plans.length) {
    const none = element('section', undefined, 'card');
    none.append(element('p','Sin patrones repetidos en las etapas observadas.', 'muted'));
    box.append(none);
  }
  for (const plan of plans) {
    const card = element('article');
    const head = element('div', undefined, 'card-head');
    const agent = plan.key.split('/')[0];
    const text = element('div');
    const title = element('p');
    title.append(element('h2', plan.title), ' ', element('span', labels[plan.status], 'pill ' + (tones[plan.status] ?? '')));
    text.append(title, element('p', plan.action));
    if (agent) head.append(mascot(agent, 56));
    head.append(text);
    card.append(head);
    if (plan.status !== 'unverified') {
      const compare = element('div', undefined, 'compare');
      compare.append(samplePanel('Antes', plan.before));
      if (plan.after.runs) compare.append(samplePanel('Con el consejo', plan.after));
      else compare.append(element('div', 'Sin ejecuciones comparables con el consejo.', 'panel dashed'));
      card.append(compare);
    }
    if (plan.status === 'trial') card.append(element('small','Se evalúa tras 3 ejecuciones con el consejo. Se retira si la señal no disminuye o aumenta la tasa de fallos.'));
    if (plan.status === 'review') card.append(element('small','Verificar el resultado de las tareas y la cobertura antes de adoptar la mejora.'));
    const foot = element('div', undefined, 'card-foot');
    foot.append('Alcance: ', element('span', plan.key.split('/').join(' · '), 'key'));
    for (const ticket of plan.tickets) {
      const link = element('a',ticket,'session-link');
      link.href = '#view=progress&ticket=' + ticket;
      foot.append(' ',link);
    }
    card.append(foot);
    box.append(card);
  }
  if (proposals.length) box.append(element('h2','Propuestas del equipo', 'sec-title'));
  for (const event of proposals.reverse()) {
    const card = element('article');
    const head = element('div', undefined, 'card-head');
    const text = element('div');
    text.append(element('strong',event.agent + ' · ' + event.session),element('p',event.text.slice(8)));
    head.append(mascot(event.agent, 40), text);
    card.append(head);
    box.append(card);
  }
}
function statusLabel(label, tone, className = 'pill sm') {
  const badge = element('span',undefined,className + (tone === 'live' ? ' status-live' : ' ' + tone));
  if (tone === 'live') badge.append(element('span',undefined,'dot live'));
  badge.append(label);
  return badge;
}

function activityStamp(step) {
  return !step?.end && !step?.live && step?.lastActivity ? 'Última actividad · ' + formatTime(step.lastActivity) : '';
}

// Indexed once per payload, which replaces `flows`. Session IDs are unique, so no ticket is needed.
function stageOf(sessionId) {
  if (stageIndex.flows !== flows) stageIndex = {flows, results:stageResults((flows ?? []).flatMap(run => run.timeline ?? []))};
  return stageIndex.results.get(sessionId) ?? '';
}
// A probable conversation link proves nothing about the stage of a run.
const stepStage = step => stageOf(step.exact ? step.conversationId : undefined);

function renderProgress() {
  const box = document.querySelector('#progress');
  const open = new Set([...box.querySelectorAll('details[open]')].map(node=>node.id));
  box.replaceChildren();
  const groups = new Map();
  for (const ticket of progressData) {
    if (!sessionMatches(ticket.session)) continue;
    const key = taskKey(ticket.session);
    if (!groups.has(key)) groups.set(key,{session:key,steps:[],blocked:[],conversations:[]});
    const group = groups.get(key);
    const source = row => ({...row,session:ticket.session});
    group.steps.push(...ticket.steps.map(source));
    group.blocked.push(...ticket.blocked.map(source));
    group.conversations.push(...(ticket.conversations ?? []).map(source));
  }
  const tickets = [...groups.values()];
  for (const ticket of tickets) ticket.steps.sort((a,b) => a.start - b.start);
  if (selected) {
    const back = element('a','Ver todas las tareas','session-link');
    back.href = '#view=progress';
    box.append(back);
  }
  if (!tickets.length) {
    const none = element('section', undefined, 'card');
    none.append(element('p','Todavía no hay ejecuciones en el registro reciente. Cuando el equipo arranque un ticket, vas a ver los pasos aquí.', 'muted'));
    box.append(none);
  }
  for (const ticket of tickets) {
    const card = element('article');
    const chat = element('a',ticket.session,'session-link');
    chat.href = '#ticket=' + ticket.session;
    const heading = element('h2');
    heading.append(chat);
    const active = ticket.steps.filter(step=>step.live);
    const unknown = ticket.steps.filter(step=>!step.end && !step.live);
    const ended = ticket.steps.filter(step=>step.end);
    const interruptions = ended.filter(step=>step.exit === '143').length;
    const failures = ended.filter(step=>step.failed).length - interruptions;
    const overlaps = ticket.steps.filter(step=>step.overlap.length).length;
    const retries = ticket.steps.filter(step=>step.retry).length;
    const head = element('div', undefined, 'ticket-head');
    const involved = [...new Set([...ticket.steps.map(step => step.agent), ...(ticket.conversations ?? []).map(conversation => conversation.agent)].filter(Boolean))];
    const stack = element('span', undefined, 'mascot-stack');
    for (const name of involved.slice(0, 4)) {
      const face = element('span', undefined, 'face');
      face.title = roleLabel(name);
      face.append(mascot(name, 26));
      stack.append(face);
    }
    if (involved.length > 4) stack.append(element('span', '+' + (involved.length - 4), 'more'));
    if (involved.length) head.append(stack);
    head.append(heading,
      active.length ? statusLabel('En curso','live') : unknown.length ? element('span','Estado sin confirmar','pill')
        : failures > 0 ? element('span','Con fallas','pill down')
        : ended.length ? element('span','Con cierre registrado','pill ok') : element('span','Conversaciones registradas','pill'));
    const counters = element('span', undefined, 'ticket-meta');
    const incidents = [['Estado sin confirmar',unknown.length],['Interrupciones',interruptions,'down'],['Otros fallos',failures,'down'],
      ['Solapamientos',overlaps],['Reintentos',retries],['Duplicados evitados',ticket.blocked.length]].filter(([, count]) => count > 0);
    for (const [label, count, tone] of incidents) counters.append(element('span', label + ': ' + count, 'pill sm ' + (tone ?? '')));
    if (!incidents.length) counters.append(element('span', 'Sin incidencias', 'pill sm'));
    head.append(counters);
    card.append(head);
    const history = element('details');
    history.id = 'history-' + ticket.session;
    history.open = open.has(history.id);
    history.append(element('summary', 'Historial de etapas · ' + ended.length));
    const running = element('div', undefined, 'steps');
    const finished = element('div', undefined, 'steps');
    for (const step of [...ticket.steps].reverse()) {
      const elapsed = (step.end ?? (step.live ? Date.now() : step.lastActivity ?? step.start)) - step.start;
      const long = elapsed >= 15*60000;
      const alerts = [];
      if (step.overlap.length) alerts.push('Coincidió con ' + step.overlap.join(', '));
      if (step.retry) alerts.push('Reintento tras fallo sin commit o publicación registrados entre ambos');
      if (long) alerts.push('Superó 15 min');
      const [status,tone] = executionState(step,stepStage(step));
      const row = element('div',undefined,'step' + (alerts.length || step.failed ? ' warn' : step.live ? ' busy' : '') + (step.failed ? ' failed' : ''));
      const top = element('div', undefined, 'step-top');
      const who = element('div');
      const agent = step.agent || 'Sin agente';
      who.append(element('strong', etendo ? step.action : roleLabel(agent)),
        element('small', [sharedTask(ticket.session) && step.session,etendo ? agent : step.action].filter(Boolean).join(' · ')));
      top.append(mascot(step.agent || 'Agente', 30), who);
      const foot = element('div', undefined, 'step-foot');
      const elapsedText = element('span',duration(elapsed),'dur');
      if (step.live) elapsedText.dataset.started = step.start;
      if (tone !== 'live') foot.append(element('span',undefined,'dot ' + tone));
      foot.append(statusLabel(status,tone,'res'));
      if (step.live || step.end) foot.append(elapsedText);
      row.append(top, foot);
      if (step.conversationId) {
        const link = element('a', step.exact ? 'Conversación' : 'Conversación probable','session-link');
        link.href = '#' + new URLSearchParams({ticket:ticket.session,session:step.conversationId});
        if (!etendo) link.setAttribute('aria-label', 'Abrir conversación de ' + roleLabel(step.agent));
        row.append(link);
      }
      const source = step.local ? 'Proceso local' : step.conversationId ? '' : 'Sin sesión vinculada';
      row.append(element('small',[!etendo && step.provider, !etendo && step.model !== 'unknown' && step.model,
        activityStamp(step) || clock.format(new Date(step.start)), source,
        step.exit && 'exit=' + step.exit].filter(Boolean).join(' · ')));
      if (alerts.length) row.append(element('div',alerts.join(' · '),'step-alert'));
      if (step.end) finished.append(row);
      else running.append(row);
    }
    if (running.childElementCount) card.append(running);
    history.append(finished);
    for (const block of ticket.blocked) history.append(element('p',
      (etendo ? [block.action, 'Duplicado evitado'] : [roleLabel(block.agent), 'Duplicado evitado', block.action])
        .concat(clock.format(new Date(block.time))).join(' · '), 'muted'));
    if (!active.length && !unknown.length && ended.length) {
      const last = ended.sort((a,b)=>b.end-a.end)[0];
      card.append(element('p','Último cierre registrado · ' + (etendo ? last.action : roleLabel(last.agent)), 'muted'));
    }
    const conversations = element('div', undefined, 'steps');
    for (const conversation of ticket.conversations ?? []) {
      const label = roleLabel(conversation.agent);
      const row = element('div', undefined, 'step');
      const top = element('div', undefined, 'step-top');
      const who = element('div');
      who.append(element('strong', label), element('small', [sharedTask(ticket.session) && conversation.session,conversation.provider].filter(Boolean).join(' · ')));
      top.append(mascot(conversation.agent, 30), who);
      const link = element('a','Conversación','session-link');
      link.href = '#' + new URLSearchParams({ticket:ticket.session,session:conversation.id});
      link.setAttribute('aria-label', 'Abrir conversación de ' + label);
      row.append(top, link, element('small', formatTime(conversation.start)));
      conversations.append(row);
    }
    if (conversations.childElementCount) card.append(conversations);
    card.append(history);
    box.append(card);
  }
}
setInterval(() => {
  if (!progressView()) return;
  for (const node of document.querySelectorAll('#progress [data-started]')) {
    const elapsed = Date.now() - Number(node.dataset.started);
    if (elapsed >= 900000 && !node.closest('.step').classList.contains('warn')) { renderProgress(); return; }
    node.textContent = duration(elapsed);
  }
},1000);
