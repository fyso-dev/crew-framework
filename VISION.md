# Crew Factory · Versión objetivo

Una persona habilita una issue, puede ver y corregir el rumbo durante el desarrollo y recibe una entrega con uno o varios PR revisados y verificados. La persona decide el merge.

El primer cliente es la propia Factory. El siguiente es la migración incremental de Crew UI. Etendo servirá para verificar el caso de Jira con varios repositorios y lenguajes.

## Punto de partida

La primera versión opera desde la terminal. Lee una tarea JSON local de confianza, crea un worktree desde HEAD, invoca un agente, comprueba los archivos visibles para Git y ejecuta los controles locales. Conserva un registro de eventos y deja el trabajo para revisión manual. El [README](README.md) describe los comandos disponibles. Las secciones siguientes describen el destino y cómo llegar.

## Recorrido deseado

1. **Habilitar.** Una etiqueta en GitHub o una transición configurada en Jira habilita la tarea. El motor reserva una ejecución por origen, proyecto, identificador y revisión. Una notificación repetida recupera la ejecución existente.
2. **Planificar.** El agente publica objetivo, criterios de aceptación, estrategia, repositorios, archivos previstos, controles y presupuesto. Si falta una decisión de producto, formula una pregunta concreta. En modo supervisado espera aprobación del plan.
3. **Preparar.** El motor fija el commit base de cada repositorio y prepara worktrees aislados. Respeta dependencias, capacidad y exclusión de trabajo incompatible.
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

El núcleo opera sobre **proyecto → tarea → ejecución → entrega**. Una tarea puede abarcar varios repositorios. Cada intento registra las bases, el plan vigente, los cambios y los resultados de cada control. La entrega agrupa los PR y explicita el orden de integración.

El núcleo define los contratos. Los adaptadores traducen GitHub o Jira, preparan worktrees, invocan Codex o Claude y publican cambios. Cada proyecto declara sus comandos de verificación y directorios de trabajo. Un adaptador especializado se justifica cuando los scripts del proyecto resultan insuficientes.

GitHub o Jira conservan el backlog. Git conserva el código. Crew registra el estado de ejecución y la evidencia local. La primera interfaz es la CLI. La futura interfaz basada en Crew UI consumirá los mismos eventos y operaciones. Evaluaremos SQLite o un orquestador externo cuando la concurrencia o la recuperación lo exijan.

## Modelos y costos

- Usar software convencional para los controles reproducibles, la espera de CI y el seguimiento de estado.
- Empezar con GPT-6 Luna para tareas acotadas con buenas pruebas y GPT-6.2 Sol para arquitectura, incertidumbre y revisión compleja. Excluir Astra.
- Permitir Claude desde la suscripción local, con Sonnet como opción inicial. Seleccionar proveedor y modelo por rol y respetar la selección explícita. Registrar el modelo solicitado y el efectivo cuando esté disponible.
- Escalar cuando se repita el mismo fallo de razonamiento. Tratar por separado problemas de autenticación, infraestructura y disponibilidad. Pedir decisión antes de exceder los límites autorizados.
- Comparar tiempo por entrega, éxito al primer intento, retrabajo, intervenciones y tokens por rol. Calcular costo por entrega aceptada solo cuando haya datos de precio fiables.

## Supervisión en la terminal

Caso de aceptación para la propia Factory. Se autoriza modificar un test. El agente empieza a tocar también el motor. La persona tiene que enterarse durante el trabajo y poder corregirlo antes de seguir gastando tiempo.

