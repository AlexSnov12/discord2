package com.yoylosx.discord2;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import com.getcapacitor.CapConfig;
import java.util.Locale;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Configuración de Capacitor en tiempo de ejecución. Sin servidor guardado, la app abre la página local de
 * `www/` para elegirlo; con servidor, la WebView carga ese origen (Capacitor le inyecta el puente nativo) y
 * `error.html` local si no responde. El User-Agent lleva `Discord2Android/<versión> (<modelo>; Android <n>)`,
 * que el backend usa para dar a la sesión la duración del móvil.
 */
final class ShellConfig {

    private static final String PREFS = "shell";
    private static final String KEY_SERVER = "serverUrl";

    private ShellConfig() {}

    static CapConfig build(Context context) {
        CapConfig.Builder builder = new CapConfig.Builder(context)
            .setAndroidScheme("https")
            .setHostname("localhost")
            .setAppendedUserAgentString(userAgentMarker(context))
            .setPluginsConfiguration(pluginsConfiguration());
        String server = getServer(context);
        if (server != null) {
            builder.setServerUrl(server).setErrorPath("error.html").setAllowNavigation(new String[] { Uri.parse(server).getHost() });
        }
        return builder.create();
    }

    /** Barras del sistema con iconos claros (la app es oscura) y el fondo del tema detrás (styles.xml). */
    private static JSONObject pluginsConfiguration() {
        try {
            return new JSONObject().put("SystemBars", new JSONObject().put("style", "DARK"));
        } catch (JSONException e) {
            return new JSONObject();
        }
    }

    static String getServer(Context context) {
        return prefs(context).getString(KEY_SERVER, null);
    }

    static void setServer(Context context, String origin) {
        prefs(context).edit().putString(KEY_SERVER, origin).apply();
    }

    static void clearServer(Context context) {
        prefs(context).edit().remove(KEY_SERVER).apply();
    }

    /**
     * Normaliza lo que escribe la persona a un origen (`https://host[:puerto]`), o null si no vale. Sin esquema se
     * supone https. HTTP solo se acepta para localhost/10.0.2.2 en builds de depuración (servidor de desarrollo).
     */
    static String normalizeOrigin(String input, boolean debuggable) {
        if (input == null) return null;
        String text = input.trim();
        if (text.isEmpty()) return null;
        if (!text.contains("://")) text = "https://" + text;
        Uri uri = Uri.parse(text);
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        String host = uri.getHost();
        if (host == null || host.isEmpty() || uri.getUserInfo() != null) return null;
        host = host.toLowerCase(Locale.ROOT);
        boolean devHost = host.equals("localhost") || host.equals("127.0.0.1") || host.equals("10.0.2.2");
        if (!scheme.equals("https") && !(scheme.equals("http") && debuggable && devHost)) return null;
        int port = uri.getPort();
        return scheme + "://" + host + (port > 0 ? ":" + port : "");
    }

    static boolean isDebuggable(Context context) {
        return (context.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
    }

    static String versionName(Context context) {
        try {
            String v = context.getPackageManager().getPackageInfo(context.getPackageName(), 0).versionName;
            return v != null ? v : "0";
        } catch (PackageManager.NameNotFoundException e) {
            return "0";
        }
    }

    private static String userAgentMarker(Context context) {
        String model = Build.MODEL == null ? "" : Build.MODEL.replaceAll("[;()]", " ").trim();
        return "Discord2Android/" + versionName(context) + " (" + model + "; Android " + Build.VERSION.RELEASE + ")";
    }

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }
}
