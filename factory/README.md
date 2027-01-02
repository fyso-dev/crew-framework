# Crew Factory

Crew Factory es el motor de desarrollo de
[Crew Framework](https://github.com/fyso-dev/crew-framework). Su código, pruebas y
herramientas están en `factory/` de ese repositorio, y el paquete del Framework
instala su CLI como `crew-factory`, junto a `crew`. El
[repositorio anterior de Factory](https://github.com/fyso-dev/crew-factory) está
archivado y solo conserva el historial.

Los ejemplos usan `crew-factory`. La ayuda y algunos mensajes del CLI todavía
muestran `crew`: para esos comandos, escribí `crew-factory`. Corré los comandos npm
de este documento desde `factory/` o usá `npm --prefix factory run <comando>` desde
la raíz, salvo donde se indique otra cosa.

Crew ejecuta una tarea local de desarrollo con Codex o Claude Code en una rama y un worktree separados. Muestra la actividad, comprueba el alcance de los cambios y ejecuta los controles del proyecto. La entrega queda disponible para revisión humana.

La [visión del proyecto](VISION.md) describe la dirección de Crew Factory.

`ARCHITECTURE.md` describe la arquitectura actual y la dirección aprobada. En un workflow, el planificador, el worker y el revisor reciben la misma versión como contexto opcional si Crew puede leerla desde el commit base fijado, contiene texto además de espacios en blanco y ocupa como máximo 16 KiB. El contrato de tarea sigue definiendo los criterios y los archivos permitidos.

## Webhook de GitHub

El receptor opcional `crew-factory webhook <webhook.json>` escucha en loopback y registra eventos firmados; una configuración explícita puede activar el inbox existente para una issue. Por defecto no ejecuta nada. Consultá [configuración, seguridad y recuperación](../docs/webhooks.md).

## Primer uso local

Requiere Git, Node.js 22 o superior y el CLI autenticado del proveedor elegido en el `PATH`. `crew-factory` viene con el [paquete del Framework](../README.md). Desde un checkout, ejecutá `npm link` en la raíz del repositorio para instalar `crew` y `crew-factory`, o usá `node factory/bin/crew.js`.

En un proyecto Git con al menos un commit, prepará un archivo JSON local de confianza. Por ejemplo, para desarrollar Crew:

```json
{
  "id": "watch-help",
  "title": "Agregar un ejemplo de crew-factory watch a la ayuda en español y verificarlo en el test de ayuda.",
  "files": ["bin/crew.js", "test/cli.test.js"],
  "checks": [["npm", "test"]]
}
```

Guardalo como `watch-help.json` y ejecutá:

```sh
crew-factory run watch-help.json
# Desde otra terminal en el mismo repositorio
crew-factory status
crew-factory watch watch-help
```

Cada ejecución necesita un ID nuevo. El evento `plan` muestra los valores de `provider` y `model` que Crew selecciona. Los valores inválidos se rechazan antes de crear el worktree.

| `provider` | `model` por defecto | Otros modelos admitidos |
| --- | --- | --- |
| `codex` (predeterminado) | `gpt-6.2-sol` | `gpt-6-luna` |
| `claude` | `sonnet` | `opus`, `haiku` |
| `opencode-go` | `deepseek-v4.1-flash` | `glm-5.3-flash`, `deepseek-v4-pro` |

Para usar Claude, agregá `"provider": "claude"` a la tarea. `model` es opcional. Requiere una sesión local de Claude.ai iniciada con `claude auth login` y una versión con los flags de ejecución restringida que usa Crew, comprobados con Claude Code 2.1.358. La disponibilidad de los alias depende de la cuenta. Crew ejecuta Claude en el worktree con herramientas de lectura y edición de archivos. Crew registra la falla si el proveedor no completa la tarea.

Para usar OpenCode Go configurá `"provider": "opencode-go"` y elegí uno de
los modelos de la tabla. El CLI `opencode` usa las credenciales locales de
OpenCode Go. Usá un checkout sin configuración de proyecto de OpenCode.
La integración de Factory está probada con un CLI simulado. El acceso real
depende de que la suscripción tenga una credencial vigente.

La base es el HEAD local confirmado. El agente recibe el objetivo y las rutas permitidas. Los controles se ejecutan como comandos locales con tus permisos, por lo que debés revisar el JSON y confiar en el código y los comandos antes de correrlos.

## Instrucciones por rol

El contrato local o la política `task` de un pedido acepta `rolePrompts`
con las claves opcionales `scope`, `plan`, `worker` y `review`. Cada valor
es texto de hasta 8000 caracteres. Factory incorpora las instrucciones al
prompt del rol correspondiente y fija el contrato durante la ejecución.
Los controles, el alcance y las aprobaciones se siguen aplicando desde el motor.
Cada rol recibe la indicación de leer el `AGENTS.md` raíz y los aplicables a
los archivos que inspecciona o modifica. En cada directorio, usa `CLAUDE.md`
cuando falta `AGENTS.md`.

Por defecto Codex trabaja en modo efímero. Configurá `persistCodexSessions: true`
en el contrato o en la política `task` para conservar sus conversaciones locales.
Factory registra el identificador y el directorio de cada sesión para que el
visor pueda asociarla con su tarea. Si un control o la revisión pide una
corrección, Crew puede continuar la conversación de implementación de Codex
cuando coinciden el intento, el modelo, el worktree y el candidato. Si
falta esa evidencia, abre una sesión nueva. Claude conserva su modo efímero.

## Red del worker

El worker de Codex corre en el sandbox `workspace-write` con la red habilitada por defecto, así puede consultar o instalar dependencias. Crew pasa el valor de forma explícita en cada lanzamiento, también al reanudar una sesión del worker, por lo que la política de la tarea tiene prioridad sobre `~/.codex/config.toml`. Para quitarla usá `workflow.worker.network: false`, o `"network": false` en la raíz de una tarea sin `workflow`. El planificador, la revisión y la propuesta de alcance siguen en solo lectura y sin red. El worker de Claude no tiene una herramienta de shell, así que la opción no le aplica y Crew no la registra. Los controles son procesos locales comunes y ya tienen red.

**Riesgo:** con la red habilitada, el worker puede enviar afuera todo lo que puede leer, incluidas las credenciales de tu directorio personal, como tokens en `~/.npmrc` o claves, y usarlas contra servicios externos. El sandbox limita dónde escribe, no lo que lee. Usá `false` si no confiás en la tarea, el repositorio o sus dependencias.

El plan muestra `worker con red` o `worker sin red`. Las ejecuciones registradas antes de que existiera la opción se aprobaron sin red y siguen así al aprobarlas, reanudarlas o repararlas.

## Planificación y revisión

Agregá un objeto `workflow` a la tarea para planificar, implementar y revisar el candidato.

```json
{
  "workflow": {
    "criteria": ["La ayuda incluye un ejemplo de crew-factory watch."],
    "mode": "supervised",
    "worker": { "provider": "codex", "model": "gpt-6-luna" },
    "maxAttempts": 2
  }
}
```

`criteria` debe contener al menos un criterio de aceptación no vacío. Podés elegir el proveedor y el modelo en `workflow.worker`. El worker usa Codex con `gpt-6-luna` por defecto, o `sonnet` si elegís Claude. Podés seleccionar explícitamente un modelo admitido de la tabla. Por defecto, la propuesta de alcance, la planificación y la revisión usan Codex con `gpt-6.2-sol` en solo lectura.

Podés configurar `"planner": { "provider": "claude", "model": "sonnet" }` y
`"reviewer": { "provider": "claude", "model": "opus" }` dentro de `workflow`.
Cada campo acepta solo `provider` y un alias explícito (`sonnet`, `opus`
o `haiku`). `planner` también selecciona el proveedor de la propuesta de
alcance en `crew-factory request`. Ambos roles de Claude usan la suscripción local
y tienen acceso a `Read`, `Glob` y `Grep`. Un fallo de Claude queda
registrado en el rol elegido y se retoma con ese proveedor. La revisión de
pull requests requiere el revisor predeterminado con acceso al diff Git.

Crew pide elegir los tests por riesgo. El plan indica qué comportamientos probar y qué falla detectaría cada test. El worker prioriza los flujos completos y quita los tests propios que ya cubre uno más amplio. El revisor puede pedir cambios si falta probar algo importante o si un test nuevo es claramente redundante. Las reglas más estrictas del repositorio y los criterios de aceptación tienen prioridad.

Cuando una operación modifica registros según una clave, el planificador y el worker reciben una guía para probar el aislamiento. Usan valores distintos en registros que difieren en un único componente de la clave. Después del cambio y de su reversión, si corresponde, comprueban el resultado esperado y que los demás registros conserven sus valores.

Después de que pasan todos los controles, Crew abre una sesión nueva del revisor configurado en solo lectura. Verifica la identidad del candidato antes y después de la sesión, y registra el veredicto y los hallazgos con el intento y el identificador del candidato. Con `approved`, Crew deja el candidato listo para revisión humana en el estado `review`.

Si un control termina con código distinto de cero y Crew comprueba que el candidato conserva su identidad y respeta el alcance, el workflow puede devolver el fallo al worker y registra `check-failed` con el intento, el número de control, el código de salida y el candidato. Si el control modificó el candidato, la ejecución puede quedar en `failed` sin ese evento. Si el fallo es nuevo y queda otro intento, Crew inicia otro turno con el mismo proveedor y modelo, y le pasa un diagnóstico breve y sanitizado con la categoría del error y, si está disponible, el archivo de test permitido, la línea y la columna, seguido de lo registrado de la salida. Crew vuelve a correr los controles después de la corrección.

Crew registra dos campos de la salida del control fallido. `failures` trae las líneas que nombran los fallos en formatos comunes (TAP `not ok`, `✖`, `✗`, `×`, `FAIL`, `FAILED`, `--- FAIL`): hasta 10 distintas, de 200 caracteres cada una y 800 en total. `outputTail` trae el final de stdout y de stderr, hasta 1500 caracteres en total. Los dos aparecen en el evento `check-failed`, en el resultado de la pausa, en la página de la tarea y en el log de la etapa, y los reciben el planificador y el worker como datos no confiables; el revisor no los recibe. Los controles aprobados y los fallos del entorno no registran salida. El ocultamiento de secretos usa patrones y es de mejor esfuerzo: un secreto con un formato poco común puede quedar en el registro privado y en el prompt enviado al proveedor.

Un fallo con el mismo digest del candidato, número de control y código de salida que uno anterior pausa la ejecución con `check-repeated`. Corregí el candidato dentro del alcance antes de usar `crew-factory resume`. Para reanudar tiene que quedar al menos un intento del worker. Si Crew detecta que cambió el digest del candidato, `resume` descarta el diagnóstico pendiente del fallo repetido antes de iniciar la sesión. Si el fallo es nuevo y ya se agotaron los intentos, Crew pausa con `check-exhausted` y conserva el worktree para inspección.

Si el worker que debía corregir un control fallido deja el candidato con el mismo digest, Crew no repite ningún control: pausa con `worker-no-changes`, aunque fuera el último intento. El motivo de la pausa muestra el último mensaje del worker, recortado a 1000 caracteres. Ese texto sale del modelo, que pudo copiar la salida del control: el ocultamiento de secretos usa patrones y es de mejor esfuerzo. Corregí la causa y usá `crew-factory resume <id>`, o **Reanudar** en el panel: si el candidato no cambió, Crew repite los controles sin lanzar el worker, incluso con `maxAttempts` agotado, y si el mismo control vuelve a fallar pausa con `check-repeated`. Si editaste el worktree, retoma como cualquier otra pausa y necesita un intento disponible. En un flujo, la comparación se hace al llegar a `checks` y el mensaje es el de la etapa `work` que recibió el fallo.

Un requisito puede no necesitar ningún cambio. En el primer paso por el requisito, sin devoluciones de controles, revisión o CI, fuera de bloques y sin un PR existente, el prompt le pide al worker que lo declare: evidencia y, como última línea, exactamente `CREW_NO_CHANGE_NEEDED`. Si el candidato no tiene archivos, la ejecución pausa con `no-change-needed` y la evidencia, sin controles ni revisión. Solo una persona decide: `crew-factory accept <id>` la cierra sin publicar ni registrar controles o revisión como aprobados, y `crew-factory reject <id>` la cierra como fallida. `crew-factory steer` y `crew-factory resume` lanzan otro worker. En un flujo, todas las etapas `work` que corrieron tienen que declararlo. Cualquier otro resultado vacío falla con `No changes to review` y el último mensaje del worker, o de cada etapa.

### Preparación del worktree y entorno del worker

Un worktree nuevo no trae las dependencias instaladas. Una tarea con `workflow` puede declarar `task.setup`, una lista no vacía de comandos con la misma forma que `checks`:

```json
"setup": [["npm", "ci", "--prefer-offline"]],
"checks": [["npm", "test"]]
```

Crew corre el setup una vez por worktree, después de la aprobación del plan y antes del primer worker o control; con bloques, cada worktree de bloque lo corre, de a uno por vez. Los archivos que nombran sus comandos tienen la misma protección que los que nombran los controles. No puede modificar archivos versionados ni dejar archivos nuevos que Git no ignore; `node_modules` ignorado está permitido. Si falla, Crew pausa con `setup-failed`, sin lanzar el worker ni gastar un intento, e informa el número de comando, cómo terminó y el final de la salida (con un error de npm del entorno, solo su código). `crew-factory resume <id>` lo repite. El setup no es evidencia de revisión: si el cambio puede tocar el lockfile, dejá `npm ci` también en `checks`.

El shell del worker de Codex recibe el mismo `PATH` que los controles, y `CREW_SESSION`, `CREW_STATE_ROOT` y `CREW_CLI` cuando Crew los tiene: Crew lo lanza con `allow_login_shell=false` y `shell_environment_policy.set`. Estos valores se ven en los argumentos del proceso. Un `~/.zshenv` que cambie `PATH` se sigue leyendo, y un `include_only` en tu política de Codex puede quitar estas variables; Crew no lo anula. El worker de Claude no tiene shell y no puede correr controles. El prompt de cada worker se lo dice.

### Fallos del entorno

Si la salida de un control que falla en un workflow trae la línea de error de npm (`npm error code …` o `npm ERR! code …`) con `ENOTCACHED`, `ENOTFOUND`, `EAI_AGAIN`, `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `E401` o `E403`, el worker no puede arreglarlo. Crew no gasta otro intento: pausa con `check-environment` e informa el número de control y el código, sin registrar la salida. El intento que ya corrió sigue contado. Crew busca esa línea completa en los últimos 4096 caracteres de stdout y de stderr, así que un test que solo menciona el código sigue el camino habitual.

Corregí el entorno (red, credenciales o caché de npm) y usá `crew-factory resume <id>`. Si el candidato no cambió, Crew repite los controles sin lanzar el worker, incluso con `maxAttempts` agotado. Si cambió, retoma como cualquier otra pausa y necesita un intento disponible. Con bloques, repite el control del bloque afectado. En una reparación de CI usá `crew-factory repair <id>`, que repite los controles solo si el candidato no cambió. Si el fallo aparece al verificar una entrega, la publicación queda en `blocked` con el mismo diagnóstico y se reintenta con `crew-factory publish <id>`.

La planificación, la propuesta de alcance y la revisión corren en solo lectura, así que Crew puede repetirlas cuando el proveedor termina el turno sin respuesta. `codex exec --json` solo entrega el mensaje del error, sin un código: ante un mensaje de conexión, tiempo agotado, capacidad o un estado 5xx, Crew repite el turno hasta completar tres intentos, con esperas de 5 y 10 segundos (`CREW_PROVIDER_RETRY_MS` cambia la primera). Ante cualquier otro, como autenticación, cuota, un pedido inválido o un corte por el filtro de contenido, no lo repite. Cuando no se obtiene una respuesta, la ejecución queda en pausa con `provider-error` y muestra el mensaje del proveedor, sin credenciales y recortado. `crew-factory resume <id>`, o **Reanudar** en el panel, repite esa etapa: una revisión usa el mismo candidato, sin repetir los controles ni lanzar un worker, y si el candidato cambió vuelven a correr primero los controles. En una reparación de CI usá `crew-factory repair <id>`. Los turnos de implementación no cambian.

Los controles que instalan dependencias no deben usar `--offline`: cuando falta un paquete en la caché local, por ejemplo después de subir una versión, `npm ci --offline` falla con `ENOTCACHED`. Usá `npm ci --prefer-offline`.

Con `changes-requested`, Crew entrega los hallazgos al mismo proveedor y modelo de implementación en otro turno, con el plan, el alcance y el worktree originales. Cada implementación consume un intento de `maxAttempts`. Crew vuelve a ejecutar todos los controles y abre otra revisión si pasan. Si se agota el presupuesto, el estado queda en `paused` con motivo `review-exhausted` y el worktree queda disponible para intervención. Un fallo de revisión, una respuesta inválida o un cambio del candidato bloquean la entrega.

En modo `supervised` (predeterminado), `crew-factory run` deja el plan pendiente y `crew-factory watch <id>` lo muestra. `crew-factory approve <id>` inicia el worker si el worktree sigue en el commit base y Git lo informa limpio. En modo `auto`, Crew inicia el worker después de obtener el plan y comprobar el worktree. Ambos modos usan el mismo worktree para todo el recorrido.

`maxAttempts` limita los lanzamientos confirmados del worker, incluidos los que inicia `crew-factory resume`. Acepta enteros del 1 al 5 (hasta 12 con `workflow.flow`) y su valor predeterminado es 2.

### Construir por bloques

Con `workflow.blocks`, Crew puede dividir una tarea en partes de archivos separados y construir hasta dos a la vez. Después las integra, ejecuta los controles de la tarea y pide una sola revisión del conjunto. La entrega sigue siendo un único candidato.

```json
"blocks": {
  "maxWorkers": 2,
  "maxLaunches": 6,
  "checks": {
    "csv": ["node", "--test", "test/csv.test.js"],
    "json": ["node", "--test", "test/json.test.js"]
  }
}
```

`checks` es el catálogo de pruebas rápidas: el planificador solo puede elegirlas por nombre. Las pruebas rápidas corren de a una. `maxWorkers` acepta 1 o 2 y su valor predeterminado es 2. `maxLaunches` es obligatorio, va de 2 a 20 y limita todos los lanzamientos del worker, incluidos reintentos y reparaciones. Al llegar al límite, Crew pausa con motivo `blocks-budget`. `maxAttempts` sigue limitando los intentos de cada bloque y las integraciones del conjunto.

El motor valida la división antes de lanzar workers. Cada archivo tiene un solo bloque responsable, cada criterio está asignado y las dependencias no forman ciclos. Un plan inválido termina en `failed`. Si no hay dos partes independientes o el presupuesto no alcanza, Crew registra el motivo y sigue en serie. En modo `supervised`, `crew-factory approve` aprueba también la división.

Un fallo local vuelve a su bloque. Un hallazgo de la revisión reconstruye el bloque dueño de la ruta y los que dependen de él; los demás se reutilizan. Si falla un control común, un único worker repara el conjunto en serie, y las reparaciones siguientes también son en serie. `crew-factory watch` identifica cada bloque con una letra y `crew-factory usage` suma su consumo al de la tarea.

## Flujos por proyecto

`workflow.flow` define las etapas de una ejecución: qué se planifica, qué implementa cada worker, dónde se controla y revisa, y adónde vuelve un rechazo. Es opcional. Sin ese campo el recorrido es el de siempre. Vive en el contrato de `crew-factory run` o en la política confiable `task` de `inbox`, `request`, `projects inbox` y `mcp`. Quien envía un pedido o escribe una issue no puede elegirlo ni cambiarlo.

```json
{
  "workflow": {
    "mode": "supervised",
    "maxAttempts": 4,
    "flow": {
      "name": "codigo-y-docs",
      "stages": [
        { "id": "plan", "type": "plan" },
        { "id": "codigo", "type": "work", "instruction": "Conservá la API pública." },
        { "id": "docs", "type": "work", "instruction": "Actualizá solo la documentación afectada.", "worker": { "provider": "claude", "model": "haiku" } },
        { "id": "controles", "type": "checks", "onRejected": "codigo", "maxReturns": 2 },
        { "id": "revision", "type": "review", "onRejected": "arreglo" },
        { "id": "arreglo", "type": "work", "instruction": "Corregí solo los hallazgos.", "when": "rejected", "next": "controles" }
      ]
    }
  }
}
```

`name` y cada `id` tienen de 1 a 40 minúsculas, números o guiones y empiezan con una letra. Hay cuatro tipos de etapa:

| `type` | Qué hace | Campos propios |
| --- | --- | --- |
| `plan` | Planificador de solo lectura. A lo sumo uno, el primero. El modo `supervised` lo exige | `instruction` |
| `work` | Lanza un worker. `workflow.worker` es su valor predeterminado | `instruction`, `worker`, `when`, `next` |
| `checks` | Corre los `checks` de la tarea | `onRejected`, `maxReturns` |
| `review` | Revisor independiente del candidato completo contra la base | `instruction`, `onRejected`, `maxReturns` |

El orden de las etapas define el recorrido. `onRejected` nombra la etapa `work` que corrige y `maxReturns` (1 a 3, predeterminado 1) cuenta los rechazos de esa etapa en toda la ejecución. Sin `onRejected`, un rechazo pausa. Una etapa con `"when": "rejected"` solo corre cuando un rechazo la nombra, y sigue en `next`, que debe ser una etapa `checks`. `instruction` (hasta 8000 caracteres) se suma al prompt del rol y es obligatoria en cada `work` incondicional cuando hay más de uno.

Crew valida el flujo antes de crear el worktree. Desde cualquier `work`, todo camino pasa por `checks` y después por `review` antes del final, y una `review` necesita controles posteriores al último `work`. La última etapa incondicional es `review`. `maxAttempts` cuenta los lanzamientos de worker de toda la ejecución, acepta hasta 12 y tiene que alcanzar para las etapas `work` incondicionales. `flow` no se combina con `workflow.blocks`. Para validar un contrato o una política y ver su recorrido sin crear nada ni llamar a un modelo:

```sh
crew-factory flow check .crew/factory.json
```

Cuando hay varias etapas `work`, una puede terminar sin cambios. Si al llegar a `checks` no hay ningún cambio contra la base, la ejecución falla. Un rechazo vuelve a la etapa nombrada y sigue el orden desde ahí, con los hallazgos solo para ese primer `work`. La ejecución pausa sin lanzar otro worker con `flow-rejected` (no hay `onRejected`), `flow-returns-exhausted` (se agotó `maxReturns`), `check-exhausted` o `review-exhausted` (los lanzamientos restantes no alcanzan para corregir y volver a controlar) o `check-repeated`. Ninguna etapa `work` se lanza si los lanzamientos restantes no alcanzan hasta los próximos controles: en ese caso la pausa es `flow-attempts-exhausted`.

`crew-factory resume <id>` continúa en la etapa interrumpida: `checks` y `review` no necesitan lanzamientos disponibles, y una revisión solo se repite sobre el candidato controlado: si cambió dentro del alcance, incluso si restauraste el mismo contenido, primero vuelven a correr los controles, sin worker. Un `work` interrumpido se relanza si los lanzamientos restantes alcanzan. Después de una pausa por rechazo o por `flow-attempts-exhausted`, `resume` exige que hayas cambiado el candidato dentro del alcance, y controla y revisa sin lanzar un worker ni reiniciar contadores. Lo que dejó un worker interrumpido no cuenta como ese cambio. La ejecución conserva el flujo con el que empezó aunque cambie la política. En modo `supervised`, el plan se muestra junto con el recorrido y cada instrucción completa, y `crew-factory watch` y `crew-factory status` indican el flujo y la etapa. `crew-factory repair` todavía no admite ejecuciones con flujo propio.

## Validar un PR existente

Factory puede validar un PR abierto y, con un plan aprobado, corregirlo en su propia rama. Lo habilita `task.pullRequest` en una política confiable de `request`, que requiere `scope` y `workflow.flow` y no se combina con `delivery` ni con `workflow.blocks`.

```json
{
  "task": {
    "scope": { "allow": ["tools/app-shell/src/**"], "protected": ["package-lock.json"] },
    "checks": [["npm", "ci"], ["npm", "test"]],
    "pullRequest": {
      "repository": "propietario/repo",
      "push": true,
      "commitTitle": "Feature {ticket}: Address review findings",
      "criteria": ["El cambio cumple lo que describe el PR sin romper lo existente."]
    },
    "workflow": {
      "maxAttempts": 3,
      "flow": {
        "name": "validar-pr",
        "stages": [
          { "id": "controles", "type": "checks", "onRejected": "plan-arreglo", "maxReturns": 2 },
          { "id": "revision", "type": "review", "onRejected": "plan-arreglo", "maxReturns": 2 },
          { "id": "plan-arreglo", "type": "plan", "when": "rejected", "next": "arreglo" },
          { "id": "arreglo", "type": "work", "when": "rejected", "next": "controles" }
        ]
      }
    }
  }
}
```

| Campo | Regla |
| --- | --- |
| `repository` | Obligatorio. Debe coincidir con el destino de publicación de `origin`. |
| `push` | `false` por defecto: las correcciones aprobadas quedan en el worktree y en `crew-factory patch`. |
| `commitTitle` | Obligatorio con `push: true`. `{ticket}` se reemplaza por la primera clave `ABC-123` de la rama o del título; si no hay, el pedido no arranca. |
| `criteria` | De 1 a 12 criterios de aceptación. |
| `protectedBranches` | Opcional. Ramas donde no publicar: nombres exactos o terminados en `/*`, por ejemplo `["develop","epic/*"]`. |
| `commitHooks` | `false` por defecto. Con `true`, que requiere `push: true`, la corrección se crea con `git commit` y corren los hooks del repositorio. |
| `prePush` | Opcional. Solo admite `"ci"` y requiere `push: true`: el envío no corre el hook `pre-push` del repositorio porque ese control queda delegado al CI del PR. |
| `ci` | Opcional: `{"minutes": 30, "requiredChecks": ["Tests"]}`. Requiere `push: true` y, en `workflow.flow`, una etapa `checks` con `onRejected`. La [etapa de un flujo](../docs/flows.md#waiting-for-ci-after-publishing) espera los controles del commit publicado. |

```sh
crew-factory request politica.json revision-12 --pull-request 12
```

El pedido no propone alcance. Lee el PR con `gh` y exige que esté abierto, que su rama sea del mismo repositorio (no un fork), que no sea la base y que no tenga conflictos conocidos. Crew nunca publica en una rama permanente: con `push: true` también rechaza `main`, `master`, la rama por defecto, una rama que GitHub informa como protegida, una que coincide con `protectedBranches` o una cuya protección no se puede leer, y lo vuelve a comprobar justo antes del envío. Con `push: false` esos PR se validan igual. Fija el `head`, el `mergeBase` y los archivos cambiados, y crea el worktree en la rama `crew/<id>` desde ese `head`, sin tocar tu rama ni tus worktrees. Un worker solo puede editar los archivos que el PR cambia y la política permite; un arreglo que necesite otro archivo lo decide una persona. El título y la descripción llegan a los roles como referencia y no cambian alcance, controles, flujo ni permisos.

Los controles ejecutan código del PR en tu máquina. Por eso no se aceptan forks y el repositorio lo fija la política.

Con un PR de origen cambian algunas reglas de los [flujos](#flujos-por-proyecto): la primera etapa es `checks` o `plan` incondicional; hay un solo `plan`, que puede ser condicional (`"when": "rejected"` con `next` a un `work` condicional) y ser el destino de `onRejected`; toda `review` necesita controles aprobados; y en `supervised` ningún `work` corre sin un plan aprobado. Un PR que pasa termina sin aprobación, worker ni commit. La revisión evalúa el PR completo, desde `mergeBase`. El primer veredicto de cada etapa `review` es el completo; los siguientes reciben los hallazgos anteriores y la corrección (`git diff <head>`), y solo piden cambios por un hallazgo sin resolver, un defecto que introdujo la corrección o un defecto grave del PR. Si ningún hallazgo está en un archivo editable, pausa con `pr-out-of-scope` sin lanzar un worker.

Hasta el primer worker, el worktree tiene que ser exactamente el `head` del PR. Si un control escribió un archivo o alguien lo editó durante una pausa, la ejecución se pausa con `pr-worktree-changed` sin lanzar, publicar ni pedir aprobación, y conserva el contenido: descartá esos cambios y usá `crew-factory resume <id>`, o iniciá otra validación. Un rechazo sin worker no se retoma; con el PR corregido se valida de nuevo. Un control que escribe en un archivo del PR mientras corre hace fallar la ejecución sin publicar, aunque después restaure el contenido; el mensaje nombra el control y, cuando los conoce, los archivos.

Al final Factory vuelve a leer el PR. Si se cerró, se mergeó o cambió su `head` o su base, pausa con `pr-changed` y no publica; si no pudo leerlo, pausa con `pr-unavailable` y `crew-factory resume` lo reintenta. Con correcciones y `push: true` repite los controles, respeta el hook previo al envío y avanza la rama con un solo commit cuyo único padre es el `head` validado. No reescribe la historia: si la rama se movió, incluso durante el envío, no la toca. La publicación se registra antes y después del envío, así que una interrupción no duplica ni pierde el commit; `crew-factory publish <id>` la reintenta. `crew-factory requests <id>` agrega `pullRequest.validated` (el SHA que quedó validado) y `pullRequest.pushed`.

Sin `commitHooks`, el commit de la corrección se crea sin correr hooks. Activalo si el repositorio exige en CI una prueba de que corrieron. Entonces corren `git commit` y los hooks configurados (`core.hooksPath` o `.git/hooks`) después de los controles, con un límite de 10 minutos. El commit conserva como único padre el `head` validado, el árbol revisado y el título configurado; un hook solo puede agregar texto después, como los trailers. Si un hook falla, cambia el contenido, el título o un archivo del worktree, o no hay un `pre-commit` ni un `commit-msg` ejecutables, no se publica nada: la publicación queda bloqueada con el final de la salida y se reintenta con `crew-factory publish <id>`. Si un hook reescribió archivos, el motivo trae el comando que los restaura desde el árbol aprobado; restaurarlos desde `HEAD` quitaría la corrección. Una vez creado, el commit queda registrado y los reintentos envían ese mismo, sin volver a correr hooks.

Los hooks corren en el worktree de la ejecución, con las dependencias que dejaron los controles y el entorno de Crew, pero sobre un repositorio privado y temporal (`.git/crew-commit-*`): lee la configuración del tuyo, toma prestados sus objetos y tiene una copia de sus refs. Lo que un hook escriba con git (configuración, refs o índice) queda ahí y se borra; `GIT_DIR` y `GIT_WORK_TREE` apuntan a ese repositorio. No es un sandbox: un hook es un programa con tus permisos, y uno que quite `GIT_DIR` y corra git dentro del worktree llega a tu repositorio, igual que un control.

Crew no configura los hooks: tienen que quedar activos en tu repositorio o por los controles. Con un `core.hooksPath` relativo se usan los archivos del worktree de la ejecución, incluida la corrección del worker, no los del `head` del PR. Un hook ignorado por Git (por ejemplo `.husky/_`) queda fuera del candidato revisado: un worker podría cambiarlo sin revisión y hacerle escribir una prueba falsa. Es la misma confianza que los controles ya ponen en `node_modules`.

El envío corre el hook `pre-push` de tu checkout y tiene 30 segundos en total. Si el hook no termina en ese tiempo, Crew lo detiene junto con sus procesos, no envía nada y lo dice. Cuando el CI del PR ejecuta esa misma validación, `"prePush": "ci"` la delega: el envío no corre el hook `pre-push` del repositorio, y el evento `pre-push-delegated`, el resultado de la publicación y el resumen de la etapa lo dicen. Las comprobaciones propias de Crew (rama sin cambios en el remoto, sin `--force`, rama no protegida) siguen igual, y `pre-commit` y `commit-msg` de `commitHooks` corren completos. Crew nunca omite el hook por su cuenta después de una falla. La política queda fijada en la ejecución, así que la opción vale para una validación nueva.

Se valida el `head` del PR, no el resultado de mergearlo: el CI del repositorio sigue siendo un control aparte. Desde Crew, `crew start ETP-n --pull-request <n>` corre la misma validación como [etapa de un flujo](../docs/flows.md#validating-an-existing-pull-request).

Con `pullRequest.ci`, cuando la CI de un commit publicado queda en rojo, la etapa pide otra corrección con `crew-factory request <política> <id> --pull-request <n> --ci-failure <archivo>`. El archivo lleva `sha`, `previous` (el pedido que publicó ese commit) y `checks` (nombre, enlace y salida acotada). Crew la rechaza si no publicó ese commit, si ya no es el `head` del PR o si se agotó `maxReturns` de la primera etapa `checks` con `onRejected`; si no, empieza en el destino de `onRejected`, y el planificador y el worker reciben el fallo como datos no confiables. `crew-factory request` por sí solo no espera la CI.

## Ver el consumo

Para cada intento de implementación con Claude, el detalle y el resumen usan el modelo validado que informa la sesión o el alias solicitado si ese dato falta o es inválido.

Usá `crew-factory usage` para ver el repositorio, `crew-factory usage <id>` para una tarea y `crew-factory usage --watch` para seguir los cambios en otra terminal. Podés combinar el ID con `--watch`. Ctrl+C cierra la vista.

Agregá `--summary` para agrupar por proveedor, modelo y rol, ver la cobertura de costos y consultar las aprobaciones. Por ejemplo, `crew-factory usage --summary --watch`. En el detalle se muestran filas de planificación, implementación y revisión. En historiales legados sin workflow ni evento `attempt`, Crew infiere una fila de implementación a partir de `plan`. Ese evento por sí solo no confirma el inicio de una sesión. Los datos llegan cuando el proveedor emite el resultado del turno. Entrada incluye la caché leída y las escrituras de caché informadas por Claude. El total suma únicamente valores registrados. El guion indica un dato pendiente o ausente. Al registrarse otra etapa, solo la fila vigente puede pasar de `en curso` o `check` a `etapa reemplazada`. El evento `worker-preparing` desvincula esa fila sin crear otra, así que el último worker puede seguir figurando en `check` durante un intento de reparación. El CLI de Claude informa estimaciones en USD al cerrar el turno. `crew-factory usage` suma los importes registrados por sesión y, en el resumen, por proveedor, modelo y rol. El detalle marca el costo de una sesión como `parcial` si suma importes y hay registros de esa sesión sin costo informado. El total `REGISTRADO` también se marca como `parcial` si suma importes y alguna sesión tiene datos de costo faltantes. El resumen muestra `desconocido` si el grupo no tiene datos de costo y `parcial` si hay una suma con datos faltantes. La cobertura cuenta los intentos con costo informado sobre los intentos registrados. Consultá la facturación de tu suscripción con el proveedor.

En `--summary`, `INTENTOS` cuenta las filas de sesión de cada grupo. Los cuatro contadores de aprobación usan el último veredicto de revisión por número de intento. Incluyen ejecuciones con al menos un intento de worker registrado y un evento `reviewing` o `review-verdict`. Si faltan ambos eventos, la inclusión exige contexto de workflow y un evento `attempt` con `stage: executing`. Un `attempt` legado sin etapa aporta al consumo y, por sí solo, deja la ejecución fuera de los cuatro contadores. Un plan todavía sin despacho tampoco entra. «Aprobadas al primer intento» cuenta ejecuciones con aprobación en el intento 1. «Aprobadas tras correcciones» cuenta las que tienen una aprobación posterior y carecen de aprobación en el intento 1. «Intentos worker sin aprobación» cuenta los números de intento de worker distintos por ejecución cuyo veredicto falta o difiere de `approved`. «Ejecuciones sin aprobación» cuenta las ejecuciones incluidas que carecen de un veredicto aprobado.

## Supervisar una ejecución

`crew-factory status` intenta recuperar ejecuciones y fuerza el refresco de los PR elegibles. Muestra una entrada por ejecución si hay estado de publicación o eventos legibles. Para una fase terminal usa el evento de esa fase. Para las demás usa el último evento, que puede incluir un plan de varias líneas. Completa etapa, intento, proveedor y modelo con la última información de etapa registrada cuando está disponible. Cuando hay estado de publicación, muestra en su lugar el estado, la CI, el motivo y el enlace al PR si está disponible. Usá `crew-factory publish <id>` para reintentar una entrega sin PR registrado o refrescar una publicación guardada.

`crew-factory watch` reproduce los eventos de las ejecuciones y las transiciones de la cola y sigue los nuevos hasta Ctrl+C. Durante el seguimiento, `watch` refresca las publicaciones elegibles. Puede consultar GitHub, guardar la inspección en el diario y el estado locales y mostrar la fila actualizada. `crew-factory watch <id>` reproduce el diario desde el comienzo. Sin publicación, si el estado persistido es `review` o `failed`, la reproducción corta en el último evento del diario que coincide con ese estado. Si falta el estado persistido, corta en el primer evento `review` o `failed`, aunque haya eventos posteriores. Sin publicación, también termina en `paused`, `interrupted` o `awaiting-approval` si la fase coincide con el estado persistido o la ejecución carece de ese estado. Con publicación, termina en `blocked`, `ready` o `merged`. También termina si la publicación sigue en `pending` y la fase del diario es `paused`, `interrupted` o `awaiting-approval`. Para una ejecución del inbox, agregá `--details` para ver el título, el plan, las indicaciones y los mensajes de hallazgos que la vista habitual abrevia. La hora es la local. `sin datos` indica que falló la consulta a GitHub, no que el PR tenga un problema. Mientras `watch` siga abierto, vuelve a consultar.

Durante `worker-preparing`, `watch` sigue la autorización local previa al despacho. `usage` todavía no registra un lanzamiento del worker. Crew comprueba que el worktree esté limpio antes y después de planificar. En un workflow, el sondeo de Git empieza una vez terminado el plan y, en modo supervisado, después de la aprobación. Registra las rutas modificadas aunque el proveedor no emita eventos.

```sh
crew-factory diff watch-help
crew-factory pause watch-help
crew-factory steer watch-help "Conservá las opciones existentes y ajustá el ejemplo de uso."
crew-factory resume watch-help
```

`pause` solicita la detención. Esperá el evento `paused` para editar el candidato. Si el sondeo detecta rutas fuera de alcance, Crew emite `out-of-scope`, detiene el grupo de procesos que administra y conserva el trabajo. `diff` muestra `git diff <base>` contra la base fijada y agrega un parche de alta por cada archivo sin seguimiento que Git no ignora. Una edición que quedó solo en el índice, con el archivo en disco restaurado a la base, queda fuera del parche. Si ejecutás `git rm --cached` y dejás el original en disco, Git lo considera sin seguimiento y puede volver a aparecer como archivo nuevo. Al retomar, si la comparación de metadatos no dispara una pausa, `resume` rechaza directamente las rutas existentes fuera de alcance. Crew lee las indicaciones de `steer` al iniciar la planificación y al lanzar cada worker. La revisión independiente, incluso reanudada, usa las indicaciones fijadas para ese lanzamiento como contexto subordinado al contrato. Si faltan o cambiaron de identidad o contenido, falla la recuperación de las indicaciones. Las indicaciones posteriores se incorporan en el próximo lanzamiento del worker. `resume` conserva la base y el worktree. Si relanza la implementación, usa el proveedor y modelo del worker. Si recupera la revisión, abre una sesión con el proveedor y modelo configurados para el revisor y reutiliza los controles aprobados.

En macOS y Linux, la supervisión usa sockets Unix, un canal heredado para el traspaso al lanzador, un `/bin/ps` compatible, un guardia del grupo padre y recibos de despacho persistidos. La recuperación se basa en los recibos y las señales observables del sistema. El control de pausa cubre el grupo de procesos que lanza Crew. Los procesos que se separan deliberadamente de ese grupo quedan fuera de ese control. Tras una caída, `status`, `watch` y `resume` pueden registrar la interrupción. Para tareas con workflow, `watch` puede mostrar la etapa, el modelo y el intento junto al estado de la ejecución. Antes de retomar, Crew comprueba que el grupo anterior dejó de estar activo y que el worktree sigue autorizado. Si el sistema reutilizó un número de grupo del guardia o del lanzador y ese grupo sigue activo, la recuperación queda bloqueada aunque el socket haya desaparecido. Volvé a intentar cuando el grupo ya no esté activo.

Mientras otro supervisor siga a cargo, Crew rechaza `crew-factory resume <id>`. Seguí la ejecución con `crew-factory watch <id>` o pedí `crew-factory pause <id>`. Antes de reanudar, esperá el evento `paused` y a que termine el comando que supervisaba la ejecución. El evento puede registrarse antes de que Crew libere el reclamo del supervisor. Si Crew todavía informa que hay un supervisor activo, volvé a intentar `crew-factory resume <id>` cuando ese comando haya terminado. Si la preparación se pausa o se interrumpe y el despacho queda en `prepared`, queda disponible el mismo intento, incluso si es el último. Esa preparación no agrega una fila de implementación en `crew-factory usage` ni suma un intento en `crew-factory usage --summary`. Un reintento elegible conserva los hallazgos de control o revisión. Con `worker-launch-interrupted` y evidencia `prepared`, usá `crew-factory resume <id>`. Con `worker-spawn-failed`, corregí el ejecutable y reintentá con el mismo comando. Ante `worker-launch-unconfirmed` o una interrupción con evidencia `launching` sin recibo concluyente, Crew bloquea el relanzamiento. Inspeccioná el worktree y la actividad antes de iniciar otra ejecución. El lanzador guarda el recibo `dispatched` cuando `spawn` devuelve un PID. El recibo solo confirma el arranque del proceso. Ese despacho consume el intento aunque el supervisor se interrumpa antes de registrar el lanzamiento en el log.

Para reanudar una revisión interrumpida, Crew valida el contrato y worktree originales, el plan registrado y su aprobación si corresponde. El candidato, incluido el índice, debe coincidir con el checkpoint y con todos los controles aprobados en orden en la última ronda de verificación posterior al despacho. Los nombres y hashes de las indicaciones deben coincidir con los del despacho y los archivos deben seguir disponibles con ese contenido. Con esa evidencia, Crew reutiliza los controles y puede abrir otra sesión de revisión aun con el presupuesto del worker agotado. Cada evento `reviewing` abre una fila de etapa en `crew-factory usage`. Puede registrarse antes de que arranque el revisor, por ejemplo si falla la recuperación de las indicaciones. Si el despacho legado carece del registro de indicaciones, hace falta otro lanzamiento y repetir los controles con presupuesto disponible.

Al retomar una implementación o verificación interrumpida, normalmente hace falta otro intento. Si la ejecución se interrumpió o fue pausada por el operador y hay una línea de base guardada, Crew compara los metadatos protegidos salvo que el checkpoint traiga evidencia de revisión. Decide esa omisión antes de validar la evidencia, incluso si después la descarta y relanza el worker porque falta el registro de indicaciones del despacho. Si cambiaron, pausa con `scope` y borra esa línea de base. La pausa conserva el diagnóstico pendiente en `executing` y conserva los fallos repetidos en cualquier etapa. En las demás etapas descarta el diagnóstico de un fallo aún no repetido. Inspeccioná el worktree, corregí cualquier cambio fuera de alcance y volvé a ejecutar `crew-factory resume <id>`.

Si se interrumpió la verificación o el worker de reparación quedó pausado o interrumpido en `executing`, `crew-factory resume` vuelve a comparar el candidato con el asociado al fallo de control pendiente, siempre que el fallo aún no sea repetido y corresponda a la misma base. Esto incluye una pausa `scope` que conservó el diagnóstico en `executing`. Crew comprueba el alcance y el presupuesto antes de comparar. Si el candidato coincide y queda presupuesto, puede relanzar el worker. Si se agotó `maxAttempts`, rechaza la reanudación sin registrar `candidate-changed`. Si supera esas comprobaciones y detecta un cambio en el candidato, descarta el diagnóstico pendiente y pausa con `candidate-changed`. Reemplazar un archivo por otro de idéntico contenido también puede disparar esa pausa por un cambio de metadatos. Ejecutá otro `crew-factory resume <id>` explícito con presupuesto disponible para lanzar el worker y volver a verificar.

## Espacio en disco

Con `CREW_MIN_FREE_GB` definido, Factory no crea ni retoma nada si hay menos espacio libre que ese número de GB (de 1024³ bytes) en el volumen del repositorio o en el del directorio temporal. Vale para `run`, `request`, `pr`, `approve`, `resume` y `queue run`: una tarea de la cola queda lista, no fallida. El mensaje dice cuánto hay, cuánto falta y cómo liberar espacio. Sin la variable no se mide nada.

```sh
crew-factory clean              # muestra qué se puede borrar y cuánto ocupa
crew-factory clean watch-help   # lo mismo para una ejecución
crew-factory clean --yes        # borra
```

`clean` borra solamente directorios `node_modules` que Git ignora, sin archivos versionados, dentro de los worktrees de ejecuciones pausadas, interrumpidas, fallidas, completadas o en revisión, incluidos los de sus bloques. No toca cambios, ramas, worktrees ni registros, y no sigue ni borra enlaces simbólicos. Omite, con el motivo, las ejecuciones en curso, las que esperan aprobación, las que tienen un supervisor o procesos activos, las que tienen una publicación pendiente o bloqueada y las que no tienen un worktree verificable. Al retomar una ejecución limpiada, `task.setup` vuelve a correr; sin `task.setup`, sus controles tienen que instalar las dependencias.

## Revisar un resultado local

Para aprobar o despachar, Crew coteja el contrato y el worktree con el recibo inicial. Si el archivo del recibo falta o tiene JSON inválido, exige los eventos originales `plan` y `workspace`, con evidencia independiente de la ruta, la rama y la base. Un historial legado sin evidencia de la base original impide el despacho.

El evento `workspace` muestra la ruta temporal para inspeccionar directamente los cambios. En una ejecución sin `delivery`, la rama y los cambios quedan locales, con commit e integración manuales. Conservá el trabajo que quieras integrar antes de que el sistema limpie el directorio temporal.

El sondeo compara las rutas exactas que informa Git y omite archivos ignorados. Una ruta nueva sin seguimiento fuera de alcance pausa recién cuando una segunda lectura, 250 ms después o más tarde, la vuelve a encontrar, porque los editores escriben a través de un archivo temporal hermano; lo que queda al terminar el worker lo detecta el control final. Un cambio o borrado de un archivo versionado fuera de alcance pausa en la primera lectura. El control final del candidato también compara con la base el contenido del worktree y las entradas del índice. Puede detectar una edición que quedó solo en el índice. Antes de ejecutar el worker, Crew toma una instantánea de metadatos de los archivos protegidos, que son las rutas versionadas en la base fuera del alcance, y de sus directorios ancestros. Al terminar el worker y cada control, si la comprobación de interrupción permite continuar, compara los metadatos de los archivos con la línea de base y los de los directorios con la última instantánea aceptada. Un cambio de identidad del directorio o de `ctime` con `mtime` estable puede revelar un movimiento. Si cambian ambas marcas, el movimiento puede parecer actividad permitida en el mismo directorio. La detección depende de los metadatos observables y los checkpoints anteriores solo cubren los archivos protegidos. Para cada control exitoso, antes de registrar `checked`, Crew también compara los metadatos de antes y después del control para las rutas permitidas y versionadas en la base que están ausentes de la lista de cambios del candidato, y para sus ancestros. La lista incluye cambios del índice y del worktree. Mover y restaurar un archivo o un directorio ancestro puede bloquear la verificación si el cambio queda reflejado en los metadatos observados. Estas verificaciones se aplican al candidato en el worktree. Un worktree carece de aislamiento para software hostil. Los cambios fuera del worktree y los cambios transitorios del índice o de archivos sin seguimiento que desaparecen entre muestras quedan fuera de estas comprobaciones. Los registros privados bajo `crew-runs/` del directorio Git común incluyen la tarea, las instrucciones de supervisión y, para tareas sin workflow, extractos de los controles. Evitá incluir secretos.

## Desarrollo

`addons/templates` es una [prueba opcional de plantillas en JavaScript](addons/templates/README.md). Se activa al ejecutar el generador desde el código fuente. El paquete y las tareas normales siguen sin cargarlo.

`npm test` ejecuta pruebas locales sin consumir inferencia. `tasks/cli-test.json` conserva la primera tarea que generó las pruebas del CLI, ya integradas. Para nuevas tareas, elegí un objetivo pendiente y un ID propio.

La CLI conecta el motor con Git, los proveedores y el registro de eventos. El motor recibe el agente como función y usa los controles del proyecto. El alcance actual es una tarea local en un repositorio por ejecución.

### Armar el paquete

El [paquete del Framework](../README.md) ya incluye Factory y es la instalación
normal. Este comando arma uno solo con el CLI de Factory, que CI también comprueba.

`npm run package -- <directorio>` empaqueta el commit actual y escribe
`crew.json` con versión, commit y SHA-256. Rechaza un checkout con cambios. Quien
lo distribuya puede extraerlo con `tar` y ejecutar `package/bin/crew.js`: no tiene
dependencias. El directorio predeterminado es `dist`.

## Auditoría

[llmlint](https://github.com/nickderobertis/llmlint) usa las reglas en lenguaje
natural de `llmlint.yml`. Los informes manuales de `audit:factory` y `audit:pr`
requieren Codex autenticado y consumen tokens. `audit:factory` genera el informe
global y también permite evaluar una sola regla.

```sh
# Validar la configuración y ver el plan sin ejecutar un modelo
npm run audit:validate
npm run audit:factory -- --plan-only

# Generar el informe global o evaluar una sola regla
npm run audit:factory
npm run audit:factory -- --rule vision_status_is_current

# Auditar los cambios respecto de origin/main, incluidos los que no tienen commit
git fetch origin
npm run audit:pr
```

`audit:pr` suma las reglas de `llmlint.pr.yml`. Tanto este comando como los
planes de PR seleccionan archivos existentes que cambiaron desde el ancestro
común con la base y coinciden con los globs de cada regla. En un checkout
manual, `audit:pr` usa `origin/main` como referencia e incluye cambios locales.
Las reglas también pueden leer archivos sin cambios para entender el diff.

Los informes manuales devuelven 0 si las reglas evaluadas pasan o si ninguna
aplica, 1 si alguna falla y 2 si la auditoría no pudo completarse. La ubicación
del historial depende de XDG y de la plataforma. Consultala con
`npx --yes @llmlint/cli@0.4.31 history --path`. Los informes conservados están
en `docs/audits/`.

El job alojado `llmlint rules` valida la configuración y los plugins de la
base del evento y prepara un plan sin ejecutar un modelo. Usa el head exacto
del PR, restaura la política desde la base y pasa el SHA de esa base como
`--diff-base` para calcular el ancestro común. Si cambia la rama base, usa
la base y el head del nuevo evento. Corre en `pull_request` con permisos de
solo lectura y sin secretos de modelos. Es informativo. Revisá a mano los
cambios en `.github/workflows/factory-llmlint.yml` y mantené este job fuera de los
controles obligatorios de protección de ramas. El juez local usa la suscripción autorizada de Codex, el código y
la política de su checkout confiable y publica sus propios estados.

GitHub Actions no ejecuta `pull_request` cuando el PR tiene conflictos de
merge ([documentación de GitHub](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request)).
En ese caso, `audit:prs` local, confiable y en primer plano puede evaluar el
PR si tiene disponibles los objetos Git y el ancestro común, y la política
comprometida en la base del PR coincide con la política aprobada comprometida
en `HEAD` del checkout local confiable. Al resolver el conflicto y subir el
head actualizado, GitHub dispara `synchronize`.

Para evaluar PR abiertos, ejecutá `audit:prs` desde un checkout limpio y
confiable, con `gh` autenticado y permiso para publicar estados, y Codex
autenticado con una suscripción que permita usar `gpt-6.2-sol`. Usá una
versión de Codex CLI compatible con perfiles de permisos. Antes de evaluar,
la auditoría comprueba la sesión con `codex login status`. La CLI de Codex
administra la sesión en el `CODEX_HOME` habitual.

Un solo operador autorizado ejecuta `audit:prs` para este repositorio. Su
bloqueo local por usuario serializa las barridas. La única escritura remota
del comando es la publicación de estados de commit.

```sh
npm run audit:prs             # Recorre todos los PR abiertos una vez
npm run audit:prs -- 7        # Audita solo el PR 7
npm run audit:prs -- --watch  # Espera 60 segundos por defecto después de cada barrida
```

`CREW_AUDIT_WATCH_INTERVAL_MS` ajusta la espera de `--watch` después de
terminar cada barrida. Acepta un entero positivo de hasta 60000 ms.
`CREW_AUDIT_JUDGE_TIMEOUT_MS` ajusta el tiempo límite de cada evaluación
del juez y acepta un entero positivo de hasta 900000 ms. En ambos casos,
si la variable está ausente o su valor no se convierte en un entero positivo
dentro del rango (por ejemplo, `1.5`), se usa el tope correspondiente como
valor por defecto.

Cada barrida relee la política comprometida en el checkout confiable. La
auditoría reutiliza un veredicto válido para el mismo PR, base, head y
huella de política sin preparar el snapshot. Al preparar una evaluación
nueva, coteja la política byte por byte con la de la base del PR y verifica
que el SHA del head descargado coincida con el del PR.
El juez local también pasa el SHA de base como
`--diff-base`: llmlint compara desde el ancestro común hasta la copia de
trabajo temporal. El snapshot conserva los objetos Git y el índice del
head, pero materializa solo archivos seleccionados de código, tests,
tareas, scripts, evaluaciones y documentación, además de `package.json`
y la política confiable. También materializa los archivos regulares
`.github/workflows/factory-llmlint.yml` y `.github/workflows/tests.yml` como datos
inertes. Excluye configuraciones del PR como `scripts/.npmrc`.
El diff de Git puede mostrar como borrado un archivo que el snapshot omitió
aunque siga en el head. Llmlint excluye los borrados de los planes. Los globs
seleccionan entre las rutas cambiadas que siguen presentes en la copia de
trabajo. Codex tiene acceso de solo lectura al snapshot y al entorno mínimo
del sistema. El proceso usa `HOME` y directorios XDG temporales, sin
credenciales de GitHub, con el historial de llmlint desactivado y Codex en
modo efímero. Los scripts, hooks y configuraciones del PR se mantienen
inactivos.

Para reutilizar la caché de npm con ese `HOME` temporal, el juez toma el
primer valor no vacío de `npm_config_cache` y `NPM_CONFIG_CACHE`, en ese
orden. Si ambas variables están vacías o ausentes, usa `~/.npm` del usuario.

El auditor coteja los IDs únicos del informe con los del plan que llmlint
genera en el snapshot de confianza con la política aprobada. Incluye las reglas
omitidas y admite un plan vacío con cero filas. Si faltan reglas o sobran filas,
el veredicto queda como error reintentable.

El supervisor guarda atómicamente el veredicto válido en el directorio
privado del usuario (`~/.crew-audit-prs-fyso-dev-crew-framework`) por número
de PR, SHA de base y SHA de head antes de comunicárselo al proceso principal.
El veredicto guarda la clasificación, los totales, los IDs incumplidos y
las ubicaciones saneadas. El informe original y los mensajes del juez se
descartan, incluso cuando hay que reintentar la publicación.
El auditor coteja cada regla del informe con el plan de llmlint y exige que
las reglas omitidas coincidan con las omisiones del plan. Si el plan no
incluye esa lista, se considera vacía.
Para ubicar un fallo sin volver a consultar a Sol, abrí el recibo
`<PR>-<SHA de base>-<SHA de head>.json` en ese directorio.
`result.locations` puede guardar hasta 20 pares `file` y `line` sugeridos
por el juez por regla incumplida. El archivo debe ser regular, tener una
ruta segura y estar presente en el snapshot. La línea debe ser un entero
entre 1 y 1.000.000 y puede quedar más allá del final del archivo.
Al reintentar, el auditor valida la estructura de las ubicaciones del
recibo privado, sus rutas, líneas y límites, y que correspondan a reglas
incumplidas. Si alguna es inválida, vuelve a evaluar el PR.
Las lecturas y escrituras de recibos pendientes y publicados tienen un límite
de 256 KiB. Si el veredicto excede ese límite, el auditor quita las ubicaciones
y conserva los totales y todos los IDs. Si todavía excede el límite, la
evaluación devuelve un error reintentable. Los recibos demasiado grandes se
vuelven a evaluar cuando se consulta su PR.
Los estados de GitHub solo incluyen el resumen del veredicto.

Si el proceso principal termina durante el juicio y el supervisor alcanza
a guardar el veredicto, la siguiente ejecución puede recuperarlo. Antes de
publicar con el contexto `Crew llmlint #N · <SHA de base>`, comprueba que el PR
siga abierto con la misma base y el mismo head, y que la política conserve
su huella. El recibo guarda el digest aprobado en `policy` y la versión
del formato en `version`. Para reutilizar el resultado, el auditor valida
el veredicto y exige la versión vigente, el repositorio auditado y el
mismo digest. Un recibo publicado debe indicar el contexto exacto del PR.
Los recibos que incumplen estos requisitos se vuelven a evaluar.
Si cambió la política durante el juicio, omite la publicación. Si confirma un
cierre o un cambio de revisión, descarta el pendiente. La barrida general
también consulta los PR con pendientes que ya no aparecen en el listado
abierto.

Si falla una consulta o publicación, conserva el pendiente para reintentar
sin volver a consultar a Sol. Antes de publicar, incluso después de una
evaluación nueva, consulta el último estado de ese contexto en el head.
Si coinciden el estado y la descripción, guarda el recibo vigente sin
repetir el envío. La deduplicación requiere un solo operador porque GitHub
separa la consulta de la publicación.

Si falla la evaluación o la política de la base difiere de la aprobada,
informa el error localmente. Para ese head y contexto,
publica `error` si el último estado es `success` y carece de un recibo
vigente que lo respalde. Conserva un `failure` publicado. También conserva
un `success` si su descripción coincide con un recibo válido de la versión
vigente para la misma revisión, contexto y política aprobada. Un recibo
pendiente también puede respaldar ese estado si cumple esos requisitos. Si GitHub ya muestra el mismo
error, evita duplicarlo.
Una evaluación posterior completa publica su veredicto si falta el estado
remoto o si difieren su estado o su descripción.

Los conteos del estado son `T` (total), `A` (aprobadas), `F` (incumplidas),
`O` (omitidas), `N` (no relevantes) e `I` (ignoradas). `F` incluye
todos los hallazgos, incluidos los avisos. Solo estos cinco IDs exactos
son avisos en el auditor confiable de PR.

- `docs_match_implementation`
- `architecture_covers_main_components`
- `vision_status_is_current`
- `user_facing_changes_are_documented`
- `plans_match_the_change`

Por ejemplo, si solo falla `docs_match_implementation`, la revisión
publica `success` e informa un aviso. Si también falla
`task_work_is_isolated`, publica `failure`, muestra primero los IDs
bloqueantes e informa la cantidad de avisos. Cualquier otro ID incumplido
bloquea la revisión, incluso si el auditor no lo conoce. La descripción
puede abreviar la lista de IDs con `+N`. Un informe inválido produce un
`error` reintentable con totales e IDs sin verificar. Esto incluye un
campo `violations` presente cuyo valor no sea una lista. Si el campo
está ausente, el auditor admite la regla sin ubicaciones.

El auditor ejecuta todas las reglas configuradas y aplica la clasificación
después de validar el informe. Llmlint ejecutado directamente conserva
su código de salida por cualquier incumplimiento. La auditoría global
semanal conserva su comportamiento de apertura de issues.
El control `Factory tests` sigue bloqueando la entrega si fallan los tests.

En una ejecución sin `--watch`, `audit:prs` sale con 1 si encuentra
fallos bloqueantes o errores y con 0 en los demás casos. Una revisión obsoleta se
descarta sin publicar y no cuenta como fallo. Si otro proceso o juez
mantiene ocupado el bloqueo, el comando informa «Auditoría ocupada» y
omite la barrida con resultado 0. Con `--watch` continúa tras la espera
configurada, incluso si la barrida se omitió o falló. Si falla la creación
o validación del directorio privado, sale con código 1 antes del bucle.
Tras una interrupción, la barrida puede recuperar un bloqueo válido y
reutilizar un veredicto pendiente si los PID registrados del dueño y del
juez no están activos. Se ignora el PID del dueño si coincide con el del
proceso actual. Un PID reutilizado puede mantener ocupado el bloqueo.

`npm test` es un control aparte. La tarea semanal instalada ejecuta
`audit-issues.mjs --publish`. Solo abre una issue con la etiqueta
`crew-audit` si la misma regla global falla en dos evaluaciones. Antes de abrirla,
busca el marcador exacto en el cuerpo de hasta 200 issues abiertas con
esa etiqueta. Si lo encuentra, omite la creación. Si quedan hallazgos por
publicar y falta la etiqueta `crew-audit`, el script la crea en GitHub
antes de abrir las issues. La cuenta de `gh` necesita permisos para abrir
issues y, si falta la etiqueta, para crearla en el repositorio.

La publicación global puede crear la etiqueta `crew-audit` y abrir issues con esa etiqueta. La autorización de esas issues para entrar a la cola queda a cargo del operador.
Como operador, verificá el hallazgo y su alcance, escribí los criterios
de aceptación y, si corresponde, autorizá la corrección aplicando a mano
la etiqueta configurada, `crew-ready` en el ejemplo. El inbox comprueba
la etiqueta y los criterios de aceptación sin verificar quién la aplicó.
En modo `auto`, el trabajo puede empezar sin aprobación manual del plan.

`llmlint.yml`, `llmlint.pr.yml` y `oneharness.toml` definen el examen de la
factory. No los incluyas en `files` de una tarea de Crew y revisá a mano
cualquier cambio.

### Auditoría semanal

Corré estos comandos desde el checkout de Crew Factory con Codex y `gh`
autenticados.

```sh
npm run audit:issues               # Simula: audita y muestra las issues que crearía
npm run audit:issues -- --publish  # Crea las issues en GitHub
npm run audit:schedule -- install  # Programa la publicación semanal en macOS
npm run audit:schedule -- status
npm run audit:schedule -- uninstall
```

`audit:issues` repite las reglas que fallan. Solo propone issues para las que
fallan dos veces y lista las demás como no confirmadas. Crea una issue por
regla confirmada solo con `--publish` y busca duplicados por marca entre hasta
200 issues abiertas con la etiqueta `crew-audit`. Para habilitar una issue en el
inbox automático, revisá el hallazgo, escribí los criterios de aceptación y
autorizá la corrección aplicando la etiqueta configurada, `crew-ready` en el
ejemplo de abajo. El inbox comprueba la etiqueta y los criterios de aceptación
para alimentar la cola. La identidad de quien aplicó la etiqueta queda sin
verificar. En modo `auto`, el trabajo puede empezar sin aprobación manual
del plan. La simulación también consume tokens. Para
conservar un informe de auditoría, preparalo a mano en `docs/audits/` con el
commit, el comando, los veredictos y los hallazgos que verificaste.

La tarea programada corre los lunes a las 9 y audita `origin/main` desde un clon
propio. Se puede instalar cuando los scripts ya están en `main`. Requiere que la máquina tenga sesión iniciada en Codex y GitHub.

### Evals

```sh
npm run evals:validate             # Comprueba los casos, sin consumir tokens
npm run evals -- --case <id>       # Ejecuta un caso; sin --case, todos
```

Los evals miden si la factory sigue resolviendo tareas conocidas al cambiar un
modelo o un prompt. La ejecución consume tokens. El runner puede omitir la
evaluación si Crew agota su tiempo o sufre un error de infraestructura. Si el
caso llega a la evaluación del resultado y el worktree está disponible, intenta
ejecutar el control oculto, incluso si Crew quedó bloqueado. Si se agota el
tiempo de ese control durante la evaluación, el candidato entregado no puede
aprobar. Si hay una entrega y el control termina, verifica el candidato y
determina si el caso aprueba. Si se esperaba un bloqueo y no hubo entrega, el
resultado del control es solo informativo. Podés guardar los resultados con `--json <archivo>` y compararlos
con una corrida previa usando `--baseline <archivo>`. [evals/README.md](evals/README.md) describe los casos y las
opciones.

### Laboratorio de aprendizaje

Desde la raíz de Crew Framework, prepará un proyecto nuevo con
`node factory/evals/lab.mjs --operator --provider claude --requirement inventario-completo --delivery commit`.
El comando usa este checkout y no consume inferencia. Con `--live` abre
**Sesiones**, envía el pedido al operador global y verifica la entrega local.
En este modo el operador solo puede leer y usar herramientas de Crew.
Factory ejecuta los controles en tu equipo y Crew registra el commit local.
La [guía de inventario](evals/lab/inventory/README.md) detalla los requisitos,
los 16 controles externos y el informe privado con código, cambios y actividad.
Con `--min-tasks 2 --chain` el operador elige cómo dividir el trabajo y envía
todas las tareas juntas. El Lab comprueba qué agrega cada una. Con
`--gitea /ruta/a/gitea` crea un repositorio por prueba y abre un PR al recibir la entrega.
Usá `--gitea-home /ruta/privada` para compartir la instancia local entre pruebas.
Agregá `--merge-if-valid` para [integrarlo tras la revalidación](evals/lab/inventory/README.md#varias-tareas-y-pr-local).
Con `--pr-per-task`, cada flujo ejecuta las etapas **Desarrollo → PR → Validación → Merge**.
La tarea siguiente parte del commit que Gitea confirmó en `main`.

Para comparar el uso de una lección en seis sesiones independientes, usá
la [suite de inventario](evals/lab/inventory/README.md#suite-de-seis-sesiones).
Con `--ui` podés seguir cada ticket en Crew. Por defecto se simulan las
respuestas de los agentes y se ejecutan los controles reales.

Desde el checkout de Factory, corré `npm run lab -- --baseline "$BASE" --candidate "$HEAD_SHA" --out "$DESTINO"`.
Usá dos SHA completos de Crew Framework y un directorio privado nuevo. El
[laboratorio](evals/lab/README.md) compara los dos motores de Factory sobre el mismo
servicio de reservas. Por defecto simula al proveedor y ejecuta los checks y la
aceptación externa. `--live` usa Codex con hasta seis llamadas por par y el
presupuesto predeterminado. Para Claude, elegí `--live --provider claude` con
una sesión local de Claude.ai; no hace falta una clave de API. Sumá `--ui` para
abrir Crew en vivo: cada ejecución tiene su propio ticket, cronología y
conversaciones de etapa. La interfaz no muestra el texto de las respuestas
privadas. Crew usa Sonnet con esfuerzo medio para plan e implementación y Opus
con esfuerzo alto para revisión. Sin `--live`, `--ui` muestra la simulación.
La interfaz escucha solo en `127.0.0.1`, es de lectura y permanece disponible
30 minutos después de terminar. `progress.jsonl` queda en el directorio privado
del experimento y el informe persiste en `informe/report.html`. Usá
`npm run lab -- --report "$DESTINO"` para consultar los recibos sin relanzar
el trabajo. Agregá `--export "$INFORME"` para generar un informe HTML
autónomo, un resumen Markdown y JSON saneados. Consultá el
[detalle de Claude y la vista en vivo](evals/lab/README.md#pareja-local-con-claude-code-y-vista-de-crew).
En PRs relevantes, Actions ofrece el HTML como descarga directa y la evidencia en
un ZIP, identificados por ejecución, intento y SHA del head. El laboratorio
solo está disponible en el código fuente.

Con `--fixture invalid-input`, la suite visible y la revisión aprueban un
defecto programado. El evaluador independiente rechaza ambas soluciones y
el informe identifica el primer paso que falló. La [guía de diagnóstico](evals/lab/README.md#diagnosticar-entradas-inválidas)
explica cómo reproducirlo sin inferencia.

Para ensayar Chat Completions sin red de proveedor ni credenciales, usá
`node evals/chat.mjs --offline "$DESTINO"` en Linux con Docker local.
La [guía](evals/lab/README.md#chat-completions-offline) explica los dos motores
históricos, las respuestas programadas y cómo comprobar que un defecto se rechaza.
El [piloto manual con Groq](evals/lab/README.md#piloto-manual-con-groq)
requiere una revisión confiable en `main`, plan Free y cuota verificados.
En los PR sólo corre el ensayo sin credenciales.

Con `node evals/chat.mjs --offline "$DESTINO" --recovery` probás una
[corrección en un solo run](evals/lab/README.md#una-corrección-dentro-del-mismo-run).
Se instala un defecto controlado, la revisión aplica la aceptación externa
y Factory puede pedir una corrección antes de volver a verificar la entrega.
Las respuestas son programadas. El modo manual `recovery` de Actions requiere
verificación previa de cuota para cuatro consultas.

Con `node evals/chat.mjs --offline "$DESTINO" --learning 1` probás un
[par con y sin lección](evals/lab/learning/README.md). Ambos lados usan el
mismo motor, con una semilla limpia por lado. Solo el plan de un lado recibe
un texto aprobado para este ensayo. La aceptación agrega cuatro variantes
externas. El modo manual `learning` requiere cuota verificada para el par
completo. Una simulación o una sola pareja no acreditan aprendizaje.

Para probar la entrada del plan de Claude Code sin sesión ni inferencia,
usá `npm run lab -- --claude-learning 1 --out "$DESTINO"`. El
[ensayo del plan](evals/lab/README.md#ensayo-del-plan-de-claude-sin-inferencia)
prepara el mensaje de cada etapa y usa respuestas programadas. Mantiene
separados el estudio registrado de Groq y la comparación de revisiones.

### Registro de cambios

`npm run change:record -- <id> [--name <nombre>]` exporta el plan de un workflow
en estado `review` con veredicto `approved`. Escribe
`docs/changes/<nombre>/plan.md` sin sobrescribirlo y usa el ID como nombre por
defecto. El archivo indica si el plan lo aprobó una persona o avanzó en
modo `auto`. Si la cola ya publicó el árbol revisado, versioná el registro
en un PR posterior. [docs/changes/README.md](docs/changes/README.md)
describe el recorrido desde la intención hasta el plan.

## Cola local de tareas

Para cargar tareas a mano, guardá un manifiesto JSON local de confianza. Con `crew-factory inbox`, la política de origen genera las entradas de la cola directamente. Cada entrada incluye un ID
único, una revisión y el contrato de `crew-factory run` en `task`. El ID del contrato
es opcional y, si se incluye, debe coincidir con el de la entrada.
Tanto en `crew-factory run` como en una entrada manual de la cola, `delivery` requiere
`workflow`.

```json
{
  "base": "refs/heads/main",
  "tasks": [
    {
      "id": "watch-help",
      "revision": "v1",
      "priority": 10,
      "task": {
        "title": "Agregar un ejemplo de crew-factory watch a la ayuda",
        "files": ["bin/crew.js"],
        "checks": [["npm", "test"]],
        "workflow": {
          "mode": "supervised",
          "criteria": ["La ayuda incluye un ejemplo ejecutable de crew-factory watch."]
        }
      }
    },
    {
      "id": "watch-docs",
      "revision": "v1",
      "dependsOn": ["watch-help"],
      "task": {
        "title": "Documentar el ejemplo en el README",
        "files": ["README.md"],
        "checks": [["npm", "test"]]
      }
    }
  ]
}
```

```sh
crew-factory queue run queue.json
# Desde otra terminal en el mismo repositorio
crew-factory queue status
crew-factory watch ID-DE-EJECUCION
crew-factory approve ID-DE-EJECUCION
# Después de integrar el commit exacto en main
crew-factory queue accept watch-help SHA-COMPLETO
```

La prioridad más alta va primero. Los empates mantienen el orden del
manifiesto. La prioridad predeterminada es cero y las dependencias
predeterminadas son vacías. Crew valida todos los contratos y el grafo antes de
iniciar una tarea. La base puede ser una referencia local `refs/heads/…` o
`HEAD` (por defecto). Con `HEAD`, Crew registra la rama actual o el commit si
el checkout está separado. El HEAD del checkout debe coincidir con la base
seleccionada al iniciar una tarea. Si la base seleccionada no apunta a un
commit válido, `crew-factory queue status` puede mostrar tareas pendientes como
`blocked` en una cola existente.
`crew-factory queue run` devuelve un error de Git al resolver la base, antes de
calcular las filas o publicar sus transiciones.

La cola usa una plaza de ejecución por repositorio. Los planes que esperan
aprobación y las tareas pausadas o fallidas permiten avanzar a las
independientes. Usá el ID de ejecución que muestra `queue status` con
`watch`, `approve`, `pause` y `resume`. Si la plaza está ocupada, esperá a
que termine el intento antes de aprobar o reanudar otra tarea. La cola
consulta el estado local mientras espera y publica las transiciones en
`crew-factory watch`. Antes de mostrar las filas, `crew-factory queue status` intenta
recuperar las ejecuciones reservadas y fuerza el refresco de sus PR elegibles.
`--once` procesa trabajo elegible hasta que deja de poder seleccionar otra tarea. La inspección final puede liberar una dependiente
que recién se procesará en la próxima invocación.

Para aprobar un plan con `crew-factory approve`, la tarea tiene que usar un workflow
`supervised` y estar en `awaiting-approval`. En el ejemplo, `watch-docs`
puede arrancar cuando su dependencia queda aceptada y su commit está en la
base seleccionada.

Para aceptar una tarea local sin `delivery`, inspeccioná el resultado en
`review` e integrá un commit con el árbol exacto revisado y la base reservada
como **único padre**. Pasale a `crew-factory queue accept` el ID de tarea y el SHA
completo. El commit debe ser nuevo respecto de la base reservada y alcanzable
desde la base registrada, que puede ser un SHA fijo si el checkout estaba
separado al seleccionarla. Antes de lanzar una dependiente, Crew
comprueba que la base seleccionada incluya el commit aceptado, incluso si
la aceptación se verificó en una rama retenida. `crew-factory queue accept` rechaza las tareas con `delivery`. Su aceptación
depende de la verificación del merge del PR que se describe abajo.

Reiniciá con el mismo manifiesto para recuperar las reservas y los estados
existentes. Retomá las ejecuciones interrumpidas recuperables con `crew-factory resume`. Para cargar
un manifiesto editado, reiniciá la cola. Cambiar el contrato o la revisión de
una dependencia requiere una revisión nueva para la tarea afectada. Las
reservas y aceptaciones se conservan bajo `crew-queue/` en el directorio Git
común. Si el ID de ejecución ya existe fuera de la cola, la fila queda en
`intervention`. Una reserva sin estado persistido también queda en
`intervention`, salvo que el historial termine en la fase `failed`. En ese
caso muestra `failed`. Inspeccioná el ID y la reserva. Crew deja esa fila
fuera de la selección automática.

## Pedir una tarea en texto libre

`crew-factory request` sirve cuando todavía no sabés qué archivos hay que tocar:

```sh
crew-factory request proyecto.json app-42 "Agregar un filtro por fecha al listado"
crew-factory watch app-42
crew-factory approve app-42
```

Un agente de solo lectura propone título, archivos y criterios sobre una copia
limpia del commit actual. Crew valida las rutas con `task.scope` antes de crear
la tarea. Si una queda afuera, rechaza la propuesta completa. Por defecto
planifica y espera. Al aprobar, aceptás los archivos, los criterios y el plan
que muestra `crew-factory watch`. En una invocación local de confianza, agregá
`--allow-auto` al final del comando y fijá `"workflow": { "mode": "auto" }`
dentro de `task` para iniciar la implementación después de validar el plan.
Los pedidos por MCP siempre requieren aprobación humana.

`proyecto.json` usa la misma sección `task` que el inbox, con
[`scope`](#alcance-por-issue) obligatorio. `source` no hace falta:

```json
{
  "task": {
    "scope": { "allow": ["src/**"], "protected": ["**/test/**", "package.json"] },
    "checks": [["npm", "test"]],
    "workflow": { "maxAttempts": 3 }
  }
}
```

El objetivo admite hasta 4000 caracteres. Podés incorporar antecedentes del
ticket o decisiones del proyecto como texto en `task.context` (hasta 12000
bytes UTF-8). Los cuatro roles reciben ese texto como referencia dentro del
alcance y los controles del contrato.

Si `task.context` contiene únicamente antecedentes auxiliares que admiten una
versión abreviada, agregá `"compressContext": true` dentro de `task`. En
`crew-factory run`, el campo está en el objeto raíz del contrato. Reservá esta opción
para antecedentes descartables. Mantenela desactivada para `issue.md`,
`brief.md`, transcripciones completas, requerimientos verificados y datos
que un agente deba citar textualmente.

En tareas con workflow, si el texto supera 6000 bytes UTF-8, Factory intenta
resumir solo ese campo una vez antes de la planificación. Alcance recibe
el original. El resumen usa Codex efímero con `gpt-6-luna`, dura hasta 20 segundos y ocupa
como máximo 2000 bytes UTF-8. Factory conserva el contexto original en el
estado privado y lo usa si falla el resumen. El evento de sistema
`context-compression` registra el resultado y los tamaños. Las instrucciones
del repositorio, los criterios, las rutas autorizadas, el plan y la evidencia
de verificación siguen llegando íntegros a cada rol que los usa.

Un pedido fallido o interrumpido antes de crear la tarea se puede repetir
con el mismo ID. Puede haber hasta tres
pedidos en curso o esperando aprobación. El consumo de la propuesta queda
guardado con el pedido y su proveedor. `crew-factory requests <id>` muestra ese consumo.
`crew-factory usage` resume el plan, la implementación y la revisión.

### Desde otra interfaz

Crew Factory no tiene interfaz web: [Crew Framework](https://github.com/fyso-dev/crew-framework) usa estos comandos.

| Comando | Qué entrega |
| --- | --- |
| `crew-factory requests [id]` | JSON con `version` y los últimos 20 pedidos: estado, motivo, bloques y `action`, la próxima acción posible (`approve`, `accept`, `pause`, `resume` o `null`). Con un ID suma objetivo, archivos, criterios, plan, commit base, archivos cambiados y consumo, incluido el de la propuesta. |
| `crew-factory accept <id>` | Acepta que no hace falta ningún cambio y cierra la ejecución. |
| `crew-factory reject <id>` | Rechaza el plan pendiente, o un resultado sin cambios, y cierra la ejecución. Libera su lugar entre los pedidos abiertos. |
| `crew-factory patch <id>` | El parche binario, listo para `git apply`, del cambio que aprobó la revisión. Falla si el pedido no está en `review` o si el worktree cambió después. |

Solo incluyen pedidos de `crew-factory request` y MCP, nunca otras ejecuciones del repositorio.

### Desde otro agente, por MCP

`crew-factory mcp <proyecto.json>` sirve dos herramientas por la entrada y salida estándar:

| Herramienta | Qué hace |
| --- | --- |
| `crew_start` | Inicia un pedido con `task` y `goal`, y responde sin esperar el plan. |
| `crew_status` | Lee los últimos 20 pedidos o el detalle de uno. No muestra otras ejecuciones del repositorio. |

```json
{
  "mcpServers": {
    "crew-factory": { "command": "crew-factory", "args": ["-C", "/ruta/al/repo", "mcp", "/ruta/a/proyecto.json"] }
  }
}
```

El agente no puede aprobar, pausar ni cambiar la política. Guardá
`proyecto.json` donde ese agente no pueda escribir: define los controles y el
alcance. El pedido sigue aunque se cierre el servidor MCP.

**Límite:** el modo de solo lectura de Codex impide escribir, pero no leer otros
archivos de la máquina. Crew le indica quedarse en el worktree, sin garantizarlo,
y `crew_status` devuelve el texto de la propuesta y del plan. Conectá solo
agentes a los que ya les confiarías leer lo que lee tu usuario.

## Inbox de varios proyectos

Con una instalación, prepará un [manifiesto de proyectos](docs/changes/projects-inbox/spec.md)
y ejecutá una pasada o consultá el estado local. Ejemplo con rutas ficticias:

```sh
crew-factory projects inbox proyectos.json --once
crew-factory projects status proyectos.json --json
crew-factory -C /srv/crew/catalogo status
```

Quitá `--once` para repetir las pasadas. Crew sincroniza cada base por
avance rápido antes de reservar y conserva la cola y las aprobaciones
por repo. Consultá el [registro de etapas multirepo](docs/changes/README.md#multirepo-de-crew-factory).

## De una issue de GitHub a un PR

Para recorrer GitHub → inbox → cola → PR en `fyso-dev/crew-framework`, usá un
solo checkout confiable de `main` con la CLI integrada y el árbol limpio.
Verificá el destino de push, sincronizá la base y compará los tres SHA
con los pasos de abajo. Solo después de confirmar que coinciden, ejecutá
`npm link` en la raíz de ese checkout. Prepará la política y etiquetá la issue con
`crew-ready`. Dejá
`npm run audit:prs -- --watch` en primer plano en otra terminal del mismo
checkout. Corré `crew-factory inbox ../crew-project.json --once` y usá el ID que
muestra `crew-factory queue status` para ver y aprobar el plan supervisado. Después
seguí el PR, revisá la evidencia y decidí el merge. Si ya tenés el número
del PR, podés auditarlo de forma puntual con `npm run audit:prs -- 7`
(reemplazá 7 por el número correspondiente).

Si querés probar una CLI candidata, usá dos checkouts. En cada terminal,
ajustá estas rutas para invocar esa versión desde el repositorio destino:

```sh
crew-factory() { node "/ruta/crew-framework-candidato/factory/bin/crew.js" "$@"; }
cd "/ruta/crew-framework-destino"
```

El destino debe tener el árbol limpio, `gh` autenticado en `github.com` y
permisos de escritura. Prepará también las credenciales de Git para que el
push funcione sin pedir datos durante la ejecución. Para HTTPS, ejecutá
`gh auth setup-git --hostname github.com`. Para SSH, usá una clave autorizada
en GitHub y disponible sin interacción, por ejemplo cargada en `ssh-agent`.
Crew usa el comando fijo `ssh -oBatchMode=yes -oStrictHostKeyChecking=yes`
para la entrega. La clave de host de GitHub tiene que estar registrada como
confiable de antemano.

Desde el destino, ejecutá `git remote get-url --push --all origin` y comprobá
que devuelva una sola URL y que apunte al repositorio configurado en
`delivery.repository`. En este ejemplo, la URL puede ser
`https://github.com/fyso-dev/crew-framework.git` o
`git@github.com:fyso-dev/crew-framework.git`.

Después de verificar que haya una sola URL de push autorizada, actualizá
la base y compará los tres SHA antes de iniciar inbox y reservar trabajo.

```sh
push_url=$(git remote get-url --push --all origin) &&
  git switch main &&
  git pull --ff-only origin main &&
  git rev-parse HEAD refs/remotes/origin/main &&
  git ls-remote --exit-code "$push_url" refs/heads/main
```

Continuá solo si los comandos terminan bien y `HEAD`, `origin/main` y el
`main` del destino de push tienen el mismo SHA. La consulta usa la URL
verificada porque `origin` puede tener un destino distinto para fetch.
Un `pull --ff-only` puede terminar bien
con `main` local adelantado, por lo que también hay que comparar los SHA.
Guardá este archivo como `../crew-project.json` desde el destino. Adaptá el
repositorio, la rama y los nombres exactos de los controles de GitHub al
proyecto autorizado.

```json
{
  "source": {
    "type": "github",
    "repository": "fyso-dev/crew-framework",
    "label": "crew-ready"
  },
  "task": {
    "files": ["factory/README.md"],
    "checks": [["npm", "run", "test:factory"]],
    "workflow": {
      "mode": "supervised",
      "worker": { "provider": "codex", "model": "gpt-6-luna" },
      "maxAttempts": 3
    },
    "delivery": {
      "repository": "fyso-dev/crew-framework",
      "base": "main",
      "title": "Documentar el uso de Crew",
      "requiredChecks": ["Factory tests", "llmlint rules", "Crew llmlint #{pr} · {baseSha}"]
    }
  }
}
```

Creá una issue abierta con la etiqueta elegida. Por ejemplo, usá el título
«Mostrar cómo seguir el consumo de una tarea por rol» y este cuerpo:

```markdown
Agregá un ejemplo para seguir el consumo por rol de una sola tarea.

## Criterios de aceptación

- El README muestra cómo ejecutar `crew-factory usage ID-DE-EJECUCION --summary --watch` con el ID de ejecución que muestra `crew-factory queue status`.
- El ejemplo indica que ambos comandos se ejecutan desde el checkout destino.
```

Desde el checkout, elegí una lectura puntual o el sondeo periódico:

```sh
crew-factory inbox ../crew-project.json --once
crew-factory inbox ../crew-project.json
```

Crew lee el JSON del proyecto una vez al iniciar. Reiniciá el inbox para
aplicar cambios de configuración. Con `--once`, Crew lee las issues, procesa el trabajo elegible y devuelve
el control. Sin esa opción, espera 60 segundos después de completar cada pasada
antes de volver a leer las issues. `SIGINT` (Ctrl+C) o `SIGTERM` solicita detener el inbox. Crew
comprueba esa solicitud antes de reservar la siguiente tarea. Si ya empezó
un workflow, lo deja avanzar hasta que devuelva el control a la cola. En otra
terminal, usá `crew-factory queue status` para ver el ID de ejecución,
`crew-factory watch ID-DE-EJECUCION --details` para ver el plan
y `crew-factory approve ID-DE-EJECUCION` para iniciar el worker supervisado.
Para seguir el consumo, corré `crew-factory usage ID-DE-EJECUCION --summary --watch`
desde el destino con el mismo ID `queue-…`.

Las filas de `crew-factory queue status` muestran `owner/repo#2 · github-…@<12 hex> · queue-… · ready`. En Jira, la
primera columna es una clave como `ABC-2` y el ID importado empieza con
`jira-`. Después de `@` se muestran los primeros 12 dígitos hexadecimales de
la revisión. `queue-…` identifica la ejecución y la última de esas columnas
es el estado. La CI, el motivo y el enlace al PR aparecen cuando están
disponibles. Las filas manuales conservan su formato `id@revisión · queue-… · estado`.
Si `crew-factory watch` termina con `merged` mientras la CI sigue pendiente o falló,
usá `crew-factory publish <id>` para volver a consultar el PR. Las dependencias quedan
bloqueadas hasta que se cumplan los requisitos de aceptación de la entrega,
incluidas la evidencia de la cuenta, la CI aceptada y la integración local verificada.

En las transiciones de la cola, la línea del evento muestra el ID de ejecución
junto al tipo de evento, seguido de la clave de la issue y la revisión completa.
Para las issues importadas, la salida habitual oculta el título, la
descripción, el enlace a la issue, los criterios y el texto del plan, de
las instrucciones de supervisión y de los hallazgos, incluso al volver a
consultar una revisión reemplazada.
Muestra la clave junto al ID de ejecución, `Plan registrado`
al terminar la planificación, `Instrucción registrada` al usar `steer` y
el veredicto con la ubicación de los hallazgos. Para leer el plan antes de
aprobar o consultar las instrucciones y los hallazgos
durante la supervisión, usá `crew-factory watch ID-DE-EJECUCION --details`.
La opción exige un solo ID y muestra contenido privado en la terminal.
Los registros locales guardan la clave, el enlace, el título sanitizado,
la descripción reducida a una línea de hasta 500 puntos de código Unicode
y los criterios extraídos.

Si una pasada coincide con un worker iniciado por `crew-factory approve`, el
sondeo puede terminar con un error de plaza ocupada. Si la lectura devuelve
entradas importables, la pasada usa `runQueue` en modo `--once` e intenta
adquirir la plaza aunque todas las revisiones ya estén reservadas y ninguna
pueda iniciar una ejecución. Cuando la lectura devuelve cero entradas, la
pasada solo actualiza el seguimiento. Cuando termine el intento del worker,
volvé a correr `crew-factory inbox ../crew-project.json` con el mismo JSON para
recuperar la reserva y seguir consultando el PR.

Autorizá cada issue abierta que quieras importar aplicando la etiqueta
configurada en `source.label` (`crew-ready` en el ejemplo). Para GitHub,
el inbox comprueba esa etiqueta y exige al menos un ítem con texto bajo
`## Criterios de aceptación` o `## Acceptance criteria`. Admite viñetas
(`-`, `+`, `*`), listas numeradas (`1.`, `1)`) y casillas en esos ítems.
Omite comentarios HTML y bloques de código cercados. Reconoce encabezados,
marcadores de lista y cercos con hasta tres espacios iniciales. Una línea
más sangrada puede continuar un ítem si alcanza la sangría inicial más el
ancho del marcador de lista y los espacios que lo siguen. En `- [ ] Validar`,
`-` mide un carácter y el espacio siguiente completa el umbral de dos; la
casilla no se cuenta. Un cerco se cierra con el mismo carácter y
al menos tantos caracteres como el de apertura, seguido solo de espacios en
blanco. Un cerco sin cierre puede ocultar los encabezados posteriores.
Solo abre la sección
con el encabezado de nivel 2 correspondiente. Otro encabezado de nivel 1 o 2
la cierra, salvo que vuelva a abrir una sección de aceptación. Los encabezados
de nivel 3 o superior la dejan abierta. Si no hay ítems con texto en las
secciones de aceptación, la issue queda fuera de la importación aunque tenga
la etiqueta. La identidad de quien aplicó la etiqueta queda sin verificar.
En modo `auto`, Crew puede avanzar sin aprobación manual del plan. El JSON
local fija archivos, controles, workflow y permiso de publicación. La identidad de origen y la revisión del contenido y
la política deduplican las pasadas. Volver a leer la misma revisión conserva
su reserva y su PR mientras espera CI. Un cambio en la issue o en la política
puede generar una revisión nueva. Una revisión nueva para el mismo ID
reemplaza a la anterior en `queue status`. Si el ID no aparece en la pasada,
su fila sigue visible. Solo las revisiones de la lectura actual pueden
iniciar una ejecución nueva. Cada pasada con entradas importables selecciona
la base de la cola a partir del checkout actual. Las reservas existentes
conservan su base.

### Alcance por issue

Para que cada issue pida sus propios archivos, reemplazá `task.files` por
`task.scope`. Crew rechaza una política que declare ambos.

```json
"scope": {
  "allow": ["src/**", "docs/**"],
  "deny": [".github/**"],
  "protected": [
    "**/test/**", "**/*.test.*", "**/*-test.*", "**/*_test.*", "**/test.*", "**/test-*.*",
    "scripts/**", "package.json"
  ]
}
```

`protected` es obligatorio: declará los archivos que definen o ejecutan los
controles, incluidos los que descubren solos. Por ejemplo, `npm test` ejecuta
cualquier archivo nuevo bajo `test/`, y `node --test` también descubre
`src/catalogo.test.js`. `deny` y `protected` prevalecen sobre
`allow`. Crew también protege las rutas que aparecen en los comandos de
`checks` y, con `npm` o `npx`, el manifiesto y sus locks. Los patrones admiten
`*` dentro de un segmento y `**` como segmento completo.

La issue debe agregar esta sección, con una ruta exacta por viñeta:

```markdown
## Archivos

