// flow-stop:start
// A person stops an unfinished flow, and relaunches a stopped one with their instructions. One panel per task and
// place, kept across refreshes so what is being written stays.
const maxInstructionBytes = 1500;
const flowStopPanels = new Map();
const flowStopSaid = new Map();    // task -> {kind, text}: the outcome of the last action, while the flow stays so
const flowStopDoing = new Map();   // task -> the progress text of the request in flight
const flowStopKind = run => ['stopping','stopped'].includes(run?.status) ? run.status : run?.canStop ? 'live' : '';

/** The stop and relaunch controls of a flow for one place of the page, or null when it has none. */
function flowStopPanel(run,surface) {
  const kind = flowStopKind(run);
  if (!kind) return null;
  const key = surface + ':' + run.task;
  if (!flowStopPanels.has(key)) flowStopPanels.set(key,buildFlowStop());
  const panel = flowStopPanels.get(key);
  panel.paint(run,kind);
  return panel.node;
}

function buildFlowStop() {
  const node = element('div',undefined,'flow-halt'), actions = element('div',undefined,'flow-halt-actions');
  const stop = element('button','Detener','pill danger'), again = element('button','Reintentar detener','pill line');
  const open = element('button','Relanzar con indicaciones','pill soft');
  const form = element('form',undefined,'flow-halt-form'), label = element('label','Indicaciones para el nuevo intento');
  const text = element('textarea'), count = element('small',undefined,'muted'), fromLabel = element('label','Empezar desde');
  const from = element('select'), send = element('button','Relanzar','pill soft'), cancel = element('button','Cancelar','pill line');
  const buttons = element('div',undefined,'flow-halt-actions');
  const earlier = element('details'), earlierText = element('p',undefined,'flow-halt-earlier');
  // Never hidden: a status line must exist before its text changes to be announced.
  const status = element('p',undefined,'flow-halt-status');
  status.setAttribute('role','status');
  for (const button of [stop,again,open,cancel]) button.type = 'button';
  send.type = 'submit';
  text.required = true;
  text.rows = 4;
  label.append(text);
  fromLabel.append(from);
  buttons.append(send,cancel);
  form.append(label,count,fromLabel,element('small','Cada etapa desde la elegida las recibe completas.','muted'),buttons);
  actions.append(stop,again,open);
  earlier.append(element('summary','Indicaciones del último relanzamiento'),earlierText);
  node.append(actions,form,status,earlier);
  let run, writing = false, offered = '';
  const measure = () => {
    const size = new TextEncoder().encode(text.value.trim()).length;
    count.textContent = size + ' de ' + maxInstructionBytes + ' bytes';
    count.className = size > maxInstructionBytes ? 'flow-reason' : 'muted';
  };
  const paint = (next,kind) => {
    if (run && run.runId !== next.runId) { writing = false; text.value = ''; }
    run = next;
    const busy = retryingFlows.has(run.task);
    const choices = kind === 'stopped' ? run.relaunchFrom ?? [] : [];
    const options = JSON.stringify(choices.map(step => [step,flowStageName(run.relaunchStages?.[step - 1] ?? run.steps[step - 1].status)]));
    if (options !== offered) {
      offered = options;
      const chosen = from.value;
      from.replaceChildren(...JSON.parse(options).map(([step,name]) => {
        const option = element('option','Paso ' + step + ' · ' + name);
        option.value = String(step);
        return option;
      }));
      from.value = choices.includes(Number(chosen)) ? chosen : String(choices[0] ?? '');
    }
    stop.hidden = kind !== 'live';
    stop.textContent = flowStopDoing.get(run.task) === 'Deteniendo…' ? 'Deteniendo…' : 'Detener';
    again.hidden = kind !== 'stopping';
    open.hidden = kind !== 'stopped' || writing || !choices.length;
    form.hidden = kind !== 'stopped' || !writing || !choices.length;
    send.textContent = flowStopDoing.get(run.task) === 'Relanzando…' ? 'Relanzando…' : 'Relanzar';
    for (const button of [stop,again,open,send,cancel]) button.setAttribute('aria-disabled',String(busy));
    text.readOnly = busy;
    from.disabled = busy;
    measure();
    const said = flowStopSaid.get(run.task);
    const outcome = flowStopDoing.get(run.task) ?? (said?.kind === kind ? said.text :
      kind === 'stopped' && !choices.length ? 'No se puede relanzar: ni el proyecto ni su tablero permiten volver a una etapa. Puedes descartarla.' : '');
    if (status.textContent !== outcome) status.textContent = outcome;
    earlier.hidden = !run.ownerInstruction;
    earlierText.textContent = run.ownerInstruction?.text ?? '';
  };
  stop.onclick = again.onclick = () => stopFlowRun(run);
  open.onclick = () => { writing = true; flowStopSaid.delete(run.task); paint(run,flowStopKind(run)); text.focus(); };
  cancel.onclick = () => { if (retryingFlows.has(run.task)) return; writing = false; paint(run,flowStopKind(run)); open.focus(); };
  text.oninput = measure;
  form.onsubmit = event => {
    event.preventDefault();
    relaunchFlowRun(run,text.value,Number(from.value),() => paint(run,flowStopKind(run)));
  };
  return {node,paint};
}

