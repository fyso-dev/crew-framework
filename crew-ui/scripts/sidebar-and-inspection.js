
/** One row as data, so the lists are only rebuilt when what they show changes. */
function sidebarRow(key,status,run,count) {
  const reference = key && globalThis.document?.documentElement?.dataset?.observer !== undefined ? taskRef(key) : key;
  const title = reference || (etendo ? 'Todas las sesiones' : 'Todas las tareas');
  const current = key === selected && !factoryConfigurationView() && !projectStatusView() && !boardView() && !humanActionView() && !flowsView() && !improvementView() &&
    !progressView() && !optimizationView() && !costsView() && !catalogView();
  if (!key) return {key,title,count,current,hint:title};
  const task = !taskFilter.hidden ? taskStatus(key) : undefined;
  const step = run?.steps?.[run.step - 1];
  let label = status.label, stage = '';
  let hint = status.label ? key + ' · ' + status.label : key;
  if (step) {
    const position = run.step + '/' + run.steps.length;
    const name = flowStageName(step.status);
    stage = position + ' ' + name;
    if (run.status === 'blocked' && run.reason) hint += ' · ' + flowReason(run.reason);
    hint += '\nFlujo ' + run.flow + ' · ' + position + ' · ' + name;
    if (run.status === 'waiting-ci' && run.ciWait) hint += '\n' + flowCiNotice(run.ciWait);
    if (task !== undefined && task !== 'unset' && task !== step.status) hint += '\nEstado local: ' + (taskStatusLabels[task] ?? task);
  } else if (task !== undefined && !(status.code === 'queued' && task === 'unset')) {
    // Without a flow, a status taken from the task stage already says it: do not repeat the stage.
    if (status.code === 'task') label = '';
    if (!(status.attention && status.code === task)) stage = taskStatusLabels[task] ?? '';
    if (stage && status.code !== 'task') hint += '\n' + stage;
  }
  return {key,title,count,current,hint,tone:status.tone,task,flow:step && run.status,label,stage};
}
function sidebarButton({key,title,count,current,hint,tone,task,flow,label,stage}) {
  const button = element('button', undefined, 'navitem');
  button.type = 'button';
  button.dataset.ticket = key;
  button.title = hint;
  button.append(element('span', undefined, 'dot ' + (tone ?? '')), element('span',title,key ? 'label' : 'label all'),
    element('span', String(count), 'count'));
  if (tone !== undefined) button.dataset.tone = tone;
  if (task !== undefined) button.dataset.status = task;
  if (flow) button.dataset.flow = flow;
  if (label || stage) {
    const line = element('span',undefined,'detail-line');
    if (label) line.append(element('strong',label));
    if (stage) line.append(element('span',stage,'stage'));
    button.dataset.detail = 'true';
    button.append(line);
  }
  button.setAttribute('aria-current', String(current));
  button.onclick = () => {
    roleChoice = '';
    // The list behind this conversation: go back to it instead of writing a second entry for it.
    if (etendo && key === selected && history.state?.crew?.back && history.state.crew.list === key) return closeThread();
    operatorTicketOpened();
    if (key !== selected || etendo) selectTicket(key);
    saveSelection();
    render(true);
  };
  return button;
}
function renderSidebar(keys,flowByTask,counts,total) {
  const statuses = new Map(keys.map(key => [key,ticketStatus(ticketInput(key,flowByTask.get(key)))]));
  const needs = key => statuses.get(key).attention;
  const shown = filterSessions(keys.filter(key => !needs(key)),keys.filter(needs));
  const {attention,rest} = groupTickets(keys,shown,key => statuses.get(key),selected);
  const held = [attentionList,sessions].some(list => list.contains(document.activeElement))
    ? document.activeElement.dataset.ticket : undefined;
  // Collapsed, the selected and the focused ticket stay listed, wherever they are.
  const listed = attention.filter((key,index) => attentionOpen || index < attentionShown || key === selected || key === held);
  const row = key => sidebarRow(key,statuses.get(key),flowByTask.get(key),key ? counts.get(key) ?? 0 : total);
  const urgent = listed.map(row), others = ['',...rest].map(row);
  const signature = JSON.stringify([attentionOpen,attention.length,urgent,others]);
  if (signature === sidebarSignature) return;
  sidebarSignature = signature;
  document.querySelector('#attention').hidden = !attention.length;
  document.querySelector('#attention-total').textContent = String(attention.length);
  ticketsWaiting(attention.length);
  attentionAll.hidden = attention.length <= attentionShown;
  attentionAll.textContent = attentionOpen ? 'Ver menos' : 'Ver todos (' + attention.length + ')';
  attentionAll.setAttribute('aria-expanded',String(attentionOpen));
  attentionList.replaceChildren(...urgent.map(sidebarButton));
  sessions.replaceChildren(...others.map(sidebarButton));
  if (held !== undefined) {
    [...attentionList.children,...sessions.children].find(button => button.dataset.ticket === held)
      ?.focus({preventScroll:true});
  }
}

