# Mejoras del chat de texto

Análisis del chat (`frontend/src/components/TextChat.tsx` y afines) comparado con Discord y otros chats
(Slack, Telegram, WhatsApp). Estado al 10/12/2026, rama `claude/chat-mejoras-ee3f30`.

Leyenda de esfuerzo: **B** bajo (horas), **M** medio (un día), **A** alto (varios días o cambio de modelo).

## Lo que ya había

| Función | Notas |
| --- | --- |
| Responder/citar | Barra «Respondiendo a…», cita clicable sobre el mensaje |
| Editar / borrar | Menú contextual (clic derecho, pulsación larga, botón «…»); borrar con confirmación |
| Reacciones | Emoji y stickers, chips con quién reaccionó |
| Fijar mensajes | Panel de fijados en la cabecera, saltar al mensaje |
| Adjuntos | Pegar/arrastrar imágenes y archivos (varios), tarjeta de archivo, visor de imagen |
| Stickers | Selector, favoritos |
| Borradores por canal | Texto, adjuntos y respuesta se conservan al cambiar de canal |
| Envío fiable | `clientId` idempotente, reintento sin duplicar |
| No leídos | Contador por canal en la barra lateral y en el título, **solo en la sesión** |
| Tamaño del chat | Ctrl + rueda |

## Prioridad 1 — pedido explícito (hecho en esta rama)

| Función | Estado | Esf. | Cómo |
| --- | --- | --- | --- |
| Abrir en el último mensaje leído | **Hecho** | M | Tabla nueva `channel_reads` (usuario, canal, último leído). Al entrar se salta al primer no leído. Si se salió del canal estando al fondo, al volver abre exactamente al fondo (se recuerda en el cliente y se marca leído al salir); mientras se está al fondo, un `ResizeObserver` mantiene la vista pegada aunque carguen imágenes, stickers o previsualizaciones |
| Marcador «Nuevos mensajes» | **Hecho** | B | Línea magenta antes del primer no leído, se queda mientras estás en el canal |
| Botón «ir al final» con contador | **Hecho** | B | Aparece al subir; cuenta los mensajes nuevos que hay debajo; también Esc |
| No leídos persistentes | **Hecho** | B | Al iniciar sesión, la barra lateral muestra lo que llegó mientras no estabas |
| Auto-scroll inteligente | **Hecho** | B | Solo baja solo si ya estabas abajo o el mensaje es tuyo (antes saltaba siempre) |
| Cargar historial al subir | **Hecho** | M | Páginas de 50 con `before`, sin saltos (se conserva la posición) |

## Prioridad 2 — alto valor, esfuerzo bajo/medio (hecho en esta rama)

