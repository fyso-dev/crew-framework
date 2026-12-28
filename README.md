# Crew Factory

Crew ejecuta una tarea local de desarrollo con Codex o Claude Code en una rama y un worktree separados. Muestra la actividad, comprueba el alcance de los cambios y ejecuta los controles del proyecto. La entrega queda disponible para revisión humana.

La [visión del proyecto](VISION.md) describe la dirección de Crew Factory.

## Primer uso

Requiere Git, Node.js 22 o superior y el CLI autenticado del proveedor elegido en el `PATH`. Ejecutá `npm link` para instalar el comando si el nombre `crew` está disponible. También podés usar `node bin/crew.js` desde este repositorio.

En un proyecto Git con al menos un commit, prepará un archivo JSON local de confianza. Por ejemplo, para desarrollar Crew:

```json
{
  "id": "watch-help",
  "title": "Agregar un ejemplo de crew watch a la ayuda en español y verificarlo en el test de ayuda.",
  "files": ["bin/crew.js", "test/cli.test.js"],
  "checks": [["npm", "test"]]
}
```

Guardalo como `watch-help.json` y ejecutá:

```sh
crew run watch-help.json
# Desde otra terminal en el mismo repositorio
crew status
crew watch watch-help
```

Cada ejecución necesita un ID nuevo. El evento `plan` muestra los valores de `provider` y `model` que Crew selecciona. Los valores inválidos se rechazan antes de crear el worktree.

| `provider` | `model` por defecto | Otros modelos admitidos |
| --- | --- | --- |
| `codex` (predeterminado) | `gpt-6.2-sol` | `gpt-6-luna` |
| `claude` | `sonnet` | `opus`, `haiku` |

Para usar Claude, agregá `"provider": "claude"` a la tarea. `model` es opcional. Requiere una sesión local de Claude.ai iniciada con `claude auth login` y una versión con los flags de ejecución restringida que usa Crew, comprobados con Claude Code 2.1.358. La disponibilidad de los alias depende de la cuenta. Crew ejecuta Claude en el worktree con herramientas de lectura y edición de archivos. Crew registra la falla si el proveedor no completa la tarea.

La base es el HEAD local confirmado. El agente recibe el objetivo y las rutas permitidas. Los controles se ejecutan como comandos locales con tus permisos, por lo que debés revisar el JSON y confiar en el código antes de correrlo.

## Revisar un resultado

`crew watch` reproduce los eventos y sigue la ejecución hasta `review` o `failed`. El evento `workspace` muestra la ruta temporal para inspeccionar los cambios con `git status` y `git diff`. Revisá también los archivos nuevos. Conservá el trabajo que quieras integrar antes de que el sistema limpie el directorio temporal.

El control de alcance compara las rutas exactas que informa Git al finalizar el agente y después de cada control exitoso. Excluye archivos ignorados. La rama y los cambios quedan locales, con commit e integración manuales. Los registros en el directorio Git común bajo `crew-runs/` incluyen la tarea y extractos de los controles. Evitá incluir secretos. Una interrupción abrupta puede dejar el último evento sin cierre. Ctrl+C sale del observador.

## Desarrollo

`npm test` ejecuta pruebas locales sin consumir inferencia. `tasks/cli-test.json` conserva la primera tarea que generó las pruebas del CLI, ya integradas. Para nuevas tareas, elegí un objetivo pendiente y un ID propio.

La CLI conecta el motor con Git, los proveedores y el registro de eventos. El motor recibe el agente como función y usa los controles del proyecto. El alcance actual es una tarea local en un repositorio por ejecución.
