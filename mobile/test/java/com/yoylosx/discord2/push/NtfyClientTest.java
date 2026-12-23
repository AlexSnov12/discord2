package com.yoylosx.discord2.push;

import com.sun.net.httpserver.HttpServer;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/** Prueba sin dependencias de NtfyClient contra un ntfy falso (HttpServer del JDK). */
public class NtfyClientTest {
    static int fails = 0;

    static void eq(String what, Object expected, Object actual) {
        boolean ok = expected == null ? actual == null : expected.equals(actual);
        System.out.println((ok ? "ok   " : "FAIL ") + what + (ok ? "" : "  esperado=" + expected + " obtenido=" + actual));
        if (!ok) fails++;
    }

    public static void main(String[] args) throws Exception {
        eq("suscripción sin since", "https://ntfy.ejemplo.com/d2_abc/json", NtfyClient.subscribeUrl("https://ntfy.ejemplo.com/", "d2_abc", null, false));
        eq("suscripción con since", "https://ntfy.ejemplo.com/d2_abc/json?since=Xy12", NtfyClient.subscribeUrl("https://ntfy.ejemplo.com", "d2_abc", "Xy12", false));
        eq("sondeo sin since: últimas 12 h", "https://n.e/t/json?poll=1&since=12h", NtfyClient.subscribeUrl("https://n.e", "t", null, true));
        eq("sondeo con since", "https://n.e/t/json?poll=1&since=a1", NtfyClient.subscribeUrl("https://n.e", "t", "a1", true));
        eq("espera 1.º fallo", 5_000L, NtfyClient.backoffMs(0));
        eq("espera 3.er fallo", 20_000L, NtfyClient.backoffMs(2));
        eq("espera tope 5 min", 300_000L, NtfyClient.backoffMs(20));
        eq("cierre limpio tras un flujo largo: sano", 0, NtfyClient.failuresAfterCleanClose(10 * 60_000L, 3));
        eq("cierre limpio al momento: cuenta como fallo", 1, NtfyClient.failuresAfterCleanClose(200, 0));
        eq("cierres rápidos seguidos: la espera crece", 4, NtfyClient.failuresAfterCleanClose(5_000, 3));

        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        List<String> paths = new ArrayList<>();
        server.createContext("/", ex -> {
            paths.add(ex.getRequestURI().toString());
            if (ex.getRequestURI().getPath().startsWith("/prohibido")) {
                ex.sendResponseHeaders(403, -1);
                ex.close();
                return;
            }
            byte[] body = ("{\"event\":\"open\"}\n\n{\"id\":\"m1\",\"event\":\"message\",\"message\":\"hola\"}\n{\"event\":\"keepalive\"}\n")
                .getBytes(StandardCharsets.UTF_8);
            ex.sendResponseHeaders(200, body.length);
            try (OutputStream os = ex.getResponseBody()) {
                os.write(body);
            }
        });
        server.start();
        String base = "http://127.0.0.1:" + server.getAddress().getPort();
        try {
            List<String> lines = new ArrayList<>();
            NtfyClient.read(NtfyClient.subscribeUrl(base, "d2_x", "m0", true), 5_000, lines::add, null);
            eq("lee las líneas no vacías", 3, lines.size());
            eq("segunda línea es el mensaje", true, lines.get(1).contains("\"m1\""));
            eq("pide since al servidor", "/d2_x/json?poll=1&since=m0", paths.get(0));
            int code = 0;
            try {
                NtfyClient.read(base + "/prohibido/json", 5_000, l -> {}, null);
            } catch (NtfyClient.HttpStatusException e) {
                code = e.code;
            }
            eq("un 403 se informa con su código", 403, code);
        } finally {
            server.stop(0);
        }
        if (fails > 0) {
            System.out.println(fails + " fallos");
            System.exit(1);
        }
    }
}
