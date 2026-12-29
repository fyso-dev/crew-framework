# Registro de cambios

Cada cambio relevante deja en Git qué se pidió, qué se decidió y cómo se planificó. Usá una carpeta por cambio: `docs/changes/<nombre>/`.

**Propuesta de ejecución** · [Desarrollo por bloques paralelos](parallel-blocks/spec.md) · [Problema y objetivos](parallel-blocks/intent.md)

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
