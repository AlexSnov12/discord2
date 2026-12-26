# Actualizaciones firmadas de la app de escritorio (Windows y Linux)

Desde la 2.6.0 la app de Windows solo instala una actualización si viene firmada con la clave
Ed25519 del proyecto, y desde la 2.6.1 la AppImage de Linux también se actualiza sola con la
misma garantía. No hace falta ningún certificado de pago: la comprobación es nuestra.

| | Windows | Linux (AppImage) |
|---|---|---|
| Feed | `latest.yml` | `latest-linux.yml` |
| Archivo | `Discord2 Setup <versión>.exe` (+ `.blockmap`) | `Discord2-<versión>.AppImage` |
| Para compartir | el instalador | `discord2.AppImage` (copia de la última) |
| Se publica con | `scripts/publicar-windows.sh` | `scripts/publicar.sh` (o `scripts/publicar-linux.sh`) |

Todo se sirve desde `<servidor>/download/` (Caddy, carpeta `/mnt/media/Discord2`; ver
`infra/caddy/Caddyfile`, que solo deja pasar `*.AppImage`, `*.exe`, `*.blockmap`, `latest.yml` y
`latest-linux.yml`).

## Qué comprueba la app

1. **Origen fijo.** El feed es `<servidor configurado>/download`: el servidor que la persona
   eligió en el selector (o el guardado de la vez anterior). Si la ventana acaba en otro origen
   (una redirección, otra web), ese origen nunca pasa a ser el feed y mientras tanto no se busca
   nada (`desktop/src/updater.js`, `setServer`).
2. **Firma propia.** El feed lleva un campo más, `discord2Signature`: una firma Ed25519 del texto
   `discord2-update-v1\n<versión>\n<sha512 del archivo en base64>\n`. Tras descargar, la app
   calcula el sha512 del archivo que tiene en disco y verifica la firma con las claves públicas de
   `desktop/src/updateKeys.js` (`desktop/src/updateSignature.js`). Si falla —firma de otra clave,
   sin firma, archivo alterado o uno viejo con un número de versión nuevo— no se instala, no se
   ofrece reiniciar, `autoInstallOnAppQuit` queda apagado y sale el aviso «Actualización
   bloqueada». Es igual en Windows y en Linux.
3. **Linux: solo como AppImage y si se puede escribir.**
   - Solo se busca cuando la app corre como AppImage (`$APPIMAGE`, que pone el runtime). Una copia
     desempaquetada o sin AppImage no busca nada y «Buscar actualizaciones…» explica que hay que
     usar la AppImage.
   - electron-updater (`AppImageUpdater`) borra el archivo de `$APPIMAGE` y pone el nuevo en su
     carpeta, así que antes de descargar la app comprueba que puede escribir en esa carpeta y en
     el archivo (`appImageInstallBlocker`). Si no puede (carpeta de solo lectura, archivo de otro
     usuario…), no descarga nada y avisa una vez por versión: «Hay una versión nueva (X), pero no
     se puede instalar sola: …», con la ruta de la AppImage estable para bajarla a mano o la
     sugerencia de moverla a una carpeta propia (p. ej. `~/Aplicaciones`).
   - **Nombre del archivo.** Si la AppImage se llama sin versión (`discord2.AppImage`, la que se
     comparte), se reemplaza en el mismo sitio y con el mismo nombre: los accesos directos siguen
     valiendo. Si se llama con versión (`Discord2-2.6.1.AppImage`), la nueva queda como
     `Discord2-2.6.2.AppImage` y la vieja se borra.
   - **Reinicio.** «Reiniciar ahora» instala en silencio (`quitAndInstall(true, false)`: el
     runtime lanza la AppImage nueva una vez con `APPIMAGE_EXIT_AFTER_INSTALL=true` y nuestro
     `desktop/linux/AppRun` sale al instante) y la app se reabre con un `sh` aparte que espera a
     que termine este proceso y ejecuta el archivo nuevo (`desktop/src/relaunch.js`, el mismo que
     usa el reinicio del overlay; `app.relaunch` no sirve dentro de una AppImage porque el montaje
     desaparece al salir). Ese `sh` cierra antes los descriptores heredados: el runtime mantiene
     montada la imagen mientras alguien tenga abierta su tubería «keepalive» (el fd 3 de la app),
     y sin cerrarla la app nueva dejaba montada la vieja (y su proceso FUSE) hasta salir.
     «Más tarde» la instala al cerrar la app, sin reabrirla.
   - Descarga diferencial (2.12+): `scripts/generar-latest-linux.js` incrusta al final de la AppImage su
     blockmap (el mismo formato que el objetivo AppImage de electron-builder: mapa comprimido + 4 bytes con su
     tamaño) y anota `blockMapSize` en `latest-linux.yml`, antes de calcular el sha512 que se firma.
     electron-updater compara el mapa de la AppImage que corre con el de la nueva y pide por rangos HTTP solo
     los bloques que cambian; el archivo reconstruido pasa la misma comprobación de sha512 y firma. Desde una
     AppImage sin mapa (≤ 2.11) o si algo falla, baja el archivo entero (~140 MB). `DISCORD2_APPIMAGE_BLOCKMAP=0`
     al empaquetar o `DISCORD2_UPDATE_FULL_DOWNLOAD=1` en la app lo desactivan.

