// The Crew Factory request of a run, in Flujos. server.mjs inlines this module: the page shares one script scope.
const factoryStates = {scoping:'Definiendo el alcance',starting:'Iniciando',active:'En ejecución','awaiting-approval':'Espera tu aprobación',
  paused:'En pausa',interrupted:'Interrumpido',review:'Aprobado por la revisión',failed:'Falló',rejected:'Plan rechazado'}
const factoryStages = {planning:'Planificación',executing:'Implementación',verifying:'Verificación',reviewing:'Revisión',inspected:'Inspección'}
const factoryBlockStates = {done:'listo',active:'en curso',pending:'pendiente',failed:'falló'}
const factoryAnswers = {approve:'Aprobar plan',reject:'Rechazar',pause:'Pausar',resume:'Reanudar'}
const factoryDrafts = new Map(), factoryDeciding = new Set(), factoryFeedback = new Map()
const factoryName = (names, value) => Object.hasOwn(names,value) ? names[value] : value

/** Totals of what the core reports. A role whose usage is unknown adds nothing and is not hidden as zero. */
export function factoryUsage(usage) {
  const known = usage.filter(row => row.input !== null || row.output !== null)
  if (!known.length) return ''
  const sum = key => known.reduce((total,row) => total + (row[key] ?? 0),0).toLocaleString('es')
  const missing = usage.length - known.length
  return sum('input') + ' tokens de entrada (' + sum('cached') + ' en caché) · ' + sum('output') + ' de salida' +
    (missing ? ' · ' + missing + ' sin datos' : '')
}

export function factoryCard(item, {element, request, reload}) {
  const factory = item.factory
  const box = element('section',undefined,'flow-factory')
  box.dataset.factory = factory.id
  const title = element('h4','Crew Factory · ' + factoryName(factoryStates,factory.status))
  box.append(title)
  if (factory.title) box.append(element('p',factory.title,'factory-title'))
  if (factory.reason) box.append(element('p',factory.reason,'flow-reason'))
  if (factory.blocks.length) {
    const blocks = element('ol',undefined,'factory-blocks')
    for (const {label,state} of factory.blocks) {
      const block = element('li')
      block.dataset.state = state
      block.title = label + ' · ' + factoryName(factoryBlockStates,state)
      block.append(element('span',block.title))
      blocks.append(block)
    }
    box.append(blocks)
  }
  const progress = [factory.stage && 'Etapa · ' + factoryName(factoryStages,factory.stage),factory.attempt && 'Intento · ' + factory.attempt,
    factory.usage.length && 'Consumo · ' + factoryUsage(factory.usage)].filter(value => value && !value.endsWith('· '))
  if (progress.length) box.append(element('small',progress.join(' · ')))
  const list = (name, values) => {
    if (!values?.length) return
    const node = element('ul')
    for (const value of values) node.append(element('li',value))
    box.append(element('h5',name),node)
  }
  list(factory.changedFiles ? 'Archivos cambiados' : 'Archivos que puede cambiar',factory.changedFiles ?? factory.files)
  list('Criterios',factory.criteria)
  // Whoever approves reads the plan: it folds only after the decision.
  if (factory.plan && factory.decisions.includes('approve')) box.append(element('h5','Plan'),element('pre',factory.plan))
  else if (factory.plan) {
    const plan = element('details')
    plan.dataset.step = JSON.stringify(['factory-plan',item.task])
    plan.append(element('summary','Plan'),element('pre',factory.plan))
    box.append(plan)
  }
  const key = factory.id + ':' + factory.digest
  const feedback = element('span',factory.deciding ? 'Decisión enviada. La etapa la está aplicando.' : factoryFeedback.get(key) ?? '')
  feedback.setAttribute('role','status')
  if (!factory.decisions.length) {
    if (feedback.textContent) box.append(feedback)
    return box
  }
  let input
  if (factory.decisions.includes('reject')) {
    const label = element('label','Comentario opcional · al rechazar llega al próximo intento')
    input = element('textarea')
    input.rows = 2
    input.maxLength = 500
    // The page keeps the focus and the caret of this field across its updates.
    input.dataset.approval = key
    input.value = factoryDrafts.get(key) ?? ''
    input.oninput = () => factoryDrafts.set(key,input.value)
    label.append(input)
    box.append(label)
  }
  const buttons = factory.decisions.map(decision => {
    const button = element('button',factoryAnswers[decision],'pill ' + (decision === 'reject' ? 'line' : 'soft'))
    button.type = 'button'
    button.disabled = factoryDeciding.has(key)
    button.onclick = async event => {
      if (!event.isTrusted || factoryDeciding.has(key)) return
      factoryDeciding.add(key)
      for (const other of buttons) other.disabled = true
      feedback.textContent = 'Registrando decisión…'
      try {
        await request('flow-factory',{task:item.task,attemptId:factory.attemptId,id:factory.id,digest:factory.digest,decision,
          comment:decision === 'reject' ? input.value : ''})
        factoryDrafts.delete(key)
        factoryFeedback.delete(key)
      } catch (error) { factoryFeedback.set(key,error.message) }
      finally {
        factoryDeciding.delete(key)
        await reload().catch(() => { feedback.textContent = 'No se pudo actualizar. Verifica el estado antes de repetir.' })
      }
    }
    return button
  })
  box.append(...buttons,feedback)
  return box
}
