# Sistema de diseño «Mixtape»

Guía obligatoria para cualquiera (persona o agente) que añada o cambie pantallas del frontend.
Mixtape es urbano y está centrado en la música: carteles, cintas, pegatinas y sombras duras.
La idea es que **cada ventana se lea como una sola pieza integrada**, no como un montón de cajas sueltas.

Archivos fuente:

| Archivo | Contiene |
| --- | --- |
| `frontend/src/styles/tokens.css` | Todos los tokens `--mx-*`, los alias heredados, el foco global y la regla de movimiento reducido |
| `frontend/src/styles.css` | Estilos de la app (ya expresados con tokens) |
| `frontend/src/styles/mixtape.css` | Avatar disquete, `.ui-switch`, `.btn-group`, `EmptyState`, consultas de contenedor y puntos de corte |
| `frontend/src/styles/movil.css` | Ajustes del móvil (≤ 720px): cabecera única, franja inferior, áreas táctiles, playlist, miembros y cajón |
| `frontend/src/utils/useNarrowScreen.ts` | `useNarrowScreen()` / `isNarrowScreen()`: el mismo corte de 720px para la lógica (textos más cortos, estados que empiezan cerrados) |
| `frontend/src/components/ui/EmptyState.tsx` | Estados vacíos y de carga ilustrados |
| `frontend/src/components/Avatar.tsx` | Avatar disquete |
| `docs/historico/rediseno-propuestas/mixtape.html` | Maqueta de referencia |

Orden de carga (en `main.tsx`): fuentes → `tokens.css` → `styles.css` → `mixtape.css` → `movil.css`.

Inventario de pantallas, con lo que muestra cada una en el móvil: [`PANTALLAS.md`](PANTALLAS.md).

---

## 1. Tokens: nunca escribas un color, radio o sombra a mano

Usa siempre `var(--mx-…)`. Si te falta un valor, añádelo a `tokens.css` con un nombre del vocabulario de abajo, no lo copies suelto en un componente.

### Superficies (de más profunda a más alta)

| Token | Valor | Uso |
| --- | --- | --- |
| `--mx-tinta` | `#050506` | Bordes, sombras duras y texto sobre colores claros |
| `--mx-asfalto` | `#0e0e10` | Fondo de la app y de los marcos internos |
| `--mx-persiana` | `#151517` | Cabeceras (`.stage-header`) y barra lateral |
| `--mx-hormigon` | `#19191c` | Cuerpo de las vistas |
| `--mx-cinta` | `#222226` | Tarjetas, paneles e inputs |
| `--mx-cinta-alta` | `#2c2c31` | Hover y elementos elevados dentro de una tarjeta |
| `--mx-linea` / `--mx-linea-fuerte` | — | Separadores finos y bordes visibles |

### Texto

| Token | Uso |
| --- | --- |
| `--mx-tiza` `#f2f1ea` | Texto principal |
| `--mx-cartel` `#c4c3b8` | Texto secundario |
| `--mx-polvo` `#9e9d93` | Ayudas, metadatos y marcadores de posición (sigue cumpliendo AA sobre `--mx-cinta`) |

### Acentos y su significado (no los intercambies)

| Token | Significado | Reglas |
| --- | --- | --- |
| `--mx-acido` `#d4e25a` (texto encima: `--mx-sobre-acido`) | Acción principal, elemento activo y quién habla | **Solo en áreas pequeñas**: un botón, una barra, un borde o un punto. **Nunca** como fondo de un panel ni de bloques de texto largo. Es el amarillo suavizado: no vuelvas a subir la saturación. |
| `--mx-acido-suave` | Fondo tenue de una fila activa (cola o canal) | Siempre junto a un borde o barra en `--mx-acido` |
| `--mx-directo` `#f2558f` (texto encima: `--mx-sobre-directo`) | «En directo»: transmisiones, reacciones y no leídos | No lo uses para acciones normales |
| `--mx-neon` `#5cd0ec` | Anillo de foco, enlaces e información | Está reservado al foco: no lo uses como decoración junto a controles |
| `--mx-en-linea` | Conectado, OK | — |
| `--mx-aviso` | Advertencias | — |
| `--mx-alarma` (texto encima: `--mx-sobre-alarma`) / `--mx-alarma-texto` | Acciones destructivas (salir, borrar, colgar) y errores | `--mx-alarma-texto` es la variante legible como texto sobre fondo oscuro |
| `--mx-id-1` … `--mx-id-6` | Color de identidad de cada persona (avatar) | Solo los asigna `avatarColorIndex()` |
| `--mx-etiqueta-1` … `--mx-etiqueta-6` | Etiqueta de las cintas de playlists guardadas (por nombre de la lista) | Solo en `CassetteArt`; texto encima en `--mx-tinta` |

