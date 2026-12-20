# Overlay en pantalla (app de escritorio)

Widgets encima de los juegos para quien use la app de escritorio. Lo importante del diseño:
**el cascarón de Electron solo aporta una ventana vacía**; todo lo demás (widgets, datos,
ajustes) es web servida por el servidor. Para añadir o cambiar widgets **no hay que recompilar
ni reinstalar** la app de escritorio, tampoco en Windows (cuyo build es un CI manual).

## Piezas

| Pieza | Archivo | Qué hace |
| --- | --- | --- |
| Cascarón | `desktop/src/overlay.js` (`OverlayManager`) | Ventana transparente, siempre encima, que deja pasar los clics y carga `<servidor>/overlay`. Gestiona los atajos globales, la pantalla elegida, la visibilidad, el modo interactivo y un relé opaco de mensajes |
| Reglas puras | `desktop/src/overlayPolicy.js` | Versión de la API, URL permitida, validación de atajos y mensajes, detección de X11, Wayland o gamescope y capacidades |
| API (ventana principal) | `desktop/src/preload.js` → `window.discord2Desktop.overlay` | Ajustes del overlay y relé |
| API (ventana del overlay) | `desktop/src/overlayPreload.js` → `window.discord2Overlay` | Estado, visible o interactivo, relé y atajos |
| Página | `frontend/src/overlay/` (`OverlayApp.tsx`, `overlay.css`) | Ruta `/overlay`, con carga diferida desde `main.tsx` |
| Registro | `frontend/src/overlay/registry.ts`, `widgets/index.ts` | Widgets registrables |
| Productor | `frontend/src/overlay/feed.ts`, `useOverlayAppFeed.ts` y un `useEffect` en `VoiceStage.tsx` | La ventana principal publica temas y eventos |
| Ajustes | `frontend/src/components/OverlaySettingsPanel.tsx` | Pestaña «Overlay» de Configuración, solo con la app de escritorio |

## Contrato del cascarón: API v1

`OVERLAY_API_VERSION = 2` (en `overlayPolicy.js` y en los dos preloads; un test comprueba que
coinciden). La v2 (escritorio 2.5.1) solo añade `discord2Overlay.setContentVisible`. La web exige como mínimo `OVERLAY_MIN_API` (`frontend/src/overlay/protocol.ts`). Si el
cascarón es más antiguo, Ajustes muestra «Actualiza la app de escritorio» y no intenta nada más.

### `window.discord2Desktop.overlay` (ventana principal, solo en el origen del servidor)

| Miembro | Descripción |
| --- | --- |
| `apiVersion` | `2` (desde el escritorio 2.5.1) |
| `getState()` | `Promise<OverlayShellState>` (ver más abajo) |
| `setEnabled(bool)` | Activa o desactiva el overlay entero; se guarda en `userData/overlay.json` |
| `setDisplay(id \| null)` | Pantalla del overlay (`null` = principal) |
| `setHotkeys({ toggle?, interact? })` | Atajos globales (aceleradores de Electron; `''` = ninguno). Los inválidos se ignoran; los que ya usa otra aplicación aparecen en `hotkeyErrors` |
| `setVisible(bool)` / `setInteractive(bool)` | Igual que en la ventana del overlay |
| `relaunch()` | Reinicia la app (en Linux, con o sin XWayland según el ajuste) |
| `post(msg)` | Envía `{ type, … }` a la página del overlay; se descarta si no está abierta |
| `onMessage(cb)` / `onState(cb)` | Mensajes de la página del overlay y cambios de estado. Devuelven una función para cancelar la suscripción |

### `window.discord2Overlay` (solo en la ventana del overlay)

| Miembro | Descripción |
| --- | --- |
| `apiVersion`, `platform` | — |
| `getState()` | `Promise<OverlayShellState>` |
| `setInteractive(bool)` | `false` (por defecto): los clics pasan al juego. `true`: el overlay toma el ratón (modo edición) |
| `setVisible(bool)` | Muestra u oculta el overlay |
| `post(msg)` / `onMessage(cb)` | Relé con la ventana principal |
| `onState(cb)` | Cambios de estado |
| `onHotkey(cb)` | `'toggle' \| 'interact'`. El cascarón ya aplicó la acción; sirve para que la web reaccione |
| `setContentVisible(bool)` | API v2 (escritorio 2.5.1). Si algún widget dibuja algo. Con `false` y fuera del modo edición el cascarón oculta la ventana. La web lo comprueba con `typeof` (no existe en la v1) |

### `OverlayShellState`

```ts
{
  apiVersion, platform, enabled, running, visible, interactive,
  displayId, displays: [{ id, label, primary, bounds, scaleFactor }],
  hotkeys: { toggle, interact }, hotkeyErrors: ('toggle'|'interact')[],
  capabilities: { supported, overFullscreen: 'yes'|'borderless'|'maybe'|'no',
                  clickThrough, needsRestart, session?, kde?, notes: string[] },
  needsRestart,
}
```

