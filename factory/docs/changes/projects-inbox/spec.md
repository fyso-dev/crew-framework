# Especificación · Inbox de varios proyectos

[Intención](intent.md) · [Plan retrospectivo](plan-retrospectivo.md). Contrato vigente en `e40319d`.

## Comportamiento

- `crew -C <directorio> <comando>` cambia de directorio antes de resolver rutas relativas y seleccionar el contexto Git. Para un mismo ID manual en dos repos, usá el directorio correspondiente con `status`, `approve <id>`, `pause <id>` o `diff <id>`. La pausa requiere una ejecución activa. Los comandos existentes siguen funcionando desde el checkout sin `-C`.
- `crew projects inbox <proyectos.json> [--once]` lee el manifiesto al arrancar. Recorre los proyectos en el orden declarado, en serie. En continuo espera 60 segundos después de cada pasada completa. Reiniciá para releer la configuración. `SIGINT` y `SIGTERM` detienen el sondeo e impiden nuevas reservas. Si ya empezó un workflow, Crew espera a que devuelva el control a la cola antes de salir.
- `crew projects status <proyectos.json> [--json]` muestra una instantánea local, en texto por defecto. Lee Git, cola, estado y eventos sin sincronizar, recuperar ejecuciones ni consultar GitHub. Ambos comandos `projects` se invocan sin `-C`.

Manifiesto ficticio completo. Ajustá las raíces, los archivos y la política antes de usarlo.

```json
{
  "projects": [
    {
      "name": "catalogo",
      "root": "/srv/crew/catalogo",
      "inbox": {
        "source": {"type": "github", "repository": "taller-ejemplo/catalogo", "label": "crew-ready"},
        "task": {
          "files": ["src/catalogo.js"],
          "checks": [["git", "diff", "--check"]],
          "workflow": {"mode": "supervised"},
          "delivery": {"repository": "taller-ejemplo/catalogo", "base": "main", "title": "Actualizar catálogo"}
        }
      }
    },
    {
      "name": "inventario",
      "root": "/srv/crew/inventario",
      "inbox": {
        "source": {"type": "github", "repository": "taller-ejemplo/inventario", "label": "crew-ready"},
        "task": {
          "files": ["src/inventario.js"],
          "checks": [["git", "diff", "--check"]]
        }
      }
    }
  ]
}
```

Cada entrada requiere `name`, `root` e `inbox`. La fuente GitHub pide repo y etiqueta. Jira conserva el contrato de fuente con `command`, `project` y `status`. La política confiable fija `files`, `checks` y, opcionalmente, `workflow` y `delivery`. El inbox arma los criterios desde la fuente. El workflow toma `mode`, `worker` y `maxAttempts`, con defaults `supervised`, Codex con Luna y dos intentos. La base es `delivery.base` o `main` cuando no hay entrega. La entrega requiere repo, base y título, y admite `requiredChecks`.

Antes de procesar proyectos, ambos comandos validan el JSON y la lista no vacía. Los nombres son únicos, de hasta 64 caracteres, comienzan con un alfanumérico ASCII y admiten también punto, guion y guion bajo. Las rutas son absolutas, sin NUL y sin duplicados tras normalización. Las raíces accesibles deben tener directorios Git comunes distintos, incluso con alias o worktrees vinculados. La fuente y la política se validan para todas las entradas. En checkouts accesibles con entrega se exige un único destino de push de `origin` que coincida con el repo GitHub autorizado y sin reescritura adicional. Se rechazan variables que redirigen Git, también con `-C`. Una raíz ausente, ilegible o que no es raíz Git se informa por proyecto.

En cada pasada se cotejan raíz, Git común y destino de push. Antes de leer issues y reservar, Crew exige la rama base activa y limpia, sin operaciones Git en curso. Trae la rama de `origin` a una ref temporal y vuelve a validar el checkout y leer `HEAD`. Esa segunda lectura puede aceptar un avance durante el fetch si el checkout sigue limpio, en la rama esperada y sin operaciones en curso, y el nuevo `HEAD` coincide con el SHA traído o es su ancestro. Si es ancestro, Crew ejecuta `merge --ff-only --no-autostash`. Antes de fijar la ref local y el SHA para la reserva, vuelve a validar el checkout y exige que `HEAD` coincida con el SHA traído. Una rama adelantada o divergente, un checkout sucio, una rama incorrecta, un fetch fallido o una discrepancia en el SHA final bloquean ese proyecto. La sincronización prescinde de reset y stash. Las demás entradas pueden avanzar aunque una quede esperando aprobación, pausada o fallida.

`--once` devuelve 0 si la pasada no registra fallos, incluso sin issues elegibles o con aprobación pendiente. Devuelve 1 ante configuración inválida o fallos de proyecto, incluida una ejecución que la pasada informa como fallida o pausada. La vista de estado informa errores parciales dentro del resultado. Las reservas persistidas por tarea y revisión permiten repetir una pasada o reiniciar sin duplicar la ejecución ni el PR. Una ejecución interrumpida puede requerir `crew -C <raíz> resume <id>`.