## Descarga por diferencias (Windows y Linux)

Las apps de escritorio bajan solo los bloques que cambiaron entre su versión y la nueva; si algo falla, bajan
el archivo entero, y en ambos casos el resultado pasa la comprobación de sha512 y firma de arriba.

| | Windows | Linux |
| --- | --- | --- |
| Mapa de la versión instalada | `Discord2 Setup <instalada>.exe.blockmap` **en la misma carpeta que el instalador nuevo** (o el que guardó la actualización anterior) | Dentro de la AppImage que corre (2.12+) |
| Archivo base | El instalador que NSIS guarda en `%LOCALAPPDATA%\discord2-desktop-updater\installer.exe` | La AppImage que corre |
| Sin mapa o sin base | Instalador entero (~137 MB) | AppImage entera (~140 MB) |

Medido con los mapas publicados (lo que se bajaría):

| Salto | Windows | Linux |
| --- | --- | --- |
| 2.12.0 → 2.13.0 | — | 0,8 MB de 140 |
| 2.13.0 → 2.13.1 | 21 MB de 137 | 18 MB de 140 |
| 2.13.1 → 2.14.0 | 2,7 MB de 137 | 0,7 MB de 140 |

- **Windows necesita los mapas viejos en `/download`.** Hasta la 2.14 `lanzar-windows.sh` los movía a
  `old-releases/` con su instalador, y electron-updater (que busca el de la versión instalada junto al nuevo)
  acababa bajando el instalador entero. Ahora `scripts/conservar-blockmaps.sh` deja en la carpeta los de las
  últimas 6 versiones (`WINDOWS_BLOCKMAPS_CONSERVAR`; ~150 KB cada uno) y archiva los más viejos sin borrar
  nunca la única copia. Se puede ejecutar a mano en el Servidor y repetir sin efectos.
- **Registro.** Los mensajes de electron-updater van al log de la app con el prefijo `[updater:lib]`:
  «Download block maps…» si fue por diferencias, «Cannot download differentially, fallback to full download»
  con el motivo si no.
- **Android** no lo necesita: el APK pesa ~1 MB porque la interfaz se carga del servidor, igual que en
  escritorio. Los cambios de la web (`frontend/`) llegan sin descargar ninguna app.

## Dónde vive la clave

- **Privada:** `~/.config/discord2/firma-actualizaciones.pem` en el Fedora de publicación,
  permisos `600`, sin contraseña. **Nunca** en el repo ni en el CI. Se puede usar otra ruta con
  `DISCORD2_UPDATE_KEY=/ruta/clave.pem`.
- **Copia de seguridad:** guarda una copia fuera del equipo (USB cifrado o gestor de
  contraseñas). Si se pierde, las apps instaladas no aceptarán nada firmado con una clave nueva
  hasta que se reinstalen a mano (ver «Rotar la clave»).
- **Pública:** `desktop/src/updateKeys.js` (va dentro de la app).

## Publicar una versión de Linux (AppImage)

1. Sube la versión en `desktop/package.json` (cada AppImage publicada debe tener una versión
   nueva: con el mismo número, las apps que ya la tienen no se actualizan).
