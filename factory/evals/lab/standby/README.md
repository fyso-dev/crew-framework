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

El diagnóstico deja los modelos preseleccionados. Un par futuro necesita
un transporte de Factory validado para este proveedor y un presupuesto de
neuronas por etapa. Fijá proveedor, modelo y configuración antes de arrancar,
mantenelos en ambos lados y registrá una identidad nueva. No uses los tiempos
de modelos distintos para atribuir mejoras a Factory.
