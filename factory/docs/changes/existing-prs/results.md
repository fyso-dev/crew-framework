# Resultados: convergencia de las revisiones con un revisor real

Issue #159. Una corrida del 2027-01-02 con [`evals:pull-request`](../../../evals/README.md#validación-de-un-pr-de-la-historia).

**La corrida no llegó a una segunda revisión, así que no muestra si un revisor
converge con las reglas de #145.** Pidió cambios en la primera, se aprobó el
plan en modo `auto`, corrió un worker y Factory pausó por alcance (`scope`). No
terminó en `review`, y tampoco agotó `maxReturns: 2`.

## Corrida

| Dato | Valor |
| --- | --- |
| Commit de Crew | `86f86faaad5252918b9d77db55aafd0a41d902ef`, sin cambios locales |
| PR repetido | #233, base `1d2de49`, head `64be28a` (antes de sus dos commits de corrección) |
| Control | `node --test factory/test/check-output.test.js` |
| Alcance permitido | `factory/**`, `crew-ui/**`, `docs/**` y `changes/**` (ahora el predeterminado es `**`) |
| Revisor y planificador | Codex, `gpt-6.2-sol` |
| Worker | Codex, `gpt-6-luna`, sin red |
| Lanzamientos de worker | 1 |
| Fase final | `paused`, motivo `scope` |
| Duración | 194 s |
| Tokens del plan (entrada / caché leída / salida) | 803 325 / 746 432 / 3 577 |
| Tokens de la revisión | 966 081 / 877 546 / 3 318 |
| Envíos al remoto | Ninguno; la rama siguió en `64be28a` |

Del worker no quedó registro de tokens.

## Hallazgos de la ronda 1

Veredicto: `changes-requested`.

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

No hay rondas posteriores que clasificar como pendientes, introducidas por la
corrección, graves o fuera de las reglas.

## La pausa por alcance

El worker dejó cambios en algún archivo que no podía editar. No se sabe cuál: la
herramienta de esa corrida guardaba solo el motivo de la pausa y borró el
temporal. Ahora guarda el mensaje completo.

Una causa posible, sin comprobar: el archivo del control
(`factory/test/check-output.test.js`) no es editable, y un hallazgo pedía cubrir
el caso con un test.

## Comparación

La ejecución ETP-6649, sin los cambios de #145, quedó bloqueada después de tres
rondas. Sus hallazgos por ronda no están en este repositorio. Esta corrida se
detuvo en la primera, así que no se puede comparar.

## Límites

- El PR se repitió desde la historia: el estado abierto y el remoto eran
  simulados.
- El sandbox del proveedor puede leer el disco, así que la corrección posterior
  estaba oculta, no protegida.
- Una corrida no es una tasa de convergencia. No se repitió para buscar otro
  resultado. El PR de reserva (#240) solo se iba a usar si la primera revisión
  aprobaba sin pedir cambios.
- Queda pendiente observar una segunda ronda de revisión.