2. `scripts/publicar.sh` (o `scripts/publicar.sh --force-appimage`). Si cambió `desktop/` o `native-client/`:
   1. comprueba antes de compilar que la clave existe y es una de `updateKeys.js`
      (`node scripts/firmar-actualizacion.js --comprobar-clave`);
   2. compila en `releases/linux/` (`scripts/build-linux-desktop.sh`, contenedor builder):
      `Discord2-<versión>.AppImage` y `latest-linux.yml` sin firmar
      (`scripts/generar-latest-linux.js`: versión, archivo, sha512 y tamaño);
   3. `scripts/publicar-linux.sh releases/linux` firma `latest-linux.yml`, lo verifica y copia a
      `/mnt/media/Discord2` en este orden, cada archivo con un nombre temporal + `mv` (nadie
      descarga uno a medias):
      1. `Discord2-<versión>.AppImage`,
      2. `discord2.AppImage` (copia de la anterior: en NTFS los symlinks no son fiables ni para
         Caddy ni para el servidor de Windows),
      3. `latest-linux.yml`, el último, para que ninguna app vea la versión nueva antes de que
         su AppImage esté completa.

   No borra nada: las `Discord2-*.AppImage` anteriores se quedan (sirven para volver atrás a
   mano); bórralas tú cuando quieras liberar espacio.
3. Comprobar lo publicado en cualquier momento (verifica los dos feeds que haya):

   ```bash
   node scripts/firmar-actualizacion.js --verificar /mnt/media/Discord2
   ```

**Compartir la app con alguien:** el enlace estable es
`https://yo.jsnov.com:18178/download/discord2.AppImage` (siempre la última). Que la guarde
en una carpeta suya (p. ej. `~/Aplicaciones`), le dé permiso de ejecución
(`chmod +x discord2.AppImage`) y la abra; a partir de ahí se actualiza sola.

> Las AppImage 2.6.0 o anteriores no buscan actualizaciones: hay que reemplazarlas a mano una
> vez por la 2.6.1 (o posterior). Desde ahí ya se actualizan solas.

## Publicar una versión de Windows

1. Lanza a mano el flujo de GitHub Actions «build-native-client» y descarga el artefacto
   `discord2-desktop-windows-x86_64` (dentro trae `desktop/dist/` con `*.exe`, `*.blockmap` y
   `latest.yml`).
2. Firma y copia a la carpeta que Caddy sirve en `/download`:

   ```bash
   scripts/publicar-windows.sh ~/Descargas/discord2-desktop-windows-x86_64/desktop/dist
   ```

   Equivale a `node scripts/firmar-actualizacion.js <carpeta>` (añade/reemplaza
   `discord2Signature` en cada feed de la carpeta tras comprobar que su sha512 coincide con el
   archivo y que la firma verifica con `updateKeys.js`), `--verificar` y copiar a
   `$RELEASES_DIR` (`/mnt/media/Discord2`), con `latest.yml` el último.

> Si se sube un feed sin firmar (por ejemplo copiándolo a mano), las apps 2.6.0+ (Windows) y
> 2.6.1+ (Linux) lo descargan pero **no lo instalan**. Las anteriores a 2.6.0 en Windows no
> comprueban nada: la 2.6.0 se instala en ellas como siempre.

## Prueba manual de la actualización de Linux

Reproducible en local, sin tocar `/mnt/media/Discord2` ni el servidor: una AppImage N instalada
en una carpeta de prueba se actualiza a N+1 publicada en otra carpeta de prueba servida por un
HTTPS temporal. Se usan versiones `0.9.x` (más bajas que cualquier real: aunque estén firmadas,
ninguna app real las instalaría, porque nunca se baja de versión).

```bash
P=/tmp/prueba-appimage            # cualquier carpeta temporal
mkdir -p "$P"/{build-N,build-N1,publicado,usuario,config,cache}

# 1. Compilar N y N+1 (APPIMAGE_VERSION solo cambia la versión empaquetada).
APPIMAGE_OUT_DIR="$P/build-N"  APPIMAGE_VERSION=0.9.1 scripts/build-linux-desktop.sh
APPIMAGE_OUT_DIR="$P/build-N1" APPIMAGE_VERSION=0.9.2 scripts/build-linux-desktop.sh

# 2. "Instalar" N como lo haría quien la recibe (nombre estable) y publicar N+1 en la carpeta de prueba.
cp "$P/build-N/Discord2-0.9.1.AppImage" "$P/usuario/discord2.AppImage"
RELEASES_DIR="$P/publicado" scripts/publicar-linux.sh "$P/build-N1"
ls "$P/publicado"   # Discord2-0.9.2.AppImage  discord2.AppImage  latest-linux.yml (firmado)

# 3. Servidor HTTPS temporal: / = página cualquiera, /download = la carpeta publicada.
mkdir -p "$P/sitio" && echo '<title>Prueba</title>ok' > "$P/sitio/index.html"
ln -sfn "$P/publicado" "$P/sitio/download"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost \
  -keyout "$P/key.pem" -out "$P/cert.pem"
python3 -c 'import http.server,ssl,functools,sys
h=functools.partial(http.server.SimpleHTTPRequestHandler, directory=sys.argv[1])
s=http.server.ThreadingHTTPServer(("127.0.0.1",18443),h)
c=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); c.load_cert_chain(sys.argv[2],sys.argv[3])
s.socket=c.wrap_socket(s.socket,server_side=True); s.serve_forever()' "$P/sitio" "$P/cert.pem" "$P/key.pem" &

# 4. Abrir N con un perfil aparte apuntando al servidor de prueba (certificado autofirmado).
mkdir -p "$P/config/discord2-desktop"
echo '{"serverUrl":"https://localhost:18443/"}' > "$P/config/discord2-desktop/desktop-state.json"
XDG_CONFIG_HOME="$P/config" XDG_CACHE_HOME="$P/cache" \
  "$P/usuario/discord2.AppImage" --ignore-certificate-errors
```

