# @getgitops/gitdb

## 0.12.0

### Minor Changes

Rendimiento de lectura y escritura. Antes cada operacion bloqueaba el event loop con
`JSON.stringify` pretty, `JSON.parse` del fichero anterior, `structuredClone` de toda la
tabla y comparaciones de auditoria sobre todas las filas.

- **Nuevo formato de fichero: una fila por linea.** Las tablas se guardan como
  `[\n{fila},\n{fila}\n]\n` en lugar de `JSON.stringify(rows, null, 2)`. Es JSON valido, mas
  rapido de generar, ocupa menos y los diffs de git son una linea por fila cambiada.
  Compatible hacia atras: los ficheros con el formato antiguo (y los ya fragmentados) se leen
  sin migracion y se reescriben en el formato nuevo en la siguiente escritura de esa tabla.
  Consecuencia: el primer commit tras escribir una tabla antigua reescribira todo el fichero.
  Las versiones anteriores tambien leen el formato nuevo (es JSON estandar).
- **Escritura sin re-parsear el fichero anterior.** Para saber si era un manifiesto de chunks
  solo se leen sus primeros bytes.
- **Cache de lectura para todas las tablas** (no solo las fragmentadas), invalidada por la firma
  del fichero (`ino:size:mtime:ctime`) y refrescada tras cada escritura reutilizando las filas
  no modificadas. Ya no se hace `structuredClone` de la tabla entera en cada lectura: las
  queries trabajan sobre filas compartidas de solo lectura y `select` clona unicamente las
  filas del resultado (tras `where`/`limit`/`offset`), tambien las relaciones incluidas. Las
  filas devueltas por `select` y `returning()` siguen siendo copias que se pueden mutar.
- **`FileManager.readEntityRowsShared()`** (interno) devuelve filas de la cache sin copiar;
  `readEntityRows()` sigue devolviendo una copia aislada.
- **Auditoria (`diffEntityRows`)** compara por referencia primero y serializa solo las filas
  candidatas, una vez por lado.
- **Commits.** `commitNow` se une al commit ya encolado que no ha empezado en lugar de encolar
  otro (se acabaron las rafagas de `commit started` / `commit skipped`). El `auto-interval`
  no ejecuta `git add`/`commit` si no hubo escrituras desde el ultimo commit, y
  `commit skipped, no staged changes` pasa a nivel debug.
- Nuevo `npm run bench` (`scripts/bench.ts`) con una tabla sintetica de ~100 MB.

## 0.4.0

### Minor Changes

- 6fea791: Add Sync Poll + Add Unique implementation

## 0.3.0

### Minor Changes

- dfe586f: Delete Documentation

## 0.2.0

### Minor Changes

- bb011c0: Initial version of package
