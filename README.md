# Crew Factory

El objetivo es convertir una tarea de GitHub o Jira en una entrega verificable con uno o varios PR. La primera interfaz es el comando **crew**.

## Uso local

Con Node.js 22 o superior, ejecutá desde la raíz del repositorio:

    node bin/crew.js --help
    node bin/crew.js --version

Para instalar el comando en tu entorno de desarrollo, usá `npm link` si tenés disponible el nombre `crew`. Crew Framework también usa ese nombre.

## Estado

La versión inicial incluye ayuda y versión. El primer flujo previsto es tomar una tarea, mostrar el plan y el alcance antes de editar, informar actividad y desvíos durante la ejecución y verificar cada PR antes de entregarlo para aprobación humana.

El núcleo coordinará el trabajo. Los adaptadores conectarán fuentes de tareas, repositorios y agentes. Cada proyecto definirá sus comandos de verificación. La planificación y la implementación podrán utilizar modelos distintos.
