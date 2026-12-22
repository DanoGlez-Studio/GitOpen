# GitOpen: prompt por versiones

Cada funcionalidad es una versión `0.X.0` y se hace en su propia sesión. Para empezar una, pega esto cambiando el número:

```text
Lee docs/roadmap.md entero. Haz la versión 0.X.0 siguiendo «Reglas para todas las versiones» y su sección.
No adelantes trabajo de versiones posteriores. Si el código ya no coincide con lo que dice el documento, manda el código: dímelo y adapta el plan.
Este chat solo coordina: reparte el trabajo en subchats como dice «Reparto en subchats» y lanza a la vez los que no dependan entre sí.
Antes de programar, dime en pocas líneas qué hará cada subchat y qué decisiones necesitas de mí.
```

## Índice

| Versión | Qué trae | Tamaño | Estado |
|---|---|---|---|
| 0.1.1 | Dos fallos: lados cambiados en el rebase y `PATH` de la app | Pequeño | Hecha en la 0.2.1 |
| 0.2.0 | Submódulos | Grande | Hecha |
| 0.3.0 | Actualizaciones automáticas, CSP y tests de interfaz | Medio | Hecha, sale en la 0.8.0 |
| 0.4.0 | Diff con sintaxis, palabras cambiadas y lado a lado | Grande | Hecha, sale en la 0.8.0 |
| 0.5.0 | Preparar y descartar líneas sueltas | Medio | Hecha, sale en la 0.8.0 |
| 0.6.0 | Deshacer la última acción y ver el reflog | Grande | Hecha, sale en la 0.8.0. Sacar las acciones de `RepoView.tsx` pasa a la 0.14, con el registro de acciones |
| 0.7.0 | Interfaz en inglés y español | Grande | Hecha, sale en la 0.8.0 |
| 0.8.0 | Editor de conflictos | Grande | Hecha |
| 0.9.0 | Imágenes, contenido de stashes, comparar ramas y archivos en árbol | Medio | Hecha, sale en la 0.11.0 |
| 0.10.0 | Historial completo y búsqueda avanzada | Medio | Hecha, sale en la 0.11.0 |
| 0.11.0 | Progreso y cancelar | Medio | Hecha |
| 0.12.0 | Crear pull requests | Pequeño | Hecha, sale en la 0.8.0 |
| 0.13.0 | Ver pull requests y su CI | Grande | Hecha |
| 0.14.0 | Paleta de comandos y atajos | Medio | Hecha, sale en la 0.15.0 |
| 0.15.0 | Arrastrar ramas en el grafo | Medio | Hecha |
| 0.16.0 | Worktrees | Medio | Hecha, sale en la 0.13.0 |
| 0.17.0 | Git LFS | Medio | Hecha, sale en la 0.15.0 |
| 0.18.0 | Chino, portugués y japonés | Medio | Hecha |
| 0.19.0 | Todo lo de la 1.0 que no depende de usarla: commits mal escritos, pruebas del recorrido completo, rendimiento y documentación | Medio | Hecha |
| 1.0.0 | Estabilizar, listas de miles de archivos cambiados, ignorar archivos y actualizaciones que se descargan solas | Medio | Hecha. La app instalada se prueba sola en Windows y Linux en cada publicación (`installed.yml`); lo añadido al final solo se ha probado contra el núcleo, en navegador |

Después de la 0.9 viene la **0.10**, no la 1.0. Un arreglo entre versiones sube el último número: `0.4.1`.

**Dependencias:** 0.5 va después de 0.4, 0.8 reutiliza piezas de 0.4 y 0.5, y 0.13 va después de 0.12. El resto se puede reordenar, pero cuanto más tarde llegue la 0.7, más textos habrá que traducir.

---

## Reglas para todas las versiones

### Antes de programar
1. Lee `AGENTS.md`, `README.md` y los archivos que cite la versión.
2. Si otra sesión está trabajando en esta carpeta, usa un worktree aparte. Parte de `main` actualizado y crea una rama `feat/0.X-nombre` (`fix/…` si es un arreglo).
3. Comprueba que las librerías que se proponen siguen mantenidas y sirven para las versiones de Tauri, React y Vite del proyecto.

### Al programar
- **Lecturas** con `git2`, **escrituras y remotos** con el `git` del usuario (`ops.rs`). Las excepciones se indican en su versión y se anotan en `AGENTS.md`.
- Cada comando nuevo necesita cuatro cosas: la función en su módulo, `#[tauri::command(async)]` en `lib.rs`, su entrada en `generate_handler!` y su tipo en `src/api.ts`.
- Las acciones que cambian el repositorio pasan por `run()` de `src/repo/useRepoData.ts`: muestra el estado ocupado, enseña el error y recarga.
- Nada se pierde sin avisar: confirmación (`ui.confirm` con `danger`) o forma de deshacerlo.
- Nunca pidas ni guardes contraseñas ni tokens.
- Nombres de rama, rutas y SHA viajan como argumentos separados, nunca dentro de un texto que interprete una shell. Pon `--` antes de las rutas.
- Usa las variables de color de `App.css` y comprueba los temas claro y oscuro.
- Dos botones visibles de la misma vista no hacen lo mismo. Los menús contextuales y los atajos no cuentan.
- Todo lo nuevo debe funcionar con teclado y en macOS, Windows y Linux.
- Textos en español hasta la 0.7. Desde entonces, siempre en español e inglés, y desde la 0.18, en los cinco idiomas.

