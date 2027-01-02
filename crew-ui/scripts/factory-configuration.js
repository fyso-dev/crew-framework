const factoryConfigFeedback = document.querySelector('#factory-config-feedback');
const factoryConfigContent = document.querySelector('#factory-config-content');
const factoryConfigTime = document.querySelector('#factory-config-time');
let factoryConfigRequest = 0;

function factoryConfigLink(label, hash) {
  const a = element('a',label,'session-link'); a.href = hash; return a;
}
function factoryConfigMeta(rows) {
  const list = element('dl',undefined,'factory-config-meta');
  for (const [label,value] of rows) {
    const box = element('div');
    const detail = element('dd');
    detail.append(value === null || value === undefined || value === '' ? 'Sin confirmar' : String(value));
    box.append(element('dt',label),detail); list.append(box);
  }
  return list;
}
function factoryConfigCard(title,description) {
  const card = element('section',undefined,'card factory-config-card');
  card.append(element('h2',title));
  if (description) card.append(element('p',description,'muted'));
  return card;
}
function factoryConfigStatus(value) {
  return ({configured:'Configurado',valid:'Validado',missing:'Sin configurar',invalid:'No válido o no disponible',partial:'Lectura parcial'})[value] ?? 'Sin confirmar';
}
function factoryConfigBadge(value,label) {
  return element('span',label ?? factoryConfigStatus(value),'pill sm ' + (['valid','configured'].includes(value) ? 'ok' : value === 'invalid' ? 'down' : 'line'));
}
const factoryConfigYes = value => value === true ? 'Sí' : value === false ? 'No' : 'Sin confirmar';
const factoryConfigSource = source => ({template:'Plantilla',role:'Rol en workflow.json',agent:'Perfil del agente',workflow:'Regla del proyecto',default:'Valor de Crew o del proveedor'})[source] ?? 'No aplica';

