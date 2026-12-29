# PRD · Desarrollo por bloques paralelos

**Implementada, en revisión** · [Intención y alcance](intent.md) · [Registro de cambios](../README.md)

**Una tarea, un plan, una entrega.** Crew divide el trabajo cuando hay partes independientes, prueba cada parte temprano y pide una revisión del cambio completo. La primera versión propuesta admite hasta dos workers simultáneos en un repositorio. Se activa con `workflow.blocks`; el uso está en el [README](../../../README.md#construir-por-bloques).

## Comportamiento

### Ejemplo de principio a fin

Una issue pide exportar pedidos en CSV y JSON. Ambos exportadores reciben los mismos campos y devuelven texto. Una vez acordada esa interfaz, pueden desarrollarse a la vez.

| Bloque | Archivo propio | Necesita | Prueba rápida |
| --- | --- | --- | --- |
| A · CSV | `src/csv.js` | Interfaz acordada | Comillas, comas y filas vacías |
| B · JSON | `src/json.js` | Interfaz acordada | Tipos y campos opcionales |
| C · Selector | `src/exportar.js` | Salidas de A y B | Elección de formato y error ante un formato desconocido |

```mermaid
flowchart TD
  P["Plan validado y base fija"] --> A["A · CSV y prueba local"]
  P --> B["B · JSON y prueba local"]
  A -->|Pasa| C["C · Selector y prueba local"]
  B -->|Pasa| C
  C -->|Pasa| U["Integrar y fijar el árbol completo"]
  U --> T["Controles obligatorios"]
  T -->|Pasan| R["Revisión independiente del conjunto"]
  R -->|Aprueba| E["Entrega autorizada y CI de un único PR"]
  T -->|Falla| F["Corregir y volver a probar los bloques afectados"]
  R -->|Hallazgos| F
  F -->|Bloques válidos| U
```

Si A falla, B puede terminar y C espera. Cada fallo local vuelve al responsable del bloque mientras quede presupuesto. Si todavía hay que construir la interfaz común, se agrega antes de A y B.

**Ejemplo de tiempo.** Si A lleva 4 minutos, B lleva 6 y C lleva 2, la etapa de desarrollo pasa de 12 a 8 minutos antes del costo de coordinación. Los controles globales, la revisión y la CI se suman a ambos recorridos. El ahorro real se mide hasta el PR listo.

### 1. Planificar una vez

La política local habilita la función. El planificador propone bloques con ID, objetivo, criterios cubiertos, archivos de escritura, entradas compartidas, resultado esperado, dependencias y pruebas rápidas del catálogo local. El motor decide si son ejecutables.

- Una ruta tiene un único escritor dentro de `task.files`. Si hay dos, se agrupan antes de aprobar o se rechaza la división. Se comprueban alias, diferencias de mayúsculas según el sistema de archivos, conflictos archivo/directorio y escapes por enlaces.
- Los IDs deben ser únicos, las dependencias deben existir y el grafo debe estar libre de ciclos. Todo criterio se asigna a un bloque o a la integración. Los controles, permisos y modelos provienen de la política de confianza.
- Si faltan dos bloques independientes, el presupuesto no alcanza o hay incertidumbre sobre dependencias, se propone el flujo serial. Un alcance prohibido o un plan inválido detiene el despacho.
- En `supervised` la persona aprueba el plan completo. En `auto` se aplican los mismos límites. Cambiar la base, el alcance o la distribución exige revalidar y renovar la aprobación cuando corresponda.

### 2. Construir e integrar

La tarea conserva una sola plaza en la cola. Crew elige bloques listos en orden estable y ocupa hasta dos plazas internas. Cada uno recibe un worktree aislado con la base fijada y las salidas verificadas de sus prerrequisitos. Puede leer el contexto común y escribir solo en sus rutas.

El motor registra cada despacho, comprueba el alcance y conserva la identidad de las entradas y del resultado. Integra los cambios por orden de dependencias en un espacio separado. Si falta un bloque, hay un conflicto o cambió una entrada, detiene la integración y conserva la evidencia. Sobre el resultado completo fija base, contenido y árbol de Git.

### 3. Probar temprano y revisar el conjunto

| Momento | Qué ejecuta Crew | Evidencia necesaria |
| --- | --- | --- |
| Bloque | Pruebas rápidas de las rutas afectadas. Solo corren en paralelo si sus recursos son independientes. | Resultado local y alcance válidos. Si falta una prueba confiable, se deja constancia y se exige cobertura en el conjunto. |
| Integración | Todos los `task.checks` obligatorios en el orden configurado. Un control común a A y B se programa aquí una vez por intento de verificación. | Todos pasan sin alterar el candidato. |
| Revisión | Un revisor independiente recibe el diff integrado, criterios, interfaces y resultados de las pruebas. | Aprueba ese candidato o devuelve hallazgos con ruta y criterio. |
| Entrega | Se conserva la [reverificación previa al envío](../../../src/delivery.js), el destino autorizado y la CI exigida. | El PR corresponde al árbol revisado. El merge queda en manos de una persona. |

**Reutilización.** Dentro de la misma ejecución se conserva una prueba local exitosa solo si coinciden base, plan, contenido del bloque, salidas de sus dependencias, configuración del control y entorno declarado. Ante una entrada desconocida se repite la prueba. Cambiar el candidato integrado invalida sus controles globales y su aprobación.

### 4. Corregir lo afectado

| Situación | Respuesta |
| --- | --- |
| Falla A antes de integrar | Devolver a A el diagnóstico. B continúa y C espera. |
| Se corrige A después de integrar | Conservar B si mantiene sus entradas. Invalidar C, reconstruirlo y probarlo con el nuevo A. Volver a integrar y verificar el conjunto. |
| Falla un control global o la revisión | Enviar el hallazgo al dueño de la ruta. Si cruza bloques, coordinar una reparación serial dentro del alcance aprobado. Ante responsabilidad ambigua, pausar. |
| Se repite el mismo fallo en la misma versión o se agota el presupuesto | Pausar con motivo y acción necesaria. Conservar el trabajo válido. |
| Hay un desvío de alcance o una pausa del operador | Frenar despachos, detener los procesos activos de forma controlada y conservar los worktrees. |
| Se interrumpe Crew | Reconciliar reservas, procesos y resultados antes de retomar. Bloquear lanzamientos inciertos y recuperar el PR existente. |
| Cambia la base de destino | Bloquear la publicación y volver a planificar sobre la base actualizada. |

### 5. Supervisar desde la terminal

Vista propuesta de `crew watch` durante una corrección.

```text
exportar-pedidos  ·  ejecución 42  ·  1 de 2 workers activos
A  CSV       corrigiendo    intento 2  prueba de comillas
B  JSON      verificado     intento 1  resultado conservado
C  Selector  esperando      depende de A
```

El plan fija un presupuesto total de lanzamientos. Cada despacho confirmado consume una unidad, incluidos los reintentos. `crew usage` suma el consumo por bloque, la planificación y cada revisión común una sola vez. Mantiene como desconocidos los costos no informados por el proveedor. Ambas vistas respetan la privacidad del inbox.

## Criterios de aceptación

La futura implementación debe demostrar estos casos con repositorios temporales, proveedores y `gh` simulados, y contadores de llamadas.

1. **Compatibilidad.** Sin activación, una tarea actual mantiene sus intentos, controles y entrega. Un único bloque sigue el camino serial.
2. **Concurrencia real.** Una barrera de prueba registra que A y B arrancaron antes de que termine cualquiera. Un tercer bloque independiente espera capacidad. C solo arranca cuando pasan A y B.
3. **Plan inválido.** Ciclos, rutas prohibidas o controles desconocidos producen cero despachos. Dos escritores sobre la misma ruta se consolidan antes de aprobar o se rechazan.
4. **Aislamiento.** Si A escribe un archivo de B o intenta salir por un enlace, se registra el desvío. El checkout original queda intacto y se bloquea la publicación.
5. **Camino exitoso.** Para A, B y C hay una planificación, una verificación global previa a revisión, una revisión independiente y un único PR autorizado. Se cuentan aparte los controles de publicación y CI.
6. **Fallo local.** Si A falla una vez y se corrige, hay dos despachos de A, uno de B y uno de C. El fallo local no consume una revisión con IA.
7. **Fallo cruzado.** Si pasan los bloques pero falla la integración, el candidato no llega a aprobación ni publicación. Se comprueba nuevamente el conjunto corregido.
8. **Invalidación.** Si cambia A tras la revisión, C se invalida y B puede reutilizarse con evidencia válida. Alterar el entorno de B obliga a repetir su prueba. El veredicto anterior nunca autoriza el árbol nuevo.
9. **Presupuesto y recuperación.** Con cuatro lanzamientos autorizados se impide un quinto. Pausar y reiniciar durante A y B no duplica procesos, consumo, reservas ni PR. Un despacho incierto queda visible y bloqueado.
10. **Trazabilidad.** El operador identifica bloque, espera, intento y resultado reutilizado. El consumo total coincide con los registros sin exponer texto privado.

## Decisiones

Empezar con dos workers limita el costo de validar el modelo. Una entrega común permite revisar interfaces y medir el costo por resultado. El motor coordina dependencias, pruebas y reintentos. La IA planifica, implementa, diagnostica cuando hace falta y revisa el conjunto de manera independiente.

## Desvíos

- `crew watch` muestra cada bloque como un evento del historial, con su letra, estado e intento. La tabla fija de la vista propuesta queda pendiente.
- Las pruebas rápidas corren de a una, sin opción para declararlas independientes.
- Un fallo de un control común se repara siempre con un único worker sobre el conjunto, también cuando parece venir de un solo bloque.
- Un hallazgo de la revisión sobre una ruta vuelve a su bloque. El motor no intenta deducir si cruza varios.
- Si Crew se interrumpe durante los controles comunes y ya no queda `maxAttempts`, `crew resume` rechaza la ejecución, igual que en el flujo serial. Los worktrees se conservan.
- Un corte en el instante en que se registra la integración puede bloquear la reanudación o contar un lanzamiento de más. Nunca habilita uno de más.

## Riesgos

- **Dependencias ocultas.** Fijar la interfaz compartida, probar la integración y serializar ante dudas.
- **Más costo que beneficio.** Comparar tareas equivalentes en serie y en paralelo con la misma base, modelos, criterios y controles. Medir tiempo hasta PR listo, esperas, lanzamientos, pruebas repetidas, tokens, costos disponibles y defectos.
- **Resultados obsoletos o duplicados.** Mantener una reserva verificable por bloque y vincular cada salida a sus entradas e intento.

El piloto solo justifica ampliar el uso si reduce el tiempo sin perder cobertura ni superar el límite de consumo acordado. Para volver al flujo serial se deshabilita la opción en nuevas tareas y se respetan las reservas vigentes.