`notes` puede contener `wayland-needs-xwayland`, `xprop-missing` o `gamescope-experimental`.

### Relé de mensajes

Son objetos JSON planos con un `type` (de 1 a 64 caracteres) y como mucho 64 KiB serializados. El
cascarón no interpreta su contenido. Lo que define la web (`protocol.ts`):

| Mensaje | Dirección | Significado |
| --- | --- | --- |
| `{ type: 'feed', topic, data }` | principal → overlay | Último valor de un tema (`null` = no hay) |
| `{ type: 'event', topic, data }` | principal → overlay | Evento puntual; no se repite tras recargar |
| `{ type: 'hello' }` | overlay → principal | La página se (re)cargó: la principal reenvía todos los temas |

**¿Por qué un relé y no un segundo WebSocket?** El overlay no abre un segundo WebSocket, por dos
motivos: duplicaría la presencia en el hub, y no puede saber quién habla, porque LiveKit y el
motor nativo solo viven en la ventana principal. La ventana principal ya tiene todo el estado en
tiempo real y solo reenvía lo que necesita cada widget.

Temas actuales (`frontend/src/overlay/topics.ts`):

- `voice`: `{ channelName, participants: [{ identity, name, avatarUrl?, isLocal, speaking, micMuted, deafened, sharing }] }` o `null` fuera de la llamada. Lo publica `VoiceStage`.
- `playlist`: `{ current, next, isPlaying }`, donde cada pista es `{ id, title, addedBy? }`. Lo publica `App` vía `useOverlayAppFeed`.
- Evento `reaction`: `{ reactionId, stickerId, username }`, solo para los stickers dirigidos a **tu** transmisión. Su `streamId` empieza por `user-<tuId>:`. El backend ya difunde `sticker:reaction` a todo el canal de voz, así que **no hubo que tocar el backend**.

## Añadir un widget (solo web)

1. Si hace falta, publica los datos desde la ventana principal: `publishOverlayTopic('mi-tema', datos)` (para estado; los valores repetidos no se reenvían) o `emitOverlayEvent('mi-evento', datos)`. Añade el tipo a `topics.ts`.
2. Escribe el componente en `frontend/src/overlay/widgets/`. Recibe `{ feed, prefs, editing }`: lee `feed.topics['mi-tema']` o se suscribe con `feed.onEvent('mi-evento', cb)`. Con `editing` muestra un marcador `.ov-card.ov-placeholder` aunque no haya datos, para poder colocarlo.
3. Regístralo en `widgets/index.ts` con `registerOverlayWidget({ id, title, description, defaults: { enabled, x, y, opacity, size }, Component })`. Aparecerá solo en Ajustes › Overlay, con su interruptor, opacidad, tamaño y posición arrastrable.
4. Despliega con `scripts/rearmar.sh`: la app de escritorio no cambia.

Reglas para los widgets:

- No roban el foco y no animan nada en reposo (solo una entrada corta, sin bucles).
- Respetan `prefers-reduced-motion`.
- Usan tokens `--mx-*` (`docs/DISENO.md`).
- No reproducen sonidos (la ventana principal ya lo hace).
- La posición `x`/`y` es una fracción de la pantalla (de 0 a 1) y el anclaje es proporcional, así que un widget nunca se sale de la pantalla.

Solo hay que tocar el cascarón (y subir `OVERLAY_API_VERSION`) si un widget necesita una
capacidad nativa nueva, por ejemplo zonas clicables sin el modo edición. La web debe comprobar
`apiVersion` y degradar si no la tiene.

## Coste en rendimiento (2.5.1)

Una ventana transparente a pantalla completa y siempre encima no es gratis aunque no dibuje nada:
el compositor (DWM en Windows) tiene que mezclarla con el juego en cada fotograma, y el juego deja
de poder presentar en *independent flip* (pasa a `Composed: Flip`): más latencia y, con
sincronización vertical, caídas a la mitad de fps. En la prueba real el juego iba más estable con el
overlay desactivado. Desde la API v2:

- **La ventana se oculta (no solo se vuelve transparente) cuando ningún widget dibuja nada.** La
  página observa su propio DOM con un `MutationObserver` (sin temporizadores) y llama a
  `discord2Overlay.setContentVisible(bool)`; el cascarón muestra la ventana solo si está visible
  y (hay contenido, o está en modo edición, o la página no lo ha dicho: web antigua). Funciona con
  cualquier widget sin tocarlo: basta con que devuelva `null` cuando no tiene nada que enseñar.
- `backgroundThrottling: true` en la ventana del overlay: mientras está oculta, Chromium no pinta y
  frena sus temporizadores.
- La ventana principal envía como mucho una actualización por tema cada 250 ms
  (`OVERLAY_TOPIC_MIN_INTERVAL_MS` en `feed.ts`; el último valor siempre llega): los indicadores de
  quién habla pueden cambiar muchas veces por segundo y cada cambio repinta una capa sobre el juego.
- Los widgets no animan en reposo (solo la entrada `ov-pop`) ni tienen temporizadores continuos
  (solo los de ocultar un aviso).
