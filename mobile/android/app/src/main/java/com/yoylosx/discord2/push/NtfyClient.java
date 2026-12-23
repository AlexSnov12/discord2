package com.yoylosx.discord2.push;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;

/**
 * Cliente mínimo de suscripción a ntfy (`GET /<tópico>/json`): una línea JSON por evento.
 * El tópico es secreto y de solo lectura para todos (lo escribe solo el backend), así que no lleva credenciales.
 */
final class NtfyClient {

    interface LineHandler {
        void onLine(String line);
    }

    static final int CONNECT_TIMEOUT_MS = 15_000;
    /** ntfy manda un `keepalive` cada ~45 s: si en 90 s no llega nada, la conexión está muerta. */
    static final int STREAM_READ_TIMEOUT_MS = 90_000;

    private NtfyClient() {}

    /** URL de suscripción. `since` es el último id visto (o null: solo lo nuevo). */
    static String subscribeUrl(String server, String topic, String since, boolean poll) {
        StringBuilder url = new StringBuilder(trimSlash(server)).append('/').append(encode(topic)).append("/json");
        char sep = '?';
        if (poll) {
            url.append(sep).append("poll=1");
            sep = '&';
        }
        if (since != null && !since.isEmpty()) url.append(sep).append("since=").append(encode(since));
        else if (poll) url.append(sep).append("since=12h");
        return url.toString();
    }

    /** Lee líneas hasta que el servidor cierre o falle la red. Bloquea. */
    static void read(String url, int readTimeoutMs, LineHandler handler, HttpURLConnection[] holder) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        if (holder != null) holder[0] = conn;
        conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
        conn.setReadTimeout(readTimeoutMs);
        conn.setRequestProperty("Accept", "application/x-ndjson");
        conn.setUseCaches(false);
        try {
            int code = conn.getResponseCode();
            if (code != 200) throw new HttpStatusException(code);
            try (BufferedReader in = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = in.readLine()) != null) {
                    if (!line.isEmpty()) handler.onLine(line);
                }
            }
        } finally {
            conn.disconnect();
        }
    }

    static final class HttpStatusException extends IOException {
        final int code;

        HttpStatusException(int code) {
            super("HTTP " + code);
            this.code = code;
        }
    }

    /** Un flujo que aguantó al menos esto antes de cerrarse limpio se considera sano. */
    static final long HEALTHY_STREAM_MS = 60_000;
    /** Pausa tras cerrarse limpio un flujo sano (p. ej. el servidor reinició o cortó por tiempo). */
    static final long CLEAN_CLOSE_PAUSE_MS = 2_000;

    /**
     * Fallos acumulados tras un cierre limpio: si el flujo duró poco (un proxy que corta al momento, un servidor que
     * cierra sin dar error) cuenta como fallo, para no reconectar en bucle cada segundo.
     */
    static int failuresAfterCleanClose(long streamMs, int failures) {
        return streamMs >= HEALTHY_STREAM_MS ? 0 : failures + 1;
    }

    /** Espera antes de reconectar: 5 s, 10 s, 20 s… hasta 5 min. */
    static long backoffMs(int failures) {
        long ms = 5_000L << Math.min(Math.max(failures, 0), 6);
        return Math.min(ms, 300_000L);
    }

    private static String trimSlash(String s) {
        return s.replaceAll("/+$", "");
    }

    private static String encode(String s) {
        try {
            return URLEncoder.encode(s, "UTF-8");
        } catch (java.io.UnsupportedEncodingException e) {
            return s;
        }
    }
}
