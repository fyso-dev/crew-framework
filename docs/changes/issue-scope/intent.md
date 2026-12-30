# Intención · Alcance por issue

Fecha: 2026-12-29. Origen: pedido de producto y traspaso de Crew Factory, base `e40319d`. Propuesta pendiente.

## Problema

El operador tiene que fijar los mismos archivos para todas las issues de un inbox, aunque cada tarea necesite tocar rutas distintas.

## Resultado esperado

Dos issues del mismo repo pueden pedir listas distintas de archivos. Crew aplica la política local y muestra las rutas efectivas antes de pedir aprobación.

## Restricciones

La issue aporta rutas exactas y criterios. La política local conserva autoridad sobre alcance máximo, controles y entrega. Se mantiene la configuración con `files` fijos y se respetan los [límites comunes](../README.md).

## Preguntas abiertas

Qué límite aplicar a la cantidad de rutas y cómo declarar las dependencias transitivas de los controles en la política local.

Ver [especificación](spec.md) y [plan propuesto](plan-propuesto.md).