### Casos que hay que probar siempre que apliquen
Repositorio sin commits, HEAD separado, sin remotos, merge o rebase a medias, rutas con espacios, acentos y emojis, archivos con CRLF, archivos que no son UTF-8, archivo sin salto de línea final y repositorio muy grande.

### Hecho significa
1. `pnpm build && (cd src-tauri && cargo test)` pasa; desde la 0.3, también `pnpm test`.
2. La lógica nueva de Rust tiene tests con repositorios temporales, como los de `ops.rs`.
3. Se ha probado en la app real (`pnpm tauri dev`) con un repositorio de prueba, nunca con uno de trabajo. Di qué has probado y qué no.
4. `README.md` refleja lo nuevo en «Features» y lo quita de «Coming next».
5. La versión está subida en `package.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock` y `src-tauri/tauri.conf.json`.
6. El estado de la versión está actualizado en el índice de este documento.

### Publicar
1. Abre un pull request hacia `main`, con commits sin coautor de IA. Se fusiona con squash cuando `scripts/check.sh` pase en el Mac. Desde la 1.0 no se espera a la CI de Windows y Linux, que sigue corriendo: las reglas vigentes están en `RULES.md`.
2. `git tag v0.X.0` sobre `main` y `git push origin v0.X.0`. Se pueden juntar varias versiones terminadas en un solo build, con el número de la última.
3. El workflow Release crea un borrador con Windows y Linux, y `scripts/release-macos.sh` le añade el Mac firmado y notarizado. Escribe las novedades para usuarios, no para programadores.
4. Comprueba las descargas y publica el borrador: el usuario ha pedido que cada build salga sin esperar su visto bueno.

---

## Reparto en subchats

Hay dos niveles:
- **Una sesión por versión**, en su propio worktree. Es el chat principal de esa versión.
- **Varios subchats dentro de cada versión**: subagentes (herramienta `Agent`) que hacen una parte y devuelven solo un resumen.

### Qué hace el chat principal
Decide, reparte, integra y habla con el usuario. Para no llenarse:
- No programa las partes repartidas ni lee archivos enteros que solo necesite un subchat. Para explorar el código, usa un subagente `Explore`.
- No pega diffs largos ni salidas completas de tests: pide resultado y errores.
- Sí escribe el contrato y la integración, y revisa los diffs de lo delicado: lo que borra datos, reescribe historial o toca permisos.

### Pasos
1. **Contrato.** Crea la rama de la versión. Define los tipos en `src/api.ts`, las firmas de los comandos en Rust y los archivos de cada subchat. Déjalo compilando y haz commit: todos parten de ahí.
2. **Reparto.** Lanza en un solo mensaje todos los subchats que no dependan entre sí, cada uno con `isolation: "worktree"`. Tres a la vez como máximo. Si uno necesita el resultado de otro, espera.
3. **Integración.** Une las ramas de una en una y compila tras cada una. Conecta las partes en los archivos compartidos.
4. **Revisión.** Lanza un subchat nuevo que no haya escrito el código. Recibe la sección de la versión y el diff, busca fallos y no edita nada.
5. **Correcciones.** Envía cada fallo al subchat que escribió esa parte, que ya tiene el contexto (`SendMessage`).
6. **Cierre.** El chat principal pasa todas las comprobaciones, prueba la app, sube la versión y abre el pull request.

### Archivos compartidos
Solo los toca el chat principal: `src/api.ts`, `src-tauri/src/lib.rs`, `src/App.tsx`, `src/App.css`, `src/components/RepoView.tsx`, `package.json`, `pnpm-lock.yaml`, `Cargo.toml`, `Cargo.lock`, `tauri.conf.json`, `README.md`, `AGENTS.md` y este documento.

Cada subchat trabaja en archivos propios, a ser posible nuevos, con su CSS aparte. Si necesita cambiar uno compartido, lo pide en su resumen. Dos subchats nunca editan el mismo archivo a la vez. La tabla de abajo indica las excepciones.

### Qué se le manda a cada subchat
No ve la conversación, así que el encargo tiene que bastarse solo:

```text
Proyecto: GitOpen. Lee AGENTS.md y, en docs/roadmap.md, «Reglas para todas las versiones» y la sección 0.X.0.
Haz solo esta parte: <qué>.
Rama base: <rama>, commit <sha>. Antes de empezar, comprueba que tu worktree contiene ese commit; si no, ejecuta git merge --ff-only <sha>.
Puedes editar: <archivos>. No toques nada más; si hace falta, dilo al final.
Contrato que debes respetar: <tipos y firmas>.
Hecho cuando: <comandos y casos concretos>.
Haz commit en la rama de tu worktree. No hagas push, ni pull request, ni cambies la versión, ni lances otros subagentes.
Responde en 15 líneas como máximo: rama y commit, qué has hecho, qué has comprobado y qué no, y qué debe conectar el chat principal. Sin pegar código ni registros.
```

### Reparto de cada versión
Es el punto de partida: si el código ha cambiado, ajústalo. Los subchats de una fila van a la vez, salvo que se diga otra cosa.