Qué debe pasar: a los pocos segundos de cargar la página aparece la notificación «Descargando la
versión 0.9.2…», luego el diálogo «Actualización lista» → **Reiniciar ahora** → la app se cierra
y se reabre sola. Comprobar:

```bash
cmp "$P/usuario/discord2.AppImage" "$P/publicado/Discord2-0.9.2.AppImage" && echo reemplazada
grep '\[updater\]' "$P/config/discord2-desktop/logs/native-client.log"
```

Variantes que también hay que ver:

- **Carpeta de solo lectura:** vuelve a copiar N, `chmod a-w "$P/usuario"` y ábrela: sale
  «Actualización disponible … no se puede instalar sola: la carpeta … es de solo lectura» y no
  se descarga nada (`$P/cache/discord2-desktop-updater` vacío). `chmod u+w` al terminar.
- **Feed sin firma o con otra firma:** borra la línea `discord2Signature` de
  `$P/publicado/latest-linux.yml`: se descarga pero sale «Actualización bloqueada» y la AppImage
  no cambia.
- **«Más tarde»:** la app sigue en 0.9.1 mientras está abierta; al cerrarla (Salir) el archivo
  pasa a ser la 0.9.2 y no se reabre nada.
- **Fuera de una AppImage:** `"$P/build-N"/…` desempaquetada con `--appimage-extract` y lanzada
  directamente: «Buscar actualizaciones…» dice que solo funciona con la AppImage.

Al terminar: matar el servidor (`kill %1`) y borrar `$P` (lleva builds firmadas de prueba).

Para no depender de pulsar el diálogo: lanzar la AppImage también con
`--inspect=127.0.0.1:9339` y, desde fuera, sustituir `dialog.showMessageBox` del proceso
principal por uno que responda el botón 0 (Runtime.evaluate por el inspector). `NODE_OPTIONS`
no sirve: Electron lo ignora en apps empaquetadas. Desconectar el inspector tras responder; si
sigue conectado, la app vieja se queda en «Waiting for the debugger to disconnect» y no reabre.

### Resultado (09/12/2026, Fedora 45, Wayland)

Compiladas 0.9.1 y 0.9.2 con el builder, publicada 0.9.2 con `publicar-linux.sh` en una carpeta
de prueba y servida por HTTPS local:

| Caso | Resultado |
|---|---|
| Actualizar y «Reiniciar ahora» | Descarga y firma verificada en ~1 s; la app 0.9.2 vuelve a estar abierta 3 s después del diálogo, con el mismo `discord2.AppImage` (ya 0.9.2) y un solo montaje |
| «Más tarde» | Sigue en 0.9.1; al salir el archivo queda en 0.9.2 y no se reabre |
| Carpeta de solo lectura | Aviso «Actualización disponible … solo lectura», nada descargado, archivo intacto |
| Feed sin firma | Descarga, «Actualización bloqueada: la actualización no está firmada», archivo intacto |

La primera pasada destapó la fuga del descriptor keepalive (dos montajes a la vez tras el
reinicio); con el cierre de descriptores en `relaunch.js` queda uno.

## Generar o rotar la clave

- Generar (no sobrescribe una existente): `node scripts/firmar-actualizacion.js --generar`.
  Imprime la clave pública para `desktop/src/updateKeys.js`.
- Rotar: añade la pública nueva a `updateKeys.js` **sin quitar la vieja**, publica esa versión
  firmada con la clave vieja, y a partir de la siguiente firma con la nueva. Quita la vieja más
  adelante, cuando todas las apps tengan la versión con las dos.
