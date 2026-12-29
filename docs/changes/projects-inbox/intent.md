# Intención · Inbox de varios proyectos

Fecha: 2026-12-29. Origen: pedido de producto y traspaso de Crew Factory, base `e40319d`.

## Problema

El operador que mantiene varios repos necesita dejar de alternar entre terminales para sincronizar bases, procesar issues y consultar ejecuciones.

## Resultado esperado

Una instalación de Crew recorre un manifiesto de proyectos y muestra una vista local del estado. El operador sigue interviniendo en el repo que corresponde, incluso si dos ejecuciones tienen el mismo ID.

## Restricciones

Cada repo conserva su cola, ejecuciones, worktrees y aprobaciones. Cada issue con entrega usa un repo y un PR. El merge queda a cargo de una persona. Rigen los [límites comunes](../README.md).

## Preguntas abiertas

Qué repos y permisos usar en el piloto y cuándo verificar el recorrido con servicios reales. Para el piloto se recomienda la etiqueta `crew-ready` y el modo `supervised`, sujetos a decisión del operador.

Ver [especificación](spec.md) y [plan retrospectivo](plan-retrospectivo.md).
