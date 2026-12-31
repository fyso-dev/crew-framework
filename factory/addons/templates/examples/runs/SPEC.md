# Resumen de corridas

En `solution.mjs`, exportá la función `summarizeRuns(rows)`. Devolvé un objeto plano con las claves `pending`, `running` y `done`, todas con valor inicial cero. Si `rows` no es un array, devolvé esos tres ceros.

Contá cada fila que sea un objeto según el valor exacto de `state`.

- `queued` suma a `pending`.
- `running` suma a `running`.
- `succeeded`, `failed` y `cancelled` suman a `done`. Una corrida cancelada ya terminó.

Ignorá las demás filas, incluidas las que no tienen estado.