### JSON v1 de estado

| Campo | Contrato |
| --- | --- |
| `schemaVersion` | Entero `1`. |
| `projects[]` | `project` es el nombre configurado. `repository` es el repo en minúsculas, tomado de entrega o de la fuente GitHub, o `null`. Incluye proyectos sin filas o con errores. |
| `rows[].project`, `repository` | Mismos valores que en `projects`. |
| `rows[].taskId`, `runId` | ID de tarea de la cola o su definición local, con respaldo en el ID de ejecución. `runId` identifica la ejecución dentro del proyecto. Usá `(project, runId)` como clave. |
| `rows[].status` | Prioriza cola, publicación, fase guardada y última fase legible, en ese orden. Valores admitidos: `ready`, `blocked`, `accepted`, `intervention`, `starting`, `active`, `awaiting-approval`, `review`, `failed`, `paused`, `interrupted`, `pending`, `merged`. Se omiten filas con otro estado. |
| `rows[].stage` | Etapa de publicación, checkpoint o último evento con etapa admitida: `planning`, `executing`, `checking`, `verifying`, `reviewing`, `queued`, `publishing`, `published`, `inspected`, `repair`, `failed`, `interrupted` o `null`. |
| `rows[].attempt` | Lanzamientos registrados del worker o intento del checkpoint, entero seguro no negativo o `null`. |
| `rows[].reason` | Motivo de resultado o evento del estado, filtrado: `operator`, `scope`, `candidate-changed`, `worker-launch-unconfirmed`, `worker-launch-interrupted`, `worker-spawn-failed`, `check-failed`, `check-repeated`, `check-exhausted`, `review-exhausted`, `repair-review-rejected` o `null`. |
| `rows[].ci` | CI registrada en cola o publicación: `none`, `pending`, `passed`, `failed` o `null`. |
| `rows[].prUrl` | URL canónica de GitHub corroborada localmente o `null`. |
| `errors[]` | `project` y `reason` seguro. Incluye `runId` cuando falla la lectura de una ejecución puntual. |

La URL requiere un evento `delivery-pr-verified` y la validación de `recordedPublication`: autorización, destino, rama, SHA, candidato y revisión aprobada del intento, con evidencia local del commit o del historial si fue podado. El número debe ser un entero seguro positivo y la URL debe coincidir con la canónica, sin distinguir mayúsculas al comparar.

Para un PR reparado, el nuevo evento `delivery-pr-verified` debe identificar el intento y el candidato aprobados. Su campo `previous` debe ser un SHA válido, distinto del nuevo, y coincidir con el SHA de la verificación anterior del mismo PR. La reserva de reparación debe coincidir con ese PR, la base y el intento. La revisión aprobada de ese candidato e intento debe ser posterior a la reserva y anterior a la nueva verificación. Si el commit reparado existe localmente, su único padre debe ser el SHA previo del PR. Ante cualquier discrepancia en esa evidencia, `prUrl` queda en `null`.

La vista omite raíces, títulos, cuerpos, planes, comandos y errores crudos. Los nombres, repos, IDs y enlaces siguen siendo datos operativos.

## Criterios de aceptación

1. Con dos raíces válidas y una base atrasada, una pasada adelanta esa base antes de reservar y procesa ambos proyectos en orden. Una aprobación pendiente en el primero permite avanzar al segundo.
2. Con una política inválida, nombres repetidos, Git común compartido o push ajeno, falla antes del primer despacho. Con un checkout sucio o inaccesible, falla solo esa entrada y conserva su trabajo.
3. Al repetir la pasada o reiniciar tras una señal, se conserva la reserva de la revisión. Si ya existe un PR verificado, se reutiliza.
4. Con dos IDs manuales iguales, operar con `-C` afecta solo el repo elegido. La instantánea distingue ambos por proyecto y ejecución.
5. Con evidencia de PR adulterada o datos privados en la issue, el JSON oculta el enlace inconsistente y omite el contenido privado sin modificar el estado.
6. Un PR reparado con evidencia de continuidad válida conserva su URL. `prUrl` queda en `null` si falta la verificación anterior, la reserva o la revisión posterior a la reserva, si el commit local tiene otro padre, si el nuevo evento identifica otro intento u otro candidato, o si `previous` es inválido, igual al SHA nuevo o distinto del SHA verificado anteriormente.

## Decisiones

Recorrido serial y selección de base por repo. La vista consolida lecturas mientras `crew-runs` y `crew-queue` siguen en cada Git común.

## Riesgos

Los permisos reales de Git y GitHub pueden impedir la sincronización o publicación. El estado local puede ir detrás de GitHub. Verificá la vigencia del PR en el flujo de publicación antes de decidir el merge.