| Función | Estado | Esf. | Cómo |
| --- | --- | --- | --- |
| Agrupar mensajes seguidos del mismo autor | **Hecho** | B | Menos de 7 min y sin respuesta: sin avatar ni cabecera; hora al pasar el ratón |
| Separadores de fecha | **Hecho** | B | «Hoy», «Ayer» o fecha larga |
| Fecha completa al pasar por la hora | **Hecho** | B | `title` + `<time dateTime>` |
| Markdown básico | **Hecho** | B | `**negrita**`, `*cursiva*`, `__subrayado__`, `~~tachado~~`, `` `código` ``, bloques ```` ``` ````, `> cita`, `||spoiler||`. Sin `innerHTML` |
| Enlaces clicables | **Hecho** | B | URLs http(s) abren en el navegador (`noopener`); también dominios sin esquema (`jsnov.com`, `sub.dominio.es/ruta`, `www.x.org`) con una lista corta de TLD para no enlazar `archivo.txt`, `main.py` ni versiones |
| Menciones `@usuario` | **Hecho** | B/M | Resaltado; el mensaje que te menciona se marca en magenta; autocompletado con Tab/Enter/flechas |
| «X está escribiendo…» | **Hecho** | B | Evento WS `chat:typing` efímero (no se guarda), caduca a los 6 s |
| Editar el último con ↑ | **Hecho** | B | Con el cuadro vacío |
| Esc cancela respuesta / edición | **Hecho** | B | — |
| Cuadro multilínea | **Hecho** | B | Shift+Enter = salto de línea, crece hasta ~8 líneas |
| Saltar al mensaje citado aunque no esté cargado | **Hecho** | B | Carga páginas anteriores hasta encontrarlo (máx. 20 páginas) |

## Pendiente (propuesto para después)

| Función | Esf. | Por qué no ahora |
| --- | --- | --- |
| Búsqueda en el canal (texto, autor, fecha) | M | Endpoint `LIKE` o FTS5 + panel de resultados; FTS5 es cambio de esquema mayor |
| Previsualización de enlaces (título/imagen) | M/A | El servidor debe descargar la página: reutilizar la protección SSRF de `urls.ts`, caché y límites |
| Previsualizar YouTube/Spotify en línea | M | Depende de lo anterior; ya existe `mediaTitle.ts` para títulos |
| Hilos | A | Modelo de datos nuevo (mensaje padre, contador, vista lateral) |
| Notificaciones del sistema por mención | M | Electron `Notification` + ajuste por canal (silenciar) |
| Silenciar canal / solo menciones | M | Ajuste por usuario y canal (columna en `channel_reads`) |
| Marcar como no leído desde aquí | B | Menú contextual → `PUT read` con el id anterior (el servidor hoy solo avanza) |
| Selector de emoji en el cuadro de texto | B/M | Hoy hay stickers; faltaría un picker de emoji Unicode |
| `@everyone` / `@here` | B | Decidir quién puede usarlo |
| Mensajes de sistema (entró/salió de voz) | B | Ruido; mejor como opción |
| Recibos de lectura por persona | M | Ya existe `channel_reads`: se podría exponer, pero es dudoso para la privacidad |
| Arrastrar para responder (móvil) | B | Poco uso en escritorio |
| Virtualizar la lista | M | Solo hace falta con miles de mensajes cargados |

## Rendimiento — etapa 5.1 (Windows 10 y 11)

La caché del cliente conserva los cuatro canales de texto visitados más
recientemente (`state/chatHistoryCache.ts`). Mientras se sigue el final del
canal activo, se guardan como máximo 300 mensajes. Los otros canales
recordados conservan hasta 100 mensajes cada uno. Al liberar filas se marca
que existen páginas anteriores para que puedan recuperarse del servidor con
el cursor `before`. Los canales que salen de la caché vuelven a cargar su
historial y fijados al abrirse; sus contadores de no leídos se mantienen.

Durante una lectura deliberada del historial, el canal visible puede
conservar temporalmente más de 300 mensajes para preservar el desplazamiento
y los saltos a citas o fijados. Cuando se vuelve al final, se cambia de canal
o se sale de la vista de chat, vuelve a aplicarse el límite correspondiente.
La optimización actúa en la memoria del cliente. El historial persistente y
las marcas de lectura del servidor se mantienen.

`TextChat` usa filas memoizadas con referencias estables a las acciones. Al
escribir en el cuadro, abrir el menú o recibir un mensaje del mismo autor,
React puede reutilizar las filas sin volver a interpretar el Markdown ni
renderizar sus adjuntos. Las filas afectadas por ediciones, reacciones,
menciones, agrupación y separadores de fecha se actualizan normalmente.
Es compatible con el desplazamiento existente y las imágenes de altura
variable. Las mediciones de memoria y fluidez en sesiones reales quedan para
las pruebas de rendimiento del instalador.

## Notas técnicas

- `channel_reads(user_id, channel_id, last_read_id, updated_at)`: tabla nueva, se crea con `CREATE TABLE IF NOT EXISTS`;
  una base vieja sigue funcionando y la nueva no rompe versiones anteriores (la ignoran).
- `GET /api/channels/reads` devuelve por canal de texto `lastReadId` y `unread` (mensajes de otros posteriores, máx. 100).
  Sin fila previa, el canal cuenta como leído hasta el último mensaje (no inundar de no leídos tras actualizar).
- `PUT /api/channels/:id/read { messageId }` solo avanza; el cliente lo manda (con espera de 800 ms) cuando llegas al final.
- `chat:typing { channelId }` → difunde `chat:typing { channelId, userId, username }` a los demás; límite 1 cada 2 s por usuario.
