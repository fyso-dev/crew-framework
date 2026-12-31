// first-steps:start
// With the operator, "Primeros pasos" asks it for a setup guide in the chat (operator.js); without it, the written guide opens.
function flowGuideText() {
  return document.documentElement?.dataset?.operator ? {
    lead:'Cada plantilla define los pasos y los roles. El operador puede crearla, editarla o iniciar una ejecución.',
    empty:'Todavía no hay plantillas. Puedes pedirle al operador que cree una.',
  } : {
    lead:'Abre «Primeros pasos» para conectar un agente y elegir una plantilla. En el móvil, pulsa Tickets → Primeros pasos.',
    empty:'Todavía no hay plantillas. Si usas Fyso, consulta «Primeros pasos» para configurar el departamento Crew.',
  };
}
const firstSteps = document.querySelector('#first-steps');
const firstStepsEmpty = document.querySelector('#first-steps-empty');
const firstStepsFeedback = document.querySelector('#first-steps-feedback');
function openFirstSteps() {
  firstStepsFeedback.textContent = '';
  firstSteps.showModal();
  document.querySelector('#first-steps-body').scrollTop = 0;
}
for (const id of ['#first-steps-open','#first-steps-start']) {
  const opener = document.querySelector(id);
  opener.onclick = () => globalThis.crewStartGuide ? globalThis.crewStartGuide() : openFirstSteps();
  if (!document.documentElement.dataset.operator) continue;
  opener.removeAttribute('aria-haspopup');
  opener.setAttribute('aria-controls','operator-chat');
}
if (document.documentElement.dataset.operator) {
  document.querySelector('#first-steps-heading').textContent = 'Configura Crew con ayuda del operador';
  document.querySelector('#first-steps-empty p').textContent = 'El operador revisa qué está listo y qué falta, y te guía un paso por vez. Se le pide no cambiar nada sin tu sí, pero puede ejecutar comandos en este equipo.';
  document.querySelector('#first-steps-start').textContent = 'Empezar con el operador';
}
document.querySelector('#first-steps-close').onclick = () => firstSteps.close();
document.querySelector('#first-steps-copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(document.querySelector('#first-steps-example').textContent);
    firstStepsFeedback.textContent = 'Ejemplo copiado. No se envió nada.';
  } catch {
    firstStepsFeedback.textContent = 'Selecciona el ejemplo y cópialo manualmente.';
  }
};
// The welcome of a project without sessions. Says whether it is showing.
function renderFirstSteps(showSessions,keys) {
  const welcome = hasLoaded && showSessions && !selected && !keys.length;
  firstStepsEmpty.hidden = !welcome;
  const steps = flowTemplates?.delivery;
  const hint = !hasLoaded || !flowTemplates
    ? 'Consulta las plantillas disponibles en Flujos → Plantillas.'
    : Array.isArray(steps) && steps.length
      ? 'En Flujos → Plantillas, comprueba los roles y las etapas de «delivery». La plantilla original de Fyso tiene tres etapas (desarrollo, revisión y QA).'
      : 'Si usas Fyso y aún no tienes el departamento Crew, ve a Agentes → Agregar departamento → Crew → Revisar y aplicar → Aplicar cambios. Si Crew ya figura, no lo agregues otra vez porque lo reemplazarías. Busca «delivery» en Flujos → Plantillas.';
  const delivery = document.querySelector('#first-steps-delivery');
  // A refresh can arrive while the reader is selecting text by hand.
  if (delivery.textContent !== hint) delivery.textContent = hint;
  return welcome;
}
// first-steps:end