- [x] Mostrar en `crew watch <id>` el alcance aprobado, proveedor, modelo y rutas modificadas. Comparar con Git mientras trabaja el agente, incluso cuando el proveedor omite eventos.
- [x] Ante un cambio fuera de alcance, registrar la ruta, detener el avance en el primer punto seguro y conservar el worktree. Distinguir una pausa solicitada de una pausa confirmada.
- [x] Permitir `crew pause`, `crew steer` y `crew resume` por ID. Persistir la instrucción, mantener el alcance aprobado y retomar desde el trabajo existente. Si el proveedor exige iniciar otra sesión, registrar el nuevo intento.
- [x] Sobrevivir a un reinicio sin duplicar agentes, perder las instrucciones ni marcar como verificado un intento incompleto.
- [x] Probar el desvío con un agente local simulado, verificar que el observador lo ve antes de que termine y que no se ejecutan controles de entrega hasta resolverlo. Repetir una tarea real con cada proveedor.

La prueba automática de supervisión reproduce el desvío con un agente silencioso, la interrupción del supervisor y una segunda reanudación concurrente. En un repositorio sintético, Luna recibió una corrección al reanudar y Sonnet produjo un cambio visible antes de terminar. El [README](README.md) describe el alcance del monitor y los controles disponibles.

## Tareas de planificación y revisión

La entrega se acepta cuando una sola ejecución de Crew permite seguir el plan, la implementación, los controles y la revisión desde la terminal. Esta lista registra el trabajo pendiente. El CLI actual recibe una tarea JSON por ejecución.

| ID | Estado | Depende de | Tarea y criterio de aceptación |
| --- | --- | --- | --- |
| F01 | Verificada | — | Definir el contrato de las etapas. Validar objetivo, criterios, alcance, proveedor y modelo por rol. Rechazar Astra y mantener la compatibilidad con las tareas JSON actuales. |
| F02 | Verificada | F01 | Planificar con Sol 6.2 en modo de lectura. Mostrar el plan en watch y esperar aprobación en modo supervisado antes de modificar archivos. |
| F03 | Verificada | F02 | Ejecutar el plan con Luna o Sonnet. Conservar el alcance aprobado, el ID de ejecución y los controles de pausa y reanudación. |
| F04 | Lista | F03 | Identificar el candidato por su base y contenido, incluidos archivos nuevos. Asociar los controles a esa versión e invalidarlos al cambiar el contenido. |
| F05 | Pendiente | F04 | Revisar con una sesión independiente de solo lectura. Registrar un veredicto y hallazgos verificables sobre el mismo candidato. |
| F06 | Pendiente | F05 | Devolver hallazgos al implementador, repetir controles y revisión con un límite de intentos. Al agotarlo, pedir intervención y conservar el trabajo. |
| F07 | Pendiente | F06 | Recuperar el ciclo tras una interrupción. Mostrar en status y watch etapa, modelo, intento y último resultado sin duplicar agentes. |
| F08 | Pendiente | F07 | Probar el ciclo sobre Crew Factory. Provocar una observación, comprobar la corrección y verificar que la aprobación final corresponde al último candidato. |

## Cola de tareas propuesta

La cola será un proceso local de Crew. El operador la inicia una vez y puede cerrar el chat. La primera versión procesará una tarea por vez en cada repositorio. El proceso espera eventos y vuelve a consultar el estado al arrancar o al recibir una señal. La selección de tareas y el avance entre etapas se resuelven con reglas, sin invocar a un modelo.

