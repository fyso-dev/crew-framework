# Crew Factory

Crew ejecuta una tarea local de desarrollo con Codex o Claude Code en una rama y un worktree separados. Muestra la actividad, comprueba el alcance de los cambios y ejecuta los controles del proyecto. La entrega queda disponible para revisión humana.

La [visión del proyecto](VISION.md) describe la dirección de Crew Factory.

`ARCHITECTURE.md` describe la arquitectura actual y la dirección aprobada. Si existe en la base Git fijada, Crew pasa la misma versión (hasta 16 KiB) como contexto opcional a los prompts de planificación e implementación. No forma parte del contrato de tarea, los criterios de aceptación ni la lista de archivos permitidos. Las tareas existentes siguen funcionando; si el archivo no existe o supera el límite, no se agrega contexto de arquitectura.

## Primer uso

Requiere Git, Node.js 22 o superior y el CLI autenticado del proveedor elegido en el `PATH`. Ejecutá `npm link` para instalar el comando si el nombre `crew` está disponible. También podés usar `node bin/crew.js` desde este repositorio.

En un proyecto Git con al menos un commit, prepará un archivo JSON local de confianza. Por ejemplo, para desarrollar Crew:

```json
{
  "id": "watch-help",
  "title": "Agregar un ejemplo de crew watch a la ayuda en español y verificarlo en el test de ayuda.",
  "files": ["bin/crew.js", "test/cli.test.js"],
  "checks": [["npm", "test"]]
}
```

Guardalo como `watch-help.json` y ejecutá:

```sh
crew run watch-help.json
# Desde otra terminal en el mismo repositorio
crew status
crew watch watch-help
```

Cada ejecución necesita un ID nuevo. El evento `plan` muestra los valores de `provider` y `model` que Crew selecciona. Los valores inválidos se rechazan antes de crear el worktree.

| `provider` | `model` por defecto | Otros modelos admitidos |
| --- | --- | --- |
| `codex` (predeterminado) | `gpt-6.2-sol` | `gpt-6-luna` |
| `claude` | `sonnet` | `opus`, `haiku` |

Para usar Claude, agregá `"provider": "claude"` a la tarea. `model` es opcional. Requiere una sesión local de Claude.ai iniciada con `claude auth login` y una versión con los flags de ejecución restringida que usa Crew, comprobados con Claude Code 2.1.358. La disponibilidad de los alias depende de la cuenta. Crew ejecuta Claude en el worktree con herramientas de lectura y edición de archivos. Crew registra la falla si el proveedor no completa la tarea.

La base es el HEAD local confirmado. El agente recibe el objetivo y las rutas permitidas. Los controles se ejecutan como comandos locales con tus permisos, por lo que debés revisar el JSON y confiar en el código antes de correrlo.

## Planificación y revisión

Agregá un objeto `workflow` a la tarea para planificar, implementar y revisar el candidato.

```json
"workflow": {
  "criteria": ["La ayuda incluye un ejemplo de crew watch."],
  "mode": "supervised",
  "worker": { "provider": "codex", "model": "gpt-6-luna" },
  "maxAttempts": 2
}
```

`criteria` debe contener al menos un criterio de aceptación no vacío. Configurá el proveedor y modelo en `workflow.worker` cuando uses este objeto. El worker usa Codex con `gpt-6-luna` por defecto, o `sonnet` si elegís Claude. Podés seleccionar explícitamente un modelo admitido de la tabla. El contrato fija Codex con `gpt-6.2-sol` y solo lectura para planificación y revisión.

Después de que pasan todos los controles, Crew abre una sesión nueva de Sol en solo lectura. Verifica la identidad del candidato antes y después de la sesión, y registra el veredicto y los hallazgos con el intento y el identificador del candidato. Con `approved`, Crew deja el candidato listo para revisión humana en el estado `review`.