- No se desactiva la aceleración por hardware: es global en Electron y empeoraría la ventana
  principal (vídeo de las transmisiones).

Medición en Linux (Fedora, KWin por XWayland, 12 hilos; CPU de todos los procesos de Electron con
`app.getAppMetrics()`, media de 20 s, ventana a pantalla completa con el mismo `BrowserWindow`):

| Escenario | CPU total | GPU (proceso) | Página |
| --- | --- | --- | --- |
| Oculta (2.5.1, sin widgets visibles) | 0,01 % | 0 % | 0 % |
| Visible y vacía (2.5.0, sin widgets visibles) | 0,01 % | 0 % | 0 % |
| Visible, participantes, 10 cambios/s (2.5.0) | 0,21 % | 0,12 % | 0,08 % |
| Visible, participantes, 4 cambios/s (2.5.1) | 0,10 % | 0,05 % | 0,04 % |

El coste propio del proceso es pequeño y la limitación lo reduce a la mitad. Lo caro en Windows está
fuera del proceso (DWM y el modo de presentación del juego) y solo se puede medir allí: con PresentMon,
el `PresentMode` del juego debe ser `Hardware: Independent Flip` mientras el overlay no muestra nada.
Mientras haya un widget visible (por ejemplo, la lista de participantes durante toda la llamada) el
juego sigue compuesto: para jugar con el máximo de fps, desactiva ese widget o usa solo los avisos
(reacciones, «Ahora suena»), que se ocultan solos.

## Seguridad

- La ventana del overlay solo carga `https://<servidor>/overlay` (`isOverlayUrl`). Cualquier otra navegación se bloquea, `window.open` se deniega y no se adjuntan `<webview>`.
- Se configura con `contextIsolation`, `sandbox`, sin `nodeIntegration` y con `webSecurity`. Comparte la sesión (las cookies) con la ventana principal, pero **no recibe permisos** (micro, pantalla, notificaciones…) ni captura de pantalla.
- Cada IPC comprueba el remitente: los ajustes solo se aceptan del marco principal de la ventana principal en el origen del servidor, y lo propio del overlay solo del marco principal de la página `/overlay`. El relé valida forma y tamaño.

## Comportamiento por plataforma

| Plataforma | Qué pasa |
| --- | --- |
| **Windows** | Ventana transparente con `alwaysOnTop('screen-saver')`. Se ve sobre juegos en ventana o en «pantalla completa sin bordes». **No** se ve en pantalla completa exclusiva (habría que inyectar código en DirectX o Vulkan, descartado por el riesgo con los anti-cheat). El modo edición toma el foco (Esc lo cierra) |
| **Linux X11** | `focusable: false` hace que Electron cree la ventana *override-redirect*: el gestor no la gestiona y KWin la pinta por encima de todo, incluso de un juego a pantalla completa. En otros gestores puede variar (`overFullscreen: 'maybe'`) |
| **Linux Wayland** (KDE de Fedora, modo Escritorio de la Steam Deck) | Wayland no ofrece a Electron ni siempre-encima ni posición absoluta. Con el overlay activado, **la app entera arranca por XWayland**: al iniciar se relanza una vez con `--ozone-platform=x11`, que solo funciona en la línea de comandos (añadirlo desde JS llega tarde y Chromium lo ignora). Dentro del AppImage se relanza `$APPIMAGE` y hay protección contra bucles (`DISCORD2_OVERLAY_RELAUNCHED`). Activarlo o desactivarlo pide reiniciar (botón en Ajustes). `DISCORD2_OVERLAY_NO_X11=1` desactiva este cambio |
| **Steam Deck, modo Juego** (gamescope) | Experimental. gamescope solo compone la app con foco y las ventanas marcadas con `GAMESCOPE_EXTERNAL_OVERLAY` (como `mangoapp` de MangoHud). El cascarón pone ese átomo con `xprop -id <xid>`, y el XID sale de `getMediaSourceId()`. Además la app tiene que estar abierta en el modo Juego (como juego no de Steam) a la vez que el juego |

Limitaciones en Linux:

- Una ventana override-redirect no puede tomar el teclado: en modo edición se usan el ratón, el botón «Listo» y el atajo, pero no Esc.
- Los atajos globales con XWayland (`XGrabKey`) solo llegan mientras tiene el foco una ventana X11 (Proton, Wine y la mayoría de juegos de Steam lo son). Con una ventana Wayland nativa en primer plano no llegan. Alternativa: la bandeja tiene «Mostrar overlay» y «Editar overlay».
- Mientras el overlay está activo, la ventana principal también corre por XWayland (en KDE con escalado fraccionario puede verse algo menos nítida).

## Tests

- `npm --prefix desktop test` → `desktop/test/overlay.test.js`: reglas, gestor con dobles de Electron y sincronía de los canales IPC y la versión entre `config.js` y los preloads.
- `npm --prefix frontend test -- --run` → `frontend/tests/overlay.test.tsx`: protocolo, productor, preferencias, página, widgets y ajustes.
