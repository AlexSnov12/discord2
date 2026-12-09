# Actualizaciones firmadas de la app de escritorio (Windows)

Desde la 2.6.0 la app de Windows solo instala una actualización si viene firmada con la clave
Ed25519 del proyecto. No hace falta ningún certificado de pago: la comprobación es nuestra.

## Qué comprueba la app

1. **Origen fijo.** El feed es `<servidor configurado>/download`: el servidor que la persona
   eligió en el selector (o el guardado de la vez anterior). Si la ventana acaba en otro origen
   (una redirección, otra web), ese origen nunca pasa a ser el feed y mientras tanto no se busca
   nada (`desktop/src/updater.js`, `setServer`).
2. **Firma propia.** `latest.yml` lleva un campo más, `discord2Signature`: una firma Ed25519 del
   texto `discord2-update-v1\n<versión>\n<sha512 del instalador en base64>\n`. Tras descargar,
   la app calcula el sha512 del archivo que tiene en disco y verifica la firma con las claves
   públicas de `desktop/src/updateKeys.js` (`desktop/src/updateSignature.js`). Si falla —firma
   de otra clave, sin firma, instalador alterado o un instalador viejo con un número de versión
   nuevo— no se instala, no se ofrece reiniciar, `autoInstallOnAppQuit` queda apagado y sale el
   aviso «Actualización bloqueada».
3. **Linux no se autoactualiza.** La AppImage no busca `latest-linux.yml` (decisión del
   proyecto): «Buscar actualizaciones…» explica que hay que descargar la AppImage nueva.

## Dónde vive la clave

- **Privada:** `~/.config/discord2/firma-actualizaciones.pem` en el Fedora de publicación,
  permisos `600`, sin contraseña. **Nunca** en el repo ni en el CI. Se puede usar otra ruta con
  `DISCORD2_UPDATE_KEY=/ruta/clave.pem`.
- **Copia de seguridad:** guarda una copia fuera del equipo (USB cifrado o gestor de
  contraseñas). Si se pierde, las apps instaladas no aceptarán nada firmado con una clave nueva
  hasta que se reinstalen a mano (ver «Rotar la clave»).
- **Pública:** `desktop/src/updateKeys.js` (va dentro de la app).

## Publicar una versión de Windows

1. Lanza a mano el flujo de GitHub Actions «build-native-client» y descarga el artefacto
   `discord2-desktop-windows-x86_64` (dentro trae `desktop/dist/` con `*.exe`, `*.blockmap` y
   `latest.yml`).
2. Firma y copia a la carpeta que Caddy sirve en `/download`:

   ```bash
   scripts/publicar-windows.sh ~/Descargas/discord2-desktop-windows-x86_64/desktop/dist
   ```

   Equivale a `node scripts/firmar-actualizacion.js <carpeta>` (añade/reemplaza
   `discord2Signature` en `latest.yml` tras comprobar que el sha512 de `latest.yml` coincide con
   el instalador y que la firma verifica con `updateKeys.js`), `--verificar` y copiar a
   `$RELEASES_DIR` (`/mnt/media/Discord2`), con `latest.yml` el último.
3. Comprobar lo publicado en cualquier momento:

   ```bash
   node scripts/firmar-actualizacion.js --verificar /mnt/media/Discord2
   ```

> Si se sube un `latest.yml` sin firmar (por ejemplo copiándolo a mano), las apps 2.6.0+ lo
> descargan pero **no lo instalan**. Las anteriores a 2.6.0 no comprueban nada: la 2.6.0 se
> instala en ellas como siempre.

## Generar o rotar la clave

- Generar (no sobrescribe una existente): `node scripts/firmar-actualizacion.js --generar`.
  Imprime la clave pública para `desktop/src/updateKeys.js`.
- Rotar: añade la pública nueva a `updateKeys.js` **sin quitar la vieja**, publica esa versión
  firmada con la clave vieja, y a partir de la siguiente firma con la nueva. Quita la vieja más
  adelante, cuando todas las apps tengan la versión con las dos.
