# Laboratorio de aprendizaje de Crew

El caso [reservas](cases/reservas/case.json) pide cambiar un servicio Node que
administra stock, escribir regresiones ejecutables y documentar el contrato.
Cada lado del par arranca con el mismo repositorio de un commit. El laboratorio
ejecuta el `crew run` de la revisión elegida. Factory sigue a cargo del plan,
la implementación, los checks, los reintentos y la revisión.

## Probar desde cero

Usá un checkout de Crew Framework, Node 22 o superior, Git y `ps` en Linux o
macOS. Corré desde la raíz. Elegí commits locales **confiables** que ya
inspeccionaste. El laboratorio ejecuta su CLI y sus módulos. El directorio de
resultados debe ser privado, nuevo y estar fuera del checkout.

```sh
base=687cb065b773d5f1cdc0ad3dc6f06fc4b24c11e3
candidato=feceb2463c18e4dcf027e5c4273226e10511d65d
lab=$(mktemp -d)
par="$lab/reservas-$base-$candidato"
npm --prefix factory run --silent lab -- --case reservas \
  --baseline "$base" --candidate "$candidato" --out "$par"
node factory/evals/lab.mjs --report "$par" --json
```

Para cada cambio relevante de Factory, fijá `base=$(git rev-parse origin/main)`
antes del cambio y `candidato=$(git rev-parse HEAD)` después del commit local.
Usá el mismo checkout del laboratorio para ambos lados. Recalculá `par` con los
nuevos SHA y una raíz privada estable. Elegí una nueva identidad solo para un
experimento nuevo. Un checkout superficial necesita ambos commits locales.
`--repo` permite seleccionar el checkout que contiene los commits. Consultá
`node factory/evals/lab.mjs --help` para ver las opciones.

El proveedor predeterminado es simulado. Los dos motores, repositorios Git,
worktrees, checks y controles externos sí se ejecutan. El primer par comienza
con la base. Cada repetición invierte el orden del par anterior. Para repetir
una medición declaralo de antemano con `--repeat 2` (máximo 10). En CI,
`npm run test:factory` descubre [las pruebas](../../test/lab.test.js) y ejerce el
caso desde cero con dos commits locales de prueba. No requiere sesión ni tokens.

| Opción | Comportamiento esperado en las revisiones del ejemplo |
| --- | --- |
| `--fixture reference` | La solución de referencia pasa todos los controles. |
| `--fixture false-positive` | El check visible y el revisor pasan. La aceptación rechaza una colisión entre pares de claves opacas. |
| `--fixture repair --attempts 1` | El revisor pide cambios y se agota el presupuesto. |
| `--fixture repair --attempts 2` | La corrección usa el hallazgo recibido dentro de la misma ejecución. |

## Pareja con inferencia real

Revisá antes la cuota y el costo de tu sesión habitual de ChatGPT en Codex CLI.
La ejecución consume inferencia. Con `--live` se deshabilitan las repeticiones
y los fixtures. CI la rechaza. No hay login automático, claves de API ni
reemplazo por un simulador si el proveedor falla.

```sh
codex login status
real="$lab/real-$base-$candidato"
node factory/evals/lab.mjs --live --case reservas --attempts 1 --timeout 180 \
  --baseline "$base" --candidate "$candidato" --out "$real"
node factory/evals/lab.mjs --report "$real" --json
```

El ejemplo permite un plan, una implementación y una revisión por lado,
hasta seis invocaciones de Codex en total. `--attempts 2` autoriza hasta
diez para investigar correcciones. Es el valor predeterminado en simulación.
El límite de tiempo de Factory es por lado (máximo 300 segundos). La
preparación y el control externo se miden aparte del tiempo de Factory.
Estos límites acotan invocaciones y tiempo. El proveedor determina tokens,
reintentos internos de transporte y facturación.

Las tres etapas piden `gpt-6.2-sol`. El adaptador usa sesiones efímeras y
de solo lectura, sin configuración personal, memoria, shell, apps ni búsqueda.
Le entrega al modelo los prompts de Factory y los archivos visibles como
texto. El revisor recibe también la base. Solo se aceptan ediciones completas
en JSON de los archivos permitidos. La versión y el hash del CLI quedan
registrados. El modelo indica la selección solicitada al CLI. El laboratorio
no puede certificar el backend del proveedor. Esta prueba mide el recorrido
local de Factory con esa interfaz. Quedan fuera el manejo interactivo de
herramientas, el dashboard, los handoffs, la publicación y el merge.

Un `codex login status` positivo solo verifica la sesión guardada. El
adaptador conserva el `CODEX_HOME` habitual para la autenticación. En cada
invocación usa un directorio privado nuevo para `HOME`, temporales,
`sqlite_home` y `log_dir`. Los dos últimos se pasan por `-c` solo para ese
proceso. No modifica la configuración del usuario ni copia credenciales.

### Si el CLI termina sin entregar una respuesta

