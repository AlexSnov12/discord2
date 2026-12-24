# Sitios locales de Caddy

Cada archivo `*.caddy` de esta carpeta se importa al final del `Caddyfile` principal
(`import sitios/*.caddy`). Sirve para colgar del mismo Caddy otros proyectos del anfitrión
sin que su configuración llegue al repo: git ignora todo lo de aquí salvo este README.

Ejemplo (`invitacion.caddy`):

```
invitacion.example.com:{$AIRVPN_PORT_HTTPS} {
	tls {
		dns cloudflare {env.CLOUDFLARE_API_TOKEN}
	}
	reverse_proxy 192.168.1.50:8085
}
```

Ejemplo (`publica.caddy`): la propia app en su dirección pública tras Cloudflare (`PUBLIC_ORIGIN`), con
las mismas rutas, cabeceras y extensiones que el sitio principal (snippet `discord2` del `Caddyfile`). La IP
real del cliente sale de `Cf-Connecting-Ip` solo si el bloque global declara los rangos de Cloudflare
(`servers { trusted_proxies static … ; client_ip_headers Cf-Connecting-Ip }`); ver docs/autoalojar.md.

```
chat.example.com:{$AIRVPN_PORT_HTTPS} {
	tls {
		dns cloudflare {env.CLOUDFLARE_API_TOKEN}
	}
	import discord2
	header Strict-Transport-Security "max-age=31536000"
}
```

Tras crear o editar un archivo, recargar sin cortar conexiones (la API de administración de Caddy solo
escucha en un socket unix dentro del contenedor):

```
docker exec discord2-caddy caddy reload --config /etc/caddy/Caddyfile --address unix//run/caddy/admin.sock
```

`docker restart discord2-caddy` también sirve, pero corta las llamadas en curso.

## Otra carpeta de sitios

Por defecto se monta esta carpeta. Con `CADDY_SITIOS_DIR` en el `.env` se usa otra (ruta absoluta, o
relativa a la raíz del repo); Caddy la ve siempre como `/etc/caddy/sitios` y sigue importando solo
`*.caddy`. Útil si otro proyecto que reutiliza este Caddy guarda allí sus propios sitios.

```
CADDY_SITIOS_DIR=./infra/caddy/sitios
```

Si los sitios extra son servicios que viven en la red de `gluetun`, su puerto debe entrar por el túnel
(`VPN_PUERTOS_EXTRA`) o ser alcanzable desde la red Docker (`VPN_PUERTOS_INTERNOS_EXTRA`): ver `.env.example`.
Con `CADDY_HTTP3=false` Caddy sirve solo HTTP/1.1 y HTTP/2.
