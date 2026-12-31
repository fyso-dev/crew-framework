# Especificación: flujos dinámicos en Factory

Intención: [intent.md](intent.md). Estado: aprobada para desarrollo por sebastianbarrozo, 2026-12-30; los puntos marcados «ajuste» se precisaron después, al contrastarla con el código. Base: `fyso-dev/crew-framework`, `origin/main` en `9afd623`. Las rutas son relativas a `factory/`.

## Comportamiento

### Dónde se define un flujo

`workflow.flow` es opcional y contiene la definición completa, en JSON. Vive en el contrato de `crew run` y en la política confiable `task` de `crew inbox`, `crew request`, `crew projects inbox` y `crew mcp`. Quien envía un pedido o escribe una issue no puede elegirlo ni modificarlo.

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

Sin `workflow.flow`, Factory usa el recorrido actual. El contrato, los eventos y la revisión calculada por el inbox no cambian para esas tareas.

### Tipos de etapa

| Tipo | Qué hace | Puede rechazar |
| --- | --- | --- |
| `plan` | El planificador, en solo lectura, propone cómo hacer el trabajo. | No |
| `work` | Un worker edita dentro de `files`. | No |
| `checks` | Ejecuta todos los `checks` de la tarea, en orden. | Sí, si un control falla |
| `review` | El revisor, en solo lectura, evalúa el candidato. | Sí, con hallazgos |

La lista es cerrada y vive en un registro interno. La entrega 2 agrega tipos sin cambiar la sintaxis.

### Campos

| Campo | Regla |
| --- | --- |
| `id` | Obligatorio y único. De 1 a 40 caracteres: minúsculas, números y guiones; empieza con una letra. |
| `type` | Obligatorio. Uno de los cuatro tipos. |
| `instruction` | Opcional, hasta 8000 caracteres, como `rolePrompts`. Se agrega después del prompt del rol. No se admite en `checks`. Obligatoria en cada `work` incondicional si hay más de una (ajuste). |
| `worker` | Solo en `work`. Mismos campos y valores que `workflow.worker`, incluido `network`, que es el valor por defecto. |
| `onRejected` | Solo en `checks` y `review`. `id` de una etapa `work`. Sin este campo, un rechazo pausa la ejecución. |
| `maxReturns` | Solo junto con `onRejected`. De 1 a 3; por defecto, 1. |
| `when` | Solo en `work`. El único valor es `rejected`: el recorrido normal saltea la etapa y solo se llega por `onRejected`. |
| `next` | Obligatorio con `when` y prohibido sin él. `id` de una etapa `checks`. |

`flow` acepta solo `name` y `stages`. `name` sigue las reglas de `id`. Un campo desconocido es un error.

Planificador y revisor mantienen el proveedor y el modelo fijos de hoy.

### Reglas de un flujo válido

Factory las comprueba antes de crear el worktree. El error nombra la etapa y la regla.

1. Tiene entre 1 y 12 etapas, y todas las referencias existen.
2. Todas las etapas son alcanzables. Una etapa condicional debe ser destino de algún `onRejected`.
3. Hay como máximo una etapa `plan`, y es la primera. El modo `supervised` la exige.
4. La primera etapa que no es `plan` es `work` incondicional. La entrega 2 relaja esta regla cuando hay un PR de origen.
5. **Desde cualquier etapa `work`, todo camino hasta el final pasa por `checks` y después por `review`.** Así ningún cambio termina sin verificar y revisar. Cada `review` necesita además `checks` posteriores al último `work` (ajuste). La última etapa incondicional es `review`.
6. El destino de `onRejected` es una etapa `work` incondicional anterior o una condicional en cualquier posición.
7. `maxAttempts` alcanza al menos para todas las etapas `work` incondicionales.
8. `workflow.flow` y `workflow.blocks` no se combinan en esta entrega.
9. El modo se valida después de aplicar el del punto de entrada. Una política `auto` sin `plan` se rechaza en `crew request` sin `--allow-auto` y en `crew mcp` al leerla, antes de llamar a un modelo (ajuste).

El orden de `stages` define el recorrido. Un rechazo salta al destino, y desde ahí se sigue el orden otra vez, incluidas las etapas `work` posteriores. En el ejemplo, un control fallido vuelve a `codigo`, pasa por `docs` y repite los controles.

### Presupuesto

