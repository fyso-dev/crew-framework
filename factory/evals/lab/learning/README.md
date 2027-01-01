# Una lección en el plan de Factory

**Pregunta.** ¿Incluir una práctica de diseño de pruebas solo en el plan
ayuda a entregar el [servicio de reservas](../cases/reservas/case.json)
en un intento? El ensayo mantiene un único motor y un único modelo.
La primera pareja acredita, a lo sumo, lo que pasó en ese caso. La CI
usa respuestas programadas y no mide aprendizaje.

## Reproducir sin inferencia

Desde un checkout completo de Crew Framework con Node 22 o superior, Git,
`ps` y Docker local en Linux, ejecutá desde la raíz y fuera de toda sesión
con credenciales del proveedor.

```sh
salida=$(mktemp -d)
node factory/evals/chat.mjs --offline "$salida/control" --learning 1
node factory/evals/lab.mjs --report "$salida/control" --export "$salida/informe"
node factory/evals/chat.mjs --offline "$salida/defecto" --learning 2 --fixture holdout-miss
node factory/evals/lab.mjs --report "$salida/defecto" --export "$salida/rechazo"
```

Abrí `informe/report.html` y `rechazo/report.html`. El primer ejemplo debe
devolver 0 con 7/7 y 4/4 por lado. En el segundo, ejecución y consulta
devuelven **1**. La suite visible, la revisión programada y los siete
controles anteriores admiten el defecto. Con 3/4 en las variantes, la
aceptación lo rechaza. Son dos controles técnicos distintos. No mezcles
sus resultados como réplicas del experimento real.

La opción `--fixture false-positive` comprueba por separado un error en
los controles originales. Cada invocación crea **una** pareja. Si se
interrumpe, conservá el directorio. `--report` permite releer sin ejecutar
ni reenviar. Una reserva sin cierre deja el resultado pendiente. Con
evidencia contradictoria la consulta falla. Nunca sustituyas un intento
por uno nuevo para completar una muestra.

## Qué aprobó el supervisor

