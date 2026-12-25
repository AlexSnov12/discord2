package com.yoylosx.discord2;

import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URI;
import java.util.Collections;
import java.util.Locale;
import java.util.Map;

/**
 * Qué servidor carga la app: normaliza lo que escribe la persona y comprueba que responde como un servidor de
 * Discord 2, siguiendo redirecciones (p. ej. una dirección corta que redirige al dominio y puerto reales). Se guarda
 * el **origen final**, que es donde viven la sesión (cookie) y el WebSocket.
 *
 * Java puro (sin android.*) para poder probarlo en la JVM.
 */
final class ServerCheck {

    /** Redirecciones que se siguen como mucho. */
    static final int MAX_REDIRECTS = 3;
    static final int TIMEOUT_MS = 8000;
    static final String PROBE_PATH = "/api/auth/me";

    private ServerCheck() {}

    /** Respuesta mínima de una petición: código y cabecera Location. */
    static final class Response {

        final int code;
        final String location;

        Response(int code, String location) {
            this.code = code;
            this.location = location;
        }
    }

    /** Hace un GET sin seguir redirecciones. */
    interface Fetcher {
        Response get(String url) throws IOException;
    }

    /** Resultado: el origen final, o el motivo por el que no vale. */
    static final class Result {

        final String origin;
        final String error;

        private Result(String origin, String error) {
            this.origin = origin;
            this.error = error;
        }

        static Result ok(String origin) {
            return new Result(origin, null);
        }

        static Result fail(String error) {
            return new Result(null, error);
        }
    }

    /**
     * Normaliza lo que escribe la persona a un origen (`https://host[:puerto]`), o null si no vale. Sin esquema se
     * supone https. HTTP solo se acepta para localhost/127.0.0.1/10.0.2.2 en builds de depuración.
     */
    static String normalizeOrigin(String input, boolean debuggable) {
        if (input == null) return null;
        String text = input.trim();
        if (text.isEmpty()) return null;
        if (!text.contains("://")) text = "https://" + text;
        URI uri;
        try {
            uri = new URI(text);
        } catch (Exception e) {
            return null;
        }
        return originOf(uri, debuggable);
    }

    /**
     * Sigue hasta {@link #MAX_REDIRECTS} redirecciones desde `origin`, solo hacia https, y devuelve el origen que
     * contesta `/api/auth/me` con 200 o 401. De cada redirección se toma solo el origen: la ruta de destino da
     * igual (una redirección corta suele apuntar a la raíz).
     */
    static Result resolve(String origin, Fetcher fetcher, boolean debuggable) {
        String current = origin;
        for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
            Response res;
            try {
                res = fetcher.get(current + PROBE_PATH);
            } catch (IOException e) {
                return Result.fail("No se pudo conectar con " + current + " (" + e.getClass().getSimpleName() + ")");
            }
            if (res.code == 200 || res.code == 401) return Result.ok(current);
            if (!isRedirect(res.code)) {
                return Result.fail("El servidor respondió " + res.code + ": ¿es la dirección de Concord?");
            }
            if (hop == MAX_REDIRECTS) return Result.fail("Demasiadas redirecciones desde " + origin);
            if (res.location == null || res.location.isEmpty()) {
                return Result.fail("El servidor redirige sin decir a dónde (" + res.code + ")");
            }
            String next;
            try {
                URI target = new URI(current + PROBE_PATH).resolve(res.location.trim());
                // Una redirección nunca puede bajar a http (ni siquiera en depuración).
                next = "https".equalsIgnoreCase(target.getScheme()) ? originOf(target, false) : null;
            } catch (Exception e) {
                next = null;
            }
            if (next == null) return Result.fail("La dirección redirige a un sitio que no es https: " + res.location);
            current = next;
        }
        return Result.fail("Demasiadas redirecciones desde " + origin);
    }

    /** Ruta de la mudanza que lleva la sesión al servidor nuevo (backend/src/routes/server.ts). */
    static final String HANDOFF_PREFIX = "/api/auth/handoff?token=";

    /**
     * `next` de `Shell.setServer` si es exactamente la ruta de la mudanza con su código, o null. Nada más se acepta:
     * la web no puede hacer que la app abra otra ruta ni otro sitio.
     */
    static String handoffPath(String next) {
        if (next == null || !next.startsWith(HANDOFF_PREFIX)) return null;
        String code = next.substring(HANDOFF_PREFIX.length());
        return code.matches("[A-Za-z0-9_-]{16,64}") ? next : null;
    }

    /** Cabecera con la que el cascarón se identifica al backend (`X-Discord2-Client: android/<versión>`). */
    static final String CLIENT_HEADER = "X-Discord2-Client";

    /**
     * Cabeceras para abrir la ruta de mudanza con `WebView.loadUrl`: el backend acepta el código desde una carga
     * del propio cascarón (`Sec-Fetch-Site: none`) y así lo distingue de un enlace abierto desde otra app.
     */
    static Map<String, String> handoffHeaders(String version) {
        String v = version == null ? "" : version.replaceAll("[^\\w.+-]", "");
        if (v.isEmpty()) v = "0";
        return Collections.singletonMap(CLIENT_HEADER, "android/" + (v.length() > 32 ? v.substring(0, 32) : v));
    }

    static boolean isRedirect(int code) {
        return code == 301 || code == 302 || code == 303 || code == 307 || code == 308;
    }

    /** `esquema://host[:puerto]` de `uri`, o null si no es https (o http de desarrollo en depuración). */
    private static String originOf(URI uri, boolean debuggable) {
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        String host = uri.getHost();
        if (host == null || host.isEmpty() || uri.getUserInfo() != null) return null;
        host = host.toLowerCase(Locale.ROOT);
        boolean devHost = host.equals("localhost") || host.equals("127.0.0.1") || host.equals("10.0.2.2");
        if (!scheme.equals("https") && !(scheme.equals("http") && debuggable && devHost)) return null;
        int port = uri.getPort();
        boolean defaultPort = port < 0 || (scheme.equals("https") && port == 443) || (scheme.equals("http") && port == 80);
        return scheme + "://" + host + (defaultPort ? "" : ":" + port);
    }

    /** GET real con HttpURLConnection, sin seguir redirecciones (las sigue {@link #resolve}). */
    static final Fetcher HTTP = (url) -> {
        HttpURLConnection conn = (HttpURLConnection) URI.create(url).toURL().openConnection();
        try {
            conn.setConnectTimeout(TIMEOUT_MS);
            conn.setReadTimeout(TIMEOUT_MS);
            conn.setInstanceFollowRedirects(false);
            return new Response(conn.getResponseCode(), conn.getHeaderField("Location"));
        } finally {
            conn.disconnect();
        }
    };
}
