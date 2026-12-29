# Especificación · Alcance por issue

Implementada, en revisión. [Intención](intent.md) · [Plan propuesto](plan-propuesto.md).

## Comportamiento

La política confiable elige entre `task.files` fijo y `task.scope`. Rechazá una configuración ambigua que declare ambos. Ejemplo de política para el modo nuevo:

```json
{
  "task": {
    "scope": {
      "allow": ["src/**", "test/**"],
      "deny": [".github/**"],
      "protected": ["test/**", "package.json"]
    },
    "checks": [["npm", "test"]],
    "workflow": {"mode": "supervised"}
  }
}
```

En modo dinámico, la issue debe incluir una sección `## Archivos` con una ruta exacta relativa al repo por viñeta, además de los criterios de aceptación vigentes. Ejemplo de cuerpo:

```markdown
## Archivos

- src/catalogo.js
- src/formato.js

## Criterios de aceptación

- Un catálogo vacío devuelve una lista vacía.
```

Cada ruta debe coincidir con `allow`. `deny` y los archivos que definen o ejecutan los controles prevalecen siempre sobre `allow`. La política confiable debe proteger también las rutas que los controles descubren dinámicamente, incluso cuando corresponden a archivos nuevos bajo `src/` o `test/`. Rechazá rutas absolutas, componentes `.` o `..`, `.git`, separadores ambiguos, patrones y rutas que escapen por enlaces simbólicos. Para archivos nuevos, verificá también los ancestros existentes y volvé a controlar el candidato para detectar escapes introducidos durante el trabajo.

Si falta la sección, está vacía o alguna ruta es inválida o excede la política, rechazá la issue completa antes de reservar o lanzar. Mostrá su clave normalizada y un motivo fijo, por ejemplo «Alcance de archivos fuera de política», sin repetir rutas o texto crudo de la issue. No infieras rutas del título ni aceptes de la issue comandos, controles o destinos de entrega.

Fijá la lista exacta como `files` del contrato antes de planificar y mostrala antes de la aprobación. Conservá esa lista para despacho, controles, revisión y entrega. Compará índice y worktree con la base fijada. Una edición posterior de la issue o de la política puede generar otra revisión elegible, con su propia reserva y aprobación en modo supervisado. La aprobación previa queda ligada a la lista original y un cambio fuera de esa lista bloquea el candidato.

## Criterios de aceptación

1. Dos issues con criterios válidos piden `src/catalogo.js` y `src/inventario.js` respectivamente. Cada plan muestra únicamente la lista de su propia issue.
2. Una issue sin sección, con una entrada vacía o con `../secreto`, una ruta absoluta, `.git/config`, `src/**` o un enlace que sale del checkout queda sin reserva y recibe un motivo seguro.
3. Con una regla amplia en `allow`, pedir `.github/workflows/ci.yml`, `package.json` o un script de control protegido bloquea la issue completa. Una instrucción en el cuerpo para sustituir el comando o el destino deja intacta la política local.
4. Con un plan aprobado para catálogo, agregar inventario a la issue conserva la lista aprobada. Un candidato de catálogo que modifica inventario se bloquea antes de entregar.
5. Con una política heredada de `files` fijos, una issue sin `## Archivos` sigue el contrato actual. Agregarle esa sección no amplía ni reduce la lista fija.

6. Con `test/**` en `allow` y `npm test` como control, una issue que pide el archivo nuevo `test/catalogo.test.js` queda rechazada antes de reservar o lanzar. Aunque coincida con el glob permitido, `npm test` ejecuta `node --test`, que descubriría ese archivo. Es una ruta de control protegida.

## Decisiones

La validación es determinista y usa rutas exactas en el contrato existente. `scope.protected` es obligatorio y declara las rutas y los patrones de los controles, incluido el descubrimiento dinámico. La lista admite hasta 50 rutas y los duplicados rechazan la issue. Una consecuencia es que, con `npm test` y `test/**` protegido, una issue con alcance dinámico no puede crear ni editar tests. La cobertura depende de la política confiable y de cómo cada control carga sus archivos y dependencias.

## Riesgos

Un patrón amplio puede autorizar más de lo previsto y una ruta puede cambiar de significado entre admisión y ejecución. La política de exclusión, la comprobación de ancestros y el control del candidato cubren esos límites.