function factoryConfigDraft(template) {
  // The existing writer is crew_save_flow, exposed to the project operator, not this page.
  // A draft never changes a file, starts work or sends a message.
  const form = element('div',undefined,'factory-config-draft');
  form.append(element('strong','Preparar un cambio de plantilla'));
  const stages = template.steps.filter(step => step.engine === 'agent');
  if (!stages.length) {
    form.append(element('p','Esta plantilla no tiene etapas con modelo configurable aquí.','muted')); return form;
  }
  const input = (label,select) => {
    const holder = element('label',label); holder.append(select); return holder;
  };
  const stage = element('select');
  stages.forEach(step => stage.append(new Option(step.status+' · '+step.agent,step.status)));
  const model = element('select'), effort = element('select');
  const current = element('p',undefined,'muted');
  const preview = element('textarea'); preview.readOnly = true; preview.rows = 6; preview.setAttribute('aria-label','Borrador de solicitud al operador');
  const prepare = element('button','Abrir borrador en operador','pill soft');
  prepare.type = 'button';
  const copy = element('button','Copiar solicitud','pill line');
  copy.type = 'button';
  const feedback = element('p',undefined,'muted'); feedback.setAttribute('role','status');
  function fill() {
    const step = stages.find(row => row.status === stage.value);
    if (!step) return;
    const models = [...new Set(['sonnet','opus','haiku','fable',step.explicitModel].filter(Boolean))];
    model.replaceChildren(new Option('Heredar del proyecto o rol',''),...models.map(name => new Option(name,name)));
    effort.replaceChildren(new Option('Heredar del proyecto o rol',''),...['low','medium','high','xhigh'].map(name => new Option(name,name)));
    model.value = step.explicitModel ?? ''; effort.value = step.explicitEffort ?? '';
    current.textContent = 'Valor actual sin elegir un modelo de lanzamiento: '+step.model+' ('+factoryConfigSource(step.modelOrigin)+') · '+(step.effort ?? 'esfuerzo del proveedor')+'.';
    update();
  }
  function update() {
    const step = stages.find(row => row.status === stage.value);
    if (!step) return;
    const proposed = {model:model.value || null,effort:effort.value || null};
    const original = {model:step.explicitModel,effort:step.explicitEffort};
    const changed = JSON.stringify(original) !== JSON.stringify(proposed);
    const changes = Object.keys(proposed).filter(key => proposed[key] !== original[key]).map(key =>
      proposed[key] === null ? 'Quitar '+key+' explícito (heredar).' : 'Cambiar '+key+' a '+proposed[key]+'.');
    preview.value = changed ? [
      'Preparar un cambio de configuración de Factory para la plantilla '+JSON.stringify(template.name)+' (versión '+template.version+').',
      'Etapa '+JSON.stringify(step.status)+'. '+changes.join(' '),
      'Consulta ui_snapshot y confirma que la versión sigue siendo la indicada. Si cambió, detente.',
      'Muéstrame la vista previa y el valor efectivo antes de guardar. Solo después de mi confirmación, usa crew_save_flow en mode update, conservando todos los demás pasos, instrucciones, retornos, controles y acciones posteriores.',
      'Si la validación o la autorización falla, no guardes. No inicies ni cambies ejecuciones, permisos, presupuesto ni credenciales.',
    ].join('\n') : 'No hay cambios propuestos.';
    prepare.disabled = copy.disabled = !changed;
    feedback.textContent = '';
  }
  stage.onchange = fill; model.onchange = effort.onchange = update;
  prepare.onclick = () => {
    const result = globalThis.crewFactoryConfigDraft?.(preview.value);
    feedback.textContent = result === true ? 'Borrador preparado. Revisa el mensaje y envíalo si corresponde.' :
      'El operador no está disponible o ya tiene un borrador. Copia la solicitud sin reemplazarlo.';
  };
  copy.onclick = async () => {
    try { await navigator.clipboard.writeText(preview.value); feedback.textContent = 'Solicitud copiada; todavía no se enviaron ni guardaron cambios.'; }
    catch { preview.focus(); preview.select(); feedback.textContent = 'Seleccioné el texto para que puedas copiarlo.'; }
  };
  form.append(input('Etapa',stage),current,input('Modelo explícito',model),input('Esfuerzo explícito',effort),
    element('p','Cambios para ejecuciones futuras. La plantilla existente y las ejecuciones iniciadas no cambian con este borrador. El operador verifica las reglas del proyecto y guarda solo con tu confirmación.','muted'),
    input('Vista previa de la solicitud (no enviada)',preview));
  const actions = element('div',undefined,'factory-config-actions');
  actions.append(prepare,copy); form.append(actions,feedback); fill();
  return form;
}

