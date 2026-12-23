# Pantallas

Inventario de las pantallas de la web (que es también la de la app Android y la de escritorio), con el componente
que las pinta y cómo se ven en el móvil. Las reglas de diseño están en [`DISENO.md`](DISENO.md); lo propio del móvil,
en su §6 y en `frontend/src/styles/movil.css`.

«Móvil» quiere decir ≤ 720px de ancho; «App» quiere decir la app Android (`isAndroidShell()`).

## Armazón

| Pantalla | Componente | En el móvil |
| --- | --- | --- |
| Inicio de sesión y registro | `AuthGate` | Tarjeta centrada a todo el ancho |
| Cajón de canales | `ChannelSidebar` | Cajón desde la izquierda (botón ☰ sobre la cabecera de cada vista). Los botones de administración (NSFW, eliminar) solo salen en la fila del canal abierto. Encima de la tarjeta del usuario va la barra de la playlist en segundo plano (canción arriba; silenciar, volumen, mostrar vídeo, abrir y desconectar abajo) |
| Miembros | `MembersPanel` | Hoja desde la derecha, abierta desde la cabecera del chat. Empieza cerrada y no se recuerda. Se cierra con el fondo, Escape o Atrás |
| Franja inferior | `VoiceStage` (barra compacta) | Solo la llamada, una fila de 44px. La barra de la playlist en segundo plano vive en el cajón (`dockHost` de `PlaylistPanel`, hueco `.sidebar-playlist-dock`) |
| Avisos y llamada entrante | `App`, `IncomingCallBanner` | Flotan arriba, sobre la vista |
| Configuración | `ProfileSettingsModal` y sus paneles | Diálogo a todo el ancho; las pestañas pasan a dos líneas |

## Vistas (`ActiveView`)

| Vista | Componente | En el móvil |
| --- | --- | --- |
| `chat` | `TextChat` | Cabecera con fijados y miembros; caja de mensaje de una línea («Mensaje a #canal»), sin zoom al escribir |
| `voice` | `VoiceStage` | Mosaico de participantes y una fila de controles. En la app no hay cámara ni compartir pantalla |
| `playlist` | `PlaylistPanel`, `QueueList` | Vídeo a 16:9; controles solo con iconos y barra de progreso encima; cola debajo. El mini vídeo empieza oculto al salir de la vista |
| `stickers` | `StickerStudio` | Pasos en una columna |
| `jellyfin` | `JellyfinPanel` | Una columna |
| `neko` | `NekoPanel` | No se ofrece en la app |
| `whiteboard` | pizarrón (Excalidraw) | No se ofrece en la app |

## Capas sobre las vistas

| Capa | Componente | En el móvil |
| --- | --- | --- |
| Mensajes fijados | `TextChat` (`.pins-panel`) | Bajo la cabecera del chat |
| Selector de stickers y emojis | `StickerPicker` | Panel sobre la caja de mensaje |
| Menú de un mensaje | `MessageMenu` | Menú contextual (`role=menu`, se cierra con Atrás) |
| Visor de imágenes | `ImageLightbox` | Pantalla completa |
| Mezclador de la llamada | `AudioMixerPanel`, `MixerMenu` | Panel sobre la barra de la llamada |
