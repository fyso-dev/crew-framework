# Plan propuesto · Alcance por issue

Pendiente. Prerrequisitos: etapa 1 disponible y validación de la política de archivos de controles por producto. Un PR de implementación para esta etapa, antes del PR de GitHub Projects. [Intención](intent.md) · [Especificación](spec.md).

1. En `src/inbox.js`, validar el modo de política y extraer la sección de rutas exactas. Comprobar exclusiones y ancestros antes de entregar entradas a `src/intake.js`.
2. Materializar `task.files` antes de calcular la revisión y reservar. Reusar el contrato de `src/engine.js` y el alcance fijado del workflow en plan, aprobación y revisión. Mostrar la lista en el flujo de supervisión.
3. Cubrir las dos issues, entradas ambiguas, escapes por symlink, archivos de controles, compatibilidad y edición posterior a la aprobación en tests de inbox y workflow. Actualizar ayuda, README, Arquitectura y registro.

## Controles

Exigir `npm test` y `npm run audit:validate` con proveedores y `gh` simulados, sin inferencia. Exportar el plan aprobado mediante `change:record` cuando exista evidencia elegible. `plan.md` queda libre.

## Desvíos

Las etapas 2 y 3 y el monitor de bloques se integraron juntas en una sola rama, sin esperar el merge de la etapa anterior, por pedido de velocidad. Se desarrollaron en bloques paralelos con archivos disjuntos y se revisaron una vez integrados.
