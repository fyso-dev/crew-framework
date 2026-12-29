# Arquitectura de Crew Factory

## Arquitectura actual

Crew es una CLI local de Node.js que ejecuta una tarea por vez en un repositorio Git. La CLI valida una tarea JSON de confianza y resuelve el proveedor, el modelo, las rutas permitidas y los controles locales. El motor valida la tarea, aplica el alcance, invoca agentes y ejecuta controles. Las funciones de Git fijan el `HEAD` actual del repositorio y preparan un worktree aislado. El supervisor persiste el estado y los eventos, coordina la planificación y los intentos del worker, observa el worktree y permite pausar, orientar, reanudar y recuperar una ejecución. Los adaptadores construyen prompts y ejecutan las CLI de Codex o Claude. Los registros de ejecución y eventos alimentan las vistas de estado, seguimiento, diferencias y uso en la terminal.

Las tareas siguen siendo contratos centrados en el trabajo: `id`, `title`, `files` permitidos y `checks`, con `criteria` de aceptación y controles opcionales del workflow. La guía de arquitectura es documentación contextual, separada de los criterios de aceptación y los permisos de archivos.

## Dirección aprobada

- Conservar el modelo proyecto → tarea → ejecución → entrega. GitHub y Jira siguen siendo sistemas de backlog; Git conserva el código; Crew administra el estado de ejecución y la evidencia.
- Mantener los contratos centrales independientes del proveedor, del hosting Git y de futuras interfaces. Agregar un adaptador cuando los scripts del proyecto no cubran una necesidad demostrada.
- Usar código convencional para transiciones de estado, control de alcance, verificaciones, reintentos y recuperación. Usar agentes para interpretar, planificar, implementar, diagnosticar y revisar de forma independiente.
- Mantener la CLI como primera interfaz y hacer que la futura Crew UI consuma las mismas operaciones y eventos.
- Avanzar desde tareas locales de un repositorio hacia planificación y revisión verificadas de forma independiente, entregas en GitHub y luego tareas coordinadas de Jira que abarquen varios repositorios. El merge queda bajo control humano.
- Incorporar persistencia u orquestación solo cuando necesidades observadas de concurrencia o recuperación lo justifiquen.

Este archivo es contexto opcional para los prompts. Crew lo lee desde la base Git fijada para la ejecución, no desde el contenido mutable del worktree. La planificación y la implementación reciben la misma versión acotada. El archivo no cambia los criterios de aceptación, los archivos permitidos ni los contratos JSON de tareas existentes.