- `workflow.maxAttempts` limita los lanzamientos de workers de toda la ejecución, sumando todas las etapas. Con `flow` acepta de 1 a 12; sin `flow`, sigue de 1 a 5.
- `maxReturns` cuenta los rechazos de cada etapa en toda la ejecución.
- Al agotarse cualquiera de los dos, la ejecución queda en `paused` con el worktree disponible. Los motivos son los actuales `check-exhausted` y `review-exhausted`, más `flow-returns-exhausted` para `maxReturns`, `flow-rejected` para un rechazo sin `onRejected` y `flow-attempts-exhausted` cuando una etapa `work` no tiene lanzamientos suficientes (ajuste).
- Ante un rechazo, si los lanzamientos restantes no alcanzan para todas las etapas `work` hasta los próximos `checks`, la ejecución se pausa ahí, sin gastar lanzamientos en un cambio que no podría verificar (ajuste).
- La misma condición se exige antes de lanzar cualquier etapa `work`, también al retomar una interrumpida. Si no se cumple, la ejecución pausa con `flow-attempts-exhausted` sin lanzar (ajuste).
- Se conserva la pausa `check-repeated`: el mismo candidato que falla dos veces en el mismo control no se reintenta solo.

### Qué recibe cada etapa

- `plan`: tarea, criterios, arquitectura y contexto, como hoy, más la lista de etapas `work` con sus instrucciones, para que reparta el trabajo.
- `work`: además, el plan aprobado si existe, cuál es su etapa, qué cubren las otras, su `instruction` y, si llega por un rechazo, los hallazgos o el diagnóstico del control. El feedback acompaña a la primera etapa `work` después del rechazo; las siguientes parten del worktree actualizado.
- `review`: el candidato completo contra la base, no solo lo último que cambió.

Una etapa `work` que no es la única puede terminar sin cambios. Si al llegar a `checks` no hay ningún cambio contra la base, la ejecución falla con «No changes to review», como hoy.

### Aprobación, entrega y reparación

- En `supervised`, la persona aprueba el plan. La vista de aprobación muestra también el flujo resuelto, con cada instrucción completa, el worker, la red, las vueltas permitidas y el presupuesto, porque define qué correrá después (ajuste). Los arreglos posteriores no piden otra aprobación, como hoy.
- `delivery` conserva su contrato: publica el candidato aprobado por la última `review`, sin cambios posteriores. Como evidencia de controles cuenta solo la última ronda de `checks` anterior a esa revisión.
- `crew repair` rechaza las ejecuciones con `flow` propio con un mensaje claro. La reparación de CI para estos flujos queda para la entrega 2.

### Definición fijada y recuperación

- La definición resuelta, con sus valores por defecto, forma parte del contrato original. Editar la política afecta solo a ejecuciones nuevas. Las comprobaciones actuales del contrato rechazan una ejecución cuyo flujo fue alterado.
- El estado guarda la etapa actual, su número de visita y los rechazos por etapa. Cada transición se persiste antes de iniciar la etapa siguiente.
- `crew pause` y `crew resume` retoman en la etapa interrumpida (ajuste):
  - En `plan`, planifica otra vez.
  - En `work`, relanza la misma etapa y consume otro lanzamiento, como hoy. Nunca lanza un worker mientras el despacho anterior esté sin confirmar.
  - En `checks`, repite todos los controles sin lanzar un worker, aunque no queden lanzamientos.
  - En `review`, repite la revisión si el candidato es idéntico al controlado. Si cambió dentro del alcance, incluso si se restauró el mismo contenido, vuelve a los `checks` anteriores sin lanzar un worker y después revisa. Un cambio fuera del alcance se rechaza (ajuste).
- Después de una pausa por rechazo, `crew resume` se niega si el candidato no cambió. Si una persona corrigió el worktree dentro del alcance, vuelve a los `checks` anteriores al rechazo, sin lanzar un worker y sin reiniciar los contadores. Ese cambio también necesita controles y revisión.
- La pausa `flow-attempts-exhausted` se retoma igual, pero hacia los `checks` posteriores a la etapa `work` que no pudo lanzarse. Lo que haya dejado un worker interrumpido queda registrado con la pausa y no cuenta como corrección (ajuste).
- `check-environment` se mantiene: repite los controles sin lanzar un worker.
- Las ejecuciones creadas antes de esta versión se retoman como hoy.

### Qué se ve