| Versión | Subchat A | Subchat B | Subchat C |
|---|---|---|---|
| 0.1.1 | Lados del conflicto: `resolve` en `ops.rs`, `DiffView`, `WorkingPanel` | `PATH`: módulo nuevo `env.rs`; el principal lo conecta en `ops.rs` | – |
| 0.2.0 | Ya en curso: no cambies su forma de trabajar | – | – |
| 0.3.0 | Aviso y ajustes de actualización en la interfaz | `release.yml` y comprobación de versiones | Vitest, primeros tests y `ci.yml` |
| 0.4.0 | Rust: opciones de `build_diff` y contenido de archivos | Sintaxis: worker y temas | Palabras cambiadas y emparejado, como funciones puras. Al terminar, otro subchat hace las vistas |
| 0.5.0 | Rust: parche por líneas, con bytes y huella | Interfaz: selección con ratón y teclado | – |
| 0.6.0 | `undo.rs` y sus tests | Vista «Actividad» con el reflog | Sacar las acciones de `RepoView.tsx` a un hook. Aquí es el dueño del archivo |
| 0.7.0 | Rust: errores con código | Primero, el sistema de idiomas | Después de B, mover los textos en lotes de archivos distintos. El principal une las claves |
| 0.8.0 | Rust: unión a tres bandas y guardado | Interfaz del editor con datos de ejemplo | – |
| 0.9.0 | Imágenes | Contenido de stashes | Comparar ramas y commits |
| 0.10.0 | Rust: páginas del grafo y no releer sin cambios | Rust: búsqueda en un módulo nuevo | Interfaz de filtros y resultados |
| 0.11.0 | Rust: leer el progreso y cancelar | Interfaz: barra y notificación | – |
| 0.12.0 | Es pequeña: un solo subchat | – | – |
| 0.13.0 | `forge.rs` y GitHub | Interfaz con respuestas guardadas | Después de A, GitLab |
| 0.14.0 | Primero, el registro de acciones | Después, la paleta y su búsqueda | Después, ajustes de atajos y menú nativo |
| 0.15.0 | Arrastre y destinos válidos en `CommitGraph` | Rust: vista previa de merge y rebase | – |
| 0.16.0 | Rust: worktrees y tests | Interfaz: lista y diálogos | Revisar lo que supone que `.git` es una carpeta |
| 0.17.0 | Rust: detectar, seguir y descargar | Interfaz: marcas, avisos y tamaños | – |
| 0.18.0 | Primero, el sistema de idiomas | Después, un subchat por idioma | Al final, otro distinto revisa cada traducción |
| 1.0.0 | Pruebas del recorrido completo | Rendimiento | Documentación |

### Versiones que se pueden hacer a la vez
Cada una en su sesión y su worktree, nunca dos en la misma carpeta:

1. 0.1.1, en paralelo con la 0.2 ya en curso
2. 0.3 y 0.4
3. 0.5 sola
4. 0.6 sola: mueve mucho código de `RepoView.tsx`
5. 0.7 sola: toca casi todos los archivos
6. 0.8 y 0.9
7. 0.10, 0.11 y 0.12
8. 0.13 sola
9. 0.14 sola: cambia menús y atajos en toda la app
10. 0.15 y 0.16
11. 0.17, después 0.18 y después 1.0

Aunque se programen a la vez, se fusionan y publican **en orden de número**. Cuando una entra en `main`, las demás se actualizan, resuelven conflictos y repiten las comprobaciones. La versión se sube justo antes de fusionar, para que dos ramas no choquen por el número.

### Cuándo no repartir
Si una parte cuesta más explicarla que hacerla, o dos partes necesitan el mismo archivo, va en un solo subchat. Más subchats gastan más y añaden integración: se reparte para ir más rápido o mantener limpio el chat principal, no por llegar a tres.

---

## 0.1.1: dos fallos que conviene arreglar ya

### A. «Usar la mía» elige la versión contraria durante un rebase
**Problema:** `ops::resolve` traduce «la mía» a `git checkout --ours`. En un rebase Git invierte los lados: `--ours` es la rama de destino y `--theirs` son tus commits. Comprobado con un repositorio de prueba. También afecta a Pull con rebase, y quien pulse el botón puede perder su cambio.

**Qué hacer:**
- Pon nombres que digan de dónde viene cada lado, según `status.state`:
  - merge: rama actual / rama que se fusiona;
  - rebase: rama de destino / tu commit;
  - cherry-pick: rama actual / commit que se aplica;
  - revert: rama actual / resultado de revertir.
- Cambia los botones y la leyenda de `DiffView.tsx`, y los botones y el menú de `WorkingPanel.tsx`, que repiten el mismo fallo.
- Trata los conflictos en los que un lado borró el archivo: ahí `checkout --ours` o `--theirs` falla. Hay que ofrecer «Conservar el archivo» y «Borrarlo» (`git rm`).

**Hecho cuando:** hay tests de merge, rebase y borrado contra modificación, y cada botón deja el contenido que anuncia.

### B. La app no hereda el `PATH` de la terminal
**Problema:** al abrirla desde el Dock o el Finder, una app de macOS recibe un `PATH` mínimo, sin `/opt/homebrew/bin` ni gestores de versiones como nvm. En algunos escritorios Linux pasa algo parecido. `ops.rs` no lo compensa, así que pueden fallar hooks (husky), `git-lfs`, la firma con `gpg` y algunos gestores de credenciales, aunque el README promete que funcionan. Es una deducción del código: reprodúcelo primero con un hook que escriba su `PATH`.

**Qué hacer:**
- Al arrancar en macOS y Linux, obtén el `PATH` de la shell de inicio de sesión del usuario una sola vez, con un límite de 2 o 3 segundos, y úsalo en `git_command`.
- Delimita la salida con marcadores, porque los archivos de inicio pueden imprimir otros textos.
- Si falla, sigue con el `PATH` actual más las carpetas habituales. No bloquees la ventana. En Windows no hace falta.

