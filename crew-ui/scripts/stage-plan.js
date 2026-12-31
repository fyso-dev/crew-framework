// stage-plan:start
// The plan of an automatic plan stage, read in the dialog of the design plan. There is nothing to approve or reject.
const stagePlanRow = document.querySelector('#stage-plan');
const stagePlanOpen = document.querySelector('#stage-plan-open');
const stagePlanStatus = document.querySelector('#stage-plan-status');
function renderStagePlan(visible) {
  const run = visible ? designRun() : undefined;
  const task = run?.stagePlan ? run.task : '';
  if (stagePlanRow.dataset.task !== task) say(stagePlanStatus, '');
  stagePlanRow.dataset.task = task;
  stagePlanRow.hidden = !task;
}
stagePlanOpen.addEventListener('click', async () => {
  const task = designRun()?.task;
  if (!task || stagePlanRow.hidden) return;
  say(stagePlanStatus, 'Cargando el plan…');
  stagePlanOpen.disabled = true;
  const current = () => designRun()?.task === task && !stagePlanRow.hidden;
  try {
    const view = await designRequest('flow-plan?task=' + encodeURIComponent(task));
    if (!current()) return;
    say(stagePlanStatus, '');
    showPlan(view, view.altered ? 'La copia del plan que leen las etapas falta o cambió. Este es el texto del registro del flujo.' : '', true, true);
  } catch (error) {
    if (current()) say(stagePlanStatus, failureText(error));
  } finally { stagePlanOpen.disabled = false; }
});
// stage-plan:end
