# Resultados: convergencia de las revisiones con un revisor real

Issue #159. Cuatro corridas del 2027-01-02 con [`evals:pull-request`](../../../evals/README.md#validación-de-un-pr-de-la-historia).

**La corrida C no convergió: hubo tres revisiones, las tres con
`changes-requested`, y agotó `maxReturns: 2`.** Es la única que pasó de la
primera revisión. En las tres anteriores (1, A y B) se pidió cambios, se aprobó
el plan en modo `auto`, corrió un worker y Factory pausó por alcance (`scope`);
en A y B, el archivo fuera del alcance fue `.crew/.gitignore`.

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

## Corrida C (#240, con las reglas de `.gitignore`)

Repite el PR de la corrida B con los mismos modelos, alcance (`**`), control
(`factory/test/queue.test.js`) y límite de tiempo. La diferencia es que las tres
reglas que faltaban en `.crew/.gitignore` se pusieron debajo del head en un
commit local, que no se publicó:

- Base original `c2e927f` → base local `bdd5d63`: `c2e927f` más `/new-tasks/`,
  `/roles-imported.json` y `/.roles-imported-*.tmp`.
- Head original `e34017a` → head local `3db9e88`: `git cherry-pick e34017a`
  sobre la base local.

Los SHA locales no existen en GitHub; al reconstruirlos con esos dos pasos
cambian. Antes de la corrida, el parche base → head tenía el mismo `patch-id`
que el original, `.crew/` no figuraba entre sus cambios, `init` dejaba limpio el
head y el control pasaba.

| Dato | Corrida C |
| --- | --- |
| Commit de Crew, sin cambios locales | `69a39cd` |
| Lanzamientos de worker | 2 |
| Veredictos | `changes-requested` en las tres rondas |
| Fase final | `paused`, `flow-returns-exhausted` |
| Motivo completo | `La etapa "revision" alcanzó maxReturns (2). Se requiere intervención. Worktree: <temporal>/tmp/crew-validacion-591ed1cd-70c1-469d-bf3b-5540186d00a4` |
| Duración | 879 s |
| Tokens del plan (entrada / caché leída / salida) | 347 678 / 291 566 / 2 488 |
| Tokens del worker | 6 022 359 / 5 841 860 / 27 442 |
| Tokens de la revisión | 2 210 270 / 1 984 050 / 7 663 |
| `remoteHead` | `3db9e88`, el head repetido |
| `pushAttempted` | `false` |

### Ronda 1

| # | Archivo y línea | Hallazgo, resumido |
| --- | --- | --- |
| 1 | `factory/src/clean.js:28` | `clean --yes` puede borrar cambios locales de un archivo quitado del índice con `git rm --cached` |
| 2 | `factory/src/clean.js:111` | El borrado puede eliminar un checkout Git independiente dentro de `node_modules` |
| 3 | `crew-ui/autopilot.mjs:1735` | Un flujo bloqueado puede lanzar el agente que lo destraba sin espacio en disco |
| 4 | `crew-ui/autopilot.mjs:1732` | El reinicio descarta el flujo anterior antes de volver a medir el disco |
| 5 | `factory/src/supervisor.js:292` | Reanudar y aprobar miden `TMPDIR` y no el volumen del worktree guardado |
| 6 | `crew-ui/pr-feed.mjs:603` | El `dry run` del feed no aplica `limits.minFreeGb` |
| 7 | `factory/test/disk-space.test.js:61` | El test no cubre `request --pull-request` |

### Rondas 2 y 3

La clase sale de comparar el texto de cada hallazgo con los de la ronda
anterior (R1, R2). No se revisó el diff de las correcciones ni se verificó cada
hallazgo contra el código.

| Ronda | Archivo y línea | Hallazgo, resumido | Clase |
| --- | --- | --- | --- |
| 2 | `factory/test/clean.test.js:108` | Los tests revisados no pueden pasar con sus fixtures | Introducido por la corrección |
| 2 | `factory/src/clean.js:29` | La protección de repositorios anidados no cubre repositorios bare, que se borran | Sin resolver (R1 #2); grave |
| 2 | `factory/test/disk-space.test.js:7` | El archivo no carga: importa `scope`, que `test-support/flow.js` no exporta | Introducido por la corrección (el head repetido no tiene ese import) |
| 2 | `crew-ui/autopilot.test.mjs:515` | El test del reinicio no recorre el camino corregido | Sin resolver (R1 #4) |
| 2 | `factory/test/disk-space.test.js:96` | El test de reanudar pasaría aunque se ignorara el worktree guardado | Sin resolver (R1 #5) |
| 2 | `crew-ui/pr-feed.mjs:659` | Falta un test de regresión del límite en el feed | Sin resolver (R1 #6) |
| 3 | `factory/test/clean.test.js:105` | El fixture sigue haciendo fallar la aserción de un solo directorio | Sin resolver (R2 `clean.test.js:108`) |
| 3 | `factory/test/clean.test.js:145` | El borrado en el índice queda fuera del alcance del fixture y reanudar lo rechaza | Sin resolver (R2 `clean.test.js:108`) |
| 3 | `factory/test/clean.test.js:99` | El mirror y el worktree comparten un `node_modules` con un checkout común, y el test no prueba sus protecciones | Introducido por la corrección |
| 3 | `crew-ui/autopilot.test.mjs:554` | El test sigue sin llegar a un reinicio | Sin resolver (R2 `autopilot.test.mjs:515`) |
| 3 | `crew-ui/pr-feed.mjs:659` | Sigue faltando el test del feed | Sin resolver (R2 `pr-feed.mjs:659`) |

Por el texto, ninguno de los 11 hallazgos posteriores queda claramente fuera de
las reglas de #145: todos retoman un hallazgo anterior o señalan algo que la
corrección rompió. Que el revisor respete las reglas no alcanzó para converger:
las correcciones del worker dejaron pedidos sin cumplir y tests que, según el
revisor, no pasan. El único control era un test que el PR no cambia, así que no
podía detectar esas fallas antes de la revisión; el worker corrió sin red.

## Hallazgos de la ronda 1 en las corridas 1, A y B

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

Estas tres corridas no tuvieron rondas posteriores.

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

Las tres reglas ya están en `.crew/.gitignore`, y un test en
`tests/project.test.mjs` comprueba que `init` deja limpio un checkout de este
repositorio. Eso no cambia los heads de la historia: al repetirlos, el archivo
sigue atrasado. En la corrida C, con las reglas debajo del head, las dos
correcciones no pausaron por alcance, lo que apoya la causa probable.

## Comparación

La ejecución ETP-6649, sin los cambios de #145, quedó bloqueada después de tres
rondas. La corrida C, con esos cambios, también quedó bloqueada después de tres
revisiones. Los hallazgos por ronda de ETP-6649 no están en este repositorio, y
el pedido es otro, así que no se puede comparar qué rechazó cada revisor.

## Límites

- Los PR se repitieron desde la historia: el estado abierto y el remoto eran
  simulados.
- El sandbox del proveedor puede leer el disco, así que la corrección posterior
  estaba oculta, no protegida.
- Cuatro corridas sobre dos PR, y una sola con rondas posteriores, no son una
  tasa de convergencia. Ninguna se repitió para buscar otro resultado.
- La corrida C no usó el head original sino su equivalente local con las reglas
  de `.gitignore`.
- La clase de los hallazgos de las rondas 2 y 3 no se verificó contra el código.