**Hecho cuando:** un hook que llama a un programa de Homebrew funciona con la app instalada y abierta desde el Finder.

---

## 0.2.0: submódulos

**Ya está en curso** en la rama `feat/submodules`. Si la retomas, lee antes lo que ya hay en ella y continúa desde ahí. Esta lista sirve para comprobar que no falta nada.

**Objetivo:** que los repositorios con submódulos funcionen sin terminal.

- Lista con su estado: sin descargar, al día, en otro commit, con cambios o en conflicto.
- Descargar, actualizar, abrir en una pestaña, añadir y quitar. Al clonar, opción de incluirlos.
- El diff muestra «de abc123 a def456» y los commits entre ambos, no un texto suelto.
- Al cambiar de rama se actualizan si cambiaron, sin perder cambios ni commits hechos dentro. Si alguno no se puede mover, explica por qué.
- Las URL vienen del repositorio: no relajes `protocol.file.allow` ni otras protecciones de Git en la app. Los tests pueden permitirlo solo para sus repositorios temporales.

**Hecho cuando:** un repositorio con submódulos anidados se clona y actualiza desde la app, y hay tests de un submódulo con cambios y de otro con commits sin rama.

---

## 0.3.0: actualizaciones automáticas y base de calidad

**Objetivo:** que quien instale la 0.3 reciba las siguientes sin volver a la web. Va pronto porque quien tenga una versión anterior tendrá que actualizar a mano.

**Necesita del usuario:** crear la clave de firma del actualizador con `pnpm tauri signer generate`, guardarla con copia de seguridad y añadir `TAURI_SIGNING_PRIVATE_KEY` y `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` a los secretos del repositorio. El agente no debe ver esos valores; solo necesita la clave pública. **Si se pierde la clave privada, las apps instaladas no podrán volver a actualizarse solas.** No es la firma de Apple ni de Microsoft.

**Actualizador**
- Añade `tauri-plugin-updater` y `tauri-plugin-process`, con sus permisos en `capabilities/default.json`.
- En `tauri.conf.json`: `bundle.createUpdaterArtifacts`, la clave pública y el endpoint `https://github.com/DanoGlez-Studio/GitOpen/releases/latest/download/latest.json`.
- En `release.yml`: pasa los secretos a `tauri-action` y comprueba que sube `latest.json` y las firmas.
- Busca al arrancar y una vez al día, sin avisar si falla la red. Si hay versión nueva, muestra un aviso con «Ver novedades», «Actualizar» y «Más tarde».
- Pide permiso antes de descargar y reiniciar. No reinicies si hay una operación de Git en marcha.
- En Ajustes: versión actual, «Buscar actualizaciones» y un interruptor para desactivarlo.
- Mira qué formatos de Linux admite el plugin. En los que no, enlaza a la descarga.

**Seguridad y tests**
- Sustituye `"csp": null` por una política restrictiva que permita solo lo propio de la app y la comunicación de Tauri. La app pone estilos en línea con `style={…}`: comprueba que siguen funcionando en la versión compilada, no solo en desarrollo.
- Añade Vitest, `pnpm test` y su paso en `ci.yml`. Empieza por funciones puras: `commitWebUrl`, `relativeTime` y `repoNameFromUrl`.
- Haz que CI falle si las versiones de los cuatro archivos no coinciden.

**Fuera:** canal beta, y firma de Apple y Microsoft. El workflow ya admite los secretos de Apple.

**Hecho cuando:** una app instalada con una versión menor se actualiza y reinicia contra un servidor de pruebas, y una firma incorrecta se rechaza. La prueba completa con GitHub solo es posible al publicar la siguiente versión: dilo así.

---

## 0.4.0: un diff que se lee bien

**Objetivo:** entender un cambio sin abrir el editor.

**Pantalla**
- Colores de sintaxis según la extensión, en claro y oscuro.
- Palabras cambiadas resaltadas dentro de cada línea, con `--add-strong` y `--del-strong`, que ya existen.
- Botón «Unificado / Lado a lado», recordado con `useStored`. Si no hay ancho suficiente, usa unificado.
- Opciones para ignorar espacios, ajustar líneas largas y ampliar el contexto alrededor de un bloque.
- Botones para ir al cambio anterior y al siguiente.

**Cómo**
- Divide `DiffView.tsx` en cabecera, vista unificada, vista lado a lado y línea.
- Sintaxis: Shiki con su motor de JavaScript, para no abrir la CSP a WebAssembly, y cargando cada lenguaje solo cuando haga falta.
- Colorear solo los bloques falla con comentarios o textos de varias líneas. Añade un comando que devuelva el contenido completo de cada lado, colorea el archivo entero en un worker y asigna los colores por `oldNo` y `newNo`. Si el archivo es muy grande, muestra el texto sin colores.
- Palabras cambiadas: función pura en TypeScript que empareja las líneas borradas y añadidas de un mismo tramo. Si se parecen poco, no resaltes nada.
- `MAX_DIFF_LINES` es 20.000 y hoy se pintan todas las filas. Pinta solo las visibles, como `CommitGraph.tsx`.
- Ignorar espacios y ampliar contexto son parámetros de `build_diff`. **Cuidado:** `hunk_patch` elige el bloque por su posición, así que debe usar el mismo diff que se ve. Con espacios ignorados, desactiva preparar bloques.
- Un color que llega tarde no debe mover el texto ni aplicarse a otro archivo.

