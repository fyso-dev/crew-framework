# Laboratorio de inventario

Para darle un pedido a Claude desde la interfaz habitual de Crew, usá
[el operador global](#probar-t01-con-el-operador-global). Podés pedir el
primer ticket o el proyecto completo en una sola entrega. Para
comparar cómo resuelve el mismo pedido con y sin una lección previa, usá
la suite de seis sesiones.

## Suite de seis sesiones

La [extensión de pedidos](order-extension.md) define el siguiente ensayo,
con migración de datos, asignación por lote, operaciones concurrentes
y una comparación controlada con y sin memoria.

El proyecto empieza **desde cero**. T01 recibe solo la premisa, el protocolo
y un verificador fijo. Arranca sin implementación, README, historial de
trabajo, datos ni recuerdos. La revisión local elegida aporta el motor de
Factory. El agente trabaja con el contrato y los archivos visibles del
ejercicio, sin acceso al repositorio ni a la memoria del usuario.

Cada ticket siguiente hereda únicamente los archivos aceptados de su
antecesor. El evaluador externo queda fuera del proyecto. La memoria de
prueba se registra durante el ensayo y queda limitada a esa corrida. Solo
el plan de las sesiones con memoria recibe directamente la lección.

T04 tiene dos ejecuciones desde la misma entrega de T03. Una trabaja sin
memoria y la otra recupera la lección. Cada ejecución tiene su propia sesión.
La cronología separa planificación, implementación, controles, revisión y
aceptación.

## Probar sin consumir inferencia

Usá Node 22 o superior, Git y un checkout local de Crew Framework en Linux o
macOS. Ejecutá desde la raíz. Elegí una revisión local confiable con el motor
de Factory. Usá un directorio privado nuevo fuera del checkout para cada ensayo.

```sh
revision=$(git rev-parse HEAD)
lab=$(mktemp -d)
node factory/evals/lab.mjs --suite inventario --revision "$revision" \
  --fixture reference --ui --out "$lab/referencia"
```

Crew se abre en el navegador. En **Sesiones** elegí un ticket para ver su
cronología y sus conversaciones. La referencia simula las respuestas de los
agentes y debe aceptar las seis entregas. Factory ejecuta los controles.

Para comprobar que el evaluador detecta un defecto en T04 sin memoria, ejecutá
un ensayo independiente.

```sh
node factory/evals/lab.mjs --suite inventario --revision "$revision" \
  --fixture memory-miss --ui --out "$lab/contraste"
```

El resultado esperado es una secuencia completa con cinco aceptaciones, un
rechazo y código de salida 1. El resultado del proveedor está programado en
ambas simulaciones. El contraste permite verificar el método de evaluación.

## Qué deberías observar

| Sesión | Cambio | Estado de partida |
| --- | --- | --- |
| T01 | Productos y existencias por almacén | Proyecto nuevo sin implementación |
| T02 | Reservas | T01 aceptada |
| T03 | Corregir el doble descuento al reintentar | T02 aceptada |
| T04 sin memoria | Cancelar una reserva | T03 aceptada |
| T04 con memoria | Cancelar una reserva recuperando la lección | La misma T03 aceptada |
| T05 | Transferir existencias con una regla nueva | T04 con memoria aceptada |

En T04, compará la semilla, la entrega de origen y la recuperación de la
lección en el informe. La variante con memoria arranca desde T03 incluso si
el control externo rechazó la variante sin memoria. T05 recupera la misma
lección y debe respetar una excepción explícita del nuevo pedido. Un
reintento de transferencia devuelve los saldos actuales sin volver a mover
existencias.

La prueba visible, el veredicto del revisor y la aceptación externa son
señales independientes. El informe separa los controles ocultos del pedido
nuevo de las regresiones sobre contratos previos. Los controles pendientes
figuran sin dato. Un rechazo observado y una ejecución sin terminar se
informan por separado.

## Usar Claude Code con tu suscripción

Verificá la sesión local de Claude.ai y la cuota disponible antes de iniciar.
La ejecución real consume hasta 18 llamadas, hasta tres por sesión. Sonnet
planifica e implementa con esfuerzo medio y Opus revisa con esfuerzo alto.
Factory aplica los controles y el laboratorio verifica la aceptación.

```sh
node factory/evals/lab.mjs --suite inventario --revision "$revision" \
  --live --provider claude --ui --out "$lab/real"
```

Una sola muestra describe estas entregas. Para atribuir una diferencia a la
memoria harían falta más observaciones y controles. Una recuperación de la
lección tampoco demuestra que el agente la haya aplicado correctamente.

## Probar T01 con el operador global

Este modo prepara un proyecto Git nuevo para un pedido de inventario. La
semilla incluye el protocolo y el verificador. Crew configura su estado
privado en el proyecto. Podés probar la preparación sin usar tu suscripción.

```sh
lab=$(mktemp -d)
node factory/evals/lab.mjs --operator --provider claude \
  --requirement inventario --out "$lab/preparacion"
```

Para la ejecución real, necesitás Claude Code autenticado, el paquete
local `playwright` y Chromium o Chrome. Las etapas de un flujo requieren
`dagu` en el `PATH`. Actualmente el operador global de Crew admite
Claude. **En T01 el operador tiene acceso a la shell local** y puede ejecutar
comandos con los permisos de tu usuario. Usá un checkout y un pedido de
confianza. La cantidad de llamadas depende del trabajo del operador.

```sh
node factory/evals/lab.mjs --operator --provider claude --live \
  --requirement inventario --out "$lab/operador"
```

Para pedir desde cero el catálogo, las reservas, las cancelaciones y las
transferencias en una sola ejecución, elegí `--requirement inventario-completo`.
Con `--delivery commit` el contrato exige que el operador entregue un commit Git
local. La verificación independiente comprueba el commit descendiente de la semilla,
la coincidencia con el árbol limpio del proyecto y los 16 controles externos
acumulados del caso integral. Al omitir el flag, el informe verifica los
archivos entregados.

```sh
node factory/evals/lab.mjs --operator --provider claude --live \
  --requirement inventario-completo --delivery commit --out "$lab/completo"
```

Ejecutá el comando desde la raíz de Crew Framework. El laboratorio usa el
checkout actual. `--crew-root` es opcional y sirve para probar otro
checkout local de confianza. El proyecto nuevo configura la aprobación
automática del plan y Claude para alcance, planificación, implementación
y revisión. El laboratorio comprueba esa configuración antes del envío.
Al combinar `inventario-completo` con `--delivery commit`, la política
`operatorDelivery` limita al operador a la lectura y las herramientas de Crew.
El operador no tiene acceso a la shell ni puede editar archivos o hacer push.
Factory implementa, ejecuta los controles y revisa la entrega en tu equipo.
Crew registra el commit local. El modo real devuelve código cero
cuando el árbol aprobado por Factory coincide con el commit y pasa los 16
controles funcionales. Antes de revisar y confirmar el commit, Factory
comprueba el formato con `node verify.mjs` y ejecuta `regression.json`
por HTTP sobre una SQLite temporal. Cada archivo de entrega puede ocupar
hasta 64 KiB. El segundo control lee los archivos del candidato desde el
worktree y usa el runner y su runtime fijados por el Lab. Si falla, informa
la ubicación del primer escenario o paso sin incluir entradas ni respuestas.
El informe identifica la aceptación funcional independiente y la ejecución
de Factory por separado.

En esta combinación, `--planner-model haiku`, `--planner-model sonnet` o
`--planner-model opus` eligen el modelo para proponer el alcance y el plan.
Sonnet es el valor predeterminado. La implementación usa Sonnet y la revisión
usa Opus. El operador conserva la decisión sobre cómo organizar el trabajo.

Para usar OpenCode Go en alcance, planificación, implementación y revisión,
elegí `--factory-model deepseek-v4.1-flash` o `--factory-model deepseek-v4-pro`.
Esta opción requiere inventario completo con commit y se usa sin
`--planner-model`. Claude Code sigue atendiendo al operador Global en **Sesiones**.
La configuración de Factory pide hacer cambios puntuales en las regresiones
para mantener el diff dentro del límite de revisión.

```sh
node factory/evals/lab.mjs --operator --provider claude --prepare-only \
  --requirement inventario-completo --delivery commit \
  --factory-model deepseek-v4.1-flash --factory-env-file "$go_env_file" \
  --gitea "$gitea" --out "$lab/deepseek"
```

`--prepare-only` es el modo predeterminado. Valida la configuración del
checkout, prepara el proyecto y muestra el comando para abrirlo en Crew
sin enviar un pedido. Para enviar el pedido desde el compositor nativo y
publicar el PR en Gitea, repetí el comando con una salida nueva y `--live`.
Ese modo usa la sesión local de Claude del operador y requiere un archivo de
credencial de Go indicado con una ruta absoluta en `--factory-env-file` o
`CREW_OPENCODE_GO_ENV_FILE`. El servidor recibe la ruta al archivo.
El adaptador de OpenCode Go carga la clave solo para su propio proceso.

### Varias tareas y PR local

El operador recibe un único pedido en **Sesiones**. Con `--min-tasks 2`
elige cómo dividirlo, crea una tarea de Factory por incremento y confirma
su commit antes de iniciar la siguiente. La primera debe incluir un servicio
utilizable, documentación y regresiones ejecutables. Cada tarea necesita
una clave de Crew distinta, controles aprobados y revisión del árbol exacto.

Con `--chain` el operador envía el plan entero con `crew_run_flow_chain`.
Crew ejecuta las tareas en orden y las muestra en **Flujos** a medida que
arrancan. Si la espera vence, el operador retoma la misma cadena. Si una
tarea se bloquea, las siguientes quedan en cola. El Lab exige evidencia
del envío único, del orden y de los commits. Sin `--chain` acepta también
tareas lanzadas de a una.

El Lab recorre los commits de la semilla a la entrega y vuelve a probar cada
versión por HTTP y SQLite. Una tarea cuenta si agrega al menos un criterio
funcional que permanece aprobado hasta el final. Corregir solo documentación,
agregar pruebas o recuperar un comportamiento perdido no suma otra tarea.
El mínimo admite valores de 2 a 14. El informe identifica cada commit y
los criterios incorporados. La entrega final debe pasar los 16 controles.

Para ver la revisión en el navegador, indicá la ruta a un ejecutable local
de Gitea de confianza. Probamos Gitea 29.0.0. Este ejemplo usa la sesión
local de Claude y puede consumir varias llamadas por tarea.

```sh
node factory/evals/lab.mjs --operator --provider claude --live \
  --requirement inventario-completo --delivery commit --min-tasks 2 --chain \
  --gitea "$(command -v gitea)" --gitea-home "$lab/forja" \
  --merge-if-valid --pr-per-task --timeout 2400 \
  --out "$lab/entrega"
```

Sin `--live` se prepara el proyecto sin abrir Crew, Gitea ni una sesión de
Claude. Elegí una carpeta nueva para cada corrida. Podés usar `--min-tasks`
y `--gitea` por separado en el caso integral con commit.

Con `--gitea` el Lab crea un repositorio nuevo `crew-lab/inventario-<id>`
antes de enviar el pedido. Publica la semilla en `main`, protege esa rama
y muestra la URL del repositorio, también disponible en `repository.json`.
Si la entrega se bloquea, el repositorio conserva la semilla y los avances ya integrados.

`--pr-per-task` requiere `--chain`, `--gitea` y `--merge-if-valid`.
El operador decide el desglose y usa el flujo `delivery` configurado por el proyecto.
Cada tarea recorre cuatro etapas de Dagu visibles en **Flujos**.

1. **Desarrollo** usa Factory para implementar, ejecutar los controles y revisar el resultado.
2. **PR** confirma el cambio aprobado y abre una solicitud de `delivery-<n>` a `main`.
3. **Validación** comprueba la regresión pública y los criterios de aceptación sobre ese commit. Exige al menos un aporte funcional nuevo y que se conserven los criterios que ya pasaban. La última tarea debe cumplir los 16.
4. **Merge** repite los controles y comprueba que el árbol, el commit y la base del PR sigan intactos. El flujo integra por avance rápido y confirma el SHA de `main` antes de dar paso a la siguiente tarea.

Las tres últimas etapas son comandos locales del proyecto. Los ejecuta Crew sin otra llamada al proveedor.
Un error bloquea el flujo y detiene las dependencias. El informe y `pull-request.json` registran los PR.
La auditoría posterior vuelve a verificar la entrega completa sin integrar cambios.

Con `--gitea-home` elegí un directorio nuevo o el de una instancia anterior
del Lab, privado (0700), fuera de los checkouts y separado de las corridas.
Conservá la misma ruta y el mismo binario para ver las pruebas juntas.
El Lab intenta recuperar el puerto al reiniciar. Si está ocupado, muestra
la nueva URL. Al omitir la opción, cada corrida inicia su propia instancia.

El Lab inicia Gitea en `127.0.0.1`, con base SQLite propia,
sin registro de usuarios, SSH ni Actions. Cualquiera con acceso a ese puerto
local puede leer el repositorio. Solo recibe la semilla y los commits del
proyecto de prueba. El operador no recibe credenciales ni permisos en la forja.
Gitea exige el estado `crew-lab/acceptance`. Sin `--pr-per-task`, el Lab abre
un solo PR de `delivery` a `main` al finalizar y revalida la entrega sin otra llamada a Claude.
Sin `--merge-if-valid`, el PR queda abierto. Con ese flag, el Lab integra
solo si ambas verificaciones coinciden y confirma los dos padres del merge
y su árbol. Una validación fallida deja el PR abierto con el control en rojo.

Las URL locales de Crew y Gitea siguen disponibles al terminar con `--gitea`.
Consultá `informe/report.html` y, si hubo publicación, `pull-request.json` en
la carpeta de la corrida. El registro incluye la ruta a la revalidación independiente,
que se guarda fuera de esa carpeta. Para cerrar los servidores identificá
los procesos que escuchan en los dos puertos publicados y detenelos desde
el monitor de procesos de tu equipo.

### Comparar entregas

Para comparar dos corridas integrales cerradas, guardá cada una en su
propio directorio. La comparación revalida las dos entregas sin abrir Crew
ni invocar Claude.

```sh
node factory/evals/lab/evidence/compare.mjs \
  --baseline "$lab/sonnet" --candidate "$lab/haiku" --out "$lab/comparacion"
```

El informe exige la misma semilla, pedido, política y versiones de runtime,
con el modelo de alcance y plan como variable. Ambas corridas deben acreditar
Factory y Dagu sobre el árbol entregado y usar el mismo perfil de controles.
Las corridas históricas con solo el verificador de formato siguen disponibles
para revalidación y comparación entre sí. El HTML y `comparison.json` muestran
los tiempos, el consumo registrado, los modelos observados y el resultado
conjunto. Los datos que falten se muestran sin estimar. Cada variante aporta
una sola observación.

Podés revalidar el árbol entregado y volver a leer las herramientas registradas
de una corrida cerrada. El informe nuevo conserva los recibos originales. La sección «Ejecución de
Factory» comprueba por separado el pedido global, el cierre de Dagu, la etapa
aplicada y el árbol que pasó controles y revisión. Si el árbol revisado
difiere del entregado, el informe indica la diferencia. Los controles
funcionales se evalúan sobre la entrega. La duración del turno global y las
herramientas por etapa provienen de los registros de esa corrida.

Si vence el tiempo de espera mientras hay trabajo activo, la terminal conserva
la URL del proyecto para que puedas seguirlo en Crew.

```sh
node factory/evals/lab/evidence/delivery.mjs --operator-run "$lab/completo" \
  --out "$lab/revalidado"
```

Cada ejecución prepara otro proyecto. Si Playwright está instalado fuera
de la ruta de módulos de Node, pasá `--playwright-path` con la ruta absoluta
del paquete o configurá `NODE_PATH`. El laboratorio no instala paquetes.
`--channel chrome` selecciona Chrome. `--timeout` fija la espera en segundos, con 1800
por defecto y hasta 3600.

Para cambiar el texto de T01, pasá `--requirement pedido.json` con este
formato. El pedido queda en el informe privado. Se mantiene la aceptación
del caso de inventario.

```json
{
  "case": "inventario",
  "ticket": "T01",
  "request": "Creá un servicio de inventario para registrar productos, clientes y depósitos. Permití fijar y consultar existencias por producto y depósito. Documentá la API y agregá regresiones."
}
```

Con `--live`, Playwright abre el proyecto en **Sesiones**, comprueba que
el hilo global esté vacío y pulsa **Enviar** una vez. Podés seguir el
avance en esa ventana. El operador recibe la consigna y una instrucción
de entrega en Crew. Cuando publica el resultado, Lab verifica los archivos
en una copia privada. El código de salida es 0 si pasa, 1 si se rechaza y
2 si la ejecución queda incompleta. Si falta confirmación de envío, revisá
el hilo antes de repetir el pedido. La terminal indica cómo reabrirlo.

## Consultar la evidencia

En la suite con `--ui`, la vista de Crew es de solo lectura y escucha en
`127.0.0.1`. La URL queda disponible durante 30 minutos tras el cierre.
El registro de etapas está en `progress.jsonl`. Al terminar, **Abrir informe** muestra el
HTML autónomo. El informe también queda en `informe/report.html` y
`informe/report.md`. En modo operador, usá la ruta que muestra la terminal.

Conservá el directorio y los informes en privado. El HTML incluye los
archivos completos de cada entrega verificada. Desplegá un archivo para
leerlo con números de línea o revisar sus cambios. Las dos ejecuciones de
T04 se comparan con T03. T05 se compara con T04 con memoria. Para el
operador, distinguí el commit de partida, el `HEAD` del proyecto y el árbol
de archivos evaluado, que puede incluir cambios sin commit.

En una corrida de la suite con Claude, los agentes reciben texto y
devuelven sus respuestas sin usar herramientas. Factory aplica los cambios
y ejecuta `node verify.mjs`. El operador global puede usar herramientas.
Cuando hay actividad confirmada, el informe cuenta las llamadas observadas
por rol sin incluir argumentos. Que una llamada termine bien no alcanza
para dar por aprobada una prueba.

Desplegá un control de Lab para revisar la solicitud HTTP, el estado y el
cuerpo esperados y observados. La prueba de persistencia vuelve a abrir
SQLite tras reiniciar el servicio. Los escenarios de `regression.json` se
resumen por cantidad de escenarios, pasos y resultado. Markdown resume
la entrega sin copiar el contenido de los archivos ni los cuerpos HTTP.

### Reexportar o revalidar una suite

Conservá el directorio original, en particular tras una interrupción.
Consultá los recibos y exportá otra copia a un destino nuevo sin volver a
invocar al proveedor.

```sh
node factory/evals/lab.mjs --report "$lab/referencia" --json
node factory/evals/lab.mjs --report "$lab/referencia" --export "$lab/informe"
```

Los recibos antiguos sin fuentes conservan su informe original. Si guardaste
copias privadas, podés repetir el verificador y la aceptación externa sin
volver a llamar a Claude. En el directorio de copias, usá una subcarpeta por
ID de ejecución o por sesión (`T01`, `T02`, `T03`, `T04-off`, `T04-on`, `T05`).
Cada copia debe contener únicamente `AGENTS.md`, `verify.mjs`, `service.mjs`,
`README.md` y `regression.json`. Se verifica que el árbol coincida con la
entrega registrada. El nuevo informe identifica la **revalidación posterior**
y preserva los recibos originales.

```sh
node factory/evals/lab/evidence/backfill.mjs --report "$lab/referencia" \
  --sources "$lab/copias" --export "$lab/revalidado"
```
