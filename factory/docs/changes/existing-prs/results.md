# Resultados: convergencia de las revisiones con un revisor real

Issue #159. Tres corridas del 2027-01-02 con [`evals:pull-request`](../../../evals/README.md#validación-de-un-pr-de-la-historia).

**Ninguna corrida llegó a una segunda revisión, así que no muestran si un
revisor converge con las reglas de #145.** En las tres se pidió cambios en la
primera revisión, se aprobó el plan en modo `auto`, corrió un worker y Factory
pausó por alcance (`scope`). Ninguna terminó en `review` ni agotó
`maxReturns: 2`. En las dos últimas, el archivo fuera del alcance fue
`.crew/.gitignore`.

## Corridas

| Dato | Corrida 1 | Corrida A | Corrida B |
| --- | --- | --- | --- |
| Commit de Crew, sin cambios locales | `86f86fa` | `f0c0e98` | `f0c0e98` |
| PR repetido | #233 | #233 | #240 |
| Base → head | `1d2de49` → `64be28a` | `1d2de49` → `64be28a` | `c2e927f` → `e34017a` |
| Control (`node --test`) | `factory/test/check-output.test.js` | `factory/test/engine.test.js` | `factory/test/queue.test.js` |
| Alcance permitido | `factory/**`, `crew-ui/**`, `docs/**`, `changes/**` | `**` | `**` |
| Lanzamientos de worker | 1 | 1 | 1 |
| Fase final | `paused`, `scope` | `paused`, `scope` | `paused`, `scope` |
| Motivo completo | No se guardó | `Out of scope: .crew/.gitignore` | `Out of scope: .crew/.gitignore` |
| Duración | 194 s | 169 s | 166 s |
| Tokens del plan (entrada / caché leída / salida) | 803 325 / 746 432 / 3 577 | 294 048 / 259 671 / 2 101 | 319 747 / 273 731 / 2 554 |
| Tokens de la revisión | 966 081 / 877 546 / 3 318 | 842 981 / 769 473 / 3 014 | 742 168 / 669 432 / 2 802 |
| Envíos al remoto | Ninguno | Ninguno | Ninguno |

En las tres corridas revisaron y planificaron Codex `gpt-6.2-sol`, implementó
Codex `gpt-6-luna` sin red, no quedó registro de tokens del worker y la rama del
remoto simulado siguió en el head repetido.

Los controles de A y B son archivos que su PR no cambia, y pasaron antes de
correr en cada head. Antes de la corrida A hubo un arranque que terminó con
código 3, sin agentes: no se había escrito el archivo de `--metadata`.

## Hallazgos de la ronda 1

Las tres revisiones dieron `changes-requested`. Los hallazgos de A y B no se
verificaron uno por uno.

### Corrida 1 (#233)

| # | Archivo y línea | Hallazgo, resumido |
| --- | --- | --- |
| 1 | `factory/src/check-output.js:66` | El final de la salida puede mostrar parte de una clave privada si el marcador `BEGIN` sale de la ventana y no llega `END` |
| 2 | `crew-ui/factory-stage.mjs:204` | La salida del control, agregada al informe de bloqueo, llega al revisor al reintentar desde la página |
| 3 | `crew-ui/factory-stage.mjs:34` | Solo se escapan líneas `CREW_` en mayúsculas; una espera de CI en minúsculas reemplaza el resultado bloqueado |
| 4 | `factory/src/codex.js:126` | Cambia una línea del prompt que un test del flujo de PR espera literal |
| 5 | `crew-ui/factory-stage.mjs:203` | El log de la etapa solo recibe la salida si el pedido queda bloqueado, y la recorta de más |
| 6 | `factory/src/check-output.js:63` | Con líneas separadas por CR, recortar el final puede descartarlo entero |

El hallazgo 1 es el defecto que ya se conocía en ese head; el revisor no recibió
ninguna pista sobre él. Los otros cinco no se verificaron uno por uno.

### Corrida A (#233)

| # | Archivo y línea | Hallazgo, resumido |
| --- | --- | --- |
| 1 | `crew-ui/factory-stage.mjs:89` | La salida cruda del control puede leerse como una espera de CI en el log de la etapa |
| 2 | `factory/src/check-output.js:66` | Una clave privada sin `END` puede quedar visible al recortar el final |
| 3 | `factory/src/codex.js:126` | Cambia un encabezado del prompt que un test espera literal |
| 4 | `crew-ui/factory-stage.mjs:204` | Si el worker repara el control, el log de la etapa no muestra la falla anterior |
| 5 | `crew-ui/factory-state.mjs:150` | Sin el evento de inicio en la ventana leída del diario, se pierden los dos campos de salida |

### Corrida B (#240)

| # | Archivo y línea | Hallazgo, resumido |
| --- | --- | --- |
| 1 | `factory/src/clean.js:28` | `clean --yes` puede borrar cambios locales de archivos que siguen en HEAD |
| 2 | `crew-ui/autopilot.mjs:1735` | Un flujo bloqueado puede lanzar el agente que lo destraba sin espacio en disco |
| 3 | `crew-ui/autopilot.mjs:1732` | El reinicio archiva el flujo anterior antes de que el arranque vuelva a medir el disco |
| 4 | `factory/src/supervisor.js:292` | Reanudar no mide el volumen del worktree guardado |
| 5 | `factory/src/clean.js:21` | Un `node_modules` dentro de un directorio ignorado no se encuentra |
| 6 | `crew-ui/pr-feed.mjs:498` | El feed corre controles de base antes de aplicar el mínimo de disco |
| 7 | `factory/test/disk-space.test.js:59` | El test no cubre `request --pull-request` |
| 8 | `factory/test/disk-space.test.js:102` | El test de la cola no cubre una cola que sigue corriendo |

El hallazgo 1 ya está corregido en `main`.

No hay rondas posteriores que clasificar como pendientes, introducidas por la
corrección, graves o fuera de las reglas.

## La pausa por alcance

El worker dejó un cambio en `.crew/.gitignore`, que ningún PR repetido toca. La
causa probable sale de leer el código; no se observó al worker hacerlo:

- `AGENTS.md` pide correr `node crew.mjs init` una vez por checkout de fuentes, y
  cada worktree de Factory es un checkout nuevo.
- `init` agrega a `.crew/.gitignore` las reglas que falten (`tools/project.mjs`).
- El archivo versionado no tiene `/new-tasks/`, `/roles-imported.json` ni
  `/.roles-imported-*.tmp`, ni en los heads repetidos ni en `main` (`f0c0e98`).

La corrida 1 usó el mismo head que A, así que es probable que haya pausado por
lo mismo. La herramienta de entonces no guardó el archivo. La hipótesis anterior,
que el test del control no era editable, no explica las pausas de A y B.

Completar las reglas en `main` no cambia los heads de la historia: al repetir
estos PR, el archivo seguirá atrasado.

## Comparación

La ejecución ETP-6649, sin los cambios de #145, quedó bloqueada después de tres
rondas. Sus hallazgos por ronda no están en este repositorio. Estas corridas se
detuvieron en la primera, así que no se pueden comparar.

## Límites

- Los PR se repitieron desde la historia: el estado abierto y el remoto eran
  simulados.
- El sandbox del proveedor puede leer el disco, así que la corrección posterior
  estaba oculta, no protegida.
- Tres corridas sobre dos PR no son una tasa de convergencia. Ninguna se repitió
  para buscar otro resultado.
- Queda pendiente observar una segunda ronda de revisión.