1. Conservá la reserva y consultá `--report "$real" --json`. En cada intento,
   `provider.returnedAt` y `exitCode` describen el proceso. `provider.turn`
   registra el último evento verificable del turno (`started`, `failed`,
   `completed` o `unconfirmed`). `session` identifica el hilo por hash. Un
   turno puede consumir tokens incluso si la ejecución termina con error.
2. Un aviso al crear alias en un directorio de solo lectura
   (`provider.aliasWarning`) también puede aparecer en un comando exitoso.
   Los motivos del adaptador son diagnósticos acotados. En los recibos
   anteriores a este campo el aviso podía causar `provider-filesystem`.
   Ni ese motivo ni la falta de tokens prueban que no hubo inferencia.
3. Contrastá el horario UTC y el modelo con el registro autorizado del
   proveedor. `codex doctor --network-only`, cuando esté disponible, verifica
   conectividad sin enviar una tarea. Un handshake fallido no determina el
   estado de una solicitud anterior. Mantené los diagnósticos en privado.
4. Si el resultado sigue incierto, detené la comparación. Solo después de
   aclarar el intento anterior, verificá una sesión normal autorizada y una
   ruta temporal escribible en cloud. Para un experimento nuevo elegí
   un directorio nuevo y dejá constancia de su relación con el anterior.
   No reutilices el ID ni relances la tarea reservada.

## Evidencia y recuperación

- `manifest.json` fija la tarea, los criterios, la semilla, el código del
  laboratorio, el entorno, el proveedor, el presupuesto, la memoria y los
  SHA de Crew. El motor de cada lado se copia desde blobs de Git, sin tomar
  cambios locales ni ejecutar hooks o filtros de checkout.
- Cada tarea tiene un ID, un `*.claim.json` escrito antes del despacho y un
  `<id>.json` con la fase, el árbol y digest del candidato, rondas, intentos,
  tiempos, sesiones y worktree identificados por hash, uso observado y
  aceptación. Cada prueba tiene un HOME y un directorio temporal nuevos.
  Los worktrees se eliminan al finalizar. No hay proyecto real ni remoto.
- `comparison.json` contiene los resultados por tarea, el total por lado y
  `delta` (candidata menos base). La aceptación exige que los checks, el
  veredicto y los bytes evaluados correspondan al mismo candidato. Los
  resultados sin datos son `null`. Un total incompleto sigue siendo desconocido.
  `duplicates` cuenta ejecuciones locales extra registradas por Factory.
- El directorio se reserva en forma exclusiva. Después de un corte,
  consultá `--report` sobre el mismo directorio. Relee los recibos sin
  ejecutar Git, modelos ni pruebas. Una reserva sin resultado queda
  `unconfirmed`. Ante evidencia incierta, conservá los archivos e investigá.
  No relances la tarea. Los hashes detectan daños y cruces accidentales.
  Los recibos permanecen bajo custodia del operador y carecen de firma.
- Salidas del comando — `0` si todos los casos fueron aceptados, `1` si hay
  un rechazo observado, `2` si la comparación quedó incompleta y `3` para
  uso inválido, reserva previa o evidencia inconsistente. La falta de
  observaciones humanas no invalida la medición técnica.

[El control externo](cases/reservas/check.mjs) conserva sus respuestas
esperadas fuera del worktree. Su [proceso Node](cases/reservas/probe.mjs)
ejecuta el módulo puro e intercala reservas sobre dos inventarios activos.
Una excepción al crear el inventario o reservar es una respuesta incorrecta.
Una interrupción del proceso sin resultados deja la medición incompleta.
El control contrasta reintentos, conflictos, stock, entradas inválidas y
aislamiento. Exige regresiones que fallen en la semilla y pasen con el
candidato. El control documental comprueba términos y códigos
de estado. No juzga la calidad del texto. Los límites de proceso y de Node
reducen la exposición. Para código hostil hace falta aislamiento del sistema
operativo. Usá un entorno descartable y sin proyectos o credenciales ajenos.

## Informes para revisión

```sh
node factory/evals/lab.mjs --report "$par" --export "$lab/informe"
```

Abrí **`report.html`** en el navegador. Es un informe autocontenido que
funciona en celular y escritorio sin JavaScript, servidor ni red. Incluye
el requerimiento, la aceptación, las dos revisiones, el estado del aprendizaje
y los controles por criterio. Desplegá cada lado para ver su huella de
evidencia. Los botones descargan los JSON integrados en el archivo.

La exportación también genera un resumen `report.md` y dos archivos técnicos
en el directorio nuevo. `receipts.json` registra cada ejecución,
sus intentos, veredictos y huellas de evidencia. `test-results.json` separa
la suite visible del servicio y cada criterio de aceptación externo. Las
sesiones están representadas por hashes. El texto de las lecciones, los
prompts, las respuestas, los paths locales y los logs quedan afuera.
La exportación compara `config.rubric` con el SHA-256 de los archivos del
caso. Si cambian los controles, conservá el informe original o usá el
checkout exacto que lo produjo. `--report` sin exportación permite leer
los recibos anteriores sin reinterpretarlos con los controles nuevos.

