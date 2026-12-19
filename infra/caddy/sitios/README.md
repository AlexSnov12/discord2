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

Tras crear o editar un archivo: `docker restart discord2-caddy`.
