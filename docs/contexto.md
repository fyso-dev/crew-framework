# Experimento de recuperación

Antes de cambiar el selector, comparar el historial completo, las tres coincidencias más recientes y tres coincidencias ordenadas por cantidad de términos distintos. Desempatar por fecha de incorporación.

Medir bytes UTF-8 del contexto enviado y presencia de todos los identificadores necesarios por tarea. Probar una coincidencia antigua entre distractores recientes, un pedido de dos reglas y una búsqueda sin resultados. Usar solo datos inventados. Una referencia faltante invalida el caso. La cobertura mide información disponible y por sí sola no demuestra que un modelo la use.

## Resultados

Ejecutar `node --test contexto.test.mjs`. El historial contiene seis tareas ficticias. Las cuatro consultas simulan una regla antigua sobre euros, una derivación de soporte, dos reglas independientes y un tema ausente.

| Contexto | Bytes acumulados | Consultas con todas las reglas necesarias |
| --- | ---: | ---: |
| Historial JSONL completo | 4620 | 3 de 3 |
| Tres coincidencias recientes | 383 | 2 de 3 |
| Tres por cantidad de términos y luego por antigüedad, más nuevas primero | 396 | 3 de 3 |

La consulta vacía de coincidencias se cuenta en el volumen. El test cuenta además ese control como cuarto caso porque no requiere ninguna regla. Verifica por separado que el selector devuelva una lista vacía.

El selector previo perdió la regla A al consultar facturas euros. La nueva selección recuperó A por 13 bytes adicionales en el conjunto de consultas. El ahorro del 91,4 % frente al historial completo incluye omitir metadatos y serializar menos registros.

La prueba mide los datos que recibe el agente. No mide tokens facturados, latencia ni aciertos al ejecutar tareas. Las coincidencias literales pueden fallar con sinónimos y el límite de tres puede excluir reglas necesarias. No se cambió la política de permisos.