El [workflow de GitHub Actions](../../../.github/workflows/learning-lab.yml)
ejecuta una sola pareja con proveedor simulado para los PRs que cambian
Factory o el laboratorio. Usa los commits de base y head del evento.
El resumen del job muestra la síntesis y enlaza la descarga directa
`crew-lab-<run>-<intento>-<head>.html` y el ZIP técnico
`crew-lab-evidence-<run>-<intento>-<head>`. Ambos requieren acceso a GitHub
y caducan a los 30 días según la política del repositorio. Conservá la
síntesis, el SHA y los enlaces al run y a los artifacts en el PR.
Actualizalos en cada revisión. Cuando falle la
aceptación, la publicación de la evidencia conserva el estado fallido del job.
Las pruebas completas de Factory y del framework tienen sus propios checks.

### Publicar en la pestaña Artifacts de un PR

El workflow conserva permisos de lectura. Para una publicación autorizada,
una persona con acceso de escritura al PR puede usar la
[API de artifacts de GitHub](https://docs.github.com/en/rest/pulls/artifacts?apiVersion=2026-03-10).
Descargá el HTML de Actions y el ZIP de la misma ejecución. Verificá el
digest de cada descarga, el par de SHA en `receipts.json` y el HEAD del PR.
Publicá el HTML sin cambios como `embedded_html` con `commit_oid` igual al
SHA completo de la candidata y un nombre que incluya run, intento y HEAD.
Leé el artifact por número, comprobá que el commit y los bytes coincidan
y enlazalo en la descripción junto al resumen Markdown y los respaldos de
Actions. Identificá cada revisión por separado. Si la vista previa no está
disponible, usá la descarga directa. No hace falta habilitar permisos en CI.

## Memoria y observación

La memoria está apagada por defecto. Para otra pareja, el operador puede
proveer `--approved-memory "$archivo" --memory-sha256 "$digest"` con el
SHA-256 de los bytes exactos de un JSON revisado previamente. Requiere
`approved: true` y cadenas no vacías `approvedBy`, `evidence` y `lesson`.
La aprobación es una declaración del operador. Usá una lección saneada,
sin soluciones ni secretos. Solo `lesson` entra como contexto en ambos
lados, incluido el proveedor real si se habilita. El informe guarda el
digest. Ningún resultado entrena al siguiente intento de otro par. Mantené
separados los experimentos con y sin memoria y los reales y simulados.

Como en el [piloto pareado](../../../tests/fixtures/paired-pilot.mjs),
un observador debe cubrir todos los canales durante cada ejecución.
Copiá `runId` y `through` del informe para vincular su observación con ese
recibo exacto. Excluí el pedido inicial y la evaluación posterior.
`kind` admite `approval`, `assistance` o `consultation`. Marcá si la
intervención era evitable y si hubo un rescate. Solo declarando cobertura
completa y una lista vacía se observa cero. Este ejemplo usa datos ficticios.

```json
[{
  "runId": "ID_DE_LA_EJECUCION",
  "through": "SHA256_DEL_RECIBO",
  "coverage": "complete",
  "interventions": [
    {"kind": "assistance", "seconds": 20, "avoidable": true, "rescue": true}
  ]
}]
```

```sh
node factory/evals/lab.mjs --report "$par" --observations "$lab/observaciones.json" --json
```

La hipótesis es reducir un 30 % las intervenciones evitables sin perder
calidad y con cero duplicados. Para evaluarla hacen falta varias entregas
comparables, observación completa y una base positiva. Una pareja o un
fixture no demuestran una mejora. No se activa ninguna regla de adopción.

## Extender el laboratorio

Agregá un directorio en `cases/` con el contrato de [evals](../README.md),
`expect` igual a `review`, una `seed/` plana, `reference.patch` y un
`check.mjs` confiable que exporte `grade(files)` y devuelva resultados
booleanos por criterio. En `case.json`, escribí `headline` y `request` para
el informe. Cada clave de `acceptance` describe un criterio que debe
devolver `grade`. Los checks visibles invocan `node` sobre archivos
fijos de la semilla. Para los dos controles negativos incluí `negative.patch`
sobre la referencia y un `finding` del revisor. Fijá el SHA con la receta de
`prepare` en [isolation.mjs](isolation.mjs) y probá los controles antes de
incorporar el caso. La semilla usa un commit sintético reproducible y se
mantiene separada de los casos históricos de Crew.

El diseño toma la idea de especificar tarea, base y criterios del
[Open Factory Spec de Warp v0.2.0](https://github.com/warpdotdev/open-factory-spec/blob/131a6e04ef01c287967a0470a55a9cf48b05b907/SPEC.md).
Mantiene el contrato nativo de Factory y las convenciones de
[observación de Crew](../../../docs/self-management.md). Aporta motivos y
pruebas para investigar bloqueos como [#155](https://github.com/fyso-dev/crew-framework/issues/155)
y rondas de revisión como [#159](https://github.com/fyso-dev/crew-framework/issues/159).
El facilitador y la convergencia sobre un PR real siguen requiriendo validación propia.