// task-inspection:start
let taskInspection = null, repoPlans = null, inspectionContext = null, openInspection = null;
const inspectionDialog = document.querySelector('#task-inspection');
const inspectDeliveryButton = document.querySelector('#inspect-delivery');
const inspectRepositoriesButton = document.querySelector('#inspect-repositories');
const inspectBranchDiffButton = document.querySelector('#inspect-branch-diff');
const inspectRefresh = document.querySelector('#refresh-inspection');
const inspectStatus = document.querySelector('#task-inspection-status');
const inspectResult = document.querySelector('#task-inspection-result');
const inspectionTitles = {delivery:'Estado de entrega',repositories:'Plan de repositorios',diff:'Diff de la rama'};
const inspectionLevels = new Map([
  ['ready','Listo'], ['blocked','Bloqueado'], ['pending','Pendiente'], ['unknown','Sin verificar'],
  ['merged','Fusionado'], ['closed','Cerrado'], ['missing','Falta preparar'],
]);
const inspectionChecks = new Map([['SUCCESS','Correcta'], ['PENDING','Pendiente'], ['EXPECTED','Esperada'], ['FAILURE','Fallida'], ['ERROR','Con error']]);
const inspectionVerdicts = new Map([['approved','Aprobada'], ['passed','Aprobada'], ['changes-requested','Cambios solicitados'], ['failed','Fallida'], ['rejected','Rechazada']]);
const inspectionLinkKey = links => JSON.stringify(links.map(url => url.toLowerCase()).sort());
const inspectionSha = sha => sha ? element('code', sha) : 'Sin verificar';

