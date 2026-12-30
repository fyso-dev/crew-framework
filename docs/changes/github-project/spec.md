# Especificación · GitHub Projects como fuente

Implementada, en revisión. [Intención](intent.md) · [Plan propuesto](plan-propuesto.md).

## Comportamiento

Fuente de solo lectura para un tablero de organización. Ejemplo ilustrativo de formato con `fyso-dev #2`, sin afirmar que exista el estado indicado ni que Crew tenga acceso:

```json
{
  "source": {
    "type": "github-project",
    "owner": "fyso-dev",
    "number": 2,
    "status": "Listo para Crew",
    "repository": "fyso-dev/catalogo-ejemplo"
  }
}
```

Cada entrada del inbox elige una sola fuente. Validá el nombre de organización, un número de tablero entero positivo, un estado no vacío y el repo `owner/name`. Con `gh api graphql` consultá el Project v2 de la organización y recorré sus ítems con cursores hasta confirmar la última página. Validá el tablero, el campo de estado, las páginas, el avance de cursores y los datos requeridos para decidir la elegibilidad antes de importar cualquier fila. Errores GraphQL, datos parciales, permisos insuficientes, contenido inaccesible que impida decidir o paginación incompleta bloquean la pasada de esa entrada. Emití un motivo seguro sin exponer la consulta, credenciales ni respuestas crudas.

Importá solo ítems de tipo issue abierta del repo configurado cuyo estado del tablero coincida con `status`. Excluí PR, borradores, issues cerradas y de otros repos. Exigí criterios de aceptación y aplicá la misma política de tarea, con archivos fijos o alcance dinámico cuando corresponda. La lectura no mueve tarjetas ni cambia campos.

### Identidad y revisión

Normalizá tablero y etiqueta a la misma identidad `["github", repoEnMinúsculas, númeroDeIssue]`, clave `repo#número`, URL canónica y prefijo `github-` con el mismo hash de identidad actual. Compartí la normalización del título, cuerpo y criterios y el marcador de título de PR `(#número)` cuando la entrega apunte al repo de la issue.

Calculá la revisión con `hash({ task, body })` sobre la tarea construida por el inbox a partir de la política y la issue, con los criterios y el marcador de PR ya incorporados cuando correspondan. Validá con `resolveTask(task)` y usá como entrada del hash la tarea previa a esa resolución, con los defaults omitidos tal como llegaron al cálculo vigente. Usá el cuerpo normalizado y excluí del hash el ID de ítem, tablero, estado y etiqueta. Los cambios de contenido o política conservan la semántica vigente de revisión. Jira mantiene su identidad y normalización propias.

## Criterios de aceptación

1. Con dos páginas completas simuladas, solo se importa la issue abierta del repo y estado configurados con criterios y política válidos. PR, borradores y demás ítems quedan excluidos.
2. Con una primera página válida y un error de permisos, un error GraphQL con datos parciales, cursor repetido o página final ausente, quedan cero nuevas importaciones de esa entrada.
3. Con la misma issue y política disponible primero por etiqueta y luego por tablero, incluso tras reiniciar, coinciden ID, revisión y marcador, y la cola conserva la misma reserva y el PR registrado. Repetí en orden inverso.
4. Si cambia el cuerpo o la política, ambos adaptadores calculan la misma nueva revisión. Los flujos de etiqueta y Jira existentes conservan sus resultados y la traza de `gh` para la lectura del tablero contiene solo consultas.
5. Con una revisión histórica generada por el inbox de etiqueta de `e40319d` para una política que omite `mode`, `worker` y `maxAttempts`, importá la misma issue y política desde el tablero. El hash debe ser idéntico al histórico y la cola debe reutilizar la reserva tras el reinicio.

## Decisiones

El tablero selecciona elegibilidad y comparte el normalizador GitHub. Quedan abiertos el manejo administrativo de estados renombrados y la selección del piloto.

## Riesgos

Una respuesta parcial puede parecer completa y una diferencia en normalización puede duplicar entregas. Validá la totalidad de las páginas y compará las entradas normalizadas de ambos adaptadores con fixtures equivalentes.
