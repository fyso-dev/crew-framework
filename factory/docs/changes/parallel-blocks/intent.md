# Intención · Desarrollo por bloques paralelos

Propuesta de producto del 29 de diciembre de 2026 para Crew Factory. Surge del pedido de generar código en paralelo y optimizar la verificación del conjunto. [Leer el PRD y el diagrama del flujo](spec.md).

## Problema

El operador quiere reducir el tiempo entre aceptar una tarea y tener un único PR confiable. Hoy un workflow entrega la implementación a un solo worker. Dividir la misma tarea en varias issues obliga a coordinar planes, revisiones y entregas por separado. También hace más difícil detectar si las partes funcionan juntas.

Conviene distinguir los tiempos. En el [PR #19](https://github.com/fyso-dev/crew-factory/pull/19), [las reglas de llmlint](https://github.com/fyso-dev/crew-factory/actions/runs/52626225953/job/162852915886) tardaron 16 segundos y [la suite](https://github.com/fyso-dev/crew-factory/actions/runs/52626225719/job/162852914813) tardó 6 minutos y 17 segundos. Corrieron en paralelo. Esa medición describe la CI de un PR de documentación. Para evaluar el desarrollo paralelo hacen falta tareas de código comparables.

## Resultado esperado

La persona aprueba el alcance una vez cuando corresponde. Crew ejecuta en paralelo las partes independientes, muestra el avance y el costo de cada una, devuelve cada error a su responsable y revisa la integración completa. Si una parte cambia, conserva el trabajo independiente que sigue siendo válido.

El resultado se mide por tiempo hasta PR listo, controles repetidos, consumo total y defectos observados. La comparación incluye los reintentos.

## Restricciones

- Una tarea, un repositorio, una base fijada, una reserva de cola y como máximo un PR. El merge sigue siendo humano.
- Las tareas simples y las instalaciones que no activen la función conservan el flujo actual.
- La política local conserva los permisos, comandos, modelos habilitados y presupuestos. Se mantienen los controles de entrega, la revisión independiente y la CI exigida.
- Quedan fuera el trabajo coordinado entre repositorios, un panel nuevo, cambios en llmlint y la implementación del motor en este PR.

## Preguntas abiertas

Antes del piloto, la persona responsable del producto debe elegir las tareas de referencia y el aumento máximo aceptable de consumo por entrega. El responsable de cada repositorio debe ratificar qué pruebas sirven como diagnóstico local y qué recursos pueden compartirse. Hasta entonces la propuesta queda sin activar.
