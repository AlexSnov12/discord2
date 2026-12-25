package com.yoylosx.discord2;

import java.io.IOException;
import java.util.HashMap;
import java.util.Map;

/** Prueba sin dependencias de ServerCheck (equivale a un test JUnit; se ejecuta con `java`). */
public class ServerCheckTest {
    static int fails = 0;

    static void eq(String what, Object expected, Object actual) {
        boolean ok = expected == null ? actual == null : expected.equals(actual);
        System.out.println((ok ? "ok   " : "FAIL ") + what + (ok ? "" : "  esperado=" + expected + " obtenido=" + actual));
        if (!ok) fails++;
    }

    static ServerCheck.Fetcher fake(Map<String, ServerCheck.Response> map) {
        return (url) -> {
            ServerCheck.Response r = map.get(url);
            if (r == null) throw new IOException("sin respuesta para " + url);
            return r;
        };
    }

    public static void main(String[] args) {
        eq("sin esquema → https", "https://d2.ejemplo.com", ServerCheck.normalizeOrigin(" d2.ejemplo.com ", false));
        eq("quita ruta y puerto 443", "https://yo.ejemplo.com", ServerCheck.normalizeOrigin("https://YO.ejemplo.com:443/canal/1", false));
        eq("conserva puerto", "https://yo.ejemplo.com:18178", ServerCheck.normalizeOrigin("https://yo.ejemplo.com:18178/", false));
        eq("http público no", null, ServerCheck.normalizeOrigin("http://yo.ejemplo.com", true));
        eq("http localhost solo en depuración", "http://localhost:5173", ServerCheck.normalizeOrigin("http://localhost:5173", true));
        eq("http localhost no en release", null, ServerCheck.normalizeOrigin("http://localhost:5173", false));
        eq("con usuario no", null, ServerCheck.normalizeOrigin("https://a:b@yo.ejemplo.com", false));
        eq("vacío", null, ServerCheck.normalizeOrigin("  ", false));

        // Mudanza a la dirección pública: solo la ruta exacta con un código válido.
        String handoff = "/api/auth/handoff?token=AbCdEfGhIjKlMnOpQrStUvWx_-12";
        eq("ruta de mudanza válida", handoff, ServerCheck.handoffPath(handoff));
        eq("sin next", null, ServerCheck.handoffPath(null));
        eq("otra ruta no", null, ServerCheck.handoffPath("/api/auth/logout"));
        eq("otro sitio no", null, ServerCheck.handoffPath("//malo.example.com/api/auth/handoff?token=AbCdEfGhIjKlMnOpQr"));
        eq("código con más cosas no", null, ServerCheck.handoffPath("/api/auth/handoff?token=AbCdEfGhIjKlMnOpQr&x=1"));
        eq("código corto no", null, ServerCheck.handoffPath("/api/auth/handoff?token=abc"));
        eq("cabecera de la mudanza", "android/2.14.0", ServerCheck.handoffHeaders("2.14.0").get("X-Discord2-Client"));
        eq("versión saneada (sin saltos de línea)", "android/2.14.0-debugXy", ServerCheck.handoffHeaders("2.14.0-debug\r\nX: y").get("X-Discord2-Client"));
        eq("sin versión", "android/0", ServerCheck.handoffHeaders(null).get("X-Discord2-Client"));

        Map<String, ServerCheck.Response> m = new HashMap<>();
        // Redirección corta tipo Cloudflare: 302 a la raíz del dominio real con puerto.
        m.put("https://d2.ejemplo.com/api/auth/me", new ServerCheck.Response(302, "https://yo.ejemplo.com:18178/"));
        m.put("https://yo.ejemplo.com:18178/api/auth/me", new ServerCheck.Response(401, null));
        ServerCheck.Result r = ServerCheck.resolve("https://d2.ejemplo.com", fake(m), false);
        eq("sigue la redirección y guarda el origen final", "https://yo.ejemplo.com:18178", r.origin);

        eq("sin redirección", "https://yo.ejemplo.com:18178", ServerCheck.resolve("https://yo.ejemplo.com:18178", fake(m), false).origin);

        m.clear();
        m.put("https://a.ejemplo.com/api/auth/me", new ServerCheck.Response(301, "/otra/ruta"));
        r = ServerCheck.resolve("https://a.ejemplo.com", fake(m), false);
        eq("Location relativa al mismo origen acaba en demasiadas redirecciones", true, r.error != null && r.error.contains("Demasiadas"));

        m.clear();
        m.put("https://a.ejemplo.com/api/auth/me", new ServerCheck.Response(302, "http://b.ejemplo.com/"));
        r = ServerCheck.resolve("https://a.ejemplo.com", fake(m), true);
        eq("no baja a http (ni en depuración)", true, r.origin == null && r.error.contains("no es https"));

        m.clear();
        m.put("https://h1.ejemplo.com/api/auth/me", new ServerCheck.Response(307, "https://h2.ejemplo.com/"));
        m.put("https://h2.ejemplo.com/api/auth/me", new ServerCheck.Response(308, "https://h3.ejemplo.com/"));
        m.put("https://h3.ejemplo.com/api/auth/me", new ServerCheck.Response(301, "https://h4.ejemplo.com/"));
        m.put("https://h4.ejemplo.com/api/auth/me", new ServerCheck.Response(200, null));
        eq("3 redirecciones valen", "https://h4.ejemplo.com", ServerCheck.resolve("https://h1.ejemplo.com", fake(m), false).origin);
        m.put("https://h4.ejemplo.com/api/auth/me", new ServerCheck.Response(302, "https://h5.ejemplo.com/"));
        m.put("https://h5.ejemplo.com/api/auth/me", new ServerCheck.Response(200, null));
        r = ServerCheck.resolve("https://h1.ejemplo.com", fake(m), false);
        eq("la 4.ª no", true, r.origin == null && r.error.contains("Demasiadas"));

        m.clear();
        m.put("https://x.ejemplo.com/api/auth/me", new ServerCheck.Response(404, null));
        r = ServerCheck.resolve("https://x.ejemplo.com", fake(m), false);
        eq("404 no es Discord 2", true, r.origin == null && r.error.contains("404"));

        m.clear();
        m.put("https://x.ejemplo.com/api/auth/me", new ServerCheck.Response(302, null));
        r = ServerCheck.resolve("https://x.ejemplo.com", fake(m), false);
        eq("redirección sin Location", true, r.origin == null && r.error.contains("sin decir"));

        r = ServerCheck.resolve("https://nadie.ejemplo.com", fake(new HashMap<>()), false);
        eq("sin conexión", true, r.origin == null && r.error.startsWith("No se pudo conectar"));

        System.out.println(fails == 0 ? "TODO OK" : fails + " FALLOS");
        System.exit(fails == 0 ? 0 : 1);
    }
}
