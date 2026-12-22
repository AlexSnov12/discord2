# Copias de seguridad automáticas

El backend hace copias de lo que no se puede regenerar (`backend/src/backup.ts`):

- **Base SQLite** (`/data/discord2.db` del volumen `backend_data`): usuarios, avatares (van dentro de
  la base), mensajes, canales, listas, stickers (metadatos), pizarrón… Se copia **en caliente** con la
  API de backup de SQLite (`db.backup()` de better-sqlite3), nunca copiando el archivo abierto. La copia
  se pasa a modo `DELETE` (un solo archivo) y se valida con `integrity_check`.
- **De `FILES_HOST_DIR`**: `stickers/` (~20 MB), `.whiteboard/` (imágenes del pizarrón) y los archivos
  del chat que figuran en la tabla `chat_files`, hasta `BACKUP_CHAT_FILES_MAX_MB` en total (2 GiB por
  defecto): entran del más reciente al más antiguo y se omite solo lo que no cabe (una subida enorme
  no deja fuera a las demás); el log y `manifest.json` dicen cuántos quedaron fuera. No entran los instaladores (`*.AppImage`,
  `*.exe`, `old-releases/`), `.estado/` ni nada que no esté en `chat_files`.

## Cuándo y dónde

- Una copia cada día a `BACKUP_HOUR` (hora de `TZ`). Al arrancar el backend se hace otra solo si falta
  la del último `BACKUP_HOUR` (el servidor estaba apagado), entre 2 y 4 minutos después (al azar), para no
  coincidir con la reconexión de todos tras `scripts/rearmar.sh`.
- La copia no congela el servidor: la base se copia por pasos, `integrity_check` corre en un hilo aparte
  y los archivos se copian con E/S asíncrona.
- Destino: `BACKUP_HOST_DIR` (por defecto `/mnt/media/Discord2-backups`), montado en `/backups`.
  Está **fuera** del volumen de Docker y también fuera de `FILES_HOST_DIR`, porque esa carpeta la lista el
  explorador de archivos del chat y la sirve Caddy. La carpeta debe existir y ser escribible por el uid
  1000; el backend nunca la crea (si falta, Docker la crearía como root y las copias fallarían).
- Antes de copiar comprueba que queda `BACKUP_MIN_FREE_MB` libre después de la copia.
- Cada copia es `AAAA-MM-DD_HHMMSSZ/` (UTC) con `discord2.db`, `files/` y `manifest.json`. Se escribe como
  `….partial` y se renombra al terminar: una carpeta sin ese sufijo está completa.
- Los archivos que no han cambiado desde la copia anterior son *hard links* a ella (funciona en el NTFS
  de `/mnt/media`), así que cada copia ocupa solo la base y lo nuevo.
- Rotación: se guarda la última copia de cada uno de los `BACKUP_KEEP_DAILY` (7) últimos días y de cada
  una de las `BACKUP_KEEP_WEEKLY` (4) últimas semanas. Las demás se borran tras cada copia.

## Si una copia falla

El backend sigue funcionando y deja en su log una línea de nivel error:

```bash
docker logs discord2-backend 2>&1 | grep -E 'BACKUP FAILED|backup completed'
```

Motivos típicos: la carpeta no existe o no es escribible, no hay espacio, o la copia no pasó
`integrity_check`. El siguiente intento es en la siguiente hora programada o al reiniciar el backend.

## Restaurar

```bash
scripts/restaurar-backup.sh                      # lista las copias
scripts/restaurar-backup.sh --comprobar ultima   # comprueba una copia sin tocar nada
scripts/restaurar-backup.sh ultima               # restaura la base (pide confirmación)
scripts/restaurar-backup.sh --con-archivos 2026-12-11_040000Z   # base + stickers, pizarrón y archivos
```

La restauración comprueba la copia (integridad y recuentos del manifiesto), para `discord2-backend`,
aparta la base actual con su `-wal`/`-shm` a `/data/antes-de-restaurar/<fecha>/` dentro del volumen,
pone la de la copia y arranca el backend. `--con-archivos` devuelve los archivos a `FILES_HOST_DIR`
sobrescribiendo los del mismo nombre, sin borrar los que no estén en la copia.

Para deshacerla, con el backend parado, se devuelve lo apartado:

```bash
docker stop discord2-backend
docker run --rm --user 0 --entrypoint sh --volumes-from discord2-backend ghcr.io/alexsnov12/discord2-backend:latest \
  -c 'cd /data && rm -f discord2.db discord2.db-wal discord2.db-shm && cp -a antes-de-restaurar/<fecha>/. .'
docker start discord2-backend
```

Con el arranque dual Fedora/Windows, el temporizador de `scripts/sincronizar-estado.sh` guarda la base
restaurada en `.estado/` como cualquier otro cambio. En Windows hay que definir `BACKUP_HOST_DIR` en el
`.env` (p. ej. `/mnt/<letra>/Discord2-backups`) y crear la carpeta.

Prueba de punta a punta con recursos desechables: `scripts/tests/restaurar-backup.test.sh`.