Con `changes-requested`, Crew entrega los hallazgos al mismo proveedor y modelo de implementación en una nueva sesión, con el plan, el alcance y el worktree originales. Cada implementación consume un intento de `maxAttempts`. Crew vuelve a ejecutar todos los controles y abre otra revisión si pasan. Si se agota el presupuesto, el estado queda en `paused` con motivo `review-exhausted` y el worktree queda disponible para intervención. Un fallo de revisión, una respuesta inválida o un cambio del candidato bloquean la entrega.

En modo `supervised` (predeterminado), `crew run` deja el plan pendiente y `crew watch <id>` lo muestra. `crew approve <id>` inicia el worker si el worktree sigue en el commit base y Git lo informa limpio. En modo `auto`, Crew inicia el worker después de obtener el plan y comprobar el worktree. Ambos modos usan el mismo worktree para todo el recorrido.

`maxAttempts` limita las sesiones del worker, incluidas las que inicia `crew resume`. Acepta enteros del 1 al 5 y su valor predeterminado es 2.

## Ver el consumo

Usá `crew usage` para ver el repositorio, `crew usage <id>` para una tarea y `crew usage --watch` para seguir los cambios en otra terminal. Podés combinar el ID con `--watch`. Ctrl+C cierra la vista.

Cada fila corresponde a una planificación o un intento de implementación. Los datos llegan cuando el proveedor emite el resultado del turno. Entrada incluye la caché leída y las escrituras de caché informadas por Claude. El total suma únicamente valores registrados. El guion indica datos pendientes o ausentes, por ejemplo en ejecuciones anteriores o interrumpidas. Los USD son estimaciones del CLI cuando las informa. La facturación de tu suscripción se consulta con el proveedor.

## Supervisar una ejecución

`crew watch` sigue las ejecuciones del repositorio Git actual hasta Ctrl+C. `crew watch <id>` reproduce los eventos de una ejecución y espera una aprobación pendiente, pausa, interrupción, falla o entrega para revisión. El plan muestra el proveedor, el modelo y los archivos autorizados. Crew consulta Git mientras trabaja el agente y registra las rutas modificadas aunque el proveedor no emita eventos. `crew status` muestra el último progreso o estado de cada ejecución.

```sh
crew diff watch-help
crew pause watch-help
crew steer watch-help "Conservá las opciones existentes y ajustá el ejemplo de uso."
crew resume watch-help
```

`pause` solicita la detención. Esperá el evento `paused` para editar el candidato. Cuando Crew detecta rutas fuera de alcance, emite `out-of-scope`, detiene el grupo de procesos que administra y conserva el trabajo. `diff` muestra el parche y los archivos nuevos. Corregí las rutas fuera de alcance antes de `resume`. `steer` guarda instrucciones para el próximo intento sin ampliar el alcance. `resume` usa el mismo commit base, worktree, proveedor y modelo, e inicia una nueva sesión del agente desde los archivos existentes.

Los procesos de Crew se supervisan mediante sockets Unix en macOS y Linux. El control de pausa cubre el grupo de procesos que lanza Crew. Los procesos que se separan deliberadamente de ese grupo quedan fuera de ese control. Tras una caída, `status`, `watch` y `resume` pueden registrar la interrupción. Para tareas con workflow, `status` y `watch` muestran la etapa, el modelo y el intento junto al estado de la ejecución. Crew comprueba que el grupo anterior dejó de estar activo y que el worktree sigue autorizado antes de retomar.

Si la ejecución se interrumpe durante la revisión, `crew resume <id>` inicia una nueva sesión de revisión con el mismo candidato verificado. Crew comprueba el contenido del worktree y del índice contra el checkpoint guardado. Si cambiaron, bloquea la recuperación. Retomar la revisión reutiliza los controles aprobados y funciona incluso cuando se agotaron los intentos del worker. Cada sesión de revisión tiene su propia fila en `crew usage`. Una interrupción durante la implementación o los controles sigue el flujo de un nuevo intento, sujeto a `maxAttempts`, con todos los controles de entrega.

## Revisar un resultado

El evento `workspace` muestra la ruta temporal para inspeccionar directamente los cambios. La rama y los cambios quedan locales, con commit e integración manuales. Conservá el trabajo que quieras integrar antes de que el sistema limpie el directorio temporal.

