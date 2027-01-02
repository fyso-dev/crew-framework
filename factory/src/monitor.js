const validAttempt = attempt => Number.isSafeInteger(attempt) && attempt > 0

export const pauseReasons = {
  operator: 'Pausa solicitada por el operador',
  'worker-spawn-failed': 'No se pudo iniciar el worker',
  'provider-error': 'El proveedor terminó un turno sin respuesta',
  'check-environment': 'El entorno impidió completar un control',
  'setup-failed': 'Falló la preparación del worktree',
  'worker-no-changes': 'El worker no cambió nada después del control fallido',
  'no-change-needed': 'El worker indica que no hace falta ningún cambio',
  'flow-returns-exhausted': 'El flujo alcanzó el límite de rechazos de una etapa',
  'flow-rejected': 'Una etapa rechazó el cambio y el flujo no define cómo seguir',
  'flow-attempts-exhausted': 'No quedan lanzamientos suficientes para la siguiente etapa del flujo',
  'pr-out-of-scope': 'La corrección está fuera de los archivos que se pueden editar',
  'pr-changed': 'El PR cambió, se cerró o se mergeó durante la validación',
  'pr-unavailable': 'No se pudo leer el PR en GitHub',
  'pr-worktree-changed': 'El worktree de la validación tiene cambios que no hizo ningún worker',
}

const stageEvents = {
  planning: 'planning', attempt: 'executing', verifying: 'verifying', reviewing: 'reviewing',
}

export function taskStages(history) {
  let current, attempt, simpleAttempt
  for (const event of history) {
    // Simple tasks record the attempt on the worker, not on its subsequent checks.
    if (event.type === 'attempt') simpleAttempt = event.stage === undefined ? event.attempt : undefined
    const simpleCheck = event.type === 'check' && Array.isArray(event.command) && validAttempt(simpleAttempt)
    const started = simpleCheck ? 'verifying' : stageEvents[event.type]
    const recorded = event.stage === undefined ? started : event.stage
    if (recorded === undefined) continue
    current = typeof recorded === 'string' && recorded.trim().length > 0 ? recorded : null
    attempt = simpleCheck ? simpleAttempt : event.attempt
  }
  return { current, attempt }
}
