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

[llmlint](https://github.com/nickderobertis/llmlint) audita este repositorio con
las reglas en lenguaje natural de `llmlint.yml`. Codex evalúa si la factory es
funcional, completa y coherente con su documentación. Requiere Codex
autenticado y consume tokens.

```sh
# Validar la configuración y ver el plan, sin consumir tokens
npm run audit:validate
npm run audit:factory -- --plan-only

# Auditar todo o una sola regla
npm run audit:factory
npm run audit:factory -- --rule vision_status_is_current

# Auditar los cambios respecto de origin/main, incluidos los que no tienen commit
git fetch origin
npm run audit:pr
```

`audit:pr` evalúa los archivos que cambiaron desde que la rama se separó de
`origin/main`. Suma las reglas de `llmlint.pr.yml`, que comprueban si el cambio
actualiza la documentación, los tests y los planes, aunque esos archivos no
estén en el diff. Las demás reglas solo juzgan los archivos cambiados, aunque
Codex pueda leer otros como contexto, por lo que la auditoría completa sigue
siendo necesaria.

Termina con 0 si se cumplen todas las reglas evaluadas o si ninguna corresponde
a los cambios, 1 si alguna falla y 2 si no pudo
completar la auditoría. `oneharness.toml` limita a Codex a solo lectura.
llmlint guarda los resultados en `~/.local/share/llmlint/history`. Los informes
que conviene conservar están en `docs/audits/`.

Los veredictos son de un modelo y pueden variar entre corridas. Confirmá cada
hallazgo en el código antes de corregirlo. La auditoría se basa en
leer el código y los tests, y no garantiza que se ejecuten. `npm test` sigue
siendo un control aparte.

`llmlint.yml`, `llmlint.pr.yml` y `oneharness.toml` definen el examen de la
factory. No los incluyas en `files` de una tarea de Crew y revisá a mano cualquier cambio.
llmlint usa las reglas del checkout actual.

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
