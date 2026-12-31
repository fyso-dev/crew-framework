# Plan propuesto · GitHub Projects como fuente

Pendiente. Prerrequisitos: etapa 1 disponible, PR de la etapa 2 integrado y contrato de alcance por issue verificado. Un PR de implementación para esta etapa, después del PR de alcance. [Intención](intent.md) · [Especificación](spec.md).

1. En `src/inbox.js`, separar la normalización GitHub común de la selección por etiqueta. Preservar IDs, revisiones y títulos existentes mediante fixtures.
2. Agregar la consulta paginada de solo lectura y validar el resultado completo antes de pasar entradas a `src/intake.js`. Actualizar `src/projects.js` para reconocer el repo de la nueva fuente en la vista local cuando no hay entrega.
3. Probar paginación, fallos de permisos, filtros, cambio de fuente y reinicio con `gh` simulado en tests de inbox y proyectos. Mantener cobertura de Jira y etiqueta. Actualizar ayuda, README, Arquitectura y registro.

## Controles

Exigir `npm test` y `npm run audit:validate` con proveedores y `gh` simulados, sin inferencia. Exportar el plan aprobado mediante `change:record` cuando exista evidencia elegible. `plan.md` queda libre.

## Desvíos

Las etapas 2 y 3 y el monitor de bloques se integraron juntas en una sola rama, sin esperar el merge de la etapa anterior, por pedido de velocidad. Se desarrollaron en bloques paralelos con archivos disjuntos y se revisaron una vez integrados.
