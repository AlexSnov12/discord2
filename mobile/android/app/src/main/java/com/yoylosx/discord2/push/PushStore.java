package com.yoylosx.discord2.push;

import android.content.Context;
import android.content.SharedPreferences;
import java.util.ArrayDeque;
import java.util.Arrays;

/**
 * Suscripción a los avisos (servidor ntfy y tópico secreto que da el backend) y los últimos ids recibidos,
 * para no mostrar dos veces el mismo aviso (lo pueden traer a la vez el servicio y el sondeo) y para pedir a ntfy
 * lo que llegó mientras no había conexión (`since=<último id>`).
 */
public final class PushStore {

    private static final String PREFS = "push";
    private static final int SEEN_MAX = 64;
    private static final Object LOCK = new Object();

    private PushStore() {}

    public static void save(Context context, String server, String topic) {
        SharedPreferences p = prefs(context);
        boolean same = server.equals(p.getString("server", null)) && topic.equals(p.getString("topic", null));
        SharedPreferences.Editor e = p.edit().putString("server", server).putString("topic", topic);
        if (!same) e.remove("lastId").remove("seen");
        e.apply();
    }

    public static void clear(Context context) {
        prefs(context).edit().clear().apply();
    }

    public static boolean isConfigured(Context context) {
        return server(context) != null && topic(context) != null;
    }

    public static String server(Context context) {
        return prefs(context).getString("server", null);
    }

    public static String topic(Context context) {
        return prefs(context).getString("topic", null);
    }

    public static String lastId(Context context) {
        return prefs(context).getString("lastId", null);
    }

    /** true si `id` es nuevo (y lo apunta como visto y como último). */
    public static boolean markSeen(Context context, String id) {
        synchronized (LOCK) {
            SharedPreferences p = prefs(context);
            String raw = p.getString("seen", "");
            ArrayDeque<String> seen = new ArrayDeque<>(raw.isEmpty() ? java.util.Collections.emptyList() : Arrays.asList(raw.split(",")));
            if (seen.contains(id)) return false;
            seen.addLast(id);
            while (seen.size() > SEEN_MAX) seen.removeFirst();
            p.edit().putString("seen", String.join(",", seen)).putString("lastId", id).apply();
            return true;
        }
    }

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }
}
