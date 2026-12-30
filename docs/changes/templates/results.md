# Resultado de la prueba con JavaScript

El 30 de diciembre de 2026, Crew Factory `9aecfb8` ejecutó la [comparación](spec.md) con cuatro sesiones de Codex `gpt-6-luna`. Cada par se lanzó en paralelo, primero tickets y después ejecuciones. Los cuatro candidatos pasaron al primer intento. En ambos casos, el agente conservó intacta la función exportada del esqueleto y completó la función privada.

| Caso | Modalidad | Controles | Tiempo | Entrada | Caché incluida | Entrada sin caché | Salida | Complejidad por función |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Tickets | Directo | 6/6 | 24,83 s | 91.916 | 79.552 | 12.364 | 432 | `readTickets` 12 |
| Tickets | Plantilla | 6/6 | 21,67 s | 69.708 | 57.173 | 12.535 | 360 | `readTickets` 4, `decode` 5 |
| Ejecuciones | Directo | 7/7 | 27,57 s | 92.294 | 79.801 | 12.493 | 423 | `summarizeRuns` 6 |
| Ejecuciones | Plantilla | 7/7 | 25,82 s | 93.113 | 80.354 | 12.759 | 512 | `summarizeRuns` 5, `classify` 2 |

El tiempo incluye generar el esqueleto cuando corresponde (unos 37 ms por caso) y ejecutar `crew run` hasta `review`, con controles de sintaxis y diff. Quedan fuera la preparación de Git, la creación de las plantillas y las verificaciones posteriores. `review` indica que la entrega está disponible para inspección humana. No hubo publicación ni revisión automática con otro modelo.

La suma de tiempos por modalidad pasó de 52,39 a 47,50 segundos (−9,3 %). La entrada sin caché pasó de 24.857 a 25.294 tokens (+1,8 %) y la salida de 855 a 872 (+2,0 %). El proveedor no informó dólares. Con dos tareas distintas y una corrida por variante, el resultado no permite afirmar un ahorro.

Para medir la complejidad cognitiva se ejecutó `eslint-plugin-sonarjs@3.0.5` con `sonarjs/cognitive-complexity` y umbral 0 en un entorno aparte. El umbral sirve para observar cada función con complejidad positiva y no establece una regla de aprobación. En tickets bajaron el máximo por función y la suma. En ejecuciones, el máximo pasó de 6 a 5 y la suma aumentó de 6 a 7.

**Recomendación.** Mantener la activación manual. Para tareas repetidas con validación y deduplicación, ensayar primero `adapter`. Para un conteo simple, el desarrollo directo consumió menos tokens de salida y requirió una sola función.
