// Text returned to a supervisor comes from this catalogue. Never use a
// finding's source text, an owner's explanation or a handoff as instructions.
export const rows = [
  ['find','upkeep','Mantenimiento'],
  ['find','tools','Herramientas'],
  ['build','principles','Principios'],
  ['build','instructions','Instrucciones'],
  ['build','safety','Seguridad'],
  ['build','fresh-copy','Copia limpia'],
  ['check','self-check','Autoverificación'],
  ['check','second-review','Segunda revisión'],
  ['ship','merge','Merge'],
]

const unknown = (row,source,message) => ({row,source,message,level:'unknown'})
const gap = (row,source,message,owner,priority,action,check) =>
  ({row,source,message,level:'gap',owner,priority,action,check})

const flows = '.crew/flows.json', workflow = '.crew/workflow.json', guide = 'AGENTS.md'
const owner = 'Responsable del proyecto', maintainer = 'Mantenimiento de Crew', supervisor = 'Supervisor'
export const rules = {
  'schedule-unknown':unknown('upkeep','.github/workflows','Sin tarea periódica de agente identificable en CI. La agenda externa queda sin verificar.'),
  'tools-unknown':unknown('tools','.mcp.json','Sin conexión MCP verificable en el repositorio.'),
  'bad-tools':gap('tools','.mcp.json','La configuración MCP es inválida.',owner,'P2',
    'Revisar la configuración local sin exponer sus valores.','El archivo declara al menos un servidor válido sin credenciales escritas.'),
  'tool-secret':gap('tools','.mcp.json','Posible credencial en la configuración MCP.',owner,'P1',
    'Inspeccionar el archivo en privado y evaluar la revocación con el propietario.','El propietario confirma la remediación y el archivo deja de exponer el valor.'),
  'principles-unknown':unknown('principles',guide,'No se identificaron los tres temas de producto, diseño y seguridad.'),
  'missing-guide':gap('instructions',guide,'Falta una guía compartida con contenido.',supervisor,'P2',
    'Proponer una guía para el objetivo, las comprobaciones y los límites.','Una copia limpia contiene AGENTS.md y sus referencias se resuelven.'),
  'broken-guide':gap('instructions',guide,'Una importación o un comando documentado carece de destino.',supervisor,'P2',
    'Contrastar la línea indicada con los archivos y scripts de la revisión.','Cada referencia se resuelve y el responsable comprueba el comando en una copia aislada.'),
  'goal-unknown':unknown('instructions','.crew/goal.md','Sin Goal verificable en las fuentes seleccionadas. Su aprobación requiere confirmación independiente.'),
  'contract-unknown':unknown('instructions',guide,'No se pudo verificar la lectura compartida o la herramienta indicada.'),
  'graph-limit':unknown('instructions',flows,'Más de 64 flujos. No se evaluó el grafo.'),
  'workflow-limit':unknown('instructions',workflow,'La cantidad de estados supera el límite de la auditoría.'),
  'template-unknown':unknown('instructions',flows,'Esta instalación no pudo leer la plantilla estándar del flujo.'),
  'invalid-capabilities':gap('instructions','.crew/config.json','Las capacidades declaradas no coinciden con los roles del proyecto.',owner,'P2',
    'Revisar las capacidades de cada rol.','Cada rol declarado existe y especifica si edita o revisa mediante dos valores booleanos.'),
  'invalid-audit':gap('instructions','.crew/config.json','La configuración de criterios o respuestas de Crew es inválida.',owner,'P2',
    'Revisar audit.expects y audit.answers.','Los criterios y respuestas son válidos y tienen identificadores únicos.'),
  'invalid-standard':gap('instructions','.openfactory.json','Hay criterios o respuestas inválidas en la configuración de OpenFactory.',owner,'P2',
    'Revisar expects y answers.','Los criterios y respuestas son válidos y tienen identificadores únicos.'),
  'invalid-flow':gap('instructions',flows,'Definición de flujo inválida.',supervisor,'P2',
    'Revisar etapas, extensión y destinos de rechazo del flujo señalado.','El validador nativo acepta la definición y todos sus retornos apuntan a etapas anteriores.'),
  'invalid-workflow':gap('instructions',workflow,'Política o transiciones inválidas.',owner,'P1',
    'Revisar la política sin delegar cambios de permisos.','El analizador nativo valida la política y se mantienen todas las restricciones autorizadas.'),
  'workflow-role':gap('instructions',workflow,'Un estado remite a un rol no disponible.',supervisor,'P2',
    'Identificar el perfil vinculado al estado y revisar su disponibilidad.','El proyecto resuelve la referencia a un perfil de desarrollo válido.'),
  'missing-role':gap('instructions',flows,'El perfil de una etapa falta o está vacío.',supervisor,'P2',
    'Contrastar el agente de la etapa con los perfiles del proyecto y los provistos por Crew.','El proyecto resuelve el perfil de esa etapa sin crear identidades ni ampliar permisos.'),
  'invalid-path':gap('instructions',flows,'El flujo no respeta los roles, las transiciones o las rutas permitidas.',owner,'P1',
    'Comparar el flujo con workflow.json y solicitar revisión del camino afectado.','La ruta completa y los retornos satisfacen la política vigente sin debilitarla.'),
  'policy-empty':gap('safety','crew-ui/launch.mjs','PR #109 · Sin comandos permitidos, acceptEdits deja la política de la reserva sin protección de edición. La versión del flujo no cubre esa política.',maintainer,'P1',
    'Proponer protección de la reserva incluso sin comandos y verificar su integridad antes de cada etapa.','Pruebas independientes confirman que alterar la lista reservada no otorga comandos en la etapa siguiente ni al reintentar.'),
  'policy-commands':gap('safety',workflow,'PR #109 · Los comandos ejecutan código con la cuenta local. La restricción de edición no protege la política frente a comandos.',owner,'P1',
    'Revisar el aislamiento de comandos y la integridad de las reservas fuera del alcance del agente.','Se demuestra en un entorno aislado que una etapa no puede ampliar su lista de comandos.'),
  'policy-unknown':unknown('safety',workflow,'PR #109 · Integridad de la política de comandos sin verificar.'),
  'stops-unknown':unknown('safety',guide,'No se pudo determinar qué acciones requieren autorización.'),
  'no-remote':gap('fresh-copy','Git','La copia no tiene remoto configurado.',owner,'P3',
    'Confirmar con el propietario cómo se obtiene una copia reproducible.','Otra copia aislada identifica el origen y completa las pruebas autorizadas para el mismo SHA.'),
  'lockfile-missing':gap('fresh-copy','package.json','El paquete declara dependencias sin un archivo de bloqueo reconocido.',supervisor,'P2',
    'Identificar el gestor de paquetes y proponer una instalación reproducible.','Una copia limpia instala las versiones fijadas y completa las comprobaciones.'),
  'no-ci':unknown('fresh-copy','.github/workflows','Falta una configuración de CI reconocible en la revisión.'),
  'ci-unknown':unknown('fresh-copy','.github/workflows','No se identificó una tarea con checkout y pruebas.'),
  'package-unknown':unknown('fresh-copy','package.json','El gestor o la configuración de dependencias no se pudo interpretar.'),
  'tests-unknown':unknown('self-check',guide,'No se identificaron pruebas junto con una instrucción para ejecutarlas.'),
  'review-unmapped':unknown('second-review',flows,'Falta un camino interpretable de edición a revisión o hay etapas sin mapear.'),
  'review-bypass':gap('second-review',flows,'Una ruta termina con cambios sin revisión de un rol distinto.',supervisor,'P1',
    'Revisar el camino señalado desde la última edición hasta el final del flujo.','Todas las rutas pasan por revisión y una sesión distinta aprueba el SHA entregado después de la última edición.'),
  'review-identity':gap('second-review','.crew/flows/','La revisión registrada comparte sesión o rol con una edición de la misma entrega.',supervisor,'P1',
    'Comprobar el recibo y solicitar una revisión independiente del HEAD entregado.','El último intento de revisión confirma el mismo SHA desde un rol y una sesión distintos de todos los autores.'),
  'manual-bypass':gap('second-review',workflow,'Una transición manual permite cerrar desde desarrollo sin pasar por revisión.',owner,'P1',
    'Examinar la ruta manual de dev a done y sus controles externos.','La política autorizada impide eludir la revisión y el caso negativo queda probado.'),
  'merge-unknown':unknown('merge',guide,'Falta identificar quién sigue los fallos de CI y comentarios o quién decide el merge.'),
}

// Crew keeps its original gap/unknown view. The standard distinguishes
// omissions a team may explain from defects a declaration cannot waive.
const missing = new Set(['missing-guide','lockfile-missing','no-remote','principles-unknown',
  'tests-unknown','merge-unknown','stops-unknown','no-ci'])
export function explain(finding) {
  const {source,level,message,priority} = rules[finding.id]
  const kind = missing.has(finding.id) ? 'missing' : level === 'gap' ? 'problem' : 'ask'
  return {...finding,source,level,kind,message,...(priority ? {priority} : {})}
}

// A separate QA job is useful evidence, but cannot attest to the author's
// self-check. Conflicting evidence keeps an independent review open.
export function runtime(id,receipts = []) {
  const findings = receipts.some(r => r.outcome === 'same-session' || r.outcome === 'same-role')
    ? [explain({id:'review-identity'})] : []
  const observed = id === 'second-review' && !findings.length && receipts.some(r => r.outcome === 'approved')
  return {state:observed ? 'observed' : 'unknown',receipts,findings}
}