- src/catalogo.js
- src/formato.js
```

Admite hasta 50 rutas, sin duplicados. Si falta la sección o una ruta es
inválida, sale por un enlace simbólico o excede la política, Crew omite la
issue completa y muestra su clave con «Alcance de archivos fuera de política».
Las demás issues siguen. La lista queda fija en el contrato antes de planificar
y se ve en el evento `plan` de `crew-factory watch`. Editar la issue después puede crear
otra revisión, sin ampliar la que ya aprobaste.

### GitHub Projects como fuente

Para elegir issues por el estado de un tablero de organización, cambiá `source`:

```json
"source": {
  "type": "github-project",
  "owner": "fyso-dev",
  "number": 2,
  "status": "Listo para Crew",
  "repository": "fyso-dev/catalogo-ejemplo"
}
```

El tablero necesita un campo de selección única llamado `Status` con ese estado
exacto, y la cuenta de `gh` necesita permiso para leer proyectos (`read:project`).
Crew solo consulta: no mueve tarjetas ni cambia campos. Importa issues abiertas
del repositorio configurado y omite PR, borradores y elementos archivados. Si
una página falla o llega incompleta, no importa nada en esa pasada. La misma
issue y política conservan su ejecución y su PR al cambiar entre etiqueta y tablero.

Con `delivery`, la autorización para publicar viene del contrato local.
`delivery.base` debe ser distinta de la rama de entrega `crew/<execution-id>`.
Después de la aprobación independiente, para publicar el candidato Crew
comprueba la evidencia, verifica el alcance y la identidad del candidato,
repite los controles y verifica el destino y la base remota. Luego sube el
commit inmutable del árbol revisado, con la base reservada como único
padre, y crea o recupera el PR. En el push, el hook `pre-push` configurado
y ejecutable corre después de comprobar el destino y que la actualización
crea la rama de entrega. Si el hook rechaza el push, se detiene el envío.
Cuando el hook acepta o no hay un hook configurado y ejecutable, Crew
verifica, en este orden, la identidad del candidato, la base remota, la
identidad del candidato y la base remota antes de autorizar el envío del
commit. Después del push, Crew
vuelve a verificar las refs remotas de base y entrega. Antes de crear un
PR nuevo, verifica el candidato y esas refs. Antes de registrar el PR,
vuelve a verificar las refs. El host y el remoto carecen de
un bloqueo atómico compartido. Una carrera puede dejar creada la rama de
entrega si Crew detecta el cambio después del push. Al reintentar la entrega,
Crew coteja la evidencia de aprobación y de los controles originales. Si
continúa con la publicación, vuelve a ejecutar esos controles. Durante una
inspección, un evento `delivery-pr-verified` coincidente permite recuperar
el registro del PR sin leer una reserva ni volver a ejecutar los controles.
Si solo hay progreso guardado en la ruta de entrega, el SHA debe coincidir
con una reserva existente y con el candidato aprobado.
Para reutilizar una reserva legada del worktree, Crew también exige un evento
de guardado del commit o de verificación del PR que coincida con ese SHA.
Para publicar, reconciliar o consultar una entrega supervisada, Crew exige la
aprobación del operador registrada para el plan original. Si
encuentra el PR, puede registrarlo y retornar antes de verificar el candidato
actual del worktree, repetir los controles o volver a verificar la base remota.
Antes de inspeccionar el PR, Crew valida la autorización original y coteja
la identidad del PR con su evento de verificación. Si el evento falta, exige una reserva
del directorio Git común o una reserva legada del worktree corroborada por
el evento de guardado del commit. Si la inspección devuelve `ready`, `pending` o `merged`, Crew registra el
evento faltante con la identidad verificada. Un resultado `blocked`, incluso
con identidad confirmada y CI fallida, deja pendiente esa recuperación. Con
el evento de verificación o la reserva del directorio común, se puede
consultar sin el worktree. Si el commit local existe, Crew verifica que tenga
el árbol del candidato y la base reservada como único padre. Si Git lo podó,
la consulta exige un evento `delivery-pr-verified` que coincida exactamente
con el PR y un `review-verdict` anterior con la aprobación del candidato
completo para el mismo intento. Si falta el PR en el estado, el evento
permite recuperar el PR exacto para consultarlo. La inspección lee evidencia de la ejecución y datos de Git local, y
registra el resultado en el diario y en el estado local. La consulta a
GitHub es de solo lectura y comprueba la base mientras el PR sigue abierto.
En la cola, el PR puede figurar publicado con su primera inspección pendiente
mientras avanza una tarea independiente. Los refrescos posteriores consultan
un PR registrado o recuperable. El refresco sin forzar espera al menos cinco
segundos desde la última inspección. `status` y `queue status` ignoran ese
intervalo para PR elegibles. Si otro supervisor tiene la ejecución, el
refresco se saltea. El refresco automático deja de consultar un PR
en `merged` cuando su CI está en `passed`, o en `none` sin controles
requeridos. Un PR integrado con CI pendiente o fallida sigue siendo elegible.
Si la CI de un PR integrado falló, o el PR se cerró sin integrar, el intervalo es de 10 minutos.
Si la issue de GitHub es del mismo repositorio que
el PR, el inbox agrega la marca `(#número)` al título configurado cuando
falta y valida el título final, incluida la marca, con un
límite de 256 unidades de código UTF-16. Un emoji puede ocupar dos unidades.
Omití `delivery` para procesar issues y entregar candidatos locales. Si la
publicación falla o se interrumpe, corré `crew-factory publish ID-DE-EJECUCION` para
reintentar. Si el PR ya está registrado, el mismo comando consulta su estado, incluso
si quedó fuera del refresco automático. El código
de salida es 1 para `blocked` y 0 para `pending`, `ready` o `merged`,
incluso si el PR integrado tiene CI pendiente o fallida.
El despacho, incluso en ejecuciones legadas, requiere evidencia independiente
del contrato original y de la ruta, rama y commit base del worktree. Una
ejecución legada elegible en modo supervisado puede volver a planificar y
queda a la espera de aprobación. El plan generado para esa recuperación
no alcanza para autorizar el despacho.
Para retomar una ejecución interrumpida que admite recuperación, usá
`crew-factory resume ID-DE-EJECUCION`.

`crew-factory status`, `crew-factory queue status` y el seguimiento de publicaciones muestran
el estado de publicación, la CI, el motivo y el enlace al PR cuando está
disponible. En `crew-factory status`, esta fila reemplaza la fila de ejecución, así
que no muestra a la vez su etapa, modelo e intento.
`pending` indica que falta publicar, inspeccionar, esperar la CI o confirmar
si el PR se puede fusionar. `blocked` indica un impedimento, por ejemplo un error
de publicación, una base que cambió o una CI fallida. `ready` indica que el PR
está listo para revisión humana. En las inspecciones actuales, `merged` indica
que GitHub informó el merge y Crew identificó el commit y validó la evidencia
de la cuenta. Una fila histórica puede seguir mostrando `merged` con CI
aceptada y sin esa evidencia. En ese caso, volvé a consultar el PR con
`crew-factory publish <id>`. Para una fila de cola sin ejecución, `ready`
indica que la base es válida y que sus dependencias aceptadas están en ella.
`blocked` puede indicar una dependencia pendiente en esa base o que la base
seleccionada no apunta a un commit válido, incluso en una tarea sin
dependencias. Una fila retenida del inbox puede seguir mostrando `ready`.
La cola solo puede seleccionarla si su revisión sigue en la lectura actual. Crew evalúa todo el `statusCheckRollup` del PR.
Cualquier fallo del rollup deja un PR abierto en `blocked`. Un PR ya
integrado puede figurar como `merged` con CI fallida. Sus dependientes esperan
hasta que se cumplan los requisitos de aceptación. Un control pendiente
también puede dejar la entrega pendiente. Los nombres fijos de `requiredChecks` aceptan checks
o estados de commit exitosos. Si un nombre contiene `{pr}` o `{baseSha}`,
Crew sustituye esos tokens con el número validado del PR y el SHA completo
del padre reservado, respectivamente, y exige un estado de commit
`StatusContext` exitoso con ese nombre. Si falta un estado requerido, la
CI queda pendiente salvo que ya haya un fallo. Las conclusiones `NEUTRAL` y
`SKIPPED` solo cuentan como aprobadas en checks fuera de los nombres fijos
requeridos.

Antes de hacer el merge, comprobá que el head del PR sea el SHA publicado
y aprobado, que el destino sea la rama configurada y que
la punta de esa rama siga siendo la base reservada, el único padre del
commit publicado. Podés consultar estos datos con
`gh pr view URL-DEL-PR --json headRefOid,baseRefName,baseRefOid` y compararlos
con la entrega de Crew. El operador decide y realiza el merge en GitHub y
gestiona el cierre de la issue. En las inspecciones actuales, Crew comprueba que `mergedBy` de GitHub
traiga `is_bot === false` y un login válido. Esa evidencia identifica la
cuenta registrada. La identidad de quien usó las credenciales queda sin
verificar. La evidencia ausente, inválida o de bot bloquea la entrega.
Un registro antiguo puede seguir mostrando `merged` con CI aceptada aunque
carezca de esa prueba. El seguimiento automático deja de consultar esos
registros y la fila por sí sola no confirma la evidencia de la cuenta.
Ejecutá `crew-factory publish <id>` para volver a consultar el PR y verificarla.

En el recorrido alojado de Crew Factory, la issue #3 produjo el PR #5. Otra lectura
del inbox con CI pendiente reutilizó el PR. La CI pasó 47 de 47 tests y el
operador hizo el merge. [Evidencia histórica](VISION.md)

Para que la cola libere dependientes de una entrega publicada, el PR tiene
que conservar el head aprobado y apuntar a la rama configurada. Crew verifica
el merge y exige evidencia de una cuenta no bot con login válido en
`mergedBy`, además de CI aprobada o ausencia de controles cuando no hay
`requiredChecks`. Una fila antigua puede mostrar `merged` y seguir
bloqueando dependientes aunque la CI esté aceptada y la integración local
esté verificada. Si falta la evidencia de inspección o difiere del estado
mostrado, volvé a consultar el PR con `crew-factory publish <id>`. La base local
registrada para la entrega debe ser `refs/heads/<destino del PR>` y contener
el commit resultante. La base actual de la dependiente puede ser otra rama
si contiene ese merge aceptado. Crew también comprueba el árbol revisado y que el primer padre
sea la base reservada.
Elegí un método de merge que preserve el árbol revisado y deje como primer
padre la base reservada. Si el resultado tiene un segundo padre, debe ser
el head aprobado. Después del merge, actualizá la rama local con
`git pull --ff-only "$push_url" main` desde `main`, usando la URL de push
verificada, y consultá `crew-factory queue status`. Un fetch deja pendiente la
actualización de la rama local.

## Reparar CI del PR original

Las ejecuciones con `workflow.flow` no admiten reparación. Ejecutá `crew-factory repair <id>` para inspeccionar una entrega `auto` aprobada y, si hay un fallo confirmado de CI requerida, hacer una reparación con el saldo del `maxAttempts` original. Agregá `--watch` para seguir en primer plano la CI del mismo PR y reparar mientras corresponda. El seguimiento termina cuando el PR queda listo o se integra, hace falta otro intento y se agotó el saldo, se repite un árbol ya entregado o hace falta intervención.

Crew exige el contrato, el worktree y la evidencia aprobados, y un PR abierto del repositorio original, sin borrador ni conflictos, con base y head esperados. Una revisión que solicita cambios, CI pendiente o exitosa, fallos ajenos al contrato, errores de infraestructura identificables o evidencia ambigua impiden el lanzamiento. El worker recibe nombres de controles del contrato y conclusiones conocidas.

Para el estado de Crew llmlint, incluye IDs solo si hay un recibo local privado y publicado que coincide con el PR, la base, el head y la política fijada. El adaptador busca el recibo en `~/.crew-audit-prs-<clave>`, donde la clave es el SHA-256 hexadecimal de `owner/repo` en minúsculas. Crew valida el límite de 256 KiB, la versión y la coherencia de los totales. Acepta recibos legados sin versión del directorio privado identificado por el hash. Los recibos versionados y los del directorio histórico identificado por nombre deben identificar explícitamente el mismo repositorio. Si el recibo trae ubicaciones válidas dentro del alcance del contrato, el worker recibe hasta 20 pares de archivo y línea como sugerencias.

La reparación vuelve a ejecutar los controles y la revisión independiente. Si cambia el árbol y supera las verificaciones, Crew actualiza la rama existente por fast-forward, con el hook vigente y con el head anterior como único padre. La revisión, la CI y la aceptación conservan la base original. El PR conserva su número y el merge queda a cargo del operador.

Si cambia la CI antes del despacho, volvé a ejecutar `crew-factory repair <id>`. Crew puede liberar la reserva y volver a validar el PR cuando la evidencia persistida confirma que el worker no arrancó. `crew-factory watch <id>` sigue mostrando la actividad después de la revisión hasta que el supervisor libera la ejecución.

Si la rama remota ya tiene el head reservado y GitHub todavía muestra el anterior, `--watch` espera la confirmación del mismo PR sin volver a enviar ni lanzar al worker. Si interrumpís el seguimiento, retomalo con `crew-factory repair <id>`. Crew recupera el recibo si GitHub confirma el head exacto, incluso si ya registra un merge humano. Si GitHub confirma el nuevo head y todavía calcula si hay conflictos, `--watch` sigue inspeccionando aun si falló la CI requerida. La evidencia inválida de CI requiere intervención, incluso si hay dos resultados exitosos con el mismo nombre. Si el PR reparado ya se integró, Crew registra el merge y deja la CI pendiente hasta validar la evidencia. Si la inspección posterior al push queda bloqueada, `crew-factory repair <id>` devuelve un código distinto de cero. Si el despacho quedó sin aprobación o el envío sigue inconcluso, revisá el diagnóstico de `crew-factory watch <id>`. `status`, `watch` y `publish` carecen de autorización para lanzar reparaciones.

## Inbox de Jira de solo lectura

En el JSON anterior, reemplazá `source` por este objeto y quitá
`task.delivery` para producir un resultado local. Guardá la configuración
como `../crew-jira.json` y la lista normalizada como `../jira-issues.json`.
El comando se ejecuta desde la raíz del checkout.

```json
{
  "type": "jira",
  "command": ["cat", "../jira-issues.json"],
  "project": "DEMO",
  "status": "Listo para Crew"
}
```

```json
[
  {
    "key": "DEMO-12",
    "project": "DEMO",
    "status": "Listo para Crew",
    "url": "https://example.atlassian.net/browse/DEMO-12",
    "title": "Documentar el consumo por rol",
    "description": "El README muestra cómo seguir el consumo con crew-factory usage ID-DE-EJECUCION --summary --watch y el ID de ejecución que muestra crew-factory queue status."
  }
]
```

Ejecutá `crew-factory inbox ../crew-jira.json --once`. Crew filtra por proyecto y
estado exactos y usa la descripción como criterio. Si la descripción queda
vacía después de limpiarla, omite la fila aunque coincidan proyecto y estado. El ejemplo lee un archivo
de muestra. Para una consulta real, la configuración puede invocar un comando
de confianza de solo lectura que escriba el mismo array JSON en stdout.

## Monitor de avance

Desde el repositorio que quieras seguir, ejecutá `crew-factory monitor`. Muestra las
etapas registradas en cada diario como bloques y actualiza la vista cada
segundo. `crew-factory monitor --defrag` es un alias por compatibilidad. La vista
incluye ejecuciones abiertas con actividad en las últimas 24 h y las
terminadas durante la última hora. Si la salida no es una terminal, imprime un
solo cuadro. Salí con Ctrl+C.

Al iniciar y cada 5 s, Crew intenta recuperar bajo lock las ejecuciones
huérfanas en estado `active` o `starting`. Si una recuperación falla, avisa
en la terminal y sigue con las demás.
