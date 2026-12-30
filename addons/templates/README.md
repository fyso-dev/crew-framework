# Plantillas opcionales para JavaScript

Con Node.js 22 o superior, ejecutá el generador solo para la tarea en la que quieras usarlo. Está fuera de `src/` y `bin/`. Podés copiar esta carpeta por separado. El generador funciona sin instalar paquetes, llamar a un proveedor ni configurar Crew.

## Probar una plantilla

Desde la raíz del checkout de Crew Factory, prepará una carpeta nueva.

```sh
addon=addons/templates
caso=tickets
destino=$(mktemp -d)
node "$addon/scaffold.mjs" "$addon/examples/$caso/design.json" "$destino/solution.mjs"
cat "$destino/solution.mjs"
```

Leé [el pedido de tickets](examples/tickets/SPEC.md) y completá la función `decode` del módulo generado. Para probar el otro caso, repetí los pasos con `caso=runs` y completá `classify` según [el pedido de ejecuciones](examples/runs/SPEC.md). Los dos esqueletos fallan explícitamente al procesar una fila hasta que se complete esa parte.

Para verificar tu solución, copiá el control al mismo directorio y ejecutalo.

```sh
cp "$addon/examples/$caso/check.mjs" "$destino/"
node "$destino/check.mjs"
```

## Diseños disponibles

| Diseño JSON | Qué genera | Qué queda por decidir |
| --- | --- | --- |
| [`adapter`](examples/tickets/design.json) | Recorre una lista y conserva la primera fila válida por ID | `decode(row)` devuelve `{ id, title }` o `null` |
| [`counter`](examples/runs/design.json) | Inicializa los contadores y suma por categoría | `classify(row)` devuelve el nombre de una categoría o `null` |

El campo `name` nombra la función exportada. `counter` requiere una lista `buckets` de 1 a 32 categorías distintas. Usá nombres ASCII de hasta 64 caracteres que empiecen con minúscula y sigan con letras o números. Evitá palabras reservadas, propiedades de `Object.prototype` y los nombres de función `decode`, `classify` y `then`. La ruta de salida se pasa aparte y debe apuntar a un archivo `.mjs` nuevo dentro de una carpeta existente.

## Uso con Crew

Crew crea el worktree desde un commit. Si querés que el agente reciba el esqueleto, preparalo en la base de una rama de prueba antes de lanzar la tarea. Revisá el esqueleto completo junto con el cambio del agente, porque el diff de la tarea solo refleja lo que cambió desde esa base.

Para desarrollar desde cero, omití el generador. El addon no registra comandos, no dispara tareas ni cambia los permisos de Crew. La [comparación](../../docs/changes/templates/spec.md) usa repositorios locales descartables y reserva los controles de comportamiento hasta que el agente termina.

Consultá los [resultados de las cuatro muestras](../../docs/changes/templates/results.md). Para correr las pruebas del generador sin consumir tokens, usá `node --test addons/templates/test/scaffold.test.mjs`.
