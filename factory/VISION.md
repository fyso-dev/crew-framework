# Crew Factory · Versión objetivo

Una persona habilita una issue, puede ver y corregir el rumbo durante el desarrollo y recibe una entrega con uno o varios PR revisados y verificados. La persona decide el merge.

El primer cliente es la propia Factory. El siguiente es la migración incremental de Crew UI. Etendo servirá para verificar el caso de Jira con varios repositorios y lenguajes.

## Punto de partida

La versión verificada opera desde la terminal con tareas JSON locales de confianza, worktrees separados, planificación, implementación, controles, revisión independiente y recuperación. El alcance y la base quedan fijados por ejecución. Los eventos permiten seguir e intervenir. El sondeo y los controles de alcance tienen los límites descritos en [ARCHITECTURE.md](ARCHITECTURE.md). Las pruebas [test/workflow.test.js](test/workflow.test.js) y [test/recovery.test.js](test/recovery.test.js) documentan la reproducción portable. La CLI ya conecta el inbox de GitHub con la cola, publica PR autorizados y consulta la CI. El inbox de Jira admite una lectura normalizada mediante un comando del operador. La validación con Jira en vivo queda pendiente. El [README](README.md) describe los comandos disponibles.

**Evidencia histórica de entrega alojada.** La issue [fyso-dev/crew-factory #3](https://github.com/fyso-dev/crew-factory/issues/3) produjo el [PR #5](https://github.com/fyso-dev/crew-factory/pull/5). Una nueva lectura del inbox mientras la CI estaba pendiente reutilizó el PR. La CI pasó 47 de 47 tests, el operador hizo el merge `1afc570` y la issue quedó cerrada. El merge sigue bajo control humano.

La CI alojada de auditoría valida las reglas y arma el plan. El juez local de PR usa la suscripción autorizada de Codex y publica estados de commit. La auditoría global abre issues `crew-audit` solo ante hallazgos confirmados y con publicación habilitada. La habilitación de su corrección sigue siendo manual.

## Recorrido deseado

1. **Habilitar.** Una etiqueta en GitHub o una transición configurada en Jira habilita la tarea. El motor reserva una ejecución por origen, proyecto, identificador y revisión. Una notificación repetida recupera la ejecución existente.
2. **Planificar.** El agente publica objetivo, criterios de aceptación, estrategia, repositorios, archivos previstos, controles y presupuesto. Si falta una decisión de producto, formula una pregunta concreta. En modo supervisado espera aprobación del plan.
3. **Preparar.** El motor fija el commit base de cada repositorio y prepara worktrees separados. Respeta dependencias, capacidad y exclusión de trabajo incompatible.
4. **Implementar.** Cada worker recibe un objetivo acotado y el contexto necesario. El operador ve acciones y cambios reales mientras ocurren. Una ampliación de alcance requiere una decisión antes de continuar.
5. **Verificar.** El motor ejecuta controles por repositorio y de integración sobre el conjunto. Entrega al worker el error reproducible y conserva la evidencia. Limita reintentos y escala errores repetidos.
6. **Revisar.** Un agente independiente compara el candidato, los criterios y las pruebas. Los hallazgos vuelven al implementador. Cada cambio invalida las aprobaciones afectadas.
7. **Entregar.** Con permiso de publicación, Crew crea o actualiza los PR vinculados a la tarea y espera la CI requerida. Declara la entrega lista cuando todos los PR corresponden a los commits revisados, sus bases siguen siendo válidas y pasan los controles. Si falla una publicación parcial, reanuda los PR pendientes sin duplicar los existentes.

## Una fábrica pequeña

| Responsable | Decisiones y trabajo |
| --- | --- |
| Persona | Objetivo, permisos, excepciones de alcance, aceptación y merge. |
| Motor | Dependencias, reservas, ejecución, presupuestos, verificaciones, reintentos, evidencia y recuperación. |
| Agentes | Interpretación, diseño, implementación, diagnóstico y revisión independiente. |

El núcleo opera sobre **proyecto → tarea → ejecución → entrega**. La CLI actual ejecuta cada tarea en un repositorio. En el diseño futuro, una tarea podrá abarcar varios repositorios y la entrega agrupará los PR y explicitará el orden de integración.

El núcleo define los contratos. Los adaptadores traducen GitHub o Jira, preparan worktrees, invocan Codex o Claude y publican cambios. Cada proyecto declara sus comandos de verificación y directorios de trabajo. Un adaptador especializado se justifica cuando los scripts del proyecto resultan insuficientes.

GitHub o Jira conservan el backlog. Git conserva el código. Crew registra el estado de ejecución y la evidencia local. La primera interfaz es la CLI. La futura interfaz basada en Crew UI consumirá los mismos eventos y operaciones. Evaluaremos SQLite o un orquestador externo cuando la concurrencia o la recuperación lo exijan.

## Modelos y costos

- Usar software convencional para los controles reproducibles, la espera de CI y el seguimiento de estado.
- Empezar con GPT-6 Luna para tareas acotadas con buenas pruebas y GPT-6.2 Sol para arquitectura, incertidumbre y revisión compleja. Excluir Astra.
- Usar Claude Code con una sesión local de Claude.ai, con Sonnet por defecto. Crew exige esa sesión y filtra del entorno las credenciales de API de Anthropic y las opciones de proveedores externos. Codex usa la autenticación de su CLI.
- Escalar cuando se repita el mismo fallo de razonamiento. Tratar por separado problemas de autenticación, infraestructura y disponibilidad. Pedir decisión antes de exceder los límites autorizados.
- Comparar tiempo por entrega, éxito al primer intento, retrabajo, intervenciones y tokens por rol. Calcular costo por entrega aceptada solo cuando haya datos de precio fiables.

## Supervisión en la terminal

Caso de aceptación para la propia Factory. Se autoriza modificar un test. El agente empieza a tocar también el motor. La persona tiene que enterarse durante el trabajo y poder corregirlo antes de seguir gastando tiempo.

- [x] Mostrar en `crew-factory watch <id>` el alcance aprobado, proveedor, modelo y rutas modificadas. Comparar con Git mientras trabaja el agente, incluso cuando el proveedor omite eventos.
- [x] Ante un cambio fuera de alcance, registrar la ruta, detener el avance en el primer punto seguro y conservar el worktree. Distinguir una pausa solicitada de una pausa confirmada.
- [x] Permitir `crew-factory pause`, `crew-factory steer` y `crew-factory resume` por ID. Persistir la instrucción, mantener el alcance aprobado y retomar desde el trabajo existente. Si el proveedor exige iniciar otra sesión, registrar el nuevo intento.
- [x] Sobrevivir a un reinicio sin duplicar agentes, perder las instrucciones ni marcar como verificado un intento incompleto.
- [x] Probar el desvío con un agente local simulado, verificar que el observador lo ve antes de que termine y que no se ejecutan controles de entrega hasta resolverlo. Repetir una tarea real con cada proveedor.

La prueba automática de supervisión reproduce el desvío con un agente silencioso, la interrupción del supervisor y una segunda reanudación concurrente. En un repositorio sintético, Luna recibió una corrección al reanudar y Sonnet produjo un cambio visible antes de terminar. El [README](README.md) describe el alcance del monitor y los controles disponibles.

## Tareas de planificación y revisión

La entrega se acepta cuando una sola ejecución de Crew permite seguir el plan, la implementación, los controles y la revisión desde la terminal. La tabla registra los hitos verificados localmente; los hitos abiertos se detallan después. El CLI actual recibe una tarea JSON por ejecución.

| ID | Estado | Depende de | Tarea y criterio de aceptación |
| --- | --- | --- | --- |
| F01 | Verificada localmente | — | Definir el contrato de las etapas. Validar objetivo, criterios, alcance, proveedor y modelo por rol. Rechazar Astra y mantener la compatibilidad con las tareas JSON actuales. |
| F02 | Verificada localmente | F01 | Planificar con Sol 6.2 en modo de lectura. Mostrar el plan en watch y esperar aprobación en modo supervisado antes de modificar archivos. |
| F03 | Verificada localmente | F02 | Ejecutar el plan con Luna o Sonnet. Conservar el alcance aprobado, el ID de ejecución y los controles de pausa y reanudación. |
| F04 | Verificada localmente | F03 | Identificar el candidato por su base y contenido, incluidos archivos nuevos. Asociar los controles a esa versión e invalidarlos al cambiar el contenido. |
| F05 | Verificada localmente | F04 | Revisar con una sesión independiente de solo lectura. Registrar un veredicto y hallazgos verificables sobre el mismo candidato. |
| F06 | Verificada localmente | F05 | Devolver hallazgos al implementador, repetir controles y revisión con un límite de intentos. Al agotarlo, pedir intervención y conservar el trabajo. |
| F07 | Verificada localmente | F06 | Recuperar el arranque, los intentos del worker y la revisión en los escenarios de interrupción probados localmente. `watch` muestra los eventos registrados. `status` resume el último evento legible o el de la fase terminal y muestra la última etapa, proveedor, modelo e intento cuando quedaron registrados. Si hay publicación, muestra su fila. Sin publicación ni eventos legibles, omite la ejecución. |
| F08 | Verificada localmente | F07 | Probar el ciclo sobre Crew Factory. Provocar una observación, comprobar la corrección y verificar que la aprobación final corresponde al último candidato. |

La reanudación de la implementación depende del presupuesto restante y de la evidencia del despacho. Si el despacho es incierto, Crew puede bloquear otro lanzamiento. La recuperación de la revisión exige evidencia original del candidato y sus controles. Una entrega interrumpida puede admitir un reintento con verificación de los controles originales. Para un PR registrado, la consulta a GitHub es de solo lectura.

**Evidencia de F08.** En la ejecución `pr-inspection`, Sol pidió evitar mostrar las URLs rechazadas y rechazó el candidato `8bd05bfd03`. Después de corregirlo y volver a ejecutar los controles, aprobó el digest `23e4422e97` para el árbol Git `6444e2b349`. `crew-factory watch pr-inspection` muestra la secuencia, pero los hashes están en los eventos JSONL. Desde un checkout que comparte el historial original, este comando coteja el último control anterior al veredicto aprobado, el propio veredicto y la entrega a revisión. Una copia nueva normalmente carece de ese historial.

```sh
node - "$(git rev-parse --git-common-dir)/crew-runs/pr-inspection.jsonl" <<'NODE'
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const events = readFileSync(process.argv[2], 'utf8').trim().split('\n')
  .map(line => JSON.parse(line))
const reviewIndex = events.findLastIndex(event => event.type === 'review')
assert.ok(reviewIndex >= 0, 'Falta review')
const verdictIndex = events.slice(0, reviewIndex).findLastIndex(
  event => event.type === 'review-verdict'
)
assert.ok(verdictIndex >= 0, 'Falta review-verdict')
const verdict = events[verdictIndex]
assert.equal(verdict.verdict, 'approved')
const checked = events.slice(0, verdictIndex).findLast(event => event.type === 'checked')
assert.ok(checked, 'Falta checked')
const expected = {
  digest: '23e4422e97f957802537895b566a5ac4ff04841cff309ee297b9bad461598ee9',
  tree: '6444e2b349c37dea9810562d21e98a97f885b781'
}
for (const event of [checked, verdict, events[reviewIndex]]) {
  const { digest, tree } = event.candidate
  assert.deepEqual({ digest, tree }, expected, event.type)
  console.log(event.type, digest, tree)
}
NODE
```

**Reproducción portable.** `test/workflow.test.js` cubre aprobación del plan, contexto fijado, identidad del candidato y ciclo de controles, corrección y revisión. `test/recovery.test.js` cubre recuperación durante la revisión al límite de intentos del worker y cambios en el candidato. La cola local se verificó en Crew Factory: una tarea independiente avanzó mientras otra estaba fallida.

## Cola local y evolución prevista

La cola local de Crew consulta periódicamente el estado y publica eventos de transición; no espera eventos para detectar cambios. Al reiniciar recupera reservas, mientras que reanudar intentos de ejecución interrumpidos requiere `crew-factory resume`. La selección y el avance entre etapas se resuelven con reglas, sin invocar a un modelo. Hay como máximo una tarea activa por repositorio. Se verificó en Crew Factory que una tarea independiente avance mientras otra está fallida, sin implicar concurrencia dentro del mismo repositorio. El inbox de GitHub ya alimenta esta cola. Los pasos siguientes describen el comportamiento local y señalan las extensiones previstas.

1. **Admisión.** Leer tareas habilitadas con ID, revisión, prioridad, dependencias y contrato de ejecución. Rechazar IDs repetidos, referencias inexistentes y ciclos antes de iniciar trabajo.
2. **Selección.** Entre las tareas cuyas dependencias estén aceptadas y presentes en la base de Git, elegir primero la prioridad más alta. En caso de empate, conservar el orden del manifiesto o de las entradas importadas en la pasada. Registrar la reserva exclusiva por repositorio, ID y revisión antes de lanzar el trabajo.
3. **Ejecución.** Usar el motor de `crew-factory run`. El plan supervisado espera una aprobación explícita. El plan automático puede pasar al worker dentro del alcance autorizado. El motor ejecuta los controles y registra los resultados. La cola solo invoca IA en las etapas que la requieren.
4. **Entrega.** El estado `review` significa que el cambio está disponible para revisión. La cola libera dependientes cuando se acepta la versión verificada y el commit resultante está en la base que usarán. El merge sigue bajo control humano.
5. **Espera y recuperación.** Una pausa, un desvío, una aprobación pendiente o un fallo bloquean esa tarea y sus dependientes. Las independientes pueden avanzar. Ante un reinicio, reconciliar la reserva con el supervisor y su último evento persistido. Retomar ejecuciones interrumpidas con `crew-factory resume`. Los reintentos automáticos con demora para fallos transitorios quedan como evolución.
6. **Visibilidad.** `crew-factory queue status` muestra el estado de las tareas. `crew-factory status` resume ejecuciones con publicación o historial legible. `crew-factory watch` sin ID sigue eventos de ejecución y también muestra las transiciones de cola, con la clave de la issue y la revisión completa para el inbox. En ejecuciones importadas del inbox que Crew reconoce, la vista habitual abrevia campos privados. `crew-factory watch <id> --details` sigue el diario de esa ejecución y muestra su título, plan, indicaciones y mensajes de hallazgos registrados. Sin trabajo elegible, la cola sigue sondeando sin usar tokens.

**Prueba de aceptación de la cola.** A y C están listas. B depende de A. Si A espera aprobación, C avanza y B queda bloqueada. Reiniciar la cola durante C conserva una sola ejecución. Al aceptar e integrar A, B arranca una vez desde una base que contiene ese cambio, sin que una IA deba ordenar el avance.

## Orden de los hitos abiertos

| Etapa | Prueba de que está terminada |
| --- | --- |
| Recuperación alojada de GitHub | Repetir la entrega con un reinicio completo durante la espera de CI y verificar que se conserva el PR original. |
| Jira y varios repositorios | Una tarea genera dos PR coordinados y una prueba de integración. Un fallo en cualquiera mantiene la entrega pendiente. |
| Optimización | Con tareas comparables, medir qué combinación de modelos reduce el costo total manteniendo los criterios de aceptación. |
| Crew UI | La terminal y el panel muestran el mismo estado y permiten intervenir en la misma ejecución. |

Cada entrega debe resolver una necesidad observada y poder comprobarse en el propio proyecto. Las nuevas dependencias y componentes se justifican con esa prueba.

## Diseño funcional y técnico acordado

### Contratos y límites

| Contrato | Responsabilidad |
| --- | --- |
| Fuente de tareas | Normalizar referencia, revisión, objetivo, criterios y dependencias de GitHub Issues, Jira o una entrada manual. |
| Repositorio | Resolver base, vincular revisión con commits y publicar PR con autorización. El proveedor del ticket puede diferir del proveedor Git. |
| Workspace | Preparar un conjunto aislado de repositorios en bases fijadas y exponer su directorio a cada comando. |
| Agente | Recibir tarea, criterios y restricciones. Emitir actividad, resultado y métricas cuando el proveedor las facilite. |
| Verificación | Ejecutar comandos por repositorio y de integración. Asociar evidencia al contenido exacto que se revisa. |
| Estado | Persistir reserva, etapa, intento y decisiones para recuperar sin duplicar ejecuciones. |

La configuración del proyecto define repositorios, bases, directorios, comandos, permisos de publicación y política de modelos. Los lenguajes se integran mediante comandos del proyecto, por ejemplo npm, Gradle o pytest. El núcleo se mantiene independiente de los adaptadores y las reglas particulares de cada proyecto. Un paquete Node.js y la CLI `crew` son la distribución inicial. El estado local reside en el directorio Git común. SQLite y un orquestador durable quedan como opciones si el crecimiento lo justifica.

### Qué recibe cada agente

La persona aporta la tarea y sus criterios de aceptación. Factory resuelve del proyecto el contexto técnico, el alcance, las verificaciones y las políticas. En un workflow, Crew entrega a los tres roles la misma versión de `ARCHITECTURE.md` como contexto opcional si se puede leer desde el commit base fijado, contiene texto además de espacios en blanco y ocupa como máximo 16 KiB. El planificador produce un plan con cambios previstos y condiciones de verificación. En modo supervisado espera aprobación. En modo automático, la política habilita el avance dentro del alcance acordado. El implementador recibe ese plan, las restricciones aplicables y las instrucciones de supervisión. El revisor lee el candidato identificado, la evidencia y las indicaciones fijadas al lanzar ese worker, incluso al retomar la revisión. La sesión es independiente y de solo lectura, y las indicaciones quedan subordinadas al contrato.

### Ejecución autónoma y calidad

Hoy la cola valida dependencias, reserva tareas y controla la plaza de ejecución. El motor prepara el worktree, ejecuta los controles y registra los resultados. Las correcciones de código vuelven al implementador con hallazgos concretos. Un cambio en el candidato obliga a comprobarlo y revisarlo otra vez. El workflow contempla bloqueos por aprobación del plan, pausas, desvíos de alcance y fallos. Las decisiones de producto carecen de un estado o condición de bloqueo propios. Para entregas locales, el operador integra el candidato y ejecuta `crew-factory queue accept`. Para entregas publicadas, Crew envía el commit inmutable del árbol revisado y el operador autoriza el merge. La cola acepta el resultado después de verificar el PR, la evidencia de cuenta de merge informada por GitHub, la CI, el árbol, los padres y la ascendencia en la rama local de destino.

### Selección de modelos y consumo

En los workflows actuales, Sol 6.2 planifica y revisa. El worker usa Luna por defecto con Codex o Sonnet por defecto con Claude. Crew conserva el proveedor y el modelo del worker al abrir otro intento. El escalamiento de modelo según resultados queda como objetivo. Astra queda excluido de la política de ejecución. La CLI registra tokens por rol y resume las aprobaciones al primer intento o tras correcciones. Tiempo por entrega e intervenciones forman parte de las métricas objetivo. Cuando Claude informa una estimación en USD, `crew-factory usage` agrega los importes registrados por sesión y los agrupa en el resumen.

### Entregas coordinadas y supervisión

La entrega coordinada es futura. Una tarea podrá producir varios PR y registrar los repositorios afectados, las bases y los commits revisados, el orden de integración y los controles individuales y cruzados. La recuperación deberá reutilizar los PR existentes y la entrega quedará lista cuando cada PR y la integración cumplan sus criterios.

La CLI expone `crew-factory watch`, `crew-factory status`, `crew-factory diff`, `crew-factory pause`, `crew-factory steer`, `crew-factory resume` y `crew-factory usage`. La actividad surge de eventos reales y del estado de Git. La futura interfaz basada en Crew UI consume las mismas operaciones y eventos para supervisar e intervenir desde un panel. La primera integración integral usa GitHub y un repositorio. Jira y multi-repo se validan luego con un caso real de Etendo.