function inspectionRow(title, state, fields, next, reasons = []) {
  const row = element('article',undefined,'inspection-row');
  const header = element('header');
  const heading = element('h3');
  heading.append(title);
  const status = element('span',inspectionLevels.get(state) ?? 'Sin verificar','pill ' +
    (state === 'ready' || state === 'merged' ? 'ok' : state === 'blocked' ? 'down' : 'line'));
  header.append(heading,status);
  const list = element('dl');
  for (const [label, ...values] of fields) {
    const detail = element('dd');
    detail.append(...values);
    list.append(element('dt',label), detail);
  }
  row.append(header,list);
  if (reasons.length) {
    const evidence = element('ul');
    evidence.append(...reasons.map(reason => element('li',reason)));
    row.append(evidence);
  }
  if (next) {
    const action = element('p');
    action.append(element('strong','Próximo paso '),next);
    row.append(action);
  }
  return row;
}
function renderInspectionPull(pull) {
  const title = pull.repo + ' #' + pull.number;
  let link = title;
  if (/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(pull.url ?? '')) {
    link = element('a',title);
    link.href = pull.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
  }
  const verdict = evidence => evidence ? [inspectionVerdicts.get(evidence.verdict) ?? evidence.verdict, ' · ',
    inspectionSha(evidence.sha)] : ['Sin evidencia'];
  return inspectionRow(link,pull.level,[
    ['Head del PR',inspectionSha(pull.head)],
    ['Base remota',pull.base ?? 'Sin verificar',' · ',inspectionSha(pull.baseOid)],
    ['Respecto de la base',pull.upToDate === true ? 'Al día' : pull.upToDate === false ? 'Atrasado o divergente' : 'Sin verificar'],
    ['CI',inspectionChecks.get(pull.checks) ?? 'Sin verificar'],
    ['Revisión',...verdict(pull.review)],
    ['QA',...verdict(pull.qa)],
  ],[roleLabel(pull.owner),pull.action].filter(Boolean).join(' · '),pull.reasons ?? []);
}
function renderInspectionRepository(repo) {
  return inspectionRow(repo.repo,repo.status,[
    ['Directorio',repo.path ? element('code',repo.path) : 'Sin ruta'],
    ['Base esperada',repo.base ?? 'Sin definir'],
    ['Rama local',repo.branch ?? 'Sin verificar'],
    ['HEAD local',inspectionSha(repo.head)],
  ],repo.action,repo.reason ? [repo.reason] : []);
}
function branchDiffPath(line) {
  const value = line.slice(4).split('\t',1)[0];
  if (value === '/dev/null') return '';
  if (value.startsWith('"') && value.endsWith('"')) {
    try { return JSON.parse(value).replace(/^[ab]\//,''); } catch { /* Git may use octal escapes. */ }
  }
  return value.replace(/^[ab]\//,'');
}

function branchDiffFiles(patch) {
  const files = [];
  let file, hunk, before, after;
  for (const line of patch.replace(/\n$/,'').split('\n')) {
    if (line.startsWith('diff --git ') || line === 'Archivo con credenciales omitido.') {
      const hidden = !line.startsWith('diff --git ');
      file = {path:hidden ? 'Archivo protegido' : (line.split(' b/').at(-1) || 'Archivo'),
        added:0, removed:0, rows:[], note:hidden ? line : ''};
      files.push(file);
      hunk = false;
      continue;
    }
    if (!file) {
      file = {path:'Diff',added:0,removed:0,rows:[],note:''};
      files.push(file);
    }
    const range = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (range) {
      [,before,after] = range.map(Number);
      hunk = true;
      file.rows.push({kind:'hunk',text:line});
    } else if (!hunk && /^(?:---|\+\+\+) /.test(line)) {
      const path = branchDiffPath(line);
      if (path) file.path = path;
    } else if (hunk && line.startsWith('+')) {
      file.added++;
      file.rows.push({kind:'added',after:after++,sign:'+',text:line.slice(1)});
    } else if (hunk && line.startsWith('-')) {
      file.removed++;
      file.rows.push({kind:'removed',before:before++,sign:'−',text:line.slice(1)});
    } else if (hunk && line.startsWith(' ')) {
      file.rows.push({kind:'context',before:before++,after:after++,text:line.slice(1)});
    } else if (line.startsWith('\\ ')) {
      file.rows.push({kind:'note',text:line.slice(2)});
    } else if (/^Binary files |^GIT binary patch/.test(line)) {
      file.note = 'Archivo binario modificado.';
    } else if (/^(?:new file mode|deleted file mode|old mode|new mode) /.test(line)) {
      file.rows.push({kind:'note',text:line});
    }
  }
  return files;
}

function branchDiffCounts(added,removed) {
  const counts = element('span',undefined,'branch-diff-counts');
  if (added) counts.append(element('span','+' + added,'branch-diff-positive'));
  if (removed) counts.append(element('span','−' + removed,'branch-diff-negative'));
  return counts;
}

function renderDiffFile(file) {
  const frame = element('details',undefined,'branch-diff-file');
  frame.open = true;
  const heading = element('summary',undefined,'branch-diff-file-header');
  heading.append(element('code',file.path),branchDiffCounts(file.added,file.removed));
  frame.append(heading);
  if (file.note) frame.append(element('p',file.note,'branch-diff-file-note'));
  if (!file.rows.length) return frame;
  const scroll = element('div',undefined,'branch-diff-patch');
  scroll.tabIndex = 0;
  scroll.setAttribute('role','region');
  scroll.setAttribute('aria-label','Diff de ' + file.path);
  const lines = element('div',undefined,'branch-diff-lines');
  for (const row of file.rows) {
    const line = element('div',undefined,'branch-diff-line branch-diff-' + row.kind);
    if (row.kind === 'hunk' || row.kind === 'note') line.append(element('code',row.text));
    else {
      const before = element('span',row.before === undefined ? '' : String(row.before),'branch-diff-gutter');
      const after = element('span',row.after === undefined ? '' : String(row.after),'branch-diff-gutter');
      if (row.before !== undefined) before.setAttribute('aria-label','Antes, línea ' + row.before);
      if (row.after !== undefined) after.setAttribute('aria-label','Después, línea ' + row.after);
      line.append(before,after,element('span',row.sign ?? '','branch-diff-sign'),element('code',row.text));
    }
    lines.append(line);
  }
  scroll.append(lines);
  frame.append(scroll);
  return frame;
}

function renderBranchDiff(repositories, current) {
  const panel = element('section',undefined,'branch-diff');
  const toolbar = element('div',undefined,'branch-diff-toolbar');
  const repoLabel = element('label','Repositorio');
  const repo = element('select');
  for (const entry of repositories) {
    const option = element('option',entry.id);
    option.value = entry.id;
    repo.append(option);
  }
  repoLabel.append(repo);
  const modes = element('div',undefined,'branch-diff-modes');
  modes.setAttribute('role','group');
  modes.setAttribute('aria-label','Cambios');
  const choices = [['committed','Commits de la rama'],['local','Sin commit']].map(([mode,label]) => {
    const button = element('button',label,'branch-diff-mode');
    button.type = 'button';
    modes.append(button);
    return {mode,button};
  });
  toolbar.append(repoLabel,modes);
  const body = element('div',undefined,'branch-diff-content');
  const defaultMode = entry => !entry.committed?.patch && (entry.local?.patch || entry.local?.untracked?.length) ? 'local' : 'committed';
  const entry = repositories.find(item => item.id === current.diffRepo) ??
    repositories.find(item => item.committed?.patch || item.local?.patch || item.local?.untracked?.length) ??
    repositories.find(item => item.status === 'ready') ?? repositories[0];
  repo.value = entry.id;
  let mode = current.diffMode ?? defaultMode(entry);
  const draw = () => {
    const selected = repositories.find(item => item.id === repo.value) ?? entry;
    current.diffRepo = selected.id;
    current.diffMode = mode;
    for (const choice of choices) choice.button.setAttribute('aria-pressed',String(choice.mode === mode));
    const diff = selected[mode];
    const files = diff?.patch ? branchDiffFiles(diff.patch) : [];
    const bar = element('div',undefined,'branch-diff-overview');
    const comparison = element('p',undefined,'branch-diff-comparison');
    comparison.append(element('code',mode === 'local' ? 'HEAD' : selected.base ?? 'Base sin definir'),
      ' → ',element('code',mode === 'local' ? 'Worktree' : selected.branch ?? 'HEAD'));
    bar.append(comparison);
    if (files.length) {
      const stats = element('span',files.length + (files.length === 1 ? ' archivo' : ' archivos'),'branch-diff-stats');
      stats.append(branchDiffCounts(files.reduce((count,file) => count + file.added,0),files.reduce((count,file) => count + file.removed,0)));
      bar.append(stats);
    }
    const content = [bar];
    if (selected.reason) content.push(element('p',selected.reason,'muted'));
    if (diff?.truncated) content.push(element('p','El diff supera el límite de vista y se muestra parcialmente.','branch-diff-truncated'));
    if (files.length) content.push(...files.map(renderDiffFile));
    else if (diff?.patch === '' && !diff.truncated) content.push(element('p',mode === 'local' ? 'Sin cambios locales en archivos versionados.' : 'Sin cambios en la rama respecto de la base.','branch-diff-empty'));
    else if (!selected.reason && !diff?.truncated) content.push(element('p','No se pudo obtener este diff.'));
    if (mode === 'local' && diff?.untracked?.length) {
      const list = element('ul');
      list.append(...diff.untracked.map(path => {
        const item = element('li');
        item.append(element('code',path));
        return item;
      }));
      const extra = element('details',undefined,'branch-diff-file branch-diff-untracked');
      extra.append(element('summary','Archivos sin seguimiento (' + diff.untracked.length + (diff.untrackedTruncated ? '+' : '') + ')','branch-diff-file-header'),list);
      content.push(extra);
    }
    body.replaceChildren(...content);
  };
  repo.onchange = () => {
    const selected = repositories.find(item => item.id === repo.value);
    if (selected) mode = defaultMode(selected);
    draw();
  };
  for (const choice of choices) choice.button.onclick = () => {
    mode = choice.mode;
    draw();
  };
  panel.append(toolbar,body);
  draw();
  return panel;
}

function resetInspection() {
  openInspection?.controller?.abort();
  openInspection = null;
}
function renderTaskInspection(ticket) {
  const key = ticket && taskKey(ticket);
  const known = taskInspection && key && Object.hasOwn(taskInspection,key);
  const urls = known ? taskInspection[key] : [];
  const plan = known && (etendo && /^ETP-[0-9]+$/.test(key) ? repoPlans?.etendo : repoPlans?.generic);
  inspectDeliveryButton.hidden = !urls.length;
  inspectRepositoriesButton.hidden = !plan;
  inspectBranchDiffButton.hidden = !plan;
  inspectionContext = {task:key, signature:inspectionLinkKey(urls), urls, plan};
  if (openInspection && (openInspection.task !== key || (openInspection.kind !== 'delivery' && !plan))) {
    resetInspection();
    inspectionDialog.close();
  } else if (openInspection?.kind === 'delivery' && openInspection.signature !== inspectionContext.signature) {
    openInspection.controller?.abort();
    openInspection = {...openInspection, controller:null, signature:inspectionContext.signature};
    inspectResult.replaceChildren();
    inspectStatus.textContent = 'Cambiaron los PR vinculados. Actualiza la consulta.';
    inspectRefresh.disabled = !urls.length;
  }
  return urls;
}
async function refreshTaskInspection() {
  const current = openInspection;
  if (!current || current.controller) return;
  const {task,kind,signature} = current;
  const controller = current.controller = new AbortController();
  inspectRefresh.disabled = true;
  inspectStatus.textContent = kind === 'delivery' ? 'Consultando PR y CI en GitHub…'
    : kind === 'diff' ? 'Calculando el diff de los repositorios locales…' : 'Leyendo la configuración y los repositorios locales…';
  inspectResult.replaceChildren();
  try {
    const response = await fetch('task-inspection/' + kind + '?task=' + encodeURIComponent(task), {
      method:'POST', cache:'no-store', headers:{'X-Crew-Request':'task-inspection'},
      signal:AbortSignal.any([controller.signal,AbortSignal.timeout(60000)]),
    });
    const result = await response.json().catch(() => ({}));
    if (openInspection !== current || !inspectionDialog.open) return;
    if (!response.ok) throw Error(result.error || 'No se pudo completar la consulta.');
    if (result.task !== task) throw Error('La consulta devolvió otra tarea.');
    const isDelivery = kind === 'delivery';
    if (isDelivery && inspectionLinkKey(result.links ?? []) !== signature) {
      inspectStatus.textContent = 'Cambiaron los PR vinculados. Actualiza la consulta.';
      return;
    }
    const rows = isDelivery ? result.pulls : result.repositories;
    const time = new Date(result.checkedAt);
    const stamp = element('time',time.toLocaleString('es-AR'));
    stamp.dateTime = result.checkedAt;
    inspectStatus.replaceChildren('Consulta del ',stamp);
    if (rows.length && kind === 'diff') inspectResult.append(renderBranchDiff(rows,current));
    else inspectResult.append(...(rows.length ? rows.map(isDelivery ? renderInspectionPull : renderInspectionRepository) :
      [element('p',isDelivery ? 'La tarea no tiene PR vinculados.' : 'El proyecto no tiene repositorios configurados para esta tarea.')]));
  } catch (error) {
    if (openInspection === current && inspectionDialog.open) inspectStatus.textContent =
      error.name === 'TimeoutError' ? 'La consulta tardó demasiado. Vuelve a intentar.' : error.message || 'No se pudo completar la consulta.';
  } finally {
    if (openInspection === current) {
      current.controller = null;
      inspectRefresh.disabled = false;
    }
  }
}
function showTaskInspection(kind) {
  const {task, signature, urls, plan} = inspectionContext ?? {};
  if (!task || (kind === 'delivery' ? !urls?.length : !plan) || inspectionDialog.open) return;
  openInspection = {task,kind,signature,controller:null};
  inspectionDialog.className = kind === 'diff' ? 'branch-diff-dialog' : '';
  document.querySelector('#task-inspection-title').textContent = inspectionTitles[kind] + ' · ' + task;
  const fromMenu = ticketMenu.open;
  if (fromMenu) {
    ticketMenu.open = false;
    ticketMenuButton.focus({preventScroll:true});
  }
  inspectionDialog.showModal();
  refreshTaskInspection();
}
inspectDeliveryButton.onclick = () => showTaskInspection('delivery');
inspectRepositoriesButton.onclick = () => showTaskInspection('repositories');
inspectBranchDiffButton.onclick = () => showTaskInspection('diff');
inspectRefresh.onclick = refreshTaskInspection;
document.querySelector('#close-inspection').onclick = () => inspectionDialog.close();
inspectionDialog.onclose = () => { if (!inspectionDialog.open) resetInspection(); };
// task-inspection:end