**Fuera:** imágenes (0.9), líneas sueltas (0.5) y editar en el diff.

**Hecho cuando:** hay tests de palabras, del emparejado lado a lado y de las opciones de `build_diff`; un diff de 20.000 líneas se desplaza con fluidez; y preparar, quitar y descartar bloques sigue funcionando en las dos vistas.

---

## 0.5.0: preparar líneas sueltas

**Objetivo:** hacer commits limpios aunque haya cambios mezclados en un mismo bloque.

**Pantalla**
- Selección por número de línea: clic, arrastre y Mayús+clic. También con teclado.
- Los botones del bloque pasan a «Preparar 3 líneas», «Quitar 3 líneas» o «Descartar 3 líneas». Escape limpia la selección antes de cerrar el diff.
- Descartar pide confirmación.

**Cómo**
- Añade `apply_lines` junto a `apply_hunk`. Construye un parche parcial en Rust con esta regla al **preparar**:
  - `+` no elegida: se quita;
  - `-` no elegida: pasa a ser contexto.
- Al **quitar o descartar** el parche se aplica con `-R`, y la regla es la contraria:
  - `+` no elegida: pasa a ser contexto;
  - `-` no elegida: se quita.
- Recalcula las cabeceras `@@`.
- `hunk_patch` usa `from_utf8_lossy`, que estropea archivos que no son UTF-8. Construye los parches con bytes, también para bloques enteros.
- El archivo puede cambiar entre ver el diff y pulsar. Envía una huella del bloque y, si no coincide, no apliques nada y recarga.

**Casos:** archivo nuevo sin seguimiento, borrado, renombrado, CRLF, línea final sin salto y selección en varios bloques.

**Hecho cuando:** cada caso tiene un test que compara bytes, y preparar unas líneas y luego quitarlas deja el índice igual que al principio.

---

## 0.6.0: deshacer y recuperar

**Objetivo:** que nadie tema romper su repositorio.

**Pantalla**
- Botón «Deshacer» con el nombre de la acción («Deshacer merge de feature») y ⌘Z / Ctrl+Z. Dentro de un campo de texto, el atajo sigue deshaciendo texto.
- Tras una acción reversible, aviso con «Deshacer».
- Vista «Actividad» con el reflog de HEAD: fecha, acción y commit, con «Crear rama aquí» y «Volver a este punto».

| Acción | Cómo se deshace |
|---|---|
| Commit | `reset --soft` al anterior; el primero del repositorio es un caso aparte |
| Amend | `reset --soft` al commit original |
| Merge, rebase, cherry-pick, revert, pull | Volver a la punta anterior con `reset --keep` |
| Reset soft o mixed | Devolver la rama y el índice a como estaban |
| Reset hard | Volver a la punta y recuperar los cambios guardados antes |
| Cambiar de rama | Volver a la anterior |
| Crear, renombrar o borrar rama local | La operación contraria, con su upstream |
| Borrar etiqueta local o stash | Recrearlos con su SHA |
| Descartar cambios | Restaurar la copia hecha antes |
| Push y borrar en el remoto | **No se deshace**: no ofrezcas el botón |

**Cómo**
- Módulo nuevo `undo.rs`. Antes de cada acción guarda HEAD, rama, punta e índice, y al terminar, el estado final. Historial por repositorio y solo durante la sesión.
- Antes de deshacer, comprueba que el repositorio sigue en el estado final guardado. Si cambió por fuera, explícalo y no hagas nada.
- Usa `reset --keep`, no `--hard`: se detiene si fuera a pisar cambios locales.
- `git stash create` guarda los cambios sin tocar la lista de stashes, pero no incluye archivos sin seguimiento. Guarda esos con `git hash-object -w`, y avisa si son muy grandes.
- Si una acción queda en conflicto, lo que procede es «Abortar», no «Deshacer».
- Aprovecha para sacar las acciones de `RepoView.tsx` (742 líneas) a un hook, sin cambiar lo que hacen y en un commit aparte.
- Corrige los textos «No se puede deshacer» que dejen de ser verdad.

**Fuera:** rehacer, y conservar el historial al cerrar la app.

**Hecho cuando:** cada fila tiene un test de ida y vuelta, y hay otro en el que el repositorio cambió por fuera y no se toca nada.

---

## 0.7.0: inglés y español

**Objetivo:** que cualquiera pueda usar GitOpen y contribuir.

**Pantalla:** selector «Sistema / Español / English» en Ajustes, sin reiniciar. Si el idioma del sistema no está, inglés.

**Cómo**
- Archivos `src/i18n/es.ts` y `en.ts`, con tipos que hagan fallar `pnpm build` si falta una clave. Basta una función propia con variables y plurales (`Intl.PluralRules`); no hace falta una librería.
- Mueve todos los textos: botones, menús, `title`, `aria-label`, avisos y diálogos. `api.ts` tiene fijado `"es"` en fechas, y `RepoView.tsx` en números.
- Rust también devuelve español: `explain()`, los `Err("…")` y la cabecera «conflictos» de `conflict_view`. Cambia el error a `{ code, params, detail }` y traduce en la interfaz. `detail` conserva el mensaje original de Git.
- Busca lógica que dependa del texto de un error, como `deleteBranch`, y haz que use el código.
- Los atajos muestran `⌘` también en Windows y Linux. Crea una función que escriba `Ctrl` donde toque.
- Decide y anota un glosario: qué términos de Git se quedan en inglés.
- Actualiza `AGENTS.md`: todo texto nuevo va en los dos idiomas.