El [ensayo controlado de #204](https://github.com/fyso-dev/crew-framework/pull/204/artifacts/2)
tuvo un rechazo externo de 6/7, una corrección en el mismo run y 7/7
finales. Solo allí se identificó el paso 6. El [par histórico de #201](https://github.com/fyso-dev/crew-framework/pull/201/artifacts/2)
registró el grupo de entradas inválidas en ambos lados, sin paso preciso.
Ambos antecedentes quedan fuera de la muestra.

El [primer borrador](https://github.com/fyso-dev/crew-framework/pull/204/artifacts/3)
sigue sin aprobar. Prescribía conservar el estado ante cualquier rechazo.
Eso contradice, por ejemplo, un contrato que obliga a contabilizar intentos
fallidos. Se contrastó la revisión con dos dominios sintéticos separados,
un regulador de luz que admite fracciones y una zona horaria en minutos
enteros. En cada caso los controles detectaron la exclusión de un extremo
permitido y una escritura indebida, y admitieron un contador obligatorio.

Tras revisión independiente, **Ari, supervisor del laboratorio**, autorizó
[el texto revisado](lesson.json) exclusivamente como dato experimental
para el plan. La práctica consiste en derivar pruebas de los límites del
contrato y comprobar las garantías de estado que este declare. La autorización
es delegada y se limita a este ensayo. No expresa aprobación humana, no
modifica la memoria productiva ni publica una regla compartida.
`--approved-memory` distribuiría el texto a los dos lados y rechaza este
archivo de alcance restringido.

## Diseño registrado

El [registro previo](registration.json) fija el texto por SHA-256, las
cuatro variantes, los límites y la decisión antes de observar las entregas.
La [política](../chat/study.mjs) comprueba los bytes del registro y la
aprobación. Una revisión cambiada, revocada o sin evidencia impide comenzar.
Los SHA identifican contenido. La autorización se comprueba aparte.

| Se mantiene igual en ambos lados | Valor |
| --- | --- |
| Motor | `feceb2463c18e4dcf027e5c4273226e10511d65d`, misma huella de bin y src |
| Semilla | `68b8851dc9e89c0fc1b331eec5032e9e0dd89354`, un repositorio nuevo por lado |
| Requerimiento | Mismos tres archivos, criterios, prueba visible, revisión y siete controles originales |
| Variantes reservadas | Cuatro secuencias adicionales, 18 operaciones, mismas entradas y respuestas esperadas |
| Sesiones | Plan, implementación y revisión independientes, sin historial, red ni credenciales en el contenedor |
| Proveedor real | Groq, `openai/gpt-oss-120b`, temperatura 0,1, semilla 188, razonamiento bajo |
| Límite por lado | 480 s, un intento y hasta tres solicitudes, sin corrección ni reenvío |
| Entorno | Una imagen para los dos contenedores. El informe fija el commit del laboratorio, el harness y la imagen |

El contrato del par tiene un intento. El de la recuperación de #204 permitía
dos. Por eso cambia la huella de `task` entre experimentos. El requerimiento,
la semilla y los siete controles originales se conservan.

La única diferencia planificada es el texto añadido al **plan** del lado
`on`. La solicitud `off` ocupa 2.516 bytes y la `on` 2.725. Ambas admiten
3.072 bytes. El proveedor reconstruye la solicitud desde datos fijos.
El worker recibe el plan de su propio lado. Los cambios que el plan induzca
son parte del efecto a observar. La revisión recibe el contrato y los
archivos correspondientes. Ni la asignación ni el texto adicional se
adjuntan a la revisión o la aceptación. El contexto se descarta entre lados.

Las variantes están versionadas para revisión y quedan fuera de los
mensajes, de la semilla, del worktree y de la imagen. Recién después de
la aprobación del revisor, el host de Factory sin credenciales entrega
una vez las solicitudes y los stocks. El evaluador ejecuta el mismo
módulo capturado en el proceso restringido del servicio. Devuelve una
huella por secuencia. El host comprueba el candidato revisado y compara
las huellas sin devolver resultados al contenedor ni al proveedor.
Los informes publican identificadores, resultados y huellas. Los controles
son inéditos dentro de este servicio. No miden generalización a otros sistemas.

## Decisión previa

1. Una entrega aceptada exige suite visible, aprobación del candidato exacto,
   7/7 controles originales y 4/4 variantes al primer intento. Si el revisor
   bloquea la entrega, las pruebas externas pendientes quedan sin dato.
2. Una ventaja en las variantes exige que ambos lados pasen los siete
   controles originales y que solo el lado con lección pase las cuatro nuevas
   secuencias. Un empate, una simulación o evidencia incompleta no dan señal
   favorable. Una sola pareja tampoco permite atribuir un efecto estable.
3. Para considerar una revisión de adopción, registrá cuatro pares reales en
   orden **sin/con, con/sin, sin/con, con/sin**, una reserva nueva por par.
   Conservá los intentos fallidos. Exigí cuatro entregas aceptadas con lección,
   al menos una ventaja por cada orden, cero duplicados, cero correcciones y
   cero eventos de operador en Factory. Cualquier desvío de alcance, seguridad,
   motor o configuración impide la conclusión. No hay adopción automática.
4. La meta secundaria es al menos 30 % menos intervenciones evitables por
   entrega aceptada, sin pérdida de calidad. Contá todos los inicios,
   incluso los rechazos. Para cada condición dividí el total de intervenciones
   evitables por el de entregas aceptadas. La reducción es `1 - tasa_on / tasa_off`.
   Faltan datos si hay cobertura parcial, si no hay entregas aceptadas en
   algún lado o si la tasa inicial es cero. Aplicá el mismo criterio de
   cobertura al tiempo humano, rescates, reintentos, tokens y costo.
   Informá la prueba inicial por separado.

La observación automática de Factory solo cuenta eventos dentro del run.
Las intervenciones humanas en otros canales requieren una
[observación completa](../README.md#memoria-y-observación) ligada a `runId`
y `through`. En Actions, cotejá esas dos huellas en los JSON exportados y
guardá la observación aparte. `--report --observations` requiere el directorio
privado original. Los JSON públicos por sí solos no certifican dicha cobertura.

## Antes de la inferencia

Usá [el procedimiento manual](../README.md#antes-de-lanzar) una vez por par
en un SHA de `main` revisado y verde. Seleccioná `exercise = learning`,
`learning_pair` de 1 a 4 según el registro y `learning_capacity` con
`AAAA-MM-DDTHH:MMZ/39504/7`. Usá la hora UTC de la comprobación del titular
y solo las cantidades que se reservan para el par. Los inputs de Actions
pueden quedar visibles. Omití saldos de cuenta, claves e identificadores.
La verificación exige una medición de los últimos 30 minutos al inicio,
plan Free, al menos **39.504 tokens y 7 solicitudes disponibles** y
8.000 tokens por minuto sin uso concurrente. El workflow valida la
declaración recibida. No consulta saldos ni renueva la cuota.

Antes de habilitar el proveedor, el [control de historial](history.mjs)
lee los metadatos públicos de Actions sin credenciales. El nombre de cada
ejecución incluye el registro y el número de par. En el mismo grupo de
concurrencia comprueba el orden desde el recibo de #204. Una pareja
rechazada también ocupa su número. Un fallo previo con ambos jobs de
ejecución omitidos permite corregir la preparación sin duplicar llamadas.
Si hay un hueco, una repetición, un estado incierto o la consulta no está
disponible, no continúa. Si expira el historial o excede 100 registros,
se requiere una revisión del registro con los recibos conservados.
Este control de orden no reemplaza la conciliación de cada intento.

La reserva completa es `736 + 2 × (4352 + 7424 + 7608)`. Incluye una sola
prueba inicial, formato, razonamiento y respuesta. Rigen 61 s entre comienzos,
30 s por respuesta y los [controles de recuperación](../README.md#separación-de-procesos-y-recuperación).
No despaches un brazo aislado, no uses un proveedor alternativo y no repitas
una solicitud incierta. Antes de otra pareja conciliá las reservas de ambos
runners, los intentos previos, la numeración del estudio y el consumo externo.

Los [headers de Groq](https://console.groq.com/docs/rate-limits) indican
solicitudes del día y tokens del minuto. Los tokens diarios disponibles
se verifican con los límites y el consumo vigente de la organización.
El reloj, el máximo publicado y un contador por minuto no acreditan saldo.
Sin esa evidencia, detené el despacho antes de la prueba inicial.
La inferencia y el cómputo o almacenamiento de Actions se contabilizan
por separado. Sin recibos de facturación, el costo es desconocido.
