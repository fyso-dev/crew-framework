# Intención · GitHub Projects como fuente

Fecha: 2026-12-29. Origen: pedido de producto y traspaso de Crew Factory, base `e40319d`. Propuesta pendiente.

## Problema

Un equipo que ya ordena su backlog mediante el estado de un tablero de organización necesita repetir la habilitación mediante etiquetas para importar las issues a Crew.

## Resultado esperado

El operador configura un estado y un repo. Crew lee las issues elegibles del tablero y reutiliza la misma ejecución si la issue y su revisión ya entraron por etiqueta.

## Restricciones

Una fuente por entrada, lectura del tablero sin mutaciones y [límites comunes](../README.md). La entrega conserva su autorización independiente. El ejemplo no acredita acceso ni activación de un tablero.

## Preguntas abiertas

Qué tablero y estado usar en el piloto, qué credenciales pueden leer todas sus páginas y cómo confirmar que el campo de estado es inequívoco.

Ver [especificación](spec.md) y [plan propuesto](plan-propuesto.md).