- Dos eventos nuevos, solo para flujos propios: `stage-started` y `stage-finished`, con `stageId`, `stageType`, `visit` y, al terminar, `result` (`ok` o `rejected`). Los eventos actuales se mantienen y agregan `stageId`.
- `crew watch` y `crew status` muestran el nombre del flujo y la etapa. `crew usage` conserva los roles actuales.
- `crew flow check <archivo.json>` valida un contrato o una política y muestra el recorrido, sin crear nada ni llamar a un modelo. Termina en 0 si es válido y en 1 si no.

### Integración con crew-framework

Factory ya vive en este repositorio, así que motor e interfaz cambian en el mismo PR. `.crew/factory.json` puede incluir `task.workflow.flow`, y una etapa con `engine: "factory"` ejecuta ese flujo. La interfaz existente debe seguir funcionando y mostrar en español neutro los motivos de pausa nuevos. Mostrar cada etapa en la página no es parte de esta entrega.

## Criterios de aceptación

- Las pruebas existentes de workflow, recuperación, inbox y entrega pasan sin cambiar lo que esperan.
- El flujo de ejemplo llega a `review` con proveedores simulados. Un rechazo de `revision` pasa por `arreglo` y repite controles y revisión.
- Con la revisión aprobada a la primera, `arreglo` no se ejecuta.
- Un flujo que permitiría terminar con código sin controles o sin revisión posterior se rechaza antes de crear el worktree.
- Cada regla y cada campo inválido produce un error que nombra la etapa. Se prueban con una tabla de casos.
- Al agotar `maxReturns` o `maxAttempts`, la ejecución queda en `paused` y no lanza otro worker.
- Interrumpir la ejecución en cada tipo de etapa y retomarla cumple las reglas de recuperación y nunca saltea controles o revisión.
- Tras un rechazo que pausa, reanudar sin cambios se niega; con una corrección manual, repite controles y revisión.
- Editar la política con una ejecución en curso no cambia su recorrido.
- Un pedido por MCP o una issue no puede definir ni reemplazar `workflow.flow`.
- Un flujo propio con `delivery` publica exactamente el candidato aprobado.
- `crew flow check` no crea worktrees ni llama a proveedores.
- `npm test` y `npm run audit:validate` pasan. La ayuda, el README y `ARCHITECTURE.md` quedan actualizados.

## Decisiones

### Enfoques

| Enfoque | A favor | En contra |
| --- | --- | --- |
| **Factory ejecuta las etapas (elegido por la persona)** | Un motor y un estado. Reutiliza pausa, recuperación y verificación del candidato. | Hay que reescribir la ejecución que en `crew-framework` depende de Dagu. |
| Dagu ejecuta las etapas | Reutiliza más código de `crew-framework`. | Factory pasa a depender de Dagu y el estado queda repartido. |
| Un modo fijo «validar PR» | Es lo más corto. | Cada recorrido nuevo exige programar. Se descartó al pedir flujos dinámicos. |

### Qué se toma de `crew-framework`

- Se porta: límite de 12 etapas, etapas únicas, `onRejected`, `maxReturns` de 1 a 3 y definición fijada al iniciar.
- Es nuevo: `when` y `next`, porque allí un rechazo solo vuelve hacia atrás.
- No se porta: `interactive`, `after`, `extends`, tablero, evidencia por etapa y transiciones de estado del proyecto. Siguen siendo de la interfaz o no tienen uso en este objetivo.

### Definidas en este diseño, a confirmar

- Solo JSON, sin YAML: Factory no tiene dependencias y sus políticas ya usan JSON.
- `checks` siempre ejecuta todos los controles. Elegir un subconjunto permitiría aprobar código con menos verificación.
- Un flujo por política. Tener varios y elegir por nombre se agrega cuando haya un segundo caso real.

### Queda a criterio de quien implemente

División en módulos, nombres internos, textos de error y representación del estado, mientras se cumplan los criterios.

## Riesgos

| Riesgo | Cómo se detecta |
| --- | --- |
| El recorrido actual cambia al reorganizar `executeAttempt`. | Las pruebas existentes no se modifican. |
| Separar el worker de los controles debilita la vigilancia del alcance entre etapas. | Prueba de un cambio fuera de alcance hecho en la primera de dos etapas `work`. |
| Una recuperación retoma en la etapa equivocada. | Pruebas de interrupción por tipo de etapa. |
| Un flujo largo consume demasiado. | Límite total de `maxAttempts` y consumo visible en `crew usage`. |
