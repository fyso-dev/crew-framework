# Conexión de respaldo para Factory

[Workers AI](https://developers.cloudflare.com/workers-ai/get-started/rest-api/)
sirve como alternativa para un experimento nuevo. Este diagnóstico manual no
recibe archivos de un proyecto ni una solicitud de Factory. No ejecuta el
servicio, compara modelos ni cambia de proveedor durante un par. El piloto
de Groq mantiene su propio historial.

## Primero verificá el catálogo

1. Usá el [workflow manual](../../../../.github/workflows/workers-ai.yml) solo
   después de revisar e integrar su código y verificar la CI del SHA exacto
   de `main`. Conciliá las reservas anteriores antes de iniciar otra ejecución.
   No uses el botón para repetir un run.
2. En **Actions → Crew Workers AI standby → Run workflow**, seleccioná
   `main`, pegá los 40 caracteres del commit en `trusted_sha`, dejá
   `check=catalog` y dejá vacío `free_quota`. Enviá una sola vez.
3. En el resumen abrí **Informe HTML**. El ZIP contiene `receipt.json`,
   Markdown y, si hubo reserva de inferencia, `reservation.json`. Los nombres
   identifican el run, el intento y el SHA. La retención es de 14 días.
   Un resultado incompleto conserva su diagnóstico y el job falla.

Solo el paso del proveedor recibe los secretos de Actions
`CLOUDFLARE_API_TOKEN` y `CLOUDFLARE_ACCOUNT_ID`. Usá un token de API limitado
a esa cuenta. El [catálogo](https://developers.cloudflare.com/api/ai/models/methods/list/)
y los [esquemas](https://developers.cloudflare.com/api/ai/methods/get-model-schema/)
admiten `Workers AI Metadata Read` o `Workers AI Read`. No uses la Global API
Key, permisos de administración ni datos de la cuenta como inputs. Un
rechazo de acceso detiene el diagnóstico sin cambiar permisos.

El modo predeterminado hace hasta cuatro GET. Comprueba nombre exacto,
mensajes, límite de salida de 128 tokens y declaración de formato JSON.
Para GPT-OSS se comprueba `max_tokens`, el campo de la prueba mínima.
Para la alternativa también se admite `max_completion_tokens`. Un esquema es
evidencia estática. El catálogo confirma acceso de lectura a esa cuenta
cuando responde con éxito. Quedan sin confirmar el permiso para ejecutar,
el plan, el saldo y la compatibilidad de una inferencia real.

| Selección fija | Motivo funcional |
| --- | --- |
| [`@cf/openai/gpt-oss-120b`](https://developers.cloudflare.com/workers-ai/models/gpt-oss-120b/) | Mismo nombre de modelo que en Groq. Cloudflare lo incluye en su tarifario y no lo lista entre los modelos que exigen un método de pago. |
| [`@cf/google/gemma-4-26b-a4b-it`](https://developers.cloudflare.com/workers-ai/models/gemma-4-26b-a4b-it/) | Alternativa de razonamiento con mensajes y JSON. Cloudflare la [identifica expresamente para Workers Free](https://developers.cloudflare.com/changelog/post/2026-07-28-models-require-workers-paid/). |

## Prueba mínima opcional

El [tarifario](https://developers.cloudflare.com/workers-ai/platform/pricing/)
incluye 10.000 neuronas por día y reinicia la cuota a las 00:00 UTC. En
Workers Paid se puede cobrar el excedente. Tener un token o ver el modelo
en el catálogo no demuestra que queden neuronas gratuitas.

Usá `check=smoke` únicamente si el titular comprobó **en la cuenta de esos
secretos** el plan Workers Free, acceso a GPT-OSS 120B, al menos 100 neuronas
disponibles hoy, ausencia de consumo concurrente y ningún intento pendiente.
Revisá antes el uso en **Workers AI** y el plan en **Billing**. El token
necesita los permisos de inferencia ya autorizados que indica la guía REST.
Si falta cualquiera de estos datos, mantené `catalog`. El diagnóstico no
consulta facturación ni solicita permisos nuevos.

Registrá esa comprobación en `free_quota` con
`FREE_100_NEURONS_EXCLUSIVE_RECONCILED_AAAA-MM-DD`, sustituyendo la fecha
por la de hoy en UTC. Es una declaración del operador. No se infiere de la
respuesta de la API. El mismo control de catálogo precede al único POST,
fijo en GPT-OSS 120B por
[Chat Completions](https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/).
Envía una instrucción constante de dos letras de respuesta, sin herramientas.
Limita la salida a 128 tokens y verifica hasta 1.024 de entrada, con 15 s
por solicitud y sin reintentos ni redirecciones. A 31.818 y 68.182 neuronas
por millón de tokens respectivamente, esos topes representan menos de 42
neuronas estimadas. La reserva deja margen. No se usa AI Gateway ni créditos.

Un HTTP 200 aislado es insuficiente. Se exige el modelo exacto, una respuesta
`OK` completa y uso coherente. Si aparece una reserva sin confirmación, no
relances. Contrastá el horario y el historial de Workers AI. Una consulta a
GitHub no puede resolver por sí sola una inferencia incierta. La factura
de Actions es independiente y los datos ausentes quedan en `null`.

## Pruebas y alcance

Desde la raíz, `node --test factory/test/workers-ai.test.js` comprueba sin
red la frontera HTTPS, la reserva, las negativas de autoridad, la nueva
lectura del mismo run y las salidas públicas. `node factory/evals/workers-ai.mjs
--help` describe la entrada. No hay una ruta de ejecución libre con claves
locales ni URL, instrucción o identificador de modelo configurables.

## Transporte de Factory preparado, sin activar

La biblioteca [transport.mjs](transport.mjs) arma peticiones reales al endpoint
de [Chat Completions](https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/)
y exige el ID exacto [`@cf/openai/gpt-oss-120b`](https://developers.cloudflare.com/workers-ai/models/gpt-oss-120b/).
Usa el protocolo de etapas de Factory con el mismo caso sintético y conserva
la huella del JSON que efectivamente se envía. Fija temperatura 0,1, semilla
188, `max_tokens` y JSON para implementación y revisión. Omite las opciones de
razonamiento propias de Groq. Una corrida nueva necesita una identidad propia.
Nunca cambies de proveedor o modelo entre los dos lados de una medición.

**Ningún comando ni workflow actual carga esta biblioteca.** El diagnóstico
solo puede probar el catálogo y su propio mensaje fijo. El transporte exige
un futuro workflow manual separado en `main`, SHA confiable, job del proveedor,
primer intento, acceso de inferencia y una asignación de Workers Free para
esa cuenta y ese run. La asignación debe reflejar el saldo disponible del día
UTC, uso exclusivo e intentos anteriores conciliados. Los datos de catálogo no
acreditan ninguno de esos requisitos. Los tests usan claves ficticias y
sustituyen HTTPS, sin consultar una cuenta.

| Etapa | Entrada estimada máxima | Límite de salida | Neuronas estimadas |
| --- | ---: | ---: | ---: |
| Prueba inicial | 1.120 | 128 | 45 |
| Plan | 4.096 | 768 | 183 |
| Implementación | 5.632 | 2.304 | 337 |
| Revisión | 8.624 | 896 | 336 |

Se cuenta un token por byte de texto más 1.024 de formato, sin descontar
prefijos. Se redondea cada etapa hacia arriba con el
[tarifario](https://developers.cloudflare.com/workers-ai/platform/pricing/)
de 31.818 neuronas por millón de tokens de entrada y 68.182 por millón de
salida. Se reserva un margen adicional del 25 % sobre la suma.

| Ejercicio | Solicitudes máximas | Tokens presupuestados | Neuronas estimadas | Reserva mínima |
| --- | ---: | ---: | ---: | ---: |
| Corrección | 4 | 23.568 | 901 | 1.127 |
| Par | 7 | 45.888 | 1.757 | 2.197 |

El proveedor puede aplicar un formato distinto. Las estimaciones no acreditan
consumo ni facturación. Hay un límite de 15 segundos por solicitud, sin
redirecciones ni reenvíos. Si faltan los contadores, difiere el modelo,
cambia el día o se agota el presupuesto, el intercambio se detiene.
Las neuronas efectivas y los costos de inferencia y Actions siguen sin dato.

Para habilitarlo en otro cambio revisado haría falta verificar la cuenta y
los límites reales, validar la respuesta en una prueba mínima autorizada y
conectar los dos runners aislados con su propio manifiesto y exportación.
El host debe reservar una vez por run y guardar cada intención antes del
envío y cada resultado antes de seguir. Ambos callbacks deben confirmar
escritura durable y exclusiva mediante `true`. Si queda una operación
pendiente, conciliá el recibo antes de un experimento nuevo.

Probalo sin red desde la raíz con
`node --test factory/test/workers-transport.test.js`. El test recorre el
protocolo del proveedor con respuestas programadas, incluidos el par y la
corrección. La aceptación de código corresponde al laboratorio de Factory.
