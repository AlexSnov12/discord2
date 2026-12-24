package com.yoylosx.discord2;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import androidx.core.content.ContextCompat;
import com.getcapacitor.CapConfig;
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
    private static final String KEY_PENDING_PATH = "pendingPath";

    private ShellConfig() {}

    static CapConfig build(Context context) {
        CapConfig.Builder builder = new CapConfig.Builder(context)
            .setAndroidScheme("https")
            .setHostname("localhost")
            .setAppendedUserAgentString(userAgentMarker(context))
            // Fondo oscuro de la WebView desde el primer instante: sin el destello blanco entre el splash y la web.
            .setBackgroundColor(backgroundColor(context))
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

    /** Token mx_asfalto (res/values/colors.xml) como `#RRGGBB`, que es lo que espera Capacitor. */
    private static String backgroundColor(Context context) {
        return String.format("#%06X", 0xFFFFFF & ContextCompat.getColor(context, R.color.mx_asfalto));
    }

    static String getServer(Context context) {
        return prefs(context).getString(KEY_SERVER, null);
    }

    static void setServer(Context context, String origin) {
        prefs(context).edit().putString(KEY_SERVER, origin).apply();
    }

    /** Ruta que se abre una vez en el servidor tras recrear la actividad (la mudanza de sesión). */
    static void setPendingPath(Context context, String path) {
        prefs(context).edit().putString(KEY_PENDING_PATH, path).apply();
    }

    /** Devuelve y borra la ruta pendiente (null si no hay). */
    static String takePendingPath(Context context) {
        String path = prefs(context).getString(KEY_PENDING_PATH, null);
        if (path != null) prefs(context).edit().remove(KEY_PENDING_PATH).apply();
        return path;
    }

    static void clearServer(Context context) {
        prefs(context).edit().remove(KEY_SERVER).apply();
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