**Hecho cuando:** no quedan textos sueltos en `src/` ni en Rust, un test comprueba que las claves y variables coinciden, y las pantallas principales se ven bien en ambos idiomas.

---

## 0.8.0: editor de conflictos

**Objetivo:** resolver un conflicto normal sin salir de GitOpen.

**Pantalla**
- Los dos lados arriba, con los nombres de la 0.1.1, y el resultado editable abajo.
- En cada conflicto: usar un lado, el otro, ambos (eligiendo el orden) o editar a mano.
- Contador «2 de 5 resueltos», anterior y siguiente, y opción de ver la versión original común.
- «Guardar y marcar resuelto» se activa cuando no queda ninguno. Si se cierra con cambios sin guardar, avisa.
- Lista de archivos en conflicto para pasar al siguiente.

**Cómo**
- Lee la base y los dos lados del índice (etapas 1, 2 y 3) con `git2`, no de las marcas `<<<<<<<` del archivo: el usuario puede haberlas editado.
- Calcula la unión a tres bandas en Rust y devuelve tramos: resueltos o en conflicto, con sus tres versiones.
- Si el archivo del disco ya tiene ediciones del usuario, no las pises: pregunta si seguir con ellas o empezar de nuevo.
- Para editar, CodeMirror 6. Mide cuánto aumenta la descarga y cárgalo solo al abrir el editor.
- Guarda en el archivo y ejecuta `git add`. Conserva saltos de línea, codificación, permisos y línea final. Comprueba antes que el archivo no cambió en el disco.
- Binarios y borrado contra modificación siguen con la elección de archivo completo.

**Fuera:** resolver con IA y abrir herramientas externas.

**Hecho cuando:** hay tests de la unión a tres bandas y se ha completado un merge y un rebase con varios conflictos sin usar la terminal.

---

## 0.9.0: imágenes, stashes y comparar

**Objetivo:** poder ver lo que hoy es opaco.

- **Imágenes** (PNG, JPEG, GIF, WebP, SVG): antes y después, con dimensiones y peso; vista lado a lado y superpuesta con deslizador. Lee los bytes con un comando que limite el tamaño. Muestra los SVG con `<img>`, nunca insertados en la página, porque pueden contener scripts. Ajusta `img-src` en la CSP.
- **Stash:** al pulsar uno se ven sus archivos y diffs, y se puede aplicar entero o restaurar un archivo. Un stash es un commit: compáralo con su primer padre. Los archivos sin seguimiento están en su tercer padre, si existe.
- **Comparar:** elige dos ramas, etiquetas o commits y muestra commits y archivos distintos. Dos modos con nombres claros: «Qué aporta esta rama» (desde el antepasado común) y «Diferencia directa». Entrada desde el menú de rama y con ⌘/Ctrl+clic en dos commits.
- **Archivos en lista o en árbol:** un botón junto a la lista de archivos cambiados cambia entre las dos vistas, y se recuerda. En árbol, las carpetas se pliegan, las que solo tienen una dentro se juntan (`src/components`) y cada una dice cuántos archivos tiene. Sirve para commits, stashes, comparaciones y cambios sin confirmar, donde una carpeta se prepara, se quita o se descarta entera.
- Amplía `DiffSource` con una comparación entre dos commits y reutiliza `DiffView` y la lista de archivos de `CommitPanel`.

**Hecho cuando:** hay tests de stash con y sin archivos nuevos y de los dos modos de comparar, incluidas dos ramas sin antepasado común.

---

## 0.10.0: historial completo y búsqueda

**Objetivo:** encontrar cualquier cambio, por antiguo que sea.

**Pantalla**
- Al llegar al final se cargan más commits, sin saltos. Sustituye el aviso de los 5.000.
- Filtros: mensaje, autor, fechas, archivo y texto añadido o quitado. Resultados en el grafo o en lista.
- Filtrar el grafo por rama y ocultar ramas, recordado por repositorio.

**Cómo**
- `commit_log` ya acepta un límite. Mide primero con un repositorio de unos 100.000 commits; si ampliar el límite no es fluido, guarda en Rust el estado del recorrido y del grafo y envía páginas.
- `load()` relee todo el historial con cada cambio de archivo. Compara antes las puntas de las ramas y, si no han cambiado, actualiza solo el estado de trabajo.
- Buscar por contenido (`git log -S`) no existe en `git2`. Usa el `git` del usuario con `-z` y un formato propio, y anota la excepción en `AGENTS.md`.
- La búsqueda avanzada se puede cancelar, y los resultados de una anterior nunca pisan a los de la nueva.
- Saltar a un commit no cargado carga hasta él.

**Hecho cuando:** se encuentra el primer commit de un repositorio grande, editar un archivo no relee el historial y hay tests de paginación del grafo: en páginas sale igual que de una vez.

---

## 0.11.0: progreso y cancelar

**Objetivo:** saber qué pasa en las operaciones largas y poder pararlas.

**Pantalla:** barra con fase y porcentaje en clonar, fetch, pull y push, con «Cancelar». Al acabar una acción lanzada por el usuario con la ventana en segundo plano, notificación del sistema, si la permite.

