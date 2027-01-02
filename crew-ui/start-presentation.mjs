const states = {
  starting:['Iniciando','esperar la confirmación de arranque de Factory'],
  queued:['En cola','seguir el arranque en Crew'],
  running:['En curso','seguir la etapa actual en Crew'],
  advancing:['Avanzando','seguir la transición en Crew'],
  approval:['Por aprobar','aprobar o rechazar el plan en Crew'],
  paused:['En pausa','reanudarla en Crew'],
  'waiting-human':['Espera una decisión','responder en Crew'],
  'waiting-ci':['Esperando CI','seguir el resultado de los controles en Crew'],
  completed:['Completado','ver el resultado en Crew'],
  blocked:['Bloqueado','revisar el motivo y las opciones en Crew'],
  stopping:['Deteniendo','esperar a que Crew confirme que el agente terminó'],
  stopped:['Detenida','relanzarla con indicaciones o descartarla en Crew'],
  'in_progress':['Creando worktree','esperar a que termine la creación del worktree'],
  incomplete:['Worktree incompleto','revisar el worktree antes de volver a iniciar'],
  failed:['Falló','revisar el motivo antes de volver a iniciar'],
}

export function describeTicketStart(result) {
  const [stateLabel,nextAction] = Object.hasOwn(states,result.status) ? states[result.status] : [result.status,'ver el estado en Crew']
  return {...result,stateLabel,nextAction}
}