1. **Admisión.** Leer tareas habilitadas con ID, revisión, prioridad, dependencias y contrato de ejecución. Rechazar IDs repetidos, referencias inexistentes y ciclos antes de iniciar trabajo.
2. **Selección.** Entre las tareas cuyas dependencias estén aceptadas y presentes en la base de Git, elegir por prioridad y luego por orden de entrada. Registrar la reserva exclusiva por repositorio, ID y revisión antes de lanzar el trabajo.
3. **Ejecución.** Usar el motor de `crew run`. El plan supervisado espera una aprobación explícita. El plan automático puede pasar al worker dentro del alcance autorizado. El motor ejecuta los controles y registra los resultados. La cola solo invoca IA en las etapas que la requieren.
4. **Entrega.** El estado `review` significa que el cambio está disponible para revisión. La cola libera dependientes cuando se acepta la versión verificada y el commit resultante está en la base que usarán. El merge sigue bajo control humano.
5. **Espera y recuperación.** Una pausa, un desvío, una aprobación pendiente o un fallo bloquean esa tarea y sus dependientes. Las independientes pueden avanzar. Ante un reinicio, reconciliar la reserva con el supervisor y su último evento persistido. Reanudar desde el último punto seguro o pedir intervención si hay dudas sobre un proceso activo. Reintentar únicamente fallos transitorios con límite y demora.
6. **Visibilidad.** Publicar cada transición en `crew watch` con tarea, etapa, motivo y condición para avanzar. Al quedar sin trabajo elegible, esperar cambios sin usar tokens.

**Prueba de aceptación de la cola.** A y C están listas. B depende de A. Si A espera aprobación, C avanza y B queda bloqueada. Reiniciar la cola durante C conserva una sola ejecución. Al aceptar e integrar A, B arranca una vez desde una base que contiene ese cambio, sin que una IA deba ordenar el avance.

## Orden de las entregas siguientes

| Etapa | Prueba de que está terminada |
| --- | --- |
| Planificación y revisión | Sol planifica, un worker implementa y un revisor independiente valida el mismo candidato. Un hallazgo provoca corrección y nueva verificación. |
| GitHub de punta a punta | Una issue habilitada produce un único PR listo para aprobación, incluso si se reinicia Crew mientras espera CI. |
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

La persona aporta la tarea y sus criterios de aceptación. Factory resuelve del proyecto el contexto técnico, el alcance, las verificaciones y las políticas. El planificador lee la arquitectura versionada en la base fijada y produce un plan con cambios previstos y condiciones de verificación. En modo supervisado espera aprobación. En modo automático, la política habilita el avance dentro del alcance acordado. El implementador recibe ese plan, las restricciones aplicables y las instrucciones de supervisión. El revisor lee el candidato identificado y la evidencia en una sesión independiente de solo lectura.

### Ejecución autónoma y calidad

La cola valida dependencias, reserva tareas, prepara entornos y controla concurrencia. Ejecuta comandos y pruebas, registra resultados, espera CI y reintenta fallos transitorios dentro del presupuesto. Las correcciones de código vuelven al implementador con hallazgos concretos. Un cambio en el candidato obliga a comprobarlo y revisarlo otra vez. Los fallos repetidos, los desvíos de alcance y las decisiones de producto quedan visibles y bloquean el avance correspondiente. La aceptación y el merge corresponden al operador.

### Selección de modelos y consumo

Sol 6.2 planifica y revisa cambios complejos. Luna toma implementación acotada y Sonnet es una alternativa mediante la suscripción local de Claude. La selección por rol permanece explícita. El escalamiento usa resultados observables y un límite de intentos. Los fallos de autenticación e infraestructura tienen tratamiento programático. Astra queda excluido de la política de ejecución. Medimos tiempo, reintentos, aceptación al primer intento, intervención y tokens por rol. El costo en USD se muestra cuando existe una estimación del proveedor.

### Entregas coordinadas y supervisión

Una tarea puede producir varios PR. La entrega registra todos los repositorios afectados, bases y commits revisados, el orden de integración, los controles individuales y las pruebas cruzadas. La publicación parcial se recupera reutilizando los PR existentes. La entrega está lista cuando cada PR y la integración cumplen sus criterios.

La CLI expone `crew watch`, `crew status`, `crew diff`, `crew pause`, `crew steer`, `crew resume` y `crew usage`. La actividad surge de eventos reales y del estado de Git. La futura interfaz basada en Crew UI consume las mismas operaciones y eventos para supervisar e intervenir desde un panel. La primera integración integral usa GitHub y un repositorio. Jira y multi-repo se validan luego con un caso real de Etendo.