**Cómo**
- Función nueva en `ops.rs` que lea `stderr` poco a poco, con `--progress`. Git separa los avances con `\r`, no con `\n`.
- Envía el avance con un `Channel` de Tauri, como mucho unas diez veces por segundo. Lee `stdout` y `stderr` a la vez para no bloquear el proceso.
- Cada operación tiene un identificador. Al cancelar, termina también los procesos hijos (`ssh`, `git-remote-https`): grupo de procesos en macOS y Linux, Job Object en Windows.
- Tras cancelar, recarga y comprueba el estado. Un clonado cancelado borra solo la carpeta que creó esa operación, nunca una que ya existía.
- Cancelar un push no garantiza que el servidor no lo haya recibido: dilo y haz fetch.
- No ofrezcas cancelar en pasos locales que puedan quedar a medias.
- El fetch automático usa lo mismo sin avisos y no bloquea las acciones locales.

**Hecho cuando:** hay tests del lector de progreso y de la cancelación, y no quedan procesos de Git al cancelar en los tres sistemas. Si alguno no se ha podido probar, dilo.

---

## 0.12.0: crear pull requests

**Objetivo:** pasar de la rama a la PR con un clic, sin iniciar sesión en GitOpen.

- Botón «Crear PR» en la barra y en el menú de rama. En GitLab dice «Crear merge request».
- Si la rama no está subida o tiene commits pendientes, ofrece hacer push antes.
- Abre en el navegador la página de creación con las ramas ya elegidas. Generaliza `commitWebUrl` con una función para GitHub, GitLab, Bitbucket y Codeberg.
- Averigua la rama principal con `refs/remotes/origin/HEAD`; si no existe, deja que la elija la web.
- Si hay `origin` y `upstream`, trátalo como fork y propone la PR hacia `upstream`.
- Tras el primer push de una rama, ofrece «Crear PR» en el aviso.
- Codifica los nombres de rama en la URL y quita cualquier credencial del remoto.
- Servidores propios: permite indicar en Ajustes qué servicio usa un dominio.

**Hecho cuando:** hay tests de URL para cada servicio, con HTTPS y SSH, forks y ramas con `/`, `#` y acentos.

---

## 0.13.0: ver pull requests y su CI

**Objetivo:** saber qué está pendiente sin abrir el navegador.

**Decisión de partida:** usar `gh` y `glab` si están instalados y con la sesión iniciada. Así GitOpen no guarda tokens, igual que hace con Git. Si faltan, explica cómo instalarlos y conserva lo de la 0.12.

**Pantalla**
- Sección «Pull requests» en la barra lateral: abiertas, mías y pendientes de mi revisión.
- Marca en las ramas del grafo con PR: abierta, borrador, aprobada o con CI fallando.
- Ficha con descripción, revisiones, comprobaciones y conflictos.
- Acciones: traer la rama, abrir en el navegador, crear con título y descripción, y fusionar con confirmación.

**Cómo**
- Módulo `forge.rs` con una interfaz común para GitHub y GitLab. Pide JSON (`gh pr list --json …`) y no interpretes texto pensado para personas.
- Actualiza al abrir, tras fetch o push y cada pocos minutos con la ventana delante. Respeta los límites del servicio.
- Sin red, el resto de la app funciona igual.
- La descripción viene de terceros: muestra Markdown sin HTML y abre los enlaces fuera.
- Para traer una PR de un fork usa `gh pr checkout`.
- Los tests usan respuestas guardadas y sin datos de repositorios reales.

**Fuera:** comentar línea a línea y Bitbucket.

**Hecho cuando:** funciona con un repositorio de prueba en GitHub y otro en GitLab, y también sin `gh`, sin sesión y sin red.

---

## 0.14.0: paleta de comandos y atajos

**Objetivo:** hacer todo sin ratón.

- ⌘K / Ctrl+K abre una paleta con búsqueda aproximada: acciones, ramas, etiquetas, commits, archivos cambiados y repositorios recientes. Lo más usado sale primero.
- Crea un registro único de acciones (`id`, texto, atajo, si está disponible y qué ejecuta). Menús, barra y paleta salen de él, sin lógica repetida.
- Las acciones no disponibles salen desactivadas con el motivo.
- Atajos para commit, push, pull, fetch, nueva rama, stash, preparar archivo y cambiar de pestaña. Evita los que ya usan el sistema o los campos de texto.
- «?» muestra los atajos. En Ajustes se pueden cambiar, con aviso si se repiten.
- Menú nativo de la aplicación con las mismas acciones.
- Revisa foco y lectores de pantalla en diálogos, menús y listas.

**Hecho cuando:** se puede preparar, confirmar, cambiar de rama y hacer push solo con teclado, y hay tests de la búsqueda y de los atajos repetidos.

---

## 0.15.0: arrastrar en el grafo

**Objetivo:** hacer visualmente las operaciones entre ramas.

- Arrastrar una rama sobre otra abre un menú: merge, rebase o crear PR, con los nombres de ambas. Nunca se ejecuta al soltar.
- Arrastrar un commit sobre la rama actual: cherry-pick.
- Arrastrar la etiqueta de una rama a otro commit: moverla, con confirmación si deja commits fuera.
- Destinos válidos resaltados, Escape cancela y la lista se desplaza al acercarse al borde.
- Hazlo con eventos de puntero, no con el arrastrar y soltar de HTML5: en Windows choca con el de Tauri.
- Merge y rebase actúan sobre la rama actual. Si hace falta cambiar de rama, dilo en el menú antes de hacerlo.
- Vista previa antes de merge o rebase: commits afectados y si habrá conflictos (`git merge-tree --write-tree`, Git 2.38 o posterior; si es más antiguo, sin vista previa).
- Todo sigue disponible en los menús para quien no pueda arrastrar.

