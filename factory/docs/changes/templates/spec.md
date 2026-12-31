# Comparación de desarrollo directo y con plantilla

[Objetivo](intent.md) · [Uso del addon](../../../addons/templates/README.md)

- El operador indica un diseño JSON y una ruta de salida. El generador local produce un único módulo ES nuevo, sin dependencias, llamadas al modelo ni escrituras sobre archivos existentes.
- Cada plantilla resuelve el recorrido de una lista. El agente implementa cómo interpretar una fila. Las reglas pendientes deben fallar de forma visible.
- Cada caso parte de dos repositorios temporales sin remotos. Ambos reciben la misma especificación, modelo, alcance, instrucciones y controles. Solo uno recibe el esqueleto en el commit base.
- El agente solo puede editar `solution.mjs`. Se comprueba sintaxis y diff. Después, una misma prueba de comportamiento se ejecuta sobre ambas soluciones, fuera del contexto del agente.
- Se informa el resultado al primer intento, el tiempo de generación y ejecución y los tokens de entrada, caché y salida. La caché está incluida en la entrada. El costo de diseñar las plantillas se considera aparte.

La muestra sirve para detectar errores y orientar una prueba mayor. La latencia del proveedor, la caché y la variación entre ejecuciones impiden extrapolar un ahorro con una sola pareja por tarea.
