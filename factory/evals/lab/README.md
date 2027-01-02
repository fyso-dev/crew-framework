# Laboratorio de aprendizaje de Crew

## Operador global de Crew

Desde la raíz de este checkout, prepará un proyecto nuevo de inventario.
El comando genera el protocolo y el verificador, inicializa el proyecto
y muestra su ruta sin abrir el navegador ni llamar a Claude.

```sh
node factory/evals/lab.mjs --operator --provider claude \
  --requirement inventario-completo --delivery commit
```

Para una corrida real, agregá `--live`. El laboratorio abre la interfaz
habitual de Crew en **Sesiones**, envía un solo pedido al operador global y
comprueba el commit local y los 16 controles externos de aceptación.
Con estas opciones el operador solo puede leer y usar herramientas de Crew.
Factory ejecuta los controles en tu equipo. Usá un checkout de confianza.
Consultá la [guía de ejecución](inventory/README.md#probar-t01-con-el-operador-global)
para preparar el navegador y revisar el informe privado con la entrega,
las validaciones y las herramientas observadas por rol.

Para [evaluar varias tareas y ver el PR en Gitea](inventory/README.md#varias-tareas-y-pr-local),
sumá `--min-tasks 2 --chain --gitea /ruta/a/gitea`. Cada prueba usa su propio
repositorio. Con `--gitea-home /ruta/privada` varias pruebas comparten la
instancia local. El PR queda abierto salvo que
pidas `--merge-if-valid` y pase la segunda verificación del mismo commit.
Al agregar `--pr-per-task` a esa combinación, cada flujo de Crew abre,
valida e integra su PR antes de iniciar la tarea siguiente.

## Ejecutar variantes en bloque

Prepará un manifiesto privado con las variantes en el orden en que querés
ejecutarlas. Usá comandos de confianza y rutas absolutas para los scripts.

```json
{
  "version": 1,
  "variants": [
    {
      "id": "sin-memoria",
      "exec": ["node", "/ruta/ejecutar.mjs", "--memory", "off"],
      "evaluate": ["node", "/ruta/evaluar.mjs"]
    },
    {
      "id": "con-memoria",
      "exec": ["node", "/ruta/ejecutar.mjs", "--memory", "on"],
      "evaluate": ["node", "/ruta/evaluar.mjs"]
    }
  ]
}
```

```sh
node factory/evals/lab/block.mjs --manifest "$manifiesto" --out "$salida"
```

Cada comando se ejecuta en el directorio privado de su variante. El runner
termina todas las ejecuciones antes de iniciar la evaluación. Cada evaluación
es opcional y solo se ejecuta si su variante terminó con código cero. Los
logs y recibos quedan en cada directorio y el resultado del bloque queda en
`block.json`. Los flujos que abren o integran PR siguen aplicando sus propios
controles durante la ejecución.

## Suite de inventario

La [suite de seis sesiones](inventory/README.md#suite-de-seis-sesiones) usa
un proyecto nuevo y una revisión local del motor. La cuarta tarea se
ejecuta dos veces con la misma consigna y el mismo código inicial. Solo
una de las dos sesiones recupera la lección anterior. Esta prueba simula
al proveedor y permite observar los avances en Crew.

```sh
node factory/evals/lab.mjs --suite inventario --revision "$(git rev-parse HEAD)" \
  --fixture reference --ui --out "$(mktemp -d)/inventario"
```

## Comparar dos revisiones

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
| `--fixture invalid-input` | La aceptación rechaza una cantidad fuera del rango seguro. El recibo identifica el paso 6. |
| `--fixture repair --attempts 1` | El revisor pide cambios y se agota el presupuesto. |
| `--fixture repair --attempts 2` | La corrección usa el hallazgo recibido dentro de la misma ejecución. |

### Diagnosticar entradas inválidas

En el [piloto real 53070217142](https://github.com/fyso-dev/crew-framework/pull/201/artifacts/2)
las dos soluciones pasaron el control visible y la revisión, pero fallaron en
`invalid-input`. Ese resultado agrupa diez solicitudes inválidas y una reserva
válida que comprueba el estado posterior. Los recibos originales no permiten
identificar el paso. Esta simulación reproduce **uno de los defectos posibles**
y usa los mismos dos motores del ejemplo. No reconstruye las respuestas reales.

```sh
raiz=$(mktemp -d)
node factory/evals/lab.mjs --baseline "$base" --candidate "$candidato" \
  --fixture invalid-input --attempts 1 --out "$raiz/par"
node factory/evals/lab.mjs --report "$raiz/par" --export "$raiz/informe"
```

Ambos comandos devuelven 1 por el rechazo previsto. El primero ejecuta cada
lado una vez. El segundo lee los recibos existentes. Abrí `informe/report.html`
o buscá `tests[].inputFailure` en `informe/test-results.json`. La cantidad no
es un entero seguro y el servicio de prueba devuelve un código inesperado en
el paso 6. Los controles externos, la semilla y el umbral de aceptación son
los mismos que en la prueba positiva.

El evaluador registra el primer desvío del grupo durante la misma evaluación.
El número de paso comienza en uno. La categoría indica una respuesta no
utilizable (`unusable`), un código (`status`), formato (`shape`) o saldo
(`balance`) inesperado. Una excepción y una respuesta nula pueden producir
el mismo síntoma. Los detalles se limitan al paso y la categoría, sin copiar
entradas, respuestas ni excepciones. Si falta evidencia, el dato queda en
`null`. Este detalle no cambia el resultado ni inicia una corrección.

La huella del evaluador cambia al incorporar el diagnóstico. Conservá el
checkout original para exportar ensayos de otra versión. Una consulta con
`--report` no ejecuta el servicio ni completa información que falte en un
recibo anterior.

## Chat Completions offline

Para probar el protocolo de texto y JSON con respuestas programadas, en Linux con
Docker local y ambas revisiones del ejemplo disponibles, corré lo siguiente
desde la raíz de Crew. No agregues claves. Cada prueba tiene su propia reserva.

```sh
salida=$(mktemp -d)
node factory/evals/chat.mjs --offline "$salida/control"
node factory/evals/lab.mjs --report "$salida/control" --export "$salida/informe"
node factory/evals/chat.mjs --offline "$salida/defecto" --fixture false-positive
node factory/evals/lab.mjs --report "$salida/defecto" --export "$salida/rechazo"
node factory/evals/chat.mjs --offline "$salida/exceso" --fixture oversized-review
node factory/evals/lab.mjs --report "$salida/exceso" --export "$salida/corte"
```

El control devuelve 0. En el segundo ejemplo, tanto la ejecución como la
consulta devuelven 1 por diseño. Buscá `opaque-pairs` en los resultados y abrí
`report.html`. El defecto pasa el check visible y la revisión programada. El
control externo detecta que dos combinaciones de cliente y clave colisionan.
El tercer ejemplo devuelve 2 por diseño. La revisión supera 7.600 bytes y
se detiene antes del envío. Verificá `api[3].dispatch` en `receipts.json`.
Debe decir `pre-dispatch`, con motivo `size-limit`, tamaños en bytes y sin
consumo atribuido a esa etapa. La candidata queda sin iniciar. Conservá
siempre el directorio de un corte. La opción `--help` describe la entrada
disponible. No hay selector de URL, cuenta o modelo.

El control positivo incluye regresiones con comillas, caracteres multibyte
y formato legible. Reproduce el problema de tamaño del
[primer piloto](https://github.com/fyso-dev/crew-framework/actions/runs/53061104300)
con un ejemplo sintético. El tamaño exacto de aquella respuesta quedó sin
registrar. En el [segundo piloto](https://github.com/fyso-dev/crew-framework/actions/runs/53065626370)
los recibos de ambos runners registraron 6.923 bytes y un corte local a los
6.200. El control actual reproduce los 6.923 bytes con un caso adicional
de cantidad ausente. No conserva el texto generado en los pilotos.
Ambos lados usan la misma tarea, semilla y evaluador.

El adaptador local interpreta solicitudes Chat Completions y respuestas de
texto o JSON con una sola opción. Un intercambio inicial y hasta tres por
lado ejercitan el protocolo con datos sintéticos. El plan y los archivos
deben coincidir con las huellas que entrega Factory en la siguiente etapa.
El proceso que adapta eventos para Factory se llama `codex` sólo por el
protocolo que hablan estas revisiones. Todas las respuestas se programan
localmente. Este ensayo no mide modelos, tokens, facturación ni cuota.

Se usa una imagen local común que se arma con Node, Git, `ps` y sus bibliotecas
del sistema, sin descargas. Cada motor corre en su propio contenedor sin red
ni montajes del host, como usuario sin privilegios, con raíz de solo lectura
y un directorio temporal descartable. El informe identifica los motores,
la imagen y la huella del laboratorio. El SHA del laboratorio queda sin dato
si hay cambios locales.

Como control separado, fuera de los tiempos de entrega, el monitor de alcance
ve un archivo temporal durante una sola lectura y otro que permanece. La
base `687cb065` bloquea ambos. La candidata `feceb246` admite el primero tras
el cambio de nombre y sigue bloqueando el segundo. Las revisiones sucesivas de
PR que también cambiaron entre esos commits quedan fuera del caso. El control
no demuestra una reducción de intervenciones.

## Una corrección dentro del mismo run

Este ejercicio usa un solo motor, `feceb2463c18e4dcf027e5c4273226e10511d65d`.
Mantiene la [tarea](cases/reservas/case.json), la semilla limpia
`68b8851dc9e89c0fc1b331eec5032e9e0dd89354`, los siete criterios y la memoria
apagada. El experimento tiene una identidad nueva, sin base ni delta A/B.
Los recibos del [piloto anterior](https://github.com/fyso-dev/crew-framework/pull/201/artifacts/2)
siguen indicando una falla en `invalid-input` de causa específica desconocida.

### Qué se mide

En el recorrido pareado, la aceptación se ejecuta después de que el comando
`crew run` devuelve la entrega. En ese momento se perdió la oportunidad de
darle el hallazgo al worker dentro del mismo run. Para esta prueba, el
adaptador del laboratorio evalúa el primer candidato **durante** la revisión
de Factory. Usa la transición nativa `changes-requested`. No modifica el
motor, reabre estados terminados ni crea otro plan o worktree.

1. Después del plan, el primer turno de trabajo instala un [candidato
   sintético fijo](chat/control.mjs) con un defecto deliberado. La cantidad
   entera fuera de rango llega al control de stock. La versión está fijada
   por huella y es independiente de la solución de referencia. Ese turno es
   preparación del experimento, sin inferencia.
2. Factory ejecuta la suite visible. En la primera revisión, el
   [control externo](cases/reservas/check.mjs) debe comprobar los seis aciertos
   y el fallo específico de estado del paso 6. Sin esa evidencia exacta, la
   corrección no se envía. El número de paso describe solo este caso controlado.
   La revisión devuelve un único hallazgo sobre la validación de cantidades.
   No transmite entradas del examen, trazas, código del evaluador ni el parche.
3. Factory entrega el hallazgo al segundo turno de trabajo en el mismo
   worktree. Se comprueban la identidad del run, árbol, plan, hallazgo y
   archivos. El proveedor reconstruye la consulta desde datos conocidos.
   Sólo acepta un módulo completo `service.mjs`. Los tests y la documentación
   del primer candidato quedan fijos. Ningún prompt, ruta o texto libre del
   contenedor va al proveedor.
4. La suite visible vuelve a ejecutarse. Una sesión independiente revisa el
   contrato, el módulo original y los tres archivos finales. Si aprueba,
   se vuelven a aplicar los siete controles externos en procesos nuevos.
   Para aceptar, el candidato debe haber cambiado desde el rechazo, coincidir
   con el revisado y pasar todos los controles. Agotar el único intento de
   reparación conserva el rechazo. Un resultado incierto requiere conciliar
   reservas, nunca repetir automáticamente el envío.

El recibo distingue cinco turnos de Factory y hasta cuatro llamadas remotas.
Las etapas locales tienen identificadores de protocolo, sin atribuirles uso
de IA. `operatorEvents` cuenta eventos de operador dentro del único run
automático con dos lanzamientos, sin instrucciones adicionales. La cobertura
de asistencia por otros canales y los costos monetarios quedan sin dato
salvo comprobante. Un resultado positivo sólo acredita esta corrección
controlada. Aprender de una lección aprobada requiere un experimento separado.

### Ejecución local sin credenciales

```sh
salida=$(mktemp -d)
node factory/evals/chat.mjs --offline "$salida/unico" --recovery
node factory/evals/lab.mjs --report "$salida/unico" --export "$salida/informe"
```

Abrí `informe/report.html`. Las respuestas son programadas. El resultado
esperado es un rechazo inicial 6/7 y una aceptación 7/7. Para verificar
rechazos con directorios nuevos, agregá a la primera orden de Node
`--fixture still-invalid`, `--fixture bad-check` o `--fixture review-blocked`.
Deben terminar con código 1 por falla externa, falla visible o pedido de
cambios, respectivamente. El reporte sólo lee la reserva. El ejercicio guarda
`recovery.json`, los dos candidatos por huella y los resultados por criterio.
`--report` y `--export` funcionan también ante una reserva sin cierre. El
código 2 indica incertidumbre y el 3 impide reutilizar un directorio.

### Despacho real de una sola corrección

Seguí los controles del [piloto manual](#antes-de-lanzar), con
**exercise = recovery**. Confirmá Free y disponibilidad exclusiva para el
mismo modelo `openai/gpt-oss-120b`, al menos **4 solicitudes y 20.120 tokens**
del día, 8.000 tokens/minuto y los intentos anteriores conciliados.
La reserva incluye prueba inicial, plan, corrección y revisión final.
Son `736 + 4.352 + 7.424 + 7.608`. Se conserva la configuración del proveedor
y el límite de 480 s. Cuatro solicitudes separadas por al menos 61 s ocupan
como mínimo 183 s desde el primer inicio hasta el último. No hay reenvíos.
Si no pasa el check visible final, el cuarto intercambio confirma la omisión
sin inferencia ni aprobación. La consulta repetida de una descarga vacía
sigue acotada a la misma posición del canal.

El selector predeterminado `pair` usa el presupuesto mayor de dos motores.
No alternes proveedor, modo ni memoria al recuperar una descarga. El resumen
de Actions identifica los archivos de esta prueba con `-recovery-`. La CI
del PR usa únicamente respuestas programadas en ambos recorridos.
Los [headers de Groq](https://console.groq.com/docs/rate-limits) indican
solicitudes restantes del día y tokens restantes del minuto. El saldo de
tokens del día se verifica por separado en la organización. No lo deduzcas
de un reinicio por minuto ni atribuyas costo cero por el plan nominal.

## Piloto manual con Groq

El [workflow](../../../.github/workflows/groq-lab.yml) corre una prueba inicial
de inferencia y, si pasa, un único par de motores con `exercise = pair`, la
[corrección de un candidato controlado](#una-corrección-dentro-del-mismo-run)
con `exercise = recovery` o el [par de memoria](learning/README.md)
con `exercise = learning`. Requiere
revisión e integración previa del workflow y sus dependencias en `main`.
[GitHub sólo permite el despacho manual de workflows en la rama predeterminada](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow).
Mientras el cambio esté en un PR, el ensayo de Actions usa respuestas programadas.
El estado verde de ese ensayo deja sin verificar el acceso al proveedor real.

### Antes de lanzar

1. Con la cuenta responsable de la clave de Actions `GROQ_API_KEY`, comprobá en
   [Billing](https://console.groq.com/settings/organization/billing) que la
   organización del proyecto está en **Free** y que el proyecto permite
   [`openai/gpt-oss-120b`](https://console.groq.com/docs/model/openai/gpt-oss-120b).
   No pegues claves en inputs, comentarios ni archivos del laboratorio.
   Si el plan es de pago o no podés verificarlo, detenete.
2. En [Limits](https://console.groq.com/settings/organization/limits) y el consumo
   del proyecto verificá la [cuota vigente](https://console.groq.com/docs/rate-limits).
   La referencia Free para este modelo es 10 solicitudes por minuto, 100 por día,
   8.000 tokens por minuto y 200.000 por día. Puede variar por cuenta.
   Para cualquiera de los dos tipos de par, dejá margen para siete solicitudes y 39.504 tokens del día.
   Para una corrección, reservá cuatro solicitudes y 20.120 tokens. Dejá una ventana
   de un minuto libre antes de arrancar. Evitá uso concurrente de esa cuota.
3. Conciliá intentos previos del piloto con los recibos de Actions y el registro
   del proveedor. Si falta una respuesta o hay una reserva sin cerrar, investigá
   antes de lanzar otro par. Verificá por separado el presupuesto de Actions.
4. Confirmá que el SHA completo de `main` coincide con el código revisado,
   incluidos el workflow, las acciones locales y el adaptador. En **Actions →
   Crew Groq lab → Run workflow** elegí `main` y el `exercise` revisado. Cargá `trusted_sha` con ese
   SHA de 40 caracteres, `free_plan` con `GROQ_FREE_CONFIRMED` y `quota` con
   `QUOTA_AND_HISTORY_VERIFIED`. Para `learning`, antes de enviar completá también
   [el número del par, la hora y la reserva verificada](learning/README.md#antes-de-la-inferencia).
   Omití el saldo de la cuenta.
   Enviá una sola vez y guardá el ID del run.
   El workflow rechaza un reintento del mismo run. Un nuevo despacho manual
   crea una identidad nueva. La persona que lo autoriza debe revisar el historial.

### Alcance y presupuesto fijos

La semilla es `68b8851dc9e89c0fc1b331eec5032e9e0dd89354`. Los dos commits
completos son los del ejemplo inicial. El [cambio de motor](https://github.com/fyso-dev/crew-framework/compare/687cb065b773d5f1cdc0ad3dc6f06fc4b24c11e3...feceb2463c18e4dcf027e5c4273226e10511d65d)
incluye el monitor de alcance. El par del PR que compara base y head puede
tener motores idénticos y se informa por separado. Las dos revisiones históricas
reciben la misma imagen, criterios, configuración y presupuesto, sin memoria ni
contexto del otro lado. La posición de la base es fija y la muestra es de un caso.

| Etapa | Límite de texto entrante en bytes UTF-8 | Máximo de tokens de salida |
| --- | ---: | ---: |
| Prueba inicial, una vez | 96 | 128 |
| Plan, por motor | 3.072 | 768 |
| Implementación, por motor | 4.608 | 2.304 |
| Revisión, por motor | 7.600 | 896 |

Antes de enviar se presupuesta un token por byte de texto variable y se reservan
512 tokens para el formato del chat. Con la salida completa, incluido el
razonamiento, son hasta 736, 4.352, 7.424 y 7.608 tokens respectivamente.
La prueba inicial y los dos lados suman como máximo
`736 + 2 × (4.352 + 7.424 + 7.608) = 39.504` tokens reservados. El adaptador
verifica la suma antes de cada envío y publica `config.reservationTokens`.
El techo genérico de 46.848 sigue como protección adicional. Los límites
de salida de cada etapa se mantienen. La estimación es conservadora. El
adaptador verifica luego el uso declarado y se detiene si excede la reserva.

El revisor recibe el contrato completo, el módulo original y los tres
archivos de la solución sin recortes. Se omiten el README inicial y la lista
vacía de regresiones de la semilla. El adaptador mide el mensaje en UTF-8
después de serializarlo. Los bytes de comillas y saltos de línea escapados
cuentan para el límite. Los primeros 2.059 bytes de la revisión son constantes
y terminan en la palabra `stock` del módulo original, antes de un espacio.
La huella SHA-256 y el separador se verifican antes del envío. Si cambian,
el piloto se detiene. Se reservan 659 tokens para ese prefijo. Los 5.541 bytes
restantes reciben un token por byte, incluidos todos los archivos entregados.
El máximo sigue en `659 + 5.541 + 512 + 896 = 7.608`. Para los 6.923 bytes
del segundo piloto la reserva sería de 6.931 tokens. El consumo se obtiene
solo del recibo del proveedor. Los manifiestos anteriores conservan sus límites.

#### Comprobar el prefijo sin inferencia

[GPT-OSS](https://github.com/openai/gpt-oss/blob/main/gpt_oss/tokenizer.py)
usa los rangos de `o200k_base` para texto ordinario. El prefijo fijo da 436
tokens. Incluso contando un token por byte en cada fragmento que no tenga
entrada propia en el vocabulario, la cota da 593. El margen adicional de 66
tokens es independiente de los 512 para el formato. Si cambiás el modelo,
el texto o la segmentación, recalculá y revisá la cota antes de habilitarlo.

Para reproducir la cota desde la raíz, usá una copia local del
[vocabulario de referencia](https://github.com/openai/tiktoken/blob/main/tiktoken_ext/openai_public.py)
en `o200k_base.tiktoken`. El cálculo siguiente se limita al prefijo ASCII.
El piloto y la CI no descargan ni ejecutan tokenizadores.

```sh
node --input-type=module <<'JS'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { hash, limits, requestFor } from './factory/evals/lab/chat/policy.mjs'
const ranks = readFileSync('o200k_base.tiktoken')
assert.equal(hash(ranks), '446a9538cb6c348e3516120d7c08b09f57c36495e2acfffe59a5bf8b0cfb1a2d')
const words = new Set(ranks.toString().trim().split('\n').map(row => row.split(' ')[0]))
const content = requestFor('review', { edits: {} }).messages[0].content
const prefix = content.slice(0, limits.reviewPrefix.bytes)
assert.equal(Buffer.byteLength(prefix), prefix.length)
assert.equal(hash(prefix), limits.reviewPrefix.sha256)
const parts = prefix.match(/[^\r\na-zA-Z0-9]?[A-Z]*[a-z]+|[^\r\na-zA-Z0-9]?[A-Z]+[a-z]*|[0-9]{1,3}| ?[^\sa-zA-Z0-9]+[\r\n/]*|\s*[\r\n]+|\s+(?!\S)|\s+/g)
assert.equal(parts.join(''), prefix)
const bound = parts.reduce((n, s) => n + (words.has(Buffer.from(s).toString('base64')) ? 1 : s.length), 0)
assert.equal(bound, 593)
assert.ok(bound <= limits.reviewPrefix.tokens)
console.log(bound)
JS
```

El proveedor envía únicamente los datos sintéticos fijados por huella y las
respuestas previas necesarias del mismo lado a
[Chat Completions](https://console.groq.com/docs/api-reference).
Usa esfuerzo bajo, temperatura 0,1, semilla 188, respuesta de texto para el plan
y JSON para los cambios y la revisión. La semilla no garantiza texto idéntico.
Sin herramientas, redirecciones, proveedor alternativo ni reintentos.
Se separan los inicios de solicitudes al menos 61 s y se limita cada respuesta
a 30 s y 64 KiB. Factory tiene 480 s por motor, un intento y tres llamadas como
máximo. Los jobs del proveedor y Factory tienen 21 minutos cada uno.
De la primera a la séptima solicitud transcurren al menos 366 s. Del plan a
la revisión de un motor hay al menos 122 s. El plazo por lado contempla además
la pausa desde la última solicitud anterior, tres respuestas y el intercambio
entre jobs. `quotaWaitMs` mide la espera impuesta por el adaptador y `networkMs`
la consulta al proveedor. `withoutQuotaWaitMs` descuenta sólo la pausa programada.
Incluye el traslado de mensajes por Actions y la evaluación. Los tres campos
quedan sin dato en la simulación.

Se exige una respuesta `OK`, el modelo solicitado, uso verificable y cabeceras
de cuota compatibles. Se corta ante errores, cuota insuficiente, resultado
ambiguo o uso superior a 768 tokens iniciales o 7.680 por etapa. Estos últimos
topes se verifican **al recibir el consumo**. El límite de bytes acota la entrada
antes del envío. Un corte posterior no anula un consumo ya ocurrido. La prueba
inicial es una llamada real y se cuenta aparte de cada entrega. Los importes
siguen sin dato hasta cotejar facturación. Las cabeceras no prueban el plan
Free, la cuota diaria de tokens ni un costo de cero.

### Separación de procesos y recuperación

Un control local sin clave precede a los dos jobs. Sólo el paso del adaptador en
`provider` recibe la clave. Ese runner verifica la semilla y arma las solicitudes
sin leer el repositorio del candidato. En otro runner, `factory` ejecuta
`chat.mjs --actions` sin clave. Usa contenedores desechables sin red, montajes
del host ni privilegios, con raíz de solo lectura, memoria de 768 MiB y tope de
128 procesos. Si Docker no confirma esos controles, no pide la prueba inicial.
Cada motor llama a un adaptador local que habla el protocolo de eventos de
`codex` que exigen esas versiones de Factory. No se invoca el CLI real de Codex.
Factory gobierna el plan, el trabajo, los checks y la revisión. El revisor usa
otra solicitud del mismo modelo. La aceptación independiente la decide el código.

Los dos jobs intercambian artefactos `tmp-…bin` del mismo run, con un día de
retención. El saludo inicial contiene una clave pública efímera y la huella del
manifiesto. Los mensajes posteriores usan X25519, HKDF y AES-GCM, ligados al run,
intento, SHA, emisor y posición. El proveedor acepta sólo la etapa prevista y
huellas de sus propias respuestas. Esperar un artefacto no repite la inferencia.
Si falla el check visible, ese lado omite la revisión sin gastar otra solicitud.

Actions puede listar un artefacto y devolver un error al descargar ese mismo
ID. Si no dejó ningún archivo, el laboratorio vuelve a leer la misma etapa
dentro del límite existente de siete consultas. No vuelve a enviar el pedido
ni a iniciar el servicio. Si la descarga falló y dejó datos, falta el resultado
de la acción o se agotaron las consultas, se detiene. Solo una descarga
exitosa con un único archivo puede entregar la respuesta. No se sobrescribe
una respuesta anterior. La comprobación de integridad sigue siendo obligatoria.

Desde el resumen del run abrí el HTML y descargá el ZIP con `receipts.json`,
`test-results.json` y `report.md`. Compará la huella `manifest` y cada reserva con
el archivo `crew-groq-provider-…` del otro runner. `api-status.json` informa
el estado del intercambio. Que falte el recibo final no demuestra que no hubo
consumo. Una reserva corresponde a una etapa. Si ambos registros coinciden
en `dispatch: "pre-dispatch"`, el armado del mensaje se detuvo localmente.
El recibo contiene `inputBytes` y `limitBytes`. Un `size-limit` al recibir
una respuesta puede haber consumido tokens. Si falta confirmación del
proveedor, tratá el resultado como incierto. Conservá los archivos antes
de que expiren a los 14 días. Ante un
corte, cotejá horarios UTC, tokens y respuestas con los registros de Groq antes
de decidir. Tiempo de runners y almacenamiento de Actions se controlan aparte.

## Respaldo manual con Workers AI

La [guía de conexión](standby/README.md) describe el control de catálogo de
solo lectura, el recibo y los límites de una prueba mínima opcional. El
control tiene su propio workflow manual en `main` y secretos separados.
No cambia el proveedor de una pareja en curso. Para evaluar otra conexión
en Factory hace falta un experimento nuevo, con la misma configuración
en ambos lados y la aceptación externa intacta.

## Pareja local con Codex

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

## Ensayo del plan de Claude sin inferencia

¿Llega la misma [lección](learning/lesson.json) solo al plan del brazo
`on`? Desde la raíz de un checkout completo con el motor
`feceb2463c18e4dcf027e5c4273226e10511d65d` disponible, ejecutá lo siguiente.
No hace falta instalar Claude ni iniciar sesión.

```sh
serie=$(mktemp -d)
npm --prefix factory run --silent lab -- --claude-learning 1 --out "$serie/referencia"
node factory/evals/lab.mjs --report "$serie/referencia" --export "$serie/informe"
npm --prefix factory run --silent lab -- --claude-learning 2 --fixture holdout-miss --out "$serie/defecto"
node factory/evals/lab.mjs --report "$serie/defecto" --export "$serie/rechazo"
```

Abrí los dos `report.html`. La referencia debe pasar 7/7 controles y 4/4
variantes en ambos lados. Los dos últimos comandos devuelven 1 por diseño.
La entrega defectuosa pasa los siete controles originales y falla una variante
reservada. Para comprobar también un rechazo original, usá `--fixture false-positive`
en un directorio nuevo. Cada invocación reserva un par y rechaza reutilizar
su directorio. Ante un corte conservá los recibos y consultá `--report`.

Factory ejecuta el requerimiento de reservas desde la misma semilla por lado.
Los pares 1 y 3 usan el orden `off-on`, los pares 2 y 4 usan `on-off`.
Cada ejecución crea un repositorio, un worktree y sesiones de prueba propios.
El adaptador arma los argumentos y la entrada de Claude Code. Sustituye el
identificador aleatorio de la tarea por un nombre fijo solo en el mensaje.
Conserva el identificador real en Factory. El único agregado es el texto
fijado por SHA-256 al final del mensaje del planner `on`. El plan resultante
llega al implementador por el flujo normal. El revisor recibe el candidato
y su base. Las respuestas esperadas quedan en el evaluador externo.

El protocolo `claude-planner-rehearsal/1` fija Sonnet con esfuerzo medio para
plan e implementación y Opus con esfuerzo alto para revisión. Cada lado tiene
un intento, hasta tres turnos y 180 segundos de Factory, sin escalado.
El comando prepara esos mensajes y sustituye al proveedor por respuestas
programadas. Los recibos permiten comparar las huellas de argumentos y entrada
por etapa sin publicar mensajes. En este control los planes devueltos y las
ediciones son iguales. Por eso deben coincidir las huellas del implementador
y el revisor. Con IA podrían cambiar como consecuencia del plan.

### Qué falta para medir aprendizaje

Estos controles offline admiten ensayos independientes en cualquier orden.
No cuentan como pares reales. La aprobación delegada de Ari, la reserva y el
[registro de Groq](learning/registration.json) conservan su alcance original.
El comando rechaza `--live` antes de consultar la CLI o sus credenciales.
No uses `--approved-memory` para sustituirlo porque reparte el mismo contexto
entre ambos lados. Dos entregas aprobadas con ese comparador no aíslan el
efecto de una lección.

Antes de habilitar inferencia en un estudio separado, registrá el alcance
autorizado de la lección, la revisión confiable del adaptador y el orden
consecutivo de los pares, incluidas reservas incompletas. Verificá en un
entorno aislado la versión y huella de Claude Code, la ausencia de memoria
ambiental y configuración que cambie modelos o habilite herramientas, y una
sesión de Claude.ai de primera parte. Verificá también que toda la pareja
esté cubierta por la suscripción, con cuatro turnos de Sonnet y dos de Opus,
sin uso extra, créditos pagos ni otro consumo concurrente. El estado de
sesión y la estimación en USD de la CLI no acreditan esa cobertura.
Al medir, exigí que coincidan las versiones efectivas de cada modelo por
rol y conservá las intervenciones no observadas como desconocidas.

## Pareja local con Claude Code y vista de Crew

La ejecución real usa la suscripción local de Claude.ai detectada por
`claude auth status --json`. Iniciá sesión antes de lanzar el laboratorio. No
usa una clave de API. Cada lado admite un intento por defecto. El plan y la
implementación usan Sonnet con esfuerzo medio y la revisión usa Opus con
esfuerzo alto. Son hasta seis llamadas para el par. El costo de Claude CLI se
registra como estimación del uso de la suscripción y no acredita un importe de
facturación.

```sh
claude auth status
real="$lab/claude-$base-$candidato"
node factory/evals/lab.mjs --live --provider claude --ui --case reservas \
  --attempts 1 --timeout 180 --baseline "$base" --candidate "$candidato" --out "$real"
```

`--ui` abre la vista habitual de Crew. Cada lado del par recibe un ticket
distinto, con la cronología de Factory y conversaciones separadas por etapa.
La vista informa proveedor, modelo, progreso y aceptación, pero no incluye el
texto de las respuestas privadas del modelo. Se puede usar `--ui` sin `--live`,
en ese caso se observan respuestas simuladas sin inferencia.

La vista escucha únicamente en `127.0.0.1` y es de solo lectura. El feed
`progress.jsonl` queda en el directorio privado del experimento. Al finalizar
se escribe el informe persistente en `$real/informe/report.html`; Crew sigue
sirviéndolo durante 30 minutos después de terminar la ejecución. Conservá el
directorio para consultar el informe más tarde o exportarlo:

```sh
node factory/evals/lab.mjs --report "$real" --export "$lab/informe-claude"
```

El informe saneado muestra los modelos configurados por etapa y el modelo
informado en cada recibo. La revisión independiente y los controles externos
siguen determinando la aceptación.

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
  `delta` (candidata menos base) en una comparación de revisiones. En un par de
  memoria guarda `learning` y los resultados por condición en el orden previsto.
  La aceptación exige que los checks, el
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
compara una vez la base y el head del PR con proveedor simulado. Por separado,
ensaya el par histórico, la recuperación y el primer par de memoria con dos
runners por ejercicio. Los tres intercambios usan respuestas programadas.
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

El [estudio registrado](learning/README.md) usa
`chat.mjs --offline "$salida" --learning 1` para su control técnico.
El [ensayo de Claude](#ensayo-del-plan-de-claude-sin-inferencia) prepara
la misma lección restringida en otro protocolo exclusivamente offline.
Ambos la limitan al plan del brazo `on`. Para comparar revisiones,
`lab.mjs --approved-memory` requiere una lección de alcance compartido.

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

## Markdown memory experiment

Run `node factory/evals/lab/markdown-memory.mjs` from the repository root with
QMD 2.9 or later on PATH. The exercise creates two temporary projects and
checks task visibility, both promotion steps, expiry, archive exclusion and
project isolation with real QMD keyword search. See the
[Markdown memory guide](../../../docs/markdown-memory.md) for the pilot CLI.
