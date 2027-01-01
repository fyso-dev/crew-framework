
const wordsOf = text => text.match(/[\p{L}\p{N}]+/gu) ?? [];
/** The fence language of a block that is shown as a diagram. */
const diagramLanguage = node => node[0] === 'pre' && Object.hasOwn(diagramRenderers, node[1].lang ?? '') ? node[1].lang : undefined;
// A diagram names its language by being one, and keeps its code a click away: nothing of it is left out.
const leaves = node => typeof node === 'string' ? [node] : [...(diagramLanguage(node) ? [node[1].lang] : []), ...node[2].flatMap(leaves)];
/** Whether the formatted view leaves out words of the source: the target of a link, what follows a code fence… */
function dropsText(source) {
  const shown = new Map();
  for (const word of wordsOf(parseMarkdown(source).flatMap(leaves).join(' '))) shown.set(word, (shown.get(word) ?? 0) + 1);
  // The browser draws the number of a list item, so it is not among the text.
  return wordsOf(source.replace(/^([ \t>]*)\d{1,9}[.)](?=\s)/gm, '$1')).some(word => {
    const left = shown.get(word) ?? 0;
    shown.set(word, left - 1);
    return left < 1;
  });
}

/** A fenced block with a renderer for its language: its code until the diagram is drawn. */
function planDiagram(node, diagrams) {
  const language = diagramLanguage(node);
  if (!language) return undefined;
  const source = node[2][0][2][0], figure = element('figure', undefined, 'plan-diagram'), code = element('pre');
  code.append(element('code', source));
  figure.append(element('p', 'Dibujando el diagrama…', 'design-why'), code);
  diagrams.push({figure, code, language, source});
  return figure;
}

async function drawPlanDiagram({figure, code, language, source}, index) {
  const name = 'Diagrama ' + (index + 1) + ' del plan';
  const asCode = why => figure.replaceChildren(element('p', why, 'design-why'), code);
  if (index >= diagramLimits.count) return asCode('Hay demasiados diagramas: este se muestra como código.');
  if (source.length > diagramLimits.source) return asCode('El diagrama es demasiado largo: se muestra como código.');
  try {
    const image = await drawDiagram(diagramRenderers[language], source);
    const picture = element('img');
    picture.src = image.src;
    picture.alt = image.title ? name + ': ' + image.title : name;
    const details = element('details');
    details.append(element('summary', 'Ver código'), code);
    figure.replaceChildren(picture, details);
  } catch { asCode('No se pudo dibujar el diagrama: se muestra su código.'); }
}

// One at a time, and only while their version of the plan is the one the dialog shows.
async function drawPlanDiagrams(shown, diagrams) {
  for (const [index, diagram] of diagrams.entries()) {
    if (planShown !== shown) return;
    await drawPlanDiagram(diagram, index);
  }
}

const planFileName = task => (String(task).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '').slice(0, 80) || 'tarea') + '-plan';

let printedPlan, preparingPrint = false;
function unprintPlan() {
  if (!printedPlan) return;
  printedPlan.sheet.remove();
  document.title = printedPlan.title;
  printedPlan = undefined;
}
// The browser's print dialog saves the PDF. It prints a copy of the formatted plan beside the page, which the print
// styles show alone; the copy, and the title that names the file, go once printing ends.
async function printPlan(shown) {
  if (preparingPrint) return;
  preparingPrint = true;
  try {
    await shown.drawn;
    // Closed or replaced while the diagrams were drawn: this version is no longer the one on screen.
    if (planShown !== shown) return;
    unprintPlan();
    const sheet = element('article', undefined, 'markdown'), copy = shown.rendered.cloneNode(true);
    sheet.id = 'plan-print';
    copy.hidden = false;
    sheet.append(element('h1', 'Plan · ' + shown.task), copy);
    document.body.append(sheet);
    printedPlan = {sheet, title:document.title};
    await Promise.all([...sheet.querySelectorAll('img')].map(picture => picture.decode().catch(() => { /* A picture that cannot be decoded still prints as it is. */ })));
    if (planShown !== shown) return unprintPlan();
    document.title = planFileName(shown.task);
    window.addEventListener('afterprint', unprintPlan, {once:true});
    window.print();
  } finally { preparingPrint = false; }
}

// One entry per format. `run` gets the version the dialog shows, and only reads it.
const planExporters = [
  {id:'markdown', label:'Exportar Markdown',
    run:shown => downloadFile(shown.view.plan.text, 'text/markdown;charset=utf-8', planFileName(shown.task) + '.md')},
  {id:'pdf', label:'Exportar PDF', run:printPlan},
];
document.querySelector('#design-plan-export').append(...planExporters.map(({id, label, run}) => {
  const button = element('button', label, 'pill line');
  button.type = 'button';
  button.dataset.exporter = id;
  button.addEventListener('click', () => { if (planShown) run(planShown); });
  return button;
}));

