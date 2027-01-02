
document.querySelector('#flows-help').onclick = event => {
  const body = document.querySelector('#flows-help-body');
  body.hidden = !body.hidden;
  event.currentTarget.setAttribute('aria-expanded',String(!body.hidden));
};
const retryingFlows = new Set();
const flowFeedback = new Map();   // task -> {attemptId, text}: the outcome of the last retry
/** Feedback belongs to the attempt that was retried: a later attempt starts clean. */
function retryFeedback({task,attemptId}) {
  const saved = flowFeedback.get(task);
  return saved && saved.attemptId === attemptId ? saved.text : '';
}
function flowVersionLabel(version) {
  return version ? version.slice(0,10) : 'sin versión registrada';
}
function flowStageName(code) {
  return Object.hasOwn(taskStatusLabels,code) ? taskStatusLabels[code] : code;
}
function flowAfterReturns({smallFixes}) {
  return smallFixes === undefined ? 'Después se detiene.' : 'Después admite una sola ronda final, con hasta ' + smallFixes +
    (smallFixes === 1 ? ' hallazgo menor' : ' hallazgos menores') + ', y se detiene.';
}
function flowCiNotice({check,deadlineMs}) {
  return ciWaitText(check,flowDate(deadlineMs));
}
const daguStates = {starting:'Iniciando',waiting:'Esperando resultado',succeeded:'Completado',conflict:'En conflicto',stopped:'Detenida'};
const daguTransitions = {start:'Inicio pendiente',complete:'Confirmación de etapa pendiente','push-back':'Retorno pendiente'};
function daguRunDetails({runId,status,stepId,iteration,pending}) {
  const parts = ['Dagu',Object.hasOwn(daguStates,status) ? daguStates[status] : 'Estado sin confirmar'];
  if (typeof runId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(runId))
    parts.push('Ejecución ' + runId);
  if (typeof stepId === 'string' && /^stage_(?:[1-9]|1[0-2])$/.test(stepId)) parts.push('Paso ' + stepId);
  if (Number.isSafeInteger(iteration) && iteration >= 0) parts.push('Iteración ' + iteration);
  if (Object.hasOwn(daguTransitions,pending)) parts.push(daguTransitions[pending]);
  return parts.join(' · ');
}
const completionNames = {'mejora-continua':'Mejora continua','token-saver':'Token Saver'};
const completionStates = {pending:'Pendiente',queued:'En cola',dispatched:'Despachado',failed:'Falló',unknown:'Sin confirmar',skipped:'Omitido'};
function completionSummary(jobs,known,after) {
  const box = element('section');
  const plan = !known;
  box.append(element('strong',plan ? '↳ Acciones al completar el flujo' : 'Acciones posteriores'));
  if (!plan && !jobs?.length) {
    box.append(element('p',after?.length === 0 ? 'Sin acciones configuradas para esta ejecución.' : 'Sin acciones posteriores registradas.','muted'));
    return box;
  }
  const grid = element('div',undefined,'flow-followups');
  for (const job of jobs) {
    const row = element('div');
    row.append(element('strong',completionNames[job.agent] ?? job.agent));
    if (plan) {
      row.append(element('small',!completionRoles ? 'Disponibilidad sin confirmar' :
        completionRoles.includes(job.agent) ? 'Se encola al finalizar' : 'Rol no configurado'));
    } else {
      row.append(element('span',completionStates[job.status] ?? job.status,
        ['failed','unknown'].includes(job.status) ? 'flow-reason' : 'muted'));
      if (job.at) row.append(element('small',flowDate(job.at)));
      if (job.reason) row.append(element('p',flowReason(job.reason)));
      if (job.session && known.has(job.session)) {
        const link = element('a',job.session,'session-link');
        link.href = '#' + new URLSearchParams({ticket:job.session});
        row.append(link);
      }
    }
    grid.append(row);
  }
  box.append(grid);
  if (!plan) box.append(element('small','Despachado indica que se inició la sesión. Su finalización se verifica por separado.'));
  return box;
}
function flowDiagram(steps, name, currentStep, after) {
  const list = element('ol',undefined,'flow-diagram');
  steps.forEach((step,index) => {
    const row = element('li',undefined,'flow-node');
    const stage = element('div',undefined,'flow-stage');
    if (currentStep === index + 1) stage.setAttribute('aria-current','step');
    stage.append(element('span',index + 1,'flow-step'),element('strong',flowStageName(step.status)),
      element('small',step.agent),element('span',step.retryable === false ? 'Sin relanzamiento' : '↻ Relanzable manualmente',
        step.retryable === false ? 'muted' : 'flow-retry-tag'));
    if (currentStep === undefined && flowPolicy?.strict) {
      const fields = flowPolicy.requiredEvidence?.[step.status] ?? [];
      stage.append(element('small','Evidencia · ' + ['summary',...fields,'head (PR)'].join(', ')));
    }
    if (step.instruction) {
      const detail = element('details');
      detail.dataset.step = JSON.stringify([name,step.status]);
      detail.append(element('summary','Instrucción'),element('p',step.instruction));
      stage.append(detail);
    }
    const outcome = element('div',undefined,'flow-outcome');
    outcome.append(element('strong','Fallo o bloqueo → detener','flow-reason'));
    const target = steps.findIndex(other => other.status === step.onRejected);
    if (target >= 0) {
      const max = step.maxReturns ?? 1;
      outcome.append(element('span','Rechazo ↩ paso ' + (target+1) + ' · ' + flowStageName(step.onRejected),'flow-return'),
        element('span','Hasta ' + max + (max === 1 ? ' retorno automático' : ' retornos automáticos') + '. ' + flowAfterReturns(step)));
    } else outcome.append(element('span','Rechazo → detener'));
    const end = index === steps.length - 1;
    row.append(stage,outcome,element('div',end ? '✓ Éxito · fin del flujo' : '↓ Éxito','flow-success'));
    list.append(row);
  });
  const end = element('li');
  if (currentStep === undefined) {
    const enabled = flowAfter?.[name] ?? Object.keys(completionNames);
    end.append(enabled.length ? completionSummary(enabled.map(agent => ({agent})))
      : element('small','Sin acciones posteriores configuradas.'));
  } else if (Array.isArray(after)) {
    end.append(element('small',after.length ? 'Acciones previstas al iniciar · ' +
      after.map(agent => completionNames[agent] ?? agent).join(' · ') : 'Sin acciones posteriores configuradas.'));
  }
  if (end.childElementCount) list.append(end);
  return list;
}
// Relative time for dense rows ("hace 3 días"); the full date goes in a title attribute.
function flowAgo(value) {
  const time = new Date(value).getTime();
  if (!value || !Number.isFinite(time)) return 'sin registro';
  const seconds = Math.max(0,Math.round((Date.now() - time) / 1000));
  const ago = (count,one,many) => 'hace ' + count + ' ' + (count === 1 ? one : many);
  if (seconds < 60) return 'hace instantes';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return 'hace ' + minutes + ' min';
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return 'hace ' + hours + ' h';
  const days = Math.floor(hours / 24);
  if (days < 30) return ago(days,'día','días');
  if (days < 365) return ago(Math.floor(days / 30),'mes','meses');
  return ago(Math.floor(days / 365),'año','años');
}
const flowOpen = new Map(), flowStepChoice = new Map();
let flowReveal = '';   // run to scroll to when Flujos is opened from a ticket
function flowToggle(label) {
  const button = element('button',undefined,'flow-toggle');
  button.type = 'button';
  button.setAttribute('aria-label',label);
  return button;
}
function flowUsage(name) {
  const jobs = flows?.filter(item => item.flow === name);
  const info = element('div',undefined,'flow-chips');
  if (!jobs) {
    info.append(element('span','Uso no disponible','pill sm'));
    return {info};
  }
  if (!jobs.length) {
    info.append(element('span','Sin ejecuciones','pill sm'));
    return {info};
  }
  const count = status => jobs.filter(item => item.status === status).length;
  const historical = jobs.filter(item => item.version && flowVersions[name] && item.version !== flowVersions[name]).length;
  const current = jobs.filter(item => item.version && item.version === flowVersions[name]).length;
  const unknown = jobs.length - current - historical;
  const latest = field => jobs.map(item => item[field]).filter(Boolean).sort((a,b) => new Date(b)-new Date(a))[0];
  const chip = (label,value,tone) => {
    if (!value) return;
    const node = element('span',undefined,'pill sm' + (tone ? ' ' + tone : ''));
    node.append(element('b',value),' ' + label);
    info.append(node);
  };
  info.append(element('span',jobs.length + (jobs.length === 1 ? ' ejecución' : ' ejecuciones'),'pill sm'));
  chip('Bloqueadas',count('blocked'),'down');
  chip('En curso',count('running'),'soft');
  chip('Por aprobar',count('approval'),'warn');
  chip('En pausa',count('paused'),'warn');
  chip('Esperan respuesta',count('waiting-human'),'warn');
  chip('En cola',count('queued'));
  chip('Completadas',count('completed'),'ok');
  chip('Históricas',historical);
  chip('Sin comparar',unknown);
  return {info,created:latest('createdAt'),activity:latest('updatedAt')};
}
function flowStepDetail(step,index,steps) {
  const box = element('div',undefined,'step-detail');
  box.append(element('strong','Paso ' + (index + 1) + ' · ' + flowStageName(step.status)));
  const badges = element('div',undefined,'flow-chips');
  const badge = (text,tone,title) => {
    const node = element('span',text,'pill sm' + (tone ? ' ' + tone : ''));
    if (title) node.title = title;
    badges.append(node);
  };
  badge('Rol · ' + step.agent,'');
  if (step.plan) badge('Entrega un plan','soft','El plan se muestra en la tarea y pasa a las etapas siguientes sin esperar aprobación.');
  if (step.engine === 'factory') badge('Crew Factory','soft','Crew Factory planifica, escribe, controla y revisa el cambio. El plan espera tu aprobación.');
  badge(step.retryable === false ? 'Sin relanzamiento' : '↻ Relanzable manualmente',step.retryable === false ? '' : 'soft',
    step.retryable === false ? undefined : 'El relanzamiento manual requiere un bloqueo o rechazo explícito y que la etapa siga vigente.');
  badge('Fallo o bloqueo → detener','down');
  const target = steps.findIndex(other => other.status === step.onRejected);
  if (target >= 0) {
    const max = step.maxReturns ?? 1;
    badge('Rechazo ↩ paso ' + (target + 1) + ' · ' + flowStageName(step.onRejected) + ' (hasta ' + max + (max === 1 ? ' retorno' : ' retornos') + ')','warn',
      'Hasta ' + max + (max === 1 ? ' retorno automático' : ' retornos automáticos') + '. ' + flowAfterReturns(step));
  } else badge('Rechazo → detener','down');
  badge(index === steps.length - 1 ? '✓ Éxito · fin del flujo' : '✓ Éxito → paso ' + (index + 2),'ok');
  box.append(badges);
  if (flowPolicy?.strict) {
    const fields = flowPolicy.requiredEvidence?.[step.status] ?? [];
    box.append(element('small','Evidencia · ' + ['summary',...fields,'head (PR)'].join(', ')));
  }
  if (step.instruction) box.append(element('p',step.instruction,'instruction'));
  return box;
}
function flowTemplateCard(name,steps,serial) {
  const card = element('article',undefined,'card flow-compact');
  const key = 't:' + name;
  const bodyId = 'flow-tpl-body-' + serial;
  const visibleSteps = steps.flatMap((step,index) => step.engine === 'factory'
    ? factoryFlowStages.map(([,label]) => ({step,index,label}))
    : [{step,index,label:flowStageName(step.status)}]);
  const usage = flowUsage(name);
  const version = flowVersions[name];
  const header = element('h3',undefined,'tpl-head');
  const toggle = element('button');
  toggle.type = 'button';
  toggle.setAttribute('aria-controls',bodyId);
  const when = element('span',usage.activity ? 'Última actividad ' + flowAgo(usage.activity) : 'Sin actividad','tpl-meta when');
  when.title = usage.activity ? flowDate(usage.activity) : 'Sin actividad registrada';
  const ver = element('span','v' + (version ? version.slice(0,7) : '—'),'tpl-meta');
  ver.title = 'Versión actual · ' + flowVersionLabel(version);
  const marker = element('span',undefined,'flow-toggle');
  marker.setAttribute('aria-hidden','true');
  toggle.append(marker,element('span',name,'tpl-name'),element('span',visibleSteps.length + (visibleSteps.length === 1 ? ' etapa' : ' etapas'),'tpl-meta'),ver,when);
  header.append(toggle);
  card.append(header);
  if (flowPolicy?.allowedPaths && !flowPolicy.allowedPaths.some(path => path.length === steps.length && path.every((status,index) => status === steps[index].status)))
    card.append(element('p','Esta secuencia de etapas no está permitida para nuevos flujos.','flow-reason'));
  card.append(usage.info);
  const stepper = element('ol',undefined,'flow-stepper');
  stepper.setAttribute('aria-label','Pasos de ' + name);
  const chips = visibleSteps.map(({step,label},index) => {
    const item = element('li');
    const chip = element('button',undefined,'step-chip');
    chip.type = 'button';
    chip.setAttribute('aria-controls',bodyId);
    chip.title = label + (step.engine === 'factory' ? ' · Crew Factory' : ' · ' + step.agent);
    chip.append(element('span',index + 1,'n'),element('span',label,'t'));
    item.append(chip);
    stepper.append(item);
    return chip;
  });
  card.append(stepper);
  const body = element('div',undefined,'tpl-body');
  body.id = bodyId;
  const detail = element('div');
  const enabled = flowAfter?.[name] ?? Object.keys(completionNames);
  body.append(detail,enabled.length ? completionSummary(enabled.map(agent => ({agent})))
    : element('small','Sin acciones posteriores configuradas.'));
  body.append(element('small','Versión actual · ' + flowVersionLabel(version) + (usage.created ? ' · Última creación · ' + flowDate(usage.created) : '') +
    (usage.activity ? ' · Última actividad · ' + flowDate(usage.activity) : ''),'tpl-dates'));
  card.append(body);
  let shown = -1;
  const sync = () => {
    const open = flowOpen.get(key) === true;
    const selected = Math.min(flowStepChoice.get(key) ?? 0,visibleSteps.length - 1);
    body.hidden = !open;
    toggle.setAttribute('aria-expanded',String(open));
    marker.setAttribute('aria-expanded',String(open));
    chips.forEach((chip,index) => chip.setAttribute('aria-expanded',String(open && index === selected)));
    if (open && shown !== selected) {
      const {step,index,label} = visibleSteps[selected];
      detail.replaceChildren(step.engine === 'factory'
        ? element('strong',label + ' · Crew Factory')
        : flowStepDetail(step,index,steps));
      shown = selected;
    }
  };
  toggle.onclick = () => { flowOpen.set(key,flowOpen.get(key) !== true); sync(); };
  chips.forEach((chip,index) => chip.onclick = () => {
    const open = flowOpen.get(key) === true;
    const selected = Math.min(flowStepChoice.get(key) ?? 0,visibleSteps.length - 1);
    if (open && selected === index) flowOpen.set(key,false);
    else { flowOpen.set(key,true); flowStepChoice.set(key,index); }
    sync();
  });
  sync();
  return card;
}
async function retryFlowStep(item) {
  if (!(item.canRetry || item.canRelaunch) || !item.attemptId || retryingFlows.has(item.task)) return;
  const idle = devVersion && !schedulerControl?.running ? ' El programador de DEV no figura activo.' : '';
  const message = item.recoverExit
    ? '¿Revalidar la salida original del paso ' + item.step + ' de ' + item.task + '? No se repetirá este intento. Si se valida, el flujo podrá avanzar.'
    : item.definitionChanged
    ? '¿Relanzar ' + item.task + ' con la plantilla actual? Se abre una ejecución nueva desde una etapa que no haya cambiado o desde la primera que cambió.' + idle
    : '¿Relanzar el paso ' + item.step + ' de ' + item.task + ' con ' + item.steps[item.step - 1].agent +
    '? Se encolará otro intento de la misma versión.' + idle;
  if (!window.confirm(message)) return;
  // The retry can be started from the ticket or from Flujos.
  const show = () => { renderProjectFlows(); renderTicketNotice(ticketNoticeVisible); };
  const {attemptId} = item;
  const report = text => flowFeedback.set(item.task,{attemptId,text});
  retryingFlows.add(item.task);
  report(item.recoverExit ? 'Revalidando…' : 'Encolando…');
  show();
  try {
    await sessionRequest('flow-retry',{task:item.task,attemptId:item.attemptId});
    report(item.recoverExit ? 'Se revisó la salida original.' : 'Se solicitó un nuevo intento.');
    await reload().catch(() => report('Solicitud procesada. Falta actualizar la vista.'));
  } catch (error) {
    report(flowReason(error.message));
  } finally {
    retryingFlows.delete(item.task);
    show();
  }
}
// Ends a blocked flow for good. It shares the busy set with the retry, so the two never overlap on one task.
async function discardBlockedFlow(item) {
  if (!item.canDiscard || retryingFlows.has(item.task)) return;
  if (!await confirmInPage({title:'Descartar el flujo de ' + item.task,
    text:'El flujo termina y no se puede relanzar. ' + (item.status === 'stopped' && item.steps?.[item.step - 1]?.interactive ?
      'El plan y lo que lo acompaña se archivan con el historial, el resto de los archivos de la tarea se queda' :
      'Los archivos de la tarea se quedan, el historial se conserva') + ' y su nombre queda libre.',
    accept:'Descartar flujo'}) || retryingFlows.has(item.task)) return;
  const show = () => { renderProjectFlows(); renderTicketNotice(ticketNoticeVisible); };
  const {attemptId} = item;
  const report = text => flowFeedback.set(item.task,{attemptId,text});
  retryingFlows.add(item.task);
  report('Descartando…');
  show();
  try {
    await sessionRequest('flow-discard',{task:item.task,attemptId});
    flowFeedback.delete(item.task);
    await reload().catch(() => report('Flujo descartado. Falta actualizar la vista.'));
  } catch (error) {
    report(flowReason(error.message));
  } finally {
    retryingFlows.delete(item.task);
    show();
  }
}