**Hecho cuando:** hay tests de qué destinos son válidos, todas las acciones se pueden deshacer con la 0.6 y funciona con el grafo desplazado.

---

## 0.16.0: worktrees

**Objetivo:** trabajar en varias ramas a la vez sin hacer stash.

- Sección «Worktrees» en la barra lateral: carpeta, rama, cambios pendientes y si está bloqueado.
- Crear desde una rama o commit, abrir en una pestaña, bloquear, quitar y limpiar los que ya no existen.
- Lee con `git2` o `git worktree list --porcelain -z`; escribe siempre con `git worktree`.
- Si una rama está en uso en otro worktree, Git no deja cambiar a ella: ofrece «Abrir ese worktree».
- Quitar uno con cambios avisa de qué se pierde. No uses `--force` sin confirmación.
- Revisa los lugares que suponen que `.git` es una carpeta, y que las pestañas distinguen worktrees del mismo repositorio.
- Un cambio de ramas en un worktree se refleja en las demás pestañas.

**Hecho cuando:** hay tests de crear, bloquear y quitar, y conflictos, rebase y deshacer funcionan dentro de un worktree.

---

## 0.17.0: Git LFS

**Objetivo:** que los repositorios con archivos grandes funcionen sin terminal.

- Detecta si el repositorio lo usa y si `git-lfs` está instalado; si falta, dilo antes de que falle.
- Muestra el archivo real en lugar de su puntero, con su tamaño. Marca los archivos LFS.
- Gestiona qué tipos se siguen (`git lfs track`), descarga el contenido pendiente y muestra el progreso con la 0.11.
- Avisa al confirmar un archivo muy grande sin LFS.
- Bloquear archivos queda fuera.

**Hecho cuando:** un repositorio con LFS se clona, modifica y sube desde la app, y hay un mensaje claro si falta `git-lfs`.

---

## 0.18.0: más idiomas

**Objetivo:** que la mayoría de quienes usan GitHub tengan GitOpen en su idioma.

**Idiomas:** inglés y español, que ya están, más **chino simplificado, portugués de Brasil y japonés**. GitHub no publica qué idioma habla su gente, así que se eligen por los países con más cuentas: Estados Unidos, India, China, Brasil, Reino Unido y Japón. El siguiente sería el alemán.

Va después de la última función para traducir una sola vez, con los textos ya cerrados.

- Una lista única de idiomas (código, nombre en su propio idioma y carpeta). Añadir otro es crear su carpeta y una línea, sin tocar nada más.
- Se carga solo el idioma en uso, para que la app no crezca con cada uno.
- El idioma del sistema se reconoce con sus variantes: `zh-Hans`, `zh-CN`, `pt-PT`. El chino tradicional usa inglés mientras no tenga su traducción.
- Plurales con las formas de cada idioma: chino y japonés tienen una sola.
- Con cinco idiomas, el selector de Ajustes pasa a ser un desplegable.
- Un glosario por idioma con los términos de Git que se quedan en inglés, según lo que ya usa el Git traducido.
- Letra del sistema para chino y japonés, y escribir con su teclado: Intro para elegir un carácter no confirma ni envía nada.
- Guía corta en `CONTRIBUTING.md` para corregir una traducción o añadir un idioma.

**Hecho cuando:** un test comprueba en los cinco idiomas las claves, las variables y los plurales, las pantallas principales se ven sin textos cortados, y cada traducción la ha revisado alguien distinto de quien la hizo.

---

## 1.0.0: estable

Sin funciones nuevas, salvo dos que pidió quien la usa con miles de archivos sin seguimiento. Una: las carpetas de una lista larga empiezan plegadas (ajuste «Carpetas en las listas de archivos») y solo se dibujan las filas a la vista (`src/components/FileRows.tsx`, reglas en `src/fileTree.ts`). Dos: «Ignorar» en el menú de un archivo nuevo o de una carpeta de archivos nuevos, que escribe la regla en el `.gitignore` de la raíz (`src-tauri/src/ignore.rs`; no pasa por `git` porque ningún comando suyo lo escribe). Y un arreglo que salió al probarlo con 2.300 archivos de 1 MB: la lista de archivos de un commit así tardaba 10 s, y ahora cuenta líneas solo hasta 64 MB leídos (`COUNTED_BYTES` en `src-tauri/src/git.rs`, medidas en `docs/performance.md`). También: cada carpeta dice cuántos de sus archivos son nuevos, modificados y borrados, y la app busca versión nueva cada hora y al volver a su ventana, no una vez al día, y la descarga sola para que solo quede reiniciar (`src/updates.ts`; el usuario lo pidió el 22 de diciembre: antes nada se descargaba sin pedirlo). Se publica cuando:
- No queda ningún fallo conocido que pierda datos.
- Las acciones principales se han probado en los tres sistemas con la app instalada, no solo en desarrollo.
- Un commit que libgit2 no sabe leer (fecha o correo mal escritos) no impide abrir el historial ni hace desaparecer su rama.
- Hay pruebas automáticas del recorrido completo: abrir, preparar, confirmar, rama, conflicto y push a un remoto local.
- macOS y Windows están firmados, si el usuario decide pagar los certificados. Si no, el README lo explica.
- Se ha medido y anotado el arranque, la memoria y la apertura de un repositorio de 100.000 commits.
- Hay `CONTRIBUTING.md`, `SECURITY.md`, plantillas de incidencias y capturas en el README.
- Actualizar desde las últimas versiones `0.X` conserva pestañas y ajustes.