### Forma, tipografía, espacio y movimiento

- **Forma:**
  - `--mx-radius` (2px), casi recto: no uses radios grandes ni píldoras.
  - `--mx-cut` (12px): tamaño de la esquina cortada.
  - `--mx-skew` (-8deg): inclinación de cartel.
  - `--mx-border`: `2px solid tinta`.
- **Sombras:** duras, sin desenfoque.
  - `--mx-shadow-sm` (3px), `--mx-shadow` (5px), `--mx-shadow-lg` (8px), `--mx-shadow-accent` (magenta).
  - **Prohibido** `box-shadow` con blur para dar elevación.
- **Texto:** `--mx-text-xs` 12px · `sm` 13px · `md` 15px · `lg` 20px · `xl` 32px. No bajes de 12px.
- **Movimiento:** `--mx-fast` (90ms) y `--mx-base` (160ms). No hagas animaciones largas ni en bucle salvo en estados de carga.
- **Alturas:** `--mx-header-h` (56px), `--mx-control-h` (40px), `--mx-control-h-sm` (32px) y `--mx-footer-h` (64px: panel de usuario y barras de llamada, que forman una sola franja inferior). `--mx-touch` (44px) es el área táctil mínima en el móvil.

Los alias heredados (`--bg-deep`, `--accent`, `--text-muted`…) existen para que el CSS antiguo herede la paleta. En código nuevo usa los `--mx-*`.

---

## 2. Tipografía

Las fuentes van empaquetadas con `@fontsource`, porque la app de escritorio debe funcionar sin conexión.

| Rol | Fuente | Token | Dónde |
| --- | --- | --- | --- |
| Cartel | **Anton**, siempre en MAYÚSCULAS | `--mx-font-display` | Títulos de vista (`h2`), etiquetas de sección, nombres-pegatina y números de la cola |
| Lectura e interfaz | **Archivo Variable** | `--mx-font-ui` | Párrafos, botones, inputs y mensajes |
| Datos | **DM Mono** | `--mx-font-mono` | Tiempos, kbps, contadores, insignias y calidad |

- No uses Anton en párrafos ni en textos de más de una línea.
- No uses una cuarta familia tipográfica.

---

## 3. Anatomía de una vista (cómo «integrar» una ventana)

Toda vista principal sigue esta estructura. **No añadas botones flotando sueltos** fuera de ella.

```
.stage-header            ← una sola cabecera (persiana, borde duro inferior)
  .stage-title           ← h2 en Anton + .pill-quality en mono (se recorta con elipsis)
  .stage-actions         ← todas las acciones de la vista, a la derecha
     .switch-field       ← opciones binarias (ui-switch + texto)
     .toolbar-sep        ← separador vertical entre grupos
     .btn-group          ← acciones relacionadas, juntas (control segmentado)
(.playlist-toolbar)      ← barra de herramientas opcional: búsqueda, formularios, listas
cuerpo                   ← contenido principal (+ panel lateral si procede)
barra inferior           ← controles del medio (transport-bar, control bar de voz)
```

Reglas:

1. **Una cabecera por vista.** El título dice qué es la vista («Playlist sincronizada», «Navegador compartido»), no el nombre técnico.
2. **Agrupa por función.** Las acciones relacionadas van en un `.btn-group` con `aria-label`. Las opciones binarias van en `.switch-field`, y los grupos se separan con `.toolbar-sep`.
3. **El medio y sus controles son una sola pieza.** Por ejemplo, `.player-frame` no tiene borde inferior y se une a `.transport-bar`. Haz lo mismo con cualquier reproductor o visor nuevo.
4. **Los paneles secundarios van a un lado** (como la cola de la playlist o los miembros). En pantallas estrechas pasan debajo; no se superponen.
5. **Los estados vacíos o de carga ocupan el cuerpo** con `EmptyState`; no dejes un texto suelto.

---

## 4. Componentes base

### Botones (jerarquía)

| Clase | Uso | Límite |
| --- | --- | --- |
| `.btn-primary` | La acción principal de la vista o del diálogo | **Uno por zona** |
| `.btn-ghost` | Acciones secundarias | — |
| `.btn-danger` | Destructivas: salir, borrar, expulsar | — |
| `.btn-sm` / `.btn-xs` | Tamaños compactos dentro de tarjetas o filas | — |
| `.icon-btn` / `.icon-btn-sm` | Botón solo con icono | **Siempre con `aria-label`**; `.active` / `.is-off` para el estado |
| `.control-btn` | Controles de llamada (micro, cámara, pantalla, colgar) | Inclinados con `--mx-skew`, con los hijos desinclinados. Solo en la barra de control de voz |

- En pantalla táctil (`pointer: coarse`), los botones de icono miden como mínimo 40px.
- Los iconos son de `lucide-react`, entre 16 y 18px. No añadas otra librería de iconos.