// The plan dialog shows one version and approves exactly that one. `stage` is the plan of a plan stage, which nobody
// approves.
function showPlan(view, note = '', readOnly = false, stage = false) {
  const run = designRun();
  planShown = {task:run.task, attemptId:view.attemptId, sha256:view.plan.sha256, issueDigest:view.issueDigest, view, note, readOnly, stage};
  const body = document.querySelector('#design-plan-body');
  document.querySelector('#design-plan-title').textContent = stage ? 'Plan' : 'Plan para aprobar';
  document.querySelector('#design-plan-about').textContent = 'La vista con formato puede ocultar símbolos; ' +
    (stage ? 'las etapas siguientes reciben el texto original.' : 'lo que se aprueba es el texto original.');
  body.setAttribute('aria-label', stage ? 'Texto del plan' : 'Contenido a aprobar');
  const parts = [];
  // The header is what the publication writes to the issue, so it is shown as written.
  const header = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(view.plan.text);
  const written = header ? view.plan.text.slice(header[0].length) : view.plan.text;
  if (view.changes?.length) {
    const table = element('table', undefined, 'design-changes'), row = (cells, tag) => {
      const line = element('tr');
      line.append(...cells.map(cell => element(tag, cell)));
      return line;
    };
    const value = item => (Array.isArray(item) ? item.join(', ') : item) || '(vacío)';
    table.append(row(['Campo', 'Actual', 'Nuevo'], 'th'), ...view.changes.map(change =>
      row([fieldNames[change.field] ?? change.field, value(change.from), value(change.to)], 'td')));
    parts.push(element('h3', 'Cambios en el ticket'), table);
  }
  if (view.missing?.length) parts.push(element('p', 'Faltan campos obligatorios en el plan: ' + view.missing.join(', ') + '.'));
  // The agent's text has a block of its own, so that nothing in it passes for what Crew says above.
  const title = element('h3', 'Texto del plan');
  title.id = 'design-plan-block-title';
  const block = element('section', undefined, 'design-plan-block');
  block.setAttribute('aria-labelledby', title.id);
  const rendered = element('div', undefined, 'design-rendered'), diagrams = [];
  if (header) rendered.append(element('pre', header[1], 'design-header'));
  const text = element('div', undefined, 'design-body markdown');
  text.append(...parseMarkdown(written).map(node => buildMarkdown(node, block => planDiagram(block, diagrams))));
  rendered.append(text);
  const raw = element('pre', view.plan.text, 'design-raw');
  raw.hidden = true;
  block.append(title, rendered, raw);
  parts.push(block);
  body.replaceChildren(...parts);
  Object.assign(planShown, {rendered, raw});
  document.querySelector('#design-plan-raw').setAttribute('aria-pressed', 'false');
  say(document.querySelector('#design-plan-dropped'), dropsText(written)
    ? 'La vista con formato no muestra parte del texto (por ejemplo, el destino de un enlace). Revisa el texto original.' : '');
  paintPlanDialog();
  if (!planDialog.open) planDialog.showModal();
  planShown.drawn = drawPlanDiagrams(planShown, diagrams);
}

function paintPlanDialog() {
  if (!planShown) return;
  if (planShown.stage) {
    say(document.querySelector('#design-plan-note'), planShown.note);
    document.querySelector('#design-plan-newer').hidden = true;
    const approve = document.querySelector('#design-plan-approve');
    approve.hidden = approve.disabled = true;
    return;
  }
  const run = designRun(), view = designShown.task === planShown.task ? designShown.view : undefined;
  const newer = Boolean(view?.plan) && (view.plan.sha256 !== planShown.sha256 || view.attemptId !== planShown.attemptId ||
    view.issueDigest !== planShown.issueDigest);
  const unread = designShown.task === planShown.task && designShown.error;
  const why = planShown.readOnly ? '' : newer ? 'Hay una versión más nueva del plan o del ticket.'
    : unread ? unread + ' Cierra este diálogo y usa «Actualizar».' : approvable(run, view ?? planShown.view);
  // What is true now outranks the reason an earlier click was refused.
  say(document.querySelector('#design-plan-note'), newer || unread ? why : planShown.note || why);
  const later = document.querySelector('#design-plan-newer');
  later.hidden = planShown.readOnly || !newer;
  if (!newer && document.activeElement === later) document.querySelector('#design-plan-body').focus();
  const approve = document.querySelector('#design-plan-approve'), busy = designBusy.has(planShown.task);
  approve.hidden = planShown.readOnly;
  approve.textContent = busy ? 'Aprobando…' : 'Aprobar plan';
  approve.disabled = planShown.readOnly || Boolean(why) || !view;
  approve.setAttribute('aria-disabled', String(busy));
}

