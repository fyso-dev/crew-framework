# Crew Framework

Un protocolo para agentes que ya usás. Cada equipo tiene su propia copia del framework y un historial privado. El agente del chat coordina el trabajo con las herramientas y permisos disponibles.

## Probar en un proyecto

Cloná el framework en una carpeta separada por equipo. Desde el chat del proyecto, indicá la ruta y el objetivo. Por ejemplo:

> Seguí el AGENTS.md de mi copia de crew-framework. Prepará una respuesta al reclamo usando la política vigente. Citá la cláusula que respalda cada excepción. No envíes nada.

Conservá las reglas del proyecto en su ubicación original. Ejecutá los comandos desde la copia del framework con Node.js 22 o posterior. No hay paquetes que instalar.

```sh
node informe.mjs ejemplo.jsonl
node informe.mjs --recordar excepción reembolso
node informe.mjs
```

El primer comando usa datos ficticios. El segundo devuelve hasta tres lecciones locales. Prioriza la cantidad de términos distintos encontrados en el título o el texto y desempata por incorporación más reciente. Busca fragmentos literales, sin distinguir mayúsculas. El tercero muestra el historial local completo. En una copia nueva los dos últimos empiezan vacíos.

## Registrar una tarea

Agregá un objeto por línea a `tareas.jsonl`, ignorado por Git. Seguí [el ejemplo](ejemplo.jsonl). Usá un ID único, estado resuelta o bloqueada, evidencia verificable y el gasto en USD de cada participante según el proveedor. Evitá sumar dos veces el gasto de agentes incluidos en un total. Usá null si falta el importe. El registro es manual, sin captura automática ni control de presupuesto.

En leccion usá null o una regla breve con condición y acción. El alcance es local o candidata. En reutiliza anotá solo IDs anteriores realmente utilizados.

## Compartir mejoras

Seguí el [acuerdo](docs/acuerdo.md). Una candidata sigue siendo privada. Una práctica general comprobada y revisada se incorpora al protocolo central mediante un cambio de Git. Para recibirla en otra copia limpia ejecutá `git pull --ff-only`. El historial queda en esa copia. Nunca publiques el archivo local ni credenciales.
