# Crew Factory

CLI de Node.js que ejecuta tareas de desarrollo con agentes en worktrees aislados, las verifica y las deja listas para que una persona las integre.

## Comandos

- Tests: `npm test`. Todos deben pasar; no consumen inferencia.
- Un archivo: `node --test test/<archivo>.test.js`.
- Validar las reglas de auditoría: `npm run audit:validate`.
- `npm run audit:factory`, `npm run audit:pr` y `npm run evals` consumen tokens. Corrélos solo si te lo piden.

## Convenciones

- Node.js 22 o superior, módulos ES y sin dependencias de producción.
- Sin punto y coma y con comillas simples, como en `src/`.
- Textos para la persona en español rioplatense. Código y commits en inglés.
- Los tests usan proveedores simulados en el `PATH`. Nunca invocan `codex` ni `claude` reales.

## Límites

- El motor decide con código las transiciones, el alcance y los controles. Los agentes no deciden si una entrega está aprobada.
- Si un test falla, corregí el código. No borres, omitas ni debilites un test para que pase.
- Para corregir un bug, empezá con un test que falle por ese bug.
- Un cambio de comando, opción o estado actualiza también la ayuda, el README y los tests.
- `llmlint*.yml`, `oneharness.toml` y `evals/` definen el examen de la factory. Cambialos solo si la tarea lo pide.
- No hagas merge ni publiques en `main`. Todo cambio entra por PR.

La arquitectura está en `ARCHITECTURE.md` y la dirección en `VISION.md`.
