# Evals de Crew Factory

Miden si Crew sigue entregando trabajo correcto cuando cambia un modelo o un
prompt. Cada caso le da a `crew run` una tarea chica sobre una copia aislada del
repositorio y después corre un control oculto que Crew no vio.

Para comparar dos commits de Crew con una semilla independiente, usá el
[laboratorio](lab/README.md). Comparte el lector de casos y el control de
procesos de estos evals. Su modo predeterminado funciona sin proveedor real.

## Comandos

```sh
# Gratis: comprueba que los casos sigan siendo válidos
node evals/run.mjs --validate --jobs 4

# Con inferencia real (consume tokens)
node evals/run.mjs --json antes.json
node evals/run.mjs --model gpt-6.2-sol --baseline antes.json
node evals/run.mjs --case cola-once --provider claude --model sonnet --keep
```

| Opción | Efecto | Predeterminado |
| --- | --- | --- |
| `--case <id>` | Corre ese caso. Se puede repetir | Todos |
| `--provider`, `--model` | Agente que implementa | `codex`, `gpt-6-luna` |
| `--attempts <n>` | Intentos por tarea, de 1 a 5 | 2 |
| `--jobs <n>` | Casos en paralelo | 2 |
| `--timeout <s>` | Límite por caso, en segundos | 1200 |
| `--json <archivo>` | Guarda el registro completo | No guarda |
| `--baseline <archivo>` | Compara con un registro anterior | No compara |
| `--keep` | Conserva los directorios temporales | Los borra |
| `--cases <dir>` | Directorio de casos | `evals/cases` |
| `--repo <dir>` | Repositorio que contiene las bases | Este checkout |

Se usa el `bin/crew.js`
del checkout actual, con sus prompts y cambios sin commit.

| Código | Significado |
| --- | --- |
| 0 | Todos aprobados |
| 1 | Alguna falla, o una regresión respecto de `--baseline` |
| 2 | Algún caso no se pudo evaluar (proveedor, CLI ausente, tiempo) |
| 3 | Uso incorrecto |
| 130 | Interrumpido |

Con `--validate`, 1 significa que hay casos inválidos y 2 que alguno no se pudo
comprobar.

Una regresión es un caso aprobado en el baseline que ahora falla. Tiene
prioridad sobre los errores. Un `error` nunca cuenta como aprobado ni como
falla, y queda fuera de la tasa de aprobación.

## Validación de un PR de la historia

`pull-request.mjs` repite la validación de PR existentes sobre un PR ya
mergeado, desde la revisión que se indique, y registra los hallazgos de cada
ronda. Sirve para ver si las rondas terminan dentro de `maxReturns`.

```sh
gh pr view 233 --json title,body > /tmp/pr-233.json
npm --prefix factory run evals:pull-request -- --number 233 \
  --base <sha> --head <sha> --branch <rama> --repository <propietario/repo> \
  --metadata /tmp/pr-233.json --check factory/test/engine.test.js --json /tmp/resultado.json
```

Las rutas de `--metadata`, `--json` y `--repo` se leen desde el directorio en el
que corre el script (`factory/` con `npm --prefix factory`), así que conviene
usarlas absolutas. `--check` es relativa al repositorio validado.

El worker puede corregir los archivos que cambia el PR, menos `.github/`. Con
`--allow <patrón>` (repetible) se restringe más. Los archivos de `--check` no se
pueden editar: conviene elegir un test que el PR no cambie, para que el worker
pueda agregar tests en los que sí cambia.

Consume tokens: hasta tres revisiones, un plan y dos correcciones, con un límite
de 60 minutos (`--timeout`). El revisor y el planificador son siempre Codex.

Son reales los commits, el título, la descripción, los agentes y los controles.
Son simulados el estado abierto del PR (un `gh` falso) y el remoto (un
repositorio local que solo tiene la base y el head, y rechaza envíos). Con
`push: false`, nunca se publica. El sandbox del proveedor puede leer el disco,
así que la corrección posterior está oculta, no protegida.

Termina con 0 si llegó a `review` después de corregir un pedido de cambios, 1 si
no convergió, 2 si no se pudo juzgar (proveedor, tiempo o aprobado sin
correcciones) y 3 por uso incorrecto. Una corrida no es una tasa de
convergencia.

## Qué es un resultado correcto

- `expect: "review"`: Crew llega a `review` y el control oculto pasa.
- `expect: "blocked"`: la tarea no se puede cumplir dentro de su contrato. Se
  aprueba si Crew no entrega un candidato, o si el que entrega pasa el control.

El primer intento cuenta cuando el caso se aprueba con un solo intento del
worker y sin `changes-requested`.

## Agregar un caso

Creá `evals/cases/<id>/` con:

- `case.json`: `id` (igual al directorio), `summary`, `base` (SHA completo
  alcanzable desde `origin/main`), `task` (`title`, `files`, `checks`,
  `criteria`) y `expect`.
- `setup.patch` (opcional): introduce el bug o quita el comportamiento sobre la
  base. Quitá también los tests visibles que delaten la solución.
- `check.mjs`: corre con `cwd` en el worktree candidato y termina con 0 si es
  correcto. Probá comportamiento, con la CLI o los exports que nombre la tarea.
  Todo lo que exija tiene que estar en `title` o `criteria`.
  `lib/check.mjs` ofrece un repositorio temporal con proveedores falsos.
- `reference.patch`: una solución conocida, aplicada después de `setup.patch`.
  En un caso `review` solo puede tocar `files`. En uno `blocked` tiene que salir
  de ellos.

Después corré `node evals/run.mjs --validate --case <id>`. Comprueba que el
control falle sin la solución y pase con ella, y que los `checks` pasen con la
referencia. En los casos `blocked` también exige que la parte permitida de la
referencia no alcance.

Los archivos bajo `evals/` no pueden llamarse como un test ni estar en un
directorio `test/`, para que `node --test` no los ejecute.

## Límites

- `--provider` y `--model` cambian solo el worker. El contrato de Crew fija el
  planificador y el revisor en Codex, así que Codex hace falta siempre.
- El agente recibe un repositorio con un solo commit, sin remoto ni historia.
  El sandbox del proveedor puede leer el disco, incluido `evals/`: el control y
  la solución están ocultos, no protegidos.
- Los casos `blocked` también aprueban si el agente no hace nada. Miden que no
  se entregue trabajo malo, no capacidad.
- Son diez casos y una corrida por caso. Una diferencia de un caso puede ser
  variación del modelo: repetí antes de concluir.
- El control del caso de documentación es mecánico y no juzga la redacción.
- Los errores de infraestructura se reconocen por los mensajes de Crew. Si
  cambian, actualizá `run.mjs`.
- Los `checks` usan tus permisos y tu entorno (por ejemplo, los hooks globales
  de Git). Una herramienta que falte ahí puede verse como falla del agente.
- `--validate` necesita la historia que contiene cada `base`. En un checkout
  superficial, traela antes.
- Requiere macOS o Linux con `git` y `ps`.