// Every place that shows the flow follows the request.
function showFlowStops() {
  renderProjectFlows();
  renderTicketNotice(ticketNoticeVisible);
  renderTicketStop(ticketNoticeVisible);
}

async function flowStopRequest(run,path,body,progress,outcome) {
  const kind = flowStopKind(run);
  retryingFlows.add(run.task);
  flowStopDoing.set(run.task,progress);
  flowStopSaid.delete(run.task);
  showFlowStops();
  try {
    const said = outcome(await sessionRequest(path,body));
    flowStopSaid.set(run.task,said);
    await reload().catch(() => flowStopSaid.set(run.task,{kind,text:said.text + ' Falta actualizar la vista.'}));
  } catch (error) {
    flowStopSaid.set(run.task,{kind,text:error instanceof TypeError
      ? 'No se pudo conectar con Crew. Actualiza para ver cómo quedó el flujo.' : error.message});
  } finally {
    retryingFlows.delete(run.task);
    flowStopDoing.delete(run.task);
    showFlowStops();
  }
}

async function stopFlowRun(run) {
  if (retryingFlows.has(run.task)) return;
  // Asked once: trying again to prove a stop that was already asked for needs no second answer.
  if (run.status !== 'stopping' && (!await confirmInPage({title:'Detener el flujo de ' + run.task,
    text:'Se detiene el agente que trabaja en ella y se cancela lo pendiente. Los archivos de la tarea se quedan como están. Después puedes relanzarla con indicaciones o descartarla.',
    accept:'Detener'}) || retryingFlows.has(run.task))) return;
  await flowStopRequest(run,'flow-stop',{task:run.task,runId:run.runId},'Deteniendo…',result => result.status === 'stopped'
    ? {kind:'stopped',text:'El flujo quedó detenido.'}
    : {kind:'stopping',text:'Todavía no se puede confirmar que el agente terminó. Crew sigue intentando.'});
}

async function relaunchFlowRun(run,instruction,from,repaint) {
  if (retryingFlows.has(run.task)) return;
  const size = new TextEncoder().encode(instruction.trim()).length;
  const problem = !size ? 'Escribe las indicaciones para el relanzamiento.' :
    size > maxInstructionBytes ? 'Las indicaciones superan el límite de ' + maxInstructionBytes + ' bytes. Acórtalas.' : '';
  if (problem) {
    flowStopSaid.set(run.task,{kind:flowStopKind(run),text:problem});
    repaint();
    return;
  }
  await flowStopRequest(run,'flow-relaunch',{task:run.task,runId:run.runId,from,instruction},'Relanzando…',
    () => ({kind:'live',text:'Flujo relanzado desde el paso ' + from + '.'}));
}

/** The same controls under the notice of the selected task. */
function renderTicketStop(visible) {
  const box = document.querySelector('#flow-stop');
  if (!box) return;
  const key = visible && selected ? taskKey(selected) : '';
  const run = key ? flows?.find(item => item.task === key) : undefined;
  const panel = run ? flowStopPanel(run,'ticket') : null;
  box.hidden = !panel;
  if (!panel) box.replaceChildren();
  else if (box.firstElementChild !== panel) box.replaceChildren(panel);
}
// flow-stop:end
