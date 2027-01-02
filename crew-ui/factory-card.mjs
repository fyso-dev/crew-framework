// The Crew Factory request of a run, in Flujos. server.mjs inlines this module: the page shares one script scope.
const factoryStates = {scoping:'Definiendo el alcance',starting:'Iniciando',active:'En ejecución','awaiting-approval':'Espera tu aprobación',
  paused:'En pausa',interrupted:'Interrumpido',review:'Aprobado por la revisión',failed:'Falló',rejected:'Plan rechazado',
  pending:'Publicando',blocked:'Publicación bloqueada'}
const factoryAnswers = {approve:'Aprobar plan',accept:'Aceptar y cerrar',reject:'Rechazar',pause:'Pausar',resume:'Reanudar'}
// A result without changes was neither planned for approval nor reviewed.
const factoryTitle = factory => !factory.noChange ? factoryName(factoryStates,factory.status)
  : factory.noChange.accepted ? 'Aceptado sin cambios' : factory.status === 'rejected' ? 'Devuelto' : 'Sin cambios'
const factoryDrafts = new Map(), factoryDeciding = new Set(), factoryFeedback = new Map()
const factoryName = (names, value) => Object.hasOwn(names,value) ? names[value] : value

const factoryFlowStages = [
  ['scope','Alcance'], ['plan','Planificación'], ['approval','Aprobación'],
  ['file','Implementación'], ['check','Controles'], ['review','Revisión'],
]
const factoryStageKind = {planning:'plan', executing:'file', verifying:'check', reviewing:'review', inspected:'review'}

// Factory can return to implementation after a check or review fails.
export function factoryFlowProgress(factory, status) {
  // Without changes there was nothing to check or review, so those steps never read as done.
  if (factory?.noChange) return factoryFlowStages.map(([key,label]) => ({label,
    state: ['check','review'].includes(key) ? 'pending' : key !== 'file' || factory.noChange.accepted ? 'done'
      : factory.status === 'rejected' ? 'failed' : 'waiting'}))
  const failed = status === 'blocked' || ['failed','rejected'].includes(factory?.status)
  const done = status === 'completed' || factory?.status === 'review'
  const failedBlock = factory?.blocks.find(block => block.state === 'failed')
  const kind = ['awaiting-approval','rejected'].includes(factory?.status) ? 'approval'
    : (failed && failedBlock?.kind) || factoryStageKind[factory?.stage] ||
      (factory?.plan ? 'approval' : factory?.files ? 'plan' : 'scope')
  const current = done ? factoryFlowStages.length - 1 : factoryFlowStages.findIndex(([key]) => key === kind)
  return factoryFlowStages.map(([, label], index) => ({
    label,
    state: done || index < current ? 'done' : index > current ? 'pending'
      : status === 'paused' ? 'paused' : failed ? 'failed' : kind === 'approval' ? 'waiting' : 'active',
  }))
}

export function factoryStageEntries(stages, element) {
  const states = {done:'completada',active:'en curso',waiting:'por aprobar',paused:'en pausa',failed:'falló',pending:'pendiente'}
  return stages.map(({label,state}) => {
    const step = element('li',label)
    step.dataset.state = state
    step.title = label + ' · ' + states[state]
    step.setAttribute('aria-label',step.title)
    if (state !== 'pending' && state !== 'done') {
      step.dataset.current = ''
      step.setAttribute('aria-current','step')
    }
    return step
  })
}

/** Totals of what the core reports. A role whose usage is unknown adds nothing and is not hidden as zero. */
export function factoryUsage(usage) {
  const known = usage.filter(row => row.input !== null || row.output !== null)
  if (!known.length) return ''
  const sum = key => known.reduce((total,row) => total + (row[key] ?? 0),0).toLocaleString('es')
  const missing = usage.length - known.length
  return sum('input') + ' tokens de entrada (' + sum('cached') + ' en caché) · ' + sum('output') + ' de salida' +
    (missing ? ' · ' + missing + ' sin datos' : '')
}