### Interruptor en lugar de checkbox

Para activar o desactivar algo, usa un checkbox nativo con estilo de interruptor; **no** dejes checkboxes nativos visibles:

```tsx
<label className="switch-field">
  <input type="checkbox" role="switch" className="ui-switch"
         checked={on} onChange={…} aria-label="Modo solo audio" />
  <span>Solo audio</span>
</label>
```

Las casillas de selección múltiple en listas sí pueden seguir siendo checkbox, y heredan el `accent-color`.

### Inputs

Los `input`, `select` y `textarea` ya tienen estilo global: fondo `--mx-cinta`, borde duro y foco neón. No les pongas fondo, radio ni sombra propios. Si un input vive en una fila flexible, dale `min-width: 0` para que no desborde.

### Tarjetas, modales e insignias

- **Tarjeta:** fondo `--mx-cinta`, `--mx-border` y `--mx-shadow`.
- **Esquina cortada (`clip-path`):** solo en elementos **no enfocables y sin hijos que desborden**, porque recorta el anillo de foco, los popovers y las sombras.
- **Modal (`.modal-card`):** `max-height: calc(100dvh - 2rem)` con scroll interno, y la acción principal abajo a la derecha.
- **Insignias:** fuente mono, rectangulares. Las de no leídos usan `--mx-directo`.

### Estados vacíos y de carga: `EmptyState`

```tsx
import { EmptyState } from './ui/EmptyState';

<EmptyState art="vinyl" title="Elige una sala"
  description="Texto breve que explica qué hacer."
  actions={<button className="btn-primary">Acción</button>} />
```

| `art` | Cuándo |
| --- | --- |
| `tape` | Cargando o conectando (gira); combínalo con `busy` |
| `blank-tape` | Nada que reproducir o lista vacía |
| `vinyl` | Invitación a empezar o unirse |
| `browser` | Cargando contenido web (Neko) |
| `signal` | Sin conexión o error de señal |

- `busy` añade la barra de progreso y `role="status"`.
- `compact` sirve para paneles laterales y franjas.
- Los títulos son cortos y con humor de cinta («Cinta en blanco», «Sin señal»). La descripción dice qué hacer a continuación.
- Si necesitas otra ilustración, añádela a `ART` en `EmptyState.tsx`. Debe ser SVG plano dibujado con tokens, nunca un PNG.

### Marca: logotipo casete y nombre visible

- El logotipo es `<BrandMark size={…} />` (`components/ui/BrandMark.tsx`), la misma pieza que el icono de la app (`desktop/icons/icon.svg`). No uses otro icono como logo ni lo redibujes a mano.
- El nombre visible es «Yo y los X» y lo elige el admin: léelo siempre con `useBrand()` y `brandName(brand)` de `utils/brand.ts`. **Nunca** escribas «Discord 2» en un texto visible; es solo el nombre interno.
- El nombre puede ser largo (hasta 24 caracteres tras «Yo y los»; el subtítulo, hasta 60). Para la cabecera usa `<BrandTitle brand={…} />` (`components/ui/BrandTitle.tsx`); en otros sitios aplica la clase `brand-size-${brandNameSize(brand)}`, que baja la letra en dos pasos (≤16, ≤24 y más caracteres). Como mucho dos líneas y luego elipsis, siempre con `title` con el texto entero. Con nombre mediano o largo, y siempre a ≤900px, «En línea» se queda en un punto (`.ws-pill-compact`) para no robar sitio.

### Avatar disquete

Usa siempre `<Avatar src name className="…" />`, nunca un `<img>` suelto. El cuerpo del disquete toma el color de identidad de la persona, y la foto (o la inicial) va dentro del marco interior `.avatar-frame`.

| Clase | Tamaño | Dónde |
| --- | --- | --- |
| `xs` | 20px (sin persiana) | Listas densas: personas en la barra lateral |
| `small` | 32px | Barra de usuario y menciones |
| (ninguna) | 34px | Por defecto |
| `avatar-lg` | 76px | Perfil y ajustes |
| `participant-tile-avatar` | Fluido, de 44 a 132px | Mosaicos de voz |

Para otro tamaño, cambia `--av-size` en CSS; no cambies `width`/`height` ni el padding, que se calculan a partir de `--av-size`.

---

## 5. Accesibilidad (requisito, no extra)

- **Foco visible:**
  - El anillo global es `:focus-visible` en `--mx-neon`. No pongas `outline: none` sin dar una alternativa igual de visible.
  - No pongas `clip-path` en elementos enfocables.
