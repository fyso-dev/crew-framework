# Registro de cambios

Cada cambio relevante deja en Git qué se pidió, qué se decidió y cómo se planificó. Usá una carpeta por cambio: `docs/changes/<nombre>/`.

| Archivo | Responde | Quién lo aprueba |
| --- | --- | --- |
| `intent.md` | Qué problema hay y qué se espera | La persona que lo pide |
| `spec.md` | Qué se va a construir y cómo se comprueba | La persona responsable del producto |
| `plan.md` | Qué archivos cambian, en qué orden y con qué controles | Quien aprueba el plan en Crew |

1. Copiá `_template/intent.md` y completalo. Si el pedido está en una issue, la issue es la fuente y alcanza con enlazarla.
2. Escribí `spec.md` si hay decisiones de producto o de diseño. Un arreglo acotado puede pasar directo al plan.
3. Ejecutá la tarea con Crew. Al terminar en `review`, exportá el plan aprobado:

   ```sh
   npm run change:record -- <id-de-ejecución> --name <nombre>
   ```

   Sin `--name`, la carpeta usa el id de ejecución. Solo se exportan ejecuciones con `workflow` y revisión aprobada, y no se sobrescribe un plan existente.

4. Incluí la carpeta en el PR. `npm run audit:pr` compara el cambio con el plan.

Si la implementación se aparta del plan, explicalo en `plan.md`, en la sección «Desvíos».

**Límite actual:** la cola acepta solo el árbol exacto que se revisó. Para una entrega publicada por la cola, agregá el registro en un PR posterior en lugar de sumarlo al mismo PR.

## Multirepo de Crew Factory

Traspaso del 29/12/2026 para la base `e40319d`. El orden de implementación sigue la tabla.

| Etapa | Estado | Intención | Especificación | Plan |
| --- | --- | --- | --- | --- |
| 1. Inbox de proyectos | Vigente | [Intención](projects-inbox/intent.md) | [Contrato](projects-inbox/spec.md) | [Retrospectiva](projects-inbox/plan-retrospectivo.md) |
| 2. Alcance por issue | Implementada, en revisión | [Intención](issue-scope/intent.md) | [Propuesta](issue-scope/spec.md) | [Plan](issue-scope/plan-propuesto.md) |
| 3. GitHub Projects | Implementada, en revisión | [Intención](github-project/intent.md) | [Propuesta](github-project/spec.md) | [Plan](github-project/plan-propuesto.md) |

Una instalación, tareas independientes, un repo y un PR por issue con entrega, y merge humano. `crew-runs` y `crew-queue` quedan en el Git común de cada repo, sin centralización ni migración. Quedan fuera los PR coordinados para una misma tarea, el panel y los cambios en el operador.

Para el piloto se recomienda `crew-ready` y `supervised`. La habilitación queda a cargo del operador. Cada implementación requiere `npm test` y `npm run audit:validate`, con proveedores y `gh` simulados, sin inferencia, y actualizaciones de ayuda, README, Arquitectura y registro.

## Flujos dinámicos

Implementada, en revisión: [Intención](dynamic-flows/intent.md), [especificación](dynamic-flows/spec.md) y [plan](dynamic-flows/plan-propuesto.md).

## Bloques paralelos

Implementada, en revisión: [Intención](parallel-blocks/intent.md) y [especificación](parallel-blocks/spec.md).
