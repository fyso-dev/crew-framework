# Intención: flujos dinámicos en Factory

Autor: sebastianbarrozo. Fecha: 2026-12-30. Origen: conversación.

## Problema

Factory ejecuta un recorrido fijo: plan, implementación, controles y revisión. `crew-framework` ya permite definir flujos por configuración, pero con otro motor. Para sumar un recorrido nuevo, como validar un PR existente antes de mergearlo, hay que programarlo en Factory o usar el motor anterior.

## Resultado esperado

- Factory es el único motor. Cada proyecto define sus flujos por configuración, con la secuencia de etapas que necesite, dentro de reglas que el motor valida.
- Esta entrega habilita dos posteriores:
  1. Etapas para PR existentes: partir de la rama de un PR, validarla, corregirla si hace falta y pushear a la misma rama.
  2. Un proceso de Dagu que encola, de a uno, los PR abiertos de las tarjetas «Requiere humano» y «Completado» del proyecto 3 de `etendo-ai` asignadas a `sebastianbarrozo`.

## Decisiones de la persona

- El único motor válido es Factory.
- Factory ejecuta las etapas con su propio estado. Dagu solo alimenta.
- Los flujos son dinámicos y respetan una sintaxis y reglas, como los de `crew-framework`.
- El merge siempre lo hace una persona.

## Restricciones

- Las tareas actuales, sin flujo propio, se comportan igual.
- Un flujo nunca amplía permisos: alcance, controles, modo y entrega siguen en la política confiable del proyecto.

## Fuera de alcance

- PR existentes, push a su rama y el proceso de Dagu: son las entregas 2 y 3.
- Retirar el motor de flujos de `crew-framework` y migrar sus ejecuciones: requiere un cambio propio, posterior a las tres entregas.