El control de alcance compara las rutas exactas que informa Git. Excluye archivos ignorados. Los registros privados bajo `crew-runs/` del directorio Git común incluyen la tarea, las instrucciones de supervisión y extractos de los controles. Evitá incluir secretos.

## Desarrollo

`npm test` ejecuta pruebas locales sin consumir inferencia. `tasks/cli-test.json` conserva la primera tarea que generó las pruebas del CLI, ya integradas. Para nuevas tareas, elegí un objetivo pendiente y un ID propio.

La CLI conecta el motor con Git, los proveedores y el registro de eventos. El motor recibe el agente como función y usa los controles del proyecto. El alcance actual es una tarea local en un repositorio por ejecución.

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
cambios en `.github/workflows/llmlint.yml` y mantené este job fuera de los
controles obligatorios de protección de ramas. El juez local usa el código y
la política de su checkout confiable y publica sus propios estados.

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
`.github/workflows/llmlint.yml` y `.github/workflows/tests.yml` como datos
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

El supervisor guarda atómicamente el veredicto válido en el directorio
privado del usuario (`~/.crew-audit-prs-fyso-dev-crew-factory`) por número
de PR, SHA de base y SHA de head antes de comunicárselo al proceso principal.
Para ubicar un fallo sin volver a consultar a Sol, abrí el recibo
`<PR>-<SHA de base>-<SHA de head>.json` en ese directorio.
`result.locations` puede guardar hasta 20 pares `file` y `line` sugeridos
por el juez por regla incumplida. El archivo debe ser regular, tener una
ruta segura y estar presente en el snapshot. La línea debe ser un entero
entre 1 y 1.000.000 y puede quedar más allá del final del archivo.
Las ubicaciones quedan en el recibo privado y se conservan al reintentar.
Los estados de GitHub solo incluyen el resumen del veredicto.

Si el proceso principal termina durante el juicio y el supervisor alcanza
a guardar el veredicto, la siguiente ejecución puede recuperarlo. Antes de
publicar con el contexto `Crew llmlint #N · <SHA de base>`, comprueba que el PR
siga abierto con la misma base y el mismo head, y que la política conserve
su huella. Si cambió la política, omite la publicación. Si confirma un
cierre o un cambio de revisión, descarta el pendiente. La barrida general
también consulta los PR con pendientes que ya no aparecen en el listado
abierto.

Si falla una consulta o publicación, conserva el pendiente para reintentar
sin volver a consultar a Sol. Durante la recuperación, si el último estado
de ese contexto en el head coincide con el veredicto, registra la publicación
como aceptada. La deduplicación requiere un solo operador porque GitHub
separa la consulta de la publicación.

Si falla el juez, informa el error localmente. Evita publicarlo si el
último estado de GitHub para ese head y contexto contiene un veredicto
válido o el mismo error. También evita publicarlo si hay un veredicto
local válido para el mismo PR, base y head, incluso con otra huella de
política. Una evaluación posterior completa publica su veredicto.

Los conteos del estado son `T` (total), `A` (aprobadas), `F` (incumplidas),
`O` (omitidas), `N` (no relevantes) e `I` (ignoradas). El estado es
`failure` si hay reglas incumplidas y `success` si no las hay. Un
`error` indica un problema reintentable con totales e IDs sin verificar.
La descripción puede abreviar la lista de IDs con `+N`.

En una ejecución sin `--watch`, `audit:prs` sale con 1 si encuentra reglas
incumplidas o errores y con 0 en los demás casos. Una revisión obsoleta se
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

Antes de autorizar una corrección, verificá el hallazgo y su alcance a mano.
Si corresponde, autorizá la corrección agregando `crew-ready` manualmente.
La publicación global no inicia correcciones automáticas.

`llmlint.yml`, `llmlint.pr.yml` y `oneharness.toml` definen el examen de la
factory. No los incluyas en `files` de una tarea de Crew y revisá a mano
cualquier cambio.

### Auditoría semanal

