// Pausas que no dicen nada sobre las rondas de revisión.
const unjudged = new Set(['operator', 'provider-error', 'setup-failed', 'check-environment', 'workspace',
  'worker-spawn-failed', 'worker-launch-interrupted', 'worker-launch-unconfirmed', 'candidate-changed',
  'pr-worktree-changed', 'pr-changed'])

// Código de salida y motivo: 0 convergió, 1 no convergió, 2 no se pudo juzgar.
export function judge(run, state, record) {
  if (run.timedOut) return [2, 'Se agotó el tiempo de la ejecución']
  if (!state) return [2, run.output.trim().split('\n').at(-1) || 'Crew no registró la ejecución']
  const requested = record.rounds.some(round => round.verdict === 'changes-requested')
  if (state.phase === 'review') {
    return requested && record.workerLaunches ? [0, null] : [2, 'Aprobado sin correcciones de la revisión']
  }
  // El mensaje completo: es lo único que queda de la causa al borrar el temporal.
  const reason = state.outcome?.message ?? 'Crew quedó en la fase ' + state.phase
  return [state.phase === 'paused' && requested && !unjudged.has(record.pauseReason) ? 1 : 2, reason]
}
