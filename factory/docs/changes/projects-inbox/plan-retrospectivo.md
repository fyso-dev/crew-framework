# Plan retrospectivo · Inbox de varios proyectos

Base documentada: `e40319d`. [Intención](intent.md) · [Especificación](spec.md).

1. Enrutar los comandos existentes con `-C` en `bin/crew.js` y validar el manifiesto completo en `src/projects.js`.
2. Sincronizar y fijar bases en `src/git.js` antes de pasar al inbox y a la cola en `src/intake.js` y `src/queue.js`.
3. Leer el estado local y validar evidencia de publicación con `src/project-status.js` y `src/delivery.js`.

## Evidencia y desvíos observables

El soporte llegó con el [PR #17](https://github.com/fyso-dev/crew-factory/pull/17) y el [PR #18](https://github.com/fyso-dev/crew-factory/pull/18) ajustó el simulador de `gh`. La documentación de esta etapa se completó después de ambos PR.

[test/projects.test.js](../../../test/projects.test.js) cubre avance de base, aprobación independiente, IDs iguales, fallos globales y aislados, privacidad, PR reutilizado y reinicio tras señales. Usa repos temporales, remotos Git locales, proveedor y `gh` simulados. La validación con servicios reales queda pendiente.

La evidencia disponible describe la implementación y el ajuste posterior del simulador. Sin un registro del plan original, no se pueden determinar desvíos respecto de ese plan.

## Controles

Para cambios de implementación, corré `npm test` y `npm run audit:validate`, con proveedores y `gh` simulados, sin inferencia. Actualizá ayuda, README, Arquitectura y registro. Esta retrospectiva se apoya en lectura del código y de las pruebas. `plan.md` queda disponible para `change:record`.
