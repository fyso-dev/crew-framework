# Tickets abiertos

En `solution.mjs`, exportá la función `readTickets(rows)`. Si `rows` no es un array, devolvé `[]`.

Recorré las filas en orden e ignorá las que no sean objetos o no cumplan estas condiciones:

- `state` es exactamente `'open'`.
- `number` es un entero seguro positivo.
- `title` es un string que queda con contenido después de quitar el espacio al principio y al final y reemplazar cada secuencia interna de caracteres de espacio por un solo espacio.

Devolvé un array de objetos `{ id, title }`, donde `id` es el `number` y `title` es el título normalizado. Si un número aparece más de una vez, conservá la primera fila válida.