function renderFactoryConfiguration(data) {
  const heading = factoryConfigCard('Proyecto y motor','Datos del proyecto seleccionado y del motor que sirve este panel; no son el HEAD ni el worktree de una tarea concreta.');
  heading.append(factoryConfigMeta([
    ['Proyecto',data.project],['Crew Framework / Crew Factory','Factory integrada en el Framework'],
    ['Build del motor',data.build?.label],['Checkout del proyecto',data.checkout?.repository ?? (data.checkout ? 'Git local · remoto no identificado' : 'No verificado')],
    ['Rama actual',data.checkout?.branch ?? (data.checkout ? 'HEAD separado' : null)],['HEAD actual',data.checkout?.head],
    ['Directorio de ejecución',data.repositoryLayout === 'ticket' ? 'Worktree por ticket y repositorio seleccionado' : 'El adaptador genérico parte de la raíz del proyecto'],
  ]),factoryConfigLink('Ver ejecuciones y versiones fijadas →','#view=flows'));
  const repositories = factoryConfigCard('Repositorios conocidos','Declaraciones de .crew/repositories.json, no un inventario histórico de todos los checkouts.');
  repositories.append(factoryConfigBadge(data.repositories.status));
  if (!data.repositories.rows.length) repositories.append(element('p',data.repositories.status === 'invalid'
    ? 'No se leyó una política válida. No se infieren repositorios ni ramas.'
    : 'No hay repositorios declarados en este archivo. El checkout del proyecto se muestra arriba.','muted'));
  const repoList = element('div',undefined,'factory-config-rows');
  for (const row of data.repositories.rows) {
    const item = element('article',undefined,'factory-config-row');
    item.append(element('h3',row.repo ?? 'Repositorio sin identificar'),factoryConfigMeta([
      ['Ruta relativa declarada',row.path ?? 'Sin checkout declarado'],['Rama base esperada',row.base],
      ['Exige base vigente',factoryConfigYes(row.requireCurrentBase)],
    ])); repoList.append(item);
  }
  repositories.append(repoList);
  if (data.legacyRepositoryPolicy) repositories.append(element('p','Este adaptador también admite una política de repositorios heredada por ticket. Consulta el plan de repositorios de la tarea para ver sus checkouts efectivos.','muted'));
  repositories.append(element('p','Repositorios y ramas base: configuración por archivo de política del proyecto. El panel no cambia rutas o credenciales. El checkout real y su revisión se verifican en cada tarea.','muted'));

  const factory = factoryConfigCard('Políticas de Crew Factory','Origen: .crew/factory.json. Estas reglas son distintas de los modelos que coordinan las etapas de Crew.');
  factory.append(factoryConfigBadge(data.factory.status));
  if (!data.factory.policies.length) factory.append(element('p','No hay una política de tareas Factory legible. Esto no implica que una ejecución previa no haya tenido su propia configuración.','muted'));
  const policyGrid = element('div',undefined,'factory-config-rows');
  for (const row of data.factory.policies) {
    const box = element('article',undefined,'factory-config-row');
    const header = element('header'); header.append(element('h3',row.name === 'project' ? 'Proyecto' : row.name),factoryConfigBadge(row.status,row.status === 'valid' ? 'Política válida · ejecución no verificada' : undefined)); box.append(header);
    if (row.status === 'valid') {
      const role = value => [value?.provider,value?.model].filter(Boolean).join(' · ');
      box.append(factoryConfigMeta([
        ['Planificación',role(row.planner)],['Implementación',role(row.worker)],['Revisión',role(row.reviewer)],
        ['Aprobación del plan',row.planApproval === 'automatic' ? 'Automática' : row.planApproval === 'manual' ? 'Manual · una persona aprueba' : null],
        ...(row.publishes === undefined ? [] : [['Publicación de correcciones',!row.publishes ? 'No publica' :
          row.planApproval === 'automatic' ? 'Publica sin que intervenga una persona' : 'Publica tras aprobar el plan']]),
        ['Intentos de implementación',row.maxAttempts],
        ['Controles declarados',row.checks],['Red para worker',row.worker.network === undefined ? 'No aplica al proveedor' : factoryConfigYes(row.worker.network)],
        ['Compresión de contexto',factoryConfigYes(row.compressContext)],['Persistencia de sesiones Codex',factoryConfigYes(row.persistCodexSessions)],
      ]));
      if (row.flow.length) {
        const details = element('details');
        details.append(element('summary','Ruta propia de Factory · '+row.flow.length+' etapas'));
        for (const stage of row.flow) details.append(element('p',[stage.id,stage.type,role(stage.worker),stage.maxReturns && ('Retornos: '+stage.maxReturns)].filter(Boolean).join(' · ')));
        box.append(details);
      }
    } else box.append(element('p','Revisa la política del proyecto antes de iniciar tareas.','muted'));
    policyGrid.append(box);
  }
  factory.append(policyGrid);
  if (data.factory.overrideCount) factory.append(element('p','Excepciones por ticket registradas: '+data.factory.overrideCount+'. Una excepción puede fijar la aprobación del plan en automática o manual para su ticket, en desarrollo y en pull request, y prevalece sobre la de cada política.','muted'));
  factory.append(element('p','Solo lectura: alcance, controles, modelos internos, permisos y límites de estos pedidos se ajustan mediante la política autorizada. Se verifica la política estática y sus controles, no la disponibilidad del repositorio, herramientas o proveedor ni la preparación para ejecutar. No se exponen comandos, prompts ni secretos.','muted'));

  const workflow = factoryConfigCard('Workflow y límites','Origen: .crew/workflow.json. Los flujos fijan sus etapas y rutas al inicio; esta sección muestra las reglas actuales, no un registro de ejecuciones anteriores.');
  workflow.append(factoryConfigBadge(data.workflow.status,data.workflow.status === 'missing' ? 'Valores predeterminados' : undefined));
  if (data.workflow.gates) {
    const g = data.workflow.gates, l = data.workflow.limits;
    const limit = key => l?.[key] === undefined ? 'Sin límite declarado' : l[key].toLocaleString('es');
    workflow.append(factoryConfigMeta([
      ['Validación estricta',factoryConfigYes(g.strict)],['Board obligatorio',factoryConfigYes(g.requireBoard)],
      ['Tareas fuera del flujo',factoryConfigYes(g.allowStandalone)],['Acciones con aprobación',g.approvalCount],
      ['Autorización antes de etapa',g.authorizationStage ?? 'No declarada'],['Actualización de base',g.baseSyncStage ?? 'No declarada'],
      ['Tokens de entrada por sesión',limit('sessionInputTokens')],['Tokens por ticket',limit('ticketTokens')],
      ['Factor respecto a mediana',limit('ticketMedianRatio')],['Límite de caracteres de salida',limit('commandOutputChars')],
    ]));
    const details = element('details'); details.append(element('summary','Reglas avanzadas y rutas de roles'));
    const routing = data.workflow.routing;
    details.append(factoryConfigMeta([['Proveedor predeterminado del workflow',routing?.provider ?? 'claude · valor de Crew'],
      ['Modelo predeterminado del workflow',routing?.model ?? 'sonnet · valor de Crew'],['Esfuerzo predeterminado del workflow',routing?.effort ?? 'Valor del proveedor']]));
    const ladder = rungs => rungs.map((rung,index) => (index+1)+'. '+[rung.provider,rung.model,rung.effort].filter(Boolean).join(' · ')).join(' → ');
    if (data.workflow.retry) details.append(element('p','Retornos: '+data.workflow.retry.from.join(', ')+' → '+data.workflow.retry.to+' (límite '+data.workflow.retry.limit+'); después '+data.workflow.retry.escalate+'.'));
    else details.append(element('p','Sin regla global de retornos declarada. Cada plantilla puede definir retornos propios.'));
    for (const role of data.workflow.roles) details.append(element('p',role.status+' · '+role.agent+' · '+[role.route?.provider,role.route?.model,role.route?.effort].filter(Boolean).join(' · ') + (role.route?.escalate?.length ? ' · Escalado: '+ladder(role.route.escalate) : '')));
    for (const [status,keys] of Object.entries(g.evidence)) details.append(element('p','Evidencia '+status+': '+keys.join(', ')));
    details.append(element('p','Comandos de agente autorizados: '+g.commandCount+' · Etapas locales: '+g.localStageCount+'. No se muestran argumentos.','muted'));
    workflow.append(details);
  } else workflow.append(element('p','No hay reglas verificadas; no se pueden preparar cambios de plantilla.','muted'));

  const templates = factoryConfigCard('Plantillas editables','Origen: .crew/flows.json. Los valores efectivos de una nueva etapa también pueden depender del modelo elegido al lanzar. La edición actúa solo sobre nuevas ejecuciones.');
  templates.append(factoryConfigBadge(data.templates.status));
  if (!data.templates.rows.length) templates.append(element('p',data.templates.status === 'invalid' ? 'No se pudieron validar las plantillas.' : 'Todavía no hay plantillas disponibles.','muted'));
  for (const template of data.templates.rows) {
    const group = element('details',undefined,'factory-config-row');
    const summary = element('summary',template.name+' · '+template.steps.length+' etapas · '+(template.extended ? 'Extensión de plantilla' : 'Plantilla plana'));
    group.append(summary,element('p','Versión '+template.version+' · '+factoryConfigStatus(template.validation),'muted'));
    const rows = element('div',undefined,'factory-config-rows');
    for (const step of template.steps) {
      const row = element('section',undefined,'factory-config-row'); row.append(element('h3',step.status+' · '+step.agent));
      row.append(factoryConfigMeta([
        ['Motor',step.engine === 'agent' ? 'Agente Crew' : step.engine === 'factory' ? 'Crew Factory' : 'Comando local'],
        ['Proveedor previsto',step.provider ?? 'Lo define el motor'],['Modelo previsto',step.model ?? 'Lo define el motor'],['Origen de modelo',factoryConfigSource(step.modelOrigin)],
        ['Esfuerzo',step.effort ?? 'Predeterminado del motor o proveedor'],['Origen de esfuerzo',factoryConfigSource(step.effortOrigin)],
        ['Escalado',step.escalate.length ? step.escalate.map((rung,index) => (index+1)+'. '+[rung.provider,rung.model,rung.effort].filter(Boolean).join(' · ')).join(' → ') : 'No declarado'],
        ['Retorno ante rechazo',step.onRejected ? step.onRejected+' · hasta '+step.maxReturns : 'Detiene'],
      ])); rows.append(row);
    }
    group.append(rows,element('p','Al completar: '+(template.after?.join(', ') || 'sin acciones posteriores')+'.','muted'));
    if (template.canDraft) group.append(factoryConfigDraft(template));
    else group.append(element('p',template.validation === 'invalid' ? 'La plantilla no pasa la validación de roles o transiciones. Revisa workflow.json y Mi Crew.' : template.extended ? 'Esta extensión conserva sus reglas originales. Edita su definición con el procedimiento del equipo, no se transforma a una plantilla plana.' : 'Activa el operador del proyecto para preparar cambios mediante crew_save_flow.','muted'));
    templates.append(group);
  }
  templates.append(factoryConfigLink('Ver plantillas y ejecuciones en Flujos →','#view=flows'));

  const capabilities = factoryConfigCard('Capacidades, memoria y auditoría','El catálogo contiene los agentes y capacidades reales. La configuración de un proyecto no demuestra por sí sola que un agente haya reutilizado memoria.');
  const links = element('div',undefined,'factory-config-actions');
  links.append(factoryConfigLink('Agentes →','#view=crew&group=agents'),factoryConfigLink('Skills →','#view=crew&group=skills'),
    factoryConfigLink('Herramientas →','#view=crew&group=tools'),factoryConfigLink('Conocimiento →','#view=crew&group=knowledge'),
    factoryConfigLink('Mejora continua →','#view=improve'),factoryConfigLink('Auditoría del proyecto →','#view=project-status'));
  capabilities.append(links,element('p','La memoria Markdown opcional se gestiona con crew memory; el histórico con crew recall. Estos comandos trabajan sobre el proyecto seleccionado. No se inventa un interruptor global de aprendizaje.','muted'));
  factoryConfigContent.replaceChildren(heading,repositories,factory,workflow,templates,capabilities);
}
async function loadFactoryConfiguration() {
  const request = ++factoryConfigRequest;
  factoryConfigFeedback.textContent = 'Leyendo configuración del proyecto…';
  try {
    const response = await fetch('factory-configuration',{cache:'no-store'});
    if (!response.ok) throw Error('Unavailable');
    const data = await response.json();
    if (request !== factoryConfigRequest || !factoryConfigurationView()) return;
    renderFactoryConfiguration(data);
    factoryConfigFeedback.textContent = '';
    factoryConfigTime.textContent = 'Leído '+new Date(data.checkedAt).toLocaleString('es');
  } catch {
    if (request !== factoryConfigRequest || !factoryConfigurationView()) return;
    factoryConfigContent.replaceChildren();
    factoryConfigTime.textContent = '';
    factoryConfigFeedback.textContent = 'No se pudo leer la configuración. Actualiza para volver a consultar; no se muestran valores antiguos.';
  }
}
document.querySelector('#factory-config-refresh').onclick = loadFactoryConfiguration;
