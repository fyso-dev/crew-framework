# Especificación: validar PR existentes

Intención: [intent.md](intent.md). Se apoya en [flujos dinámicos](../dynamic-flows/spec.md). Rutas relativas a `factory/`, salvo que se indique otra cosa.

## Comportamiento

### Política

`task.pullRequest` en la política confiable habilita el modo. No se combina con `delivery` ni con `workflow.blocks`, y requiere `scope` y `workflow.flow`.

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
| `push` | Opcional, `false` por defecto. Con `false`, las correcciones aprobadas quedan en el worktree y en `crew patch`. |
| `commitTitle` | Obligatorio con `push: true`. Una línea de hasta 256 caracteres. `{ticket}` se reemplaza por la primera clave `ABC-123` de la rama o del título; si no hay, se rechaza al iniciar. |
| `criteria` | Obligatorio. Criterios de aceptación, de 1 a 12. |
| `protectedBranches` | Opcional. Ramas en las que Crew no publica: nombres exactos o terminados en `/*`, por ejemplo `["develop","epic/*"]`. |
| `commitHooks` | Opcional, `false` por defecto. Booleano; `true` requiere `push: true`. Ver [hooks del commit](#hooks-del-commit). |

### Inicio

`crew request <política> <id> --pull-request <número> [--allow-auto]` crea el pedido. No llama al proponedor de alcance. Aparece en `crew requests` como cualquier otro, con `pullRequest: { number, url, head }`.

Al iniciar, Factory lee el PR de GitHub y exige que esté abierto, que su rama sea del mismo repositorio, que no sea la rama base y que no tenga conflictos conocidos con la base.

### Ramas permanentes

Crew nunca publica en una rama que permanece. Con `push: true` se rechaza el PR si su rama es `main`, `master`, la rama por defecto, la base del PR, una que GitHub informa como protegida o una que coincide con `protectedBranches`. Se comprueba al iniciar y otra vez justo antes del envío. Si no se puede leer la protección, se rechaza. Con `push: false` esos PR se pueden validar. Luego trae el commit exacto del head y el de la base, y fija en el contrato: número, URL, rama, base, `head`, `mergeBase` y archivos cambiados.

El worktree parte de `head`, en una rama local `crew/<id>`. No toca la rama ni los worktrees de la persona.

- `task.files` son los archivos cambiados por el PR que la política permite. Es lo único que un worker puede editar.
- Si ningún archivo está permitido, el PR se puede validar pero no corregir.
- El título y la descripción del PR llegan a los roles como contexto de referencia, con el límite de `context`. No pueden cambiar alcance, controles, flujo ni permisos.

### Reglas del flujo con PR de origen

Cambian solo estas reglas de los flujos dinámicos, y solo con `task.pullRequest`:

1. La primera etapa es `checks` o `plan`, incondicional. Toda `review` necesita `checks` aprobados desde el inicio o desde el último `work`.
2. `plan` admite `when: "rejected"` con `next` a un `work` condicional. Hay un solo `plan` por flujo, condicional o inicial.
3. `onRejected` puede nombrar ese `plan`.
4. En `supervised`, ningún `work` corre sin un plan aprobado. Validar sin corregir no pide aprobación.
5. Sigue vigente que después de un `work` hacen falta `checks` y luego `review`.

El plan de corrección recibe los hallazgos o el fallo. Se aprueba una vez: un segundo rechazo usa el mismo plan aprobado con los hallazgos nuevos.

### El worktree antes del primer worker

En todos los modos, hasta que se lanza el primer worker el worktree tiene que ser exactamente el `head` del PR. Se verifica al empezar cada etapa, al retomar y al terminar. Si difiere (un control escribió un archivo, o alguien lo editó durante una pausa), la ejecución se pausa con `pr-worktree-changed` sin lanzar nada, publicar nada ni pedir aprobación. Crew no borra ni restaura ese contenido: la persona descarta los cambios y retoma, o inicia otra validación. Por lo mismo, un rechazo sin worker (`flow-rejected`, `pr-out-of-scope`) no se retoma: con el PR corregido se valida de nuevo.

Además, la publicación exige por sí misma que la ejecución haya lanzado un worker y, en `supervised`, que el plan tenga una aprobación registrada.

### Controles y revisión

- El candidato puede no tener cambios respecto de `head`: es el PR tal cual.
- La revisión evalúa todo el PR, de `mergeBase` al worktree, con esos límites en su prompt. Puede señalar cualquier archivo cambiado por el PR.
- Para que las rondas converjan, solo el primer veredicto de cada etapa `review` es una revisión completa: el prompt avisa que las siguientes solo verifican correcciones y pide reportar ahora todo lo que bloquea, lo más dañino primero. Vale también si antes hubo una corrección por un control que falló.
- Las revisiones siguientes reciben los hallazgos de todas las rondas de la ejecución (hasta 32, los más recientes), como datos y no como instrucciones, y el comando para ver la corrección (`git diff <head>`). Solo piden cambios por un hallazgo sin resolver, por una regresión o defecto que introdujo la corrección, o por un defecto del PR que dé un resultado incorrecto, pierda datos, sea un problema de seguridad o falle sin manejo en el uso normal. No reabren faltantes de pruebas del PR que nadie había señalado.
- Los hallazgos se guardan en el estado junto con cada veredicto, así que sobreviven a `resume`, también después de un arreglo a mano. Sin PR, los prompts no cambian.
- Si todos los hallazgos están fuera de `task.files`, la ejecución se pausa con `pr-out-of-scope` en lugar de lanzar un worker.

### Resultado

Al aprobar la última revisión, Factory vuelve a leer el PR:

- Si se mergeó, se cerró o su `head` cambió, pausa con `pr-changed` y no publica. Lo revisado ya no es lo que se va a mergear.
- Sin correcciones, termina en `review` con el `head` validado. No crea commits ni publica.
- Con correcciones y `push: true`, crea un commit con `head` como único padre y avanza la rama del PR hasta ese commit.
- Con correcciones y `push: false`, termina en `review` e informa que falta publicarlas.

La publicación reutiliza las garantías actuales: repite los controles sobre el candidato aprobado, respeta el hook previo al envío y exige en ese momento que la rama remota siga en `head`. Solo avanza la rama; nunca reescribe su historia. A diferencia de `delivery`, no exige que la base remota esté quieta, porque otros PR la mueven todo el tiempo.

La publicación se registra antes y después del envío. Una interrupción se resuelve leyendo la rama remota: si tiene el commit, ya está publicada; si sigue en `head`, se reintenta con el mismo commit; en otro caso se pausa. `crew publish <id>` la reintenta.

`crew requests <id>` agrega `pullRequest.validated` (SHA que quedó validado) y `pullRequest.pushed` (`true` o `false`).

### Hooks del commit

Algunos repositorios exigen en CI una prueba de que sus hooks corrieron en cada commit, por ejemplo un trailer calculado a partir del árbol. Con `commitHooks: true` la corrección se crea con un `git commit` real. Crew nunca escribe esa prueba.

- Corren los hooks que Git tiene configurados, después de los controles, en el worktree de la ejecución, con el entorno y la supervisión de procesos de los controles y un límite de 10 minutos. Son código del PR cuando `core.hooksPath` es relativo. No reciben credenciales adicionales.
- `HEAD` y el índice del commit viven en un worktree temporal separado. No se mueven ramas ni cambian el checkout, los índices ni la configuración.
- El commit tiene como único padre el `head` validado, exactamente el árbol revisado y el título configurado, seguido como mucho de una línea en blanco y el texto que agregue un hook.
- No se publica nada, y la publicación queda bloqueada con el final de la salida (con las credenciales ocultas), si un hook falla o se pasa de tiempo, cambia el árbol, el padre o el título, escribe en el worktree, o no hay un `pre-commit` ni un `commit-msg` ejecutables.
- El commit se registra al crearse. Un reintento envía el registrado y no vuelve a correr hooks, porque un hook puede escribir datos distintos cada vez.
- El envío y el hook `pre-push` no cambian.

### Integración con Crew (`crew-ui/`)

- `.crew/factory.json` acepta `repositories.<nombre>.pullRequest.task`, con la política anterior. `task` sigue igual para el desarrollo.
- Un flujo cuya única etapa tiene `engine: "factory"` puede iniciarse sobre un PR (otras etapas correrían en el directorio del ticket, sin el PR, y podrían publicar desde ahí): `crew start ETP-n --repo <nombre> --flow <flujo> --pull-request <número>`. El número queda fijado en la ejecución.
- La etapa pide a Factory el modo PR. No aplica cambios en el directorio del ticket y no necesita que esté limpio.
- Con el plan de corrección pendiente, la página ofrece aprobar, rechazar y pausar como hoy. El resumen final dice «PR #N validado sin cambios», «PR #N corregido y publicado» o el motivo del bloqueo.
- Los mensajes de la página usan español neutro.

## Criterios de aceptación

- Un PR correcto termina validado sin worker, commit, publicación ni aprobación.
- Un PR con hallazgos queda esperando aprobación con el plan de corrección. Aprobado, se corrige, repite controles y revisión, y la rama remota avanza exactamente un commit con `head` como padre.
- Si la rama remota se mueve en cualquier momento, incluso durante el envío, no se sobrescribe. Tampoco si se retrocede o se borra después de la última comprobación.
- Nada que no haya escrito un worker se publica.
- Con `push: true` no se publica en una rama permanente o protegida.
- PR cerrado, desde un fork, con conflicto o de otro repositorio: se rechaza antes de crear el worktree.
- Un worker no puede editar un archivo del PR que la política no permite.
- El texto del PR no altera política, flujo ni alcance.
- `push: false` nunca publica.
- Con `commitHooks: true`, el commit publicado lleva lo que agregan los hooks, con el mismo árbol y padre; un hook que falla o modifica no publica nada.
- Interrumpir antes, durante y después del envío y retomar no duplica ni pierde el commit.
- Tareas y flujos sin `pullRequest` se comportan igual, y las pruebas existentes no cambian lo que esperan.
- Las pruebas usan remotos locales y `gh` simulado.

## Decisiones

| Enfoque | Resultado |
| --- | --- |
| **Un pedido de Factory con origen en un PR (elegido)** | Reutiliza aprobación, página, recuperación y flujos. |
| Ampliar `crew repair` | Su evidencia exige un PR creado por Factory. Relajarla debilitaría esa garantía. |
| Preparar el worktree desde la interfaz y publicar afuera | La publicación quedaría sin las verificaciones del motor. |

A confirmar por la persona, sin bloquear el desarrollo:

- Solo se corrigen archivos que el PR ya toca. Un arreglo que necesite un archivo nuevo se pausa y lo decide una persona.
- Se valida el `head` del PR, no el resultado de mergearlo con la base. El CI de GitHub sigue siendo un control aparte.

## Riesgos

- **Se ejecuta código del PR en la máquina de la persona** al correr los controles. Por eso no se aceptan forks y el repositorio lo fija la política.
- Publicar dispara CI y, según el repositorio, automatizaciones. `push` está apagado por defecto.
