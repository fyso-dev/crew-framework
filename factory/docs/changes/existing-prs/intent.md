# Intención: validar PR existentes

Autor: sebastianbarrozo. Fecha: 2026-12-31. Origen: conversación.

## Problema

Otros agentes y personas dejan PR listos para mergear. Quien mergea necesita saber que están bien y, si les falta algo, corregirlos en la misma rama. Factory solo trabaja sobre cambios que ella misma crea.

## Resultado esperado

- Factory toma un PR abierto, corre los controles y una revisión independiente, y dice si está listo.
- Si encuentra problemas, propone cómo corregirlos. Con la aprobación de la persona los corrige, vuelve a controlar y revisar, y publica la corrección en la rama del PR.

## Decisiones de la persona

- El único motor es Factory. El merge siempre lo hace una persona.
- «Si necesita cambios o mejoras, las hacemos y pusheamos»: la política del proyecto puede habilitar la publicación en la rama del PR.
- La persona aprueba cada plan de corrección en Crew.

## Fuera de alcance

- Crear, cerrar, aprobar, comentar o mergear PR. PR desde forks. Resolver conflictos con la base.
- Elegir qué PR validar: es la entrega 3.