export function factoryConversationSessions({factory}) {
  const requests = [...(factory.previous ?? []),factory]
  return requests.flatMap((request,index) => factoryRequestSessions(request).map(session => ({
    ...session,execution:requests.length > 1 ? index+1 : undefined,
  })))
}

export function factorySystemActivity({factory}) {
  const requests = [...(factory.previous ?? []),factory]
  return requests.flatMap((request,index) => (request.evidence ?? []).filter(event => event.kind === 'system')
    .map((event,order) => ({...event,key:request.id + ':system:' + event.time + ':' + order,
      execution:requests.length > 1 ? index+1 : undefined})))
}

export function factoryCheckName(command) {
  if (!command.startsWith('node -e ')) return command
  const npm = /execFileSync\(\s*'npm'\s*,\s*\[((?:\s*'[a-zA-Z0-9@/._:-]+'\s*,?)+)\]/.exec(command)
  return npm ? ['npm',...Array.from(npm[1].matchAll(/'([^']+)'/g),match => match[1])].join(' ')
    : 'node -e · Script del proyecto'
}

function factoryRequestSessions(factory) {
  const agents = {scope:'Agente de alcance',plan:'Planificador',approval:'Usuario',
    file:'Desarrollador',check:'Crew Factory',review:'Revisor'}
  const sessions = new Map()
  const ensure = (kind, attempt) => {
    const key = factory.id + ':' + kind + ':' + attempt
    if (!sessions.has(key)) {
      const label = factoryFlowStages.find(([name]) => name === kind)[1]
      sessions.set(key,{key,kind,label,attempt,agent:agents[kind],lines:[],technical:[]})
    }
    return sessions.get(key)
  }
  const evidence = factory.evidence ?? []
  const activeControl = factory.live && factory.status === 'active' && factory.stage === 'verifying'
    ? evidence.findLast(event => event.kind === 'check' && event.checkStatus && (event.attempt ?? 1) === (factory.attempt ?? 1))
    : undefined
  if (factory.files?.length || factory.criteria?.length) {
    const scope = ensure('scope',1)
    if (factory.files?.length) scope.lines.push('Archivos: ' + factory.files.join(', '))
    scope.lines.push(...(factory.criteria ?? []))
  }
  if (factory.plan) ensure('plan',1).lines.push(factory.plan)
  const usageKinds = {scope:'scope',plan:'plan',worker:'file',review:'review'}
  for (const row of factory.usage) {
    const kind = usageKinds[row.kind]
    if (!kind) continue
    const session = ensure(kind,row.attempt ?? 1)
    session.model = row.model
    session.status = row.status
  }
  for (const session of factory.sessions ?? []) {
    const kind = usageKinds[session.role]
    if (!kind) continue
    const item = ensure(kind,session.attempt)
    item.time ??= session.at
    ;(item.sessionIds ??= []).push(session.id)
  }
  for (const event of evidence) {
    if (event.kind === 'system') continue
    const session = ensure(event.kind,['scope','plan','approval'].includes(event.kind) ? 1 : event.attempt ?? 1)
    session.time ??= event.time
    if (event.checkStatus && event.command) {
      const status = event.checkStatus === 'running' && event !== activeControl ? 'unconfirmed' : event.checkStatus
      const check = {...event,status,name:factoryCheckName(event.command)}
      ;(session.checks ??= []).push(check)
      if (status === 'running') {
        session.activeCheck = check
        session.status = 'en curso'
      }
      continue
    }
    const technical = event.kind === 'check' || event.kind === 'file' || event.label === 'Actividad'
    const target = technical ? session.technical : session.lines
    const line = [event.label,event.detail].filter(Boolean).join(' · ')
    if (!target.includes(line) || event.label === 'Actividad') target.push(line)
  }
  return [...sessions.values()].sort((left,right) => {
    const order = session => factoryFlowStages.findIndex(([kind]) => kind === session.kind)
    const preflight = session => order(session) < 3
    if (preflight(left) || preflight(right)) return order(left) - order(right)
    return left.attempt - right.attempt || order(left) - order(right)
  })
}

export function factoryPlan(factory, element, {collapsible = false} = {}) {
  const plan = element(collapsible ? 'details' : 'section',undefined,'factory-plan')
  plan.append(element(collapsible ? 'summary' : 'h4','Plan de implementación'))
  if (factory.approvalMode === 'automatic') plan.append(element('small','Aprobación automática','muted'))
  plan.append(messageBody(factory.plan))
  return plan
}

// What a failed check printed. Only text nodes: the output is not trusted.
export function factoryCheckOutput({failures,outputTail}, element, key) {
  const parts = []
  if (failures?.length) {
    const names = element('pre')
    names.append(element('code',failures.join('\n')))
    parts.push(element('small','Tests que fallaron'),names)
  }
  if (outputTail) {
    const details = element('details',undefined,'check-tail')
    // The page keeps this one open across its updates.
    details.dataset.step = 'check-output:' + key
    const tail = element('pre')
    tail.append(element('code',outputTail))
    details.append(element('summary','Final de la salida'),tail)
    parts.push(details)
  }
  return parts
}

export function factoryCard(item, {element, request, reload, showPlan = true}) {
  const factory = item.factory
  const box = element('section',undefined,'flow-factory')
  box.dataset.factory = factory.id
  const title = element('h4','Crew Factory · ' + factoryTitle(factory))
  box.append(title)
  if (factory.title) box.append(element('p',factory.title,'factory-title'))
  if (factory.pullRequest?.url.startsWith('https://github.com/')) {
    const link = element('a','PR #' + factory.pullRequest.number + ' en GitHub')
    link.href = factory.pullRequest.url
    link.target = '_blank'
    link.rel = 'noreferrer'
    box.append(link)
  }
  if (factory.reason) box.append(element('p',factory.reason,'flow-reason'))
  // The reason already quotes it while the result waits.
  if (factory.noChange?.accepted) box.append(element('p','Evidencia del worker · ' + factory.noChange.evidence))
  if (factory.checkFailure) box.append(...factoryCheckOutput(factory.checkFailure,element,factory.id))
  const progress = [factory.attempt && 'Intento · ' + factory.attempt,
    factory.usage.length && 'Consumo · ' + factoryUsage(factory.usage)].filter(value => value && !value.endsWith('· '))
  if (progress.length) box.append(element('small',progress.join(' · ')))
  if (factory.changedFiles?.length)
    box.append(element('p','Archivos cambiados · ' + factory.changedFiles.join(', ')))
  if (showPlan && factory.plan) box.append(factoryPlan(factory,element))
  const key = factory.id + ':' + factory.digest
  const feedback = element('span',factory.queued ? 'Respuesta guardada; espera el turno del agente.' : factory.deciding ? 'Decisión enviada. La etapa la está aplicando.' : factoryFeedback.get(key) ?? '')
  feedback.setAttribute('role','status')
  if (!factory.decisions.length) {
    if (feedback.textContent) box.append(feedback)
    return box
  }
  let input
  const returnable = factory.decisions.includes('accept')
  if (factory.decisions.includes('reject')) {
    const label = element('label',returnable ? 'Comentario · obligatorio para devolver, llega al próximo intento'
      : 'Comentario opcional · al rechazar llega al próximo intento')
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
    const button = element('button',returnable && decision === 'reject' ? 'Devolver' : factoryAnswers[decision],
      'pill ' + (decision === 'reject' ? 'line' : 'soft'))
    button.type = 'button'
    button.disabled = factoryDeciding.has(key)
    button.onclick = async event => {
      if (!event.isTrusted || factoryDeciding.has(key)) return
      if (returnable && decision === 'reject' && !input.value.trim()) {
        feedback.textContent = 'Escribe un comentario para devolver el resultado.'
        return
      }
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