```sh
npm run audit:issues               # Simula: audita y muestra las issues que crearía
npm run audit:issues -- --publish  # Crea las issues en GitHub
npm run audit:schedule -- install  # Programa la publicación semanal en macOS
npm run audit:schedule -- status
npm run audit:schedule -- uninstall
```

`audit:issues` repite las reglas que fallan. Solo propone issues para las que
fallan dos veces y lista las demás como no confirmadas. Crea una issue por regla
con la etiqueta `crew-audit` y no la duplica si ya hay una abierta con esa
etiqueta y la marca que agrega el comando (revisa hasta 200). Una persona confirma el hallazgo y agrega `crew-ready`. Esa etiqueta marca
que el pedido está habilitado, pero todavía hay que cargarlo en el manifiesto de
la cola. La simulación también consume tokens.

La tarea programada corre los lunes a las 9 y audita `origin/main` desde un clon
propio. Se puede instalar cuando los scripts ya están en `main`. Requiere que la máquina tenga sesión iniciada en Codex y GitHub.

### Evals

```sh
npm run evals:validate             # Comprueba los casos, sin consumir tokens
npm run evals -- --case <id>       # Ejecuta un caso; sin --case, todos
```

Los evals miden si la factory sigue resolviendo tareas conocidas al cambiar un
modelo o un prompt. [evals/README.md](evals/README.md) describe los casos y las
opciones.

### Registro de cambios

`npm run change:record -- <id>` exporta el plan de una ejecución con revisión
aprobada, para versionarlo con el cambio. El archivo indica si el plan lo aprobó
una persona o si se ejecutó en modo `auto`. [docs/changes/README.md](docs/changes/README.md)
describe el recorrido desde la intención hasta el plan.

## Cola local de tareas

Guardá un manifiesto JSON local de confianza. Cada entrada incluye un ID
único, una revisión y el contrato de `crew run` en `task`. El ID del contrato
es opcional y, si se incluye, debe coincidir con el de la entrada.

```json
{
  "base": "refs/heads/main",
  "tasks": [
    {
      "id": "watch-help",
      "revision": "v1",
      "priority": 10,
      "task": {
        "title": "Agregar un ejemplo de crew watch a la ayuda",
        "files": ["bin/crew.js"],
        "checks": [["npm", "test"]]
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
crew queue run queue.json
# Desde otra terminal en el mismo repositorio
crew queue status
crew watch
crew approve <id-de-ejecución>
crew queue accept watch-help <sha-completo>
```

La prioridad más alta va primero. Los empates mantienen el orden del
manifiesto. La prioridad predeterminada es cero y las dependencias
predeterminadas son vacías. Crew valida todos los contratos y el grafo antes de
iniciar una tarea. La base puede ser una referencia local `refs/heads/…` o
`HEAD` (por defecto). Con `HEAD`, Crew registra la rama actual o el commit si
el checkout está separado. El HEAD del checkout debe coincidir con la base
seleccionada al iniciar una tarea.

La cola usa una plaza de ejecución por repositorio. Los planes que esperan
aprobación y las tareas pausadas o fallidas permiten avanzar a las
independientes. Usá el ID de ejecución que muestra `queue status` con
`watch`, `approve`, `pause` y `resume`. Si la plaza está ocupada, esperá a
que termine el intento antes de aprobar o reanudar otra tarea. La cola
consulta el estado local mientras espera y publica las transiciones en
`crew watch`. `--once` drena el trabajo elegible
y devuelve el control a la terminal.

Inspeccioná cada resultado en `review`, integralo manualmente en la base e
indicá su SHA completo con `queue accept`. La orden registra tu aceptación
del resultado. Git comprueba que el commit integrado sea nuevo respecto a
la base de la ejecución y que siga siendo alcanzable desde la base
seleccionada cada vez que se evalúan los dependientes.

Reiniciá con el mismo manifiesto para recuperar las reservas y los estados
existentes. Los intentos interrumpidos requieren `crew resume`. Para cargar
un manifiesto editado, reiniciá la cola. Cambiar el contrato o la revisión de
una dependencia requiere una revisión nueva para la tarea afectada. Las
reservas y aceptaciones se conservan bajo `crew-queue/` en el directorio Git
común.