- **Contraste AA:** 4.5:1 para texto normal y 3:1 para texto grande y para los bordes de los controles. Comprueba cada combinación nueva antes de usarla; el ácido solo lleva texto encima en `--mx-sobre-acido`.
- **Nombres accesibles:**
  - Todo botón que solo tenga icono, o cuyo texto se oculte en pantallas estrechas, lleva `aria-label`.
  - Los grupos (`.btn-group`) llevan `aria-label`.
- **Movimiento reducido:** `tokens.css` desactiva animaciones y transiciones con `prefers-reduced-motion`. No uses `!important` para saltártelo, y no transmitas información solo con movimiento.
- **No dependas del color:** acompaña el estado con un icono, un texto o una forma (por ejemplo, quien habla tiene una barra además del color).

---

## 6. Adaptación al tamaño de pantalla

Puntos de corte (en `mixtape.css`; amplía estos, no inventes otros):

| Ancho | Qué cambia |
| --- | --- |
| ≤ 1180px | Los `.btn-group` muestran solo iconos y se oculta `.switch-text-long` |
| ≤ 1100px | La cola baja a 280px de ancho y los miembros a 200px |
| ≤ 900px | La barra lateral baja a 236px, los miembros se ocultan y la playlist pasa a una columna |
| ≤ 720px | La barra lateral se vuelve un cajón (`.app-shell.nav-open`, `.mobile-topbar` y `.sidebar-backdrop`), la cabecera puede pasar a dos líneas y el cuerpo es una sola columna con scroll. El resto del móvil está en `movil.css` (ver abajo) |
| ≤ 480px | Se ocultan las etiquetas de `.stage-actions` y los controles secundarios |

- **Consultas de contenedor:** la escena de voz (`.voice-stage`, contenedor `voice`) compacta su barra de control según *su* ancho, no el de la ventana. Úsalas en cualquier panel que pueda vivir en anchos distintos.
- **Usa estas utilidades:** `.mobile-only` (visible solo con el cajón), `100dvh` en lugar de `100vh`, y `min-width: 0` en los hijos flexibles con texto.
- **Móvil (`movil.css`, ≤ 720px):**
  - *Una sola cabecera:* el botón del cajón se superpone a la cabecera de cada vista; `.mobile-topbar` no ocupa fila.
  - *Franja inferior:* solo la barra de la llamada, una fila de 44px con iconos sin texto (el nombre va en `aria-label`). La barra de la playlist en segundo plano va dentro del cajón de canales, encima de la tarjeta del usuario, en dos líneas (canción; controles con volumen fino): así el pie del chat no se llena de barras.
  - *Áreas táctiles:* todo lo que se toca mide al menos `--mx-touch`. Los campos de texto usan 16px para que el navegador no haga zoom.
  - *Lo que molesta empieza cerrado:* el mini vídeo de la playlist (sigue sonando; «Mostrar vídeo» lo saca) y el panel de miembros, que es una hoja desde la derecha y no se recuerda.
  - *Textos cortos:* con `useNarrowScreen()` («Mensaje a #canal», «Busca o pega un enlace»).
- **Prueba siempre a 1100, 900, 720 y 375px.** No debe haber scroll horizontal ni botones cortados.
- **App Android** (`mobile/`, misma web): el botón Atrás cierra, en orden, pantalla completa → diálogo, menú o visor (`[aria-modal]`, `[role=dialog]`, `[role=menu]`, vía Escape) → cajón de canales; si no hay nada, manda la app al fondo. Un panel flotante nuevo debe llevar uno de esos roles y cerrarse con Escape. Neko, el pizarrón, la cámara y compartir pantalla no se ofrecen en la app (`isAndroidShell()`). Las barras del sistema son oscuras sobre `--mx-asfalto`.

---

## 7. Lista de comprobación para una pantalla o componente nuevo

- [ ] Solo usa tokens `--mx-*`: no hay hex, radios ni sombras con blur escritos a mano.
- [ ] Tiene una sola `.stage-header` con título en Anton y todas las acciones en `.stage-actions`, agrupadas.
- [ ] Hay como mucho un `.btn-primary` por zona, y las acciones destructivas usan `.btn-danger`.
- [ ] Las opciones binarias usan `.ui-switch` con `role="switch"`.
- [ ] El ácido aparece solo en áreas pequeñas; el magenta solo para «en directo» o no leídos.
- [ ] Los estados vacío, de carga y de error usan `EmptyState`.
- [ ] Los avatares usan `<Avatar>`.
- [ ] El foco es visible y no hay `clip-path` en elementos enfocables.
- [ ] Los botones solo con icono llevan `aria-label` y el contraste es AA.
- [ ] Funciona con movimiento reducido.
- [ ] Probado a 1100, 900, 720 y 375px, sin desbordes.
- [ ] `npm --prefix frontend test -- --run` y `npm --prefix frontend run build` pasan.
- [ ] No añade dependencias sin justificarlas en el commit (fuentes e iconos ya están cubiertos).
