# Heftmap — qué pesa en tu repo y si se usa

Heftmap enseña cuánto pesa cada archivo y carpeta, qué recursos ya no referencia nadie y dónde está
el código grande que más se toca. Pensada para proyectos web con recursos pesados (modelos `.glb`,
audio, texturas), sirve en cualquier repo con git, también en monorepos.

[English](README.md) · [Euskara](README.eu.md)

![Heftmap: abrir el panel, Hotspots, zoom a una carpeta](docs/media/heftmap.gif)

## Qué hace

- **Vista «Carpetas»** en la barra lateral: tamaño y porcentaje de cada carpeta y archivo, con
  barra de peso, color para lo que más pesa y casillas para acotar el análisis a unas carpetas.
- **Panel con tabla y treemap**, enlazados en los dos sentidos. Todos los archivos en una tabla
  ordenable y filtrable. Área del treemap por bytes, √bytes o líneas; color por extensión, uso,
  antigüedad, commits recientes o frecuencia de cambio.
- **Uso**: quién referencia cada archivo (imports, rutas en strings, `url()`, `src`/`href`, enlaces
  de Markdown, `import.meta.glob`) y qué recursos no tienen **ningún rastro**. Para esos: ignorar o
  mover a la papelera (siempre pregunta antes).
- **Git**: último commit de cada archivo, cambios sin commit y diff.
- **Hotspots**: un botón cruza líneas y nº de cambios para encontrar el código grande que no para
  de cambiar.

![Cursor con la vista «Carpetas» y el panel de Heftmap](docs/images/window.png)

![Hotspots: líneas × cambios](docs/images/hotspots.png)

## En el panel

- **Zoom a una carpeta**: clic en su cabecera del treemap. La tabla y los totales se quedan con esa
  carpeta y un chip «Zoom: carpeta/ ✕» explica por qué hay menos filas. El ✕ o Escape salen del
  zoom.
- **Filtrar por un grupo de la leyenda**: clic en un grupo (una extensión, un estado de uso, un
  tramo de antigüedad…). El treemap lo resalta y la tabla deja solo sus archivos, con el chip
  «Grupo: X ✕». Otro clic o el ✕ lo enseñan todo.
- **Tramos de antigüedad**: al pasar el cursor por un grupo de la leyenda se ven las fechas exactas
  de los commits en UTC.
- **Por qué**: el detalle de un archivo dice qué regla decidió su estado de uso («Por qué: ningún
  archivo lo referencia ni menciona su nombre»).
- **Copiar tabla**: copia las filas que se ven, en Markdown (para un issue o un PR) o en CSV (para
  una hoja de cálculo). El comando *Heftmap: Copiar tabla…* hace lo mismo; con el panel cerrado
  copia todo el ámbito.
- **Primeros pasos**: *Help: Welcome* → «Primeros pasos con Heftmap» recorre el panel, el ámbito,
  los archivos sin rastro y los hotspots.

## Teclado

| Teclas | Dónde | Qué hace |
|--------|-------|----------|
| `Ctrl+Shift+Alt+H` (`Cmd+Ctrl+Shift+H` en Mac) | En cualquier sitio | Abre el panel |
| `/` | Panel | Lleva al filtro |
| `Escape` | Panel, fuera del filtro | Sale del zoom |
| `↑ ↓`, `Re Pág/Av Pág`, `Inicio/Fin` | Tabla | Mueve la selección |
| `Enter` | Tabla | Abre el archivo seleccionado |
| `← →`, `Inicio` | Divisor | Reparte el ancho entre tabla y gráfico; `Inicio` o doble clic lo reinician |

## Qué no hace

- No detecta código muerto: en código, «Sin importadores» es un aviso de baja confianza (las
  rutas de un framework, por ejemplo, no las importa nadie). Para eso está [Knip](https://knip.dev).
- No borra nada sin preguntar.
- No envía nada a ningún sitio: todo se calcula en local con tus archivos y `git`. Sin telemetría
  ni peticiones de red.

## Requisitos

- VS Code 1.85 o posterior (Visual Studio Marketplace), Cursor o cualquier editor que instale desde Open VSX.
- `git` en el `PATH` para el historial y los cambios. Sin git, Heftmap enseña tamaños y uso.
- En modo restringido (carpetas sin confianza) Heftmap no ejecuta git. Ver [SECURITY.md](SECURITY.md).

## Ajustes

| Ajuste | Por defecto | Para qué |
|--------|-------------|----------|
| `heftmap.language` | `auto` | `en`, `es` o `eu`; `auto` sigue al editor |
| `heftmap.publicDir` | `public` | Carpeta contra la que se resuelven las rutas absolutas (`/models/x.glb`) |
| `heftmap.git.since` | vacío | Limitar el historial en repos grandes, p. ej. `1.year` |
| `heftmap.usage.ignore` | `[]` | Archivos que nunca cuentan como huérfanos |
| `heftmap.usage.entryPoints` | `[]` | Puntos de entrada extra (rutas de un framework, por ejemplo) |
| `heftmap.refreshDelay` | `1500` | Espera en milisegundos antes de un análisis completo programado, p. ej. al cambiar ajustes (250–60000); los cambios de archivos y git se agrupan por separado |
| `heftmap.autoRefresh` | `true` | Volver a analizar automáticamente al cambiar archivos o git; desactivado = solo con Refrescar |
| `heftmap.maxTextFileSize` | `5` | Los textos de más de este tamaño (MB) no se leen: sin líneas ni uso (1–50) |
| `heftmap.usage.weakSources` | `["scripts", "tools", "bin"]` | Carpetas de tooling: lo que nombran cuenta como mención, no como uso |
| `heftmap.exclude` | `[]` | Lo que se deja fuera del todo, como en .gitignore (`*.snap`, `fixtures`, `docs/images`) |
| `heftmap.hotspots.exclude` | `[]` | Código que no cuenta en los hotspots, mismos patrones que `heftmap.exclude` |
| `heftmap.panel.defaultArea` | `bytes` | Área del treemap al abrir el panel: `bytes`, `balanced` o `lines` |
| `heftmap.panel.defaultColor` | `ext` | Color al abrir el panel: `ext`, `usage`, `age`, `recent` o `changes` |

## Monorepos

Cada app usa su propio `tsconfig.json` (alias como `@/…`), y los paquetes del repo importados por
nombre (`@scope/pkg`) se resuelven a su código fuente, con o sin `node_modules`. Los alias que solo
están en la configuración del bundler (Vite, Metro, Babel) no se pueden seguir: el registro
(*Output → Heftmap*) los lista, y declararlos en `paths` de un tsconfig lo arregla.

## Límites conocidos

- Los cambios de archivos se agrupan y analizan incrementalmente en segundo plano. Los cambios de
  configuración, lotes grandes, reescrituras del historial de Git y **Refrescar** ejecutan un
  análisis completo.
- En un workspace con varias carpetas raíz solo se analiza la primera.
- Un archivo renombrado empieza a contar cambios desde cero.

## Problemas

El registro está en *Output → Heftmap*. Si Heftmap falla lo dice y ofrece **Copiar informe**: pégalo en
una [incidencia](https://github.com/notime-labs/heftmap/issues). Problemas de seguridad: ver
[SECURITY.md](SECURITY.md).

## Contribuir

Se agradecen errores, traducciones y pull requests: mira [CONTRIBUTING.md](CONTRIBUTING.md) (en inglés).

## Licencia

[MIT](LICENSE)