function openPlan() {
  const view = designShown.view;
  if (view?.plan) showPlan(view);
}
let designHistoryTask;
const designHistoryPlan = document.querySelector('#design-history-plan');
designHistoryPlan.addEventListener('click', async () => {
  const task = designRun()?.task;
  if (!task || designHistoryPlan.hidden) return;
  designHistoryTask = task;
  const status = document.querySelector('#design-history-status');
  say(status, 'Cargando el plan…');
  designHistoryPlan.disabled = true;
  try {
    const view = await designRequest('flow-design?task=' + encodeURIComponent(task));
    if (designRun()?.task !== task || designHistoryPlan.hidden) return;
    say(status, view.plan ? '' : view.planError || 'El diseñador todavía no tiene un plan disponible.');
    if (view.plan) showPlan(view, '', true);
  } catch (error) {
    if (designRun()?.task === task && !designHistoryPlan.hidden) say(status, failureText(error));
  } finally { designHistoryPlan.disabled = false; }
});

document.querySelector('#design-open-plan').addEventListener('click', openPlan);
document.querySelector('#design-approve').addEventListener('click', openPlan);
document.querySelector('#design-plan-close').addEventListener('click', () => planDialog.close());
planDialog.addEventListener('close', () => { if (!planDialog.open) { planShown = null; unprintPlan(); } });
document.querySelector('#design-plan-raw').addEventListener('click', () => {
  if (!planShown) return;
  const button = document.querySelector('#design-plan-raw'), on = button.getAttribute('aria-pressed') !== 'true';
  button.setAttribute('aria-pressed', String(on));
  planShown.raw.hidden = !on;
  planShown.rendered.hidden = on;
});
document.querySelector('#design-plan-newer').addEventListener('click', () => { if (designShown.view?.plan) showPlan(designShown.view); });
document.querySelector('#design-plan-approve').addEventListener('click', async event => {
  if (!event.isTrusted || !planShown || planShown.readOnly || designRun()?.task !== planShown.task || designBusy.has(planShown.task)) return;
  const {attemptId, sha256, issueDigest} = planShown;
  const done = await decide('approve', {attemptId, sha256, ...(issueDigest ? {issueDigest} : {})});
  if (!done) return;
  // The render of the new state may have closed the dialog already.
  if (!planShown || planShown.task !== done.task) return done.failure ? undefined : restoreFocus(done.task);
  if (!done.failure || done.result?.publishError) { planDialog.close(); return restoreFocus(done.task); }
  // Refused: show what there is now, with the reason. Approving it takes another click.
  const view = designShown.task === done.task ? designShown.view : undefined;
  if (view?.plan) showPlan(view, done.failure);
  else planDialog.close();
});

function confirmInPage({title, text, accept}) {
  confirmed?.(false);
  document.querySelector('#design-confirm-title').textContent = title;
  document.querySelector('#design-confirm-text').textContent = text;
  document.querySelector('#design-confirm-accept').textContent = accept;
  return new Promise(resolve => {
    confirmed = resolve;
    confirmDialog.showModal();
    document.querySelector('#design-confirm-cancel').focus();
  });
}
const answerConfirm = value => { const resolve = confirmed; confirmed = null; confirmDialog.close(); resolve?.(value); };
document.querySelector('#design-confirm-cancel').addEventListener('click', () => answerConfirm(false));
document.querySelector('#design-confirm-accept').addEventListener('click', event => { if (event.isTrusted) answerConfirm(true); });
confirmDialog.addEventListener('close', () => { if (!confirmDialog.open) answerConfirm(false); });

async function act(action, extra) {
  const done = await decide(action, extra);
  if (done && !done.failure) restoreFocus(done.task);
}
document.querySelector('#design-leftover-copy').addEventListener('click', async () => {
  const said = document.querySelector('#design-leftover-said');
  try { await navigator.clipboard.writeText(designDrafts.get(selected) ?? ''); tell(said, 'Copiado.'); }
  catch { tell(said, 'No se pudo copiar. Selecciona el texto.'); }
});
document.querySelector('#design-leftover-drop').addEventListener('click', () => {
  forgetDraft(selected);
  paintLeftover();
  document.querySelector('#heading').focus();
});
document.querySelector('#design-publish').addEventListener('click', event => { if (event.isTrusted) act('publish'); });
document.querySelector('#design-restore').addEventListener('click', event => { if (event.isTrusted) act('restore'); });
document.querySelector('#design-discard').addEventListener('click', async event => {
  const run = designRun();
  if (!event.isTrusted || !run) return;
  const attemptId = (designShown.error ? undefined : designShown.view?.attemptId) ?? run.attemptId ?? null;
  if (!await confirmInPage({title:'Descartar el diseño de ' + run.task,
    text:'La tarea deja de esperar tu respuesta. El ticket, el espacio de trabajo y el historial se conservan.' +
      (designDrafts.get(run.task)?.trim() ? ' La respuesta sin enviar también se borra.' : ''),
    accept:'Descartar'}) || designRun()?.task !== run.task) return;
  await act('discard', {attemptId});
});
