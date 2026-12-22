package com.yoylosx.discord2;

import android.app.Activity;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * Cascarón: qué servidor carga la app y cómo se cambia.
 * `Shell.getServer()` → {url, version}; `Shell.setServer({url})` comprueba que responde como un servidor de
 * Discord 2, lo guarda y recarga la app; `Shell.resetServer()` vuelve a la pantalla de elegir servidor;
 * `Shell.minimize()` manda la app al fondo (el botón Atrás sin nada que cerrar).
 */
@CapacitorPlugin(name = "Shell")
public class ShellPlugin extends Plugin {

    private static final int CHECK_TIMEOUT_MS = 8000;

    @PluginMethod
    public void getServer(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("url", ShellConfig.getServer(getContext()));
        ret.put("version", ShellConfig.versionName(getContext()));
        call.resolve(ret);
    }

    @PluginMethod
    public void setServer(PluginCall call) {
        String origin = ShellConfig.normalizeOrigin(call.getString("url"), ShellConfig.isDebuggable(getContext()));
        if (origin == null) {
            call.reject("Escribe una dirección https válida, por ejemplo yo.ejemplo.com", "INVALID_URL");
            return;
        }
        new Thread(() -> {
            String problem = checkServer(origin);
            if (problem != null) {
                call.reject(problem, "UNREACHABLE");
                return;
            }
            ShellConfig.setServer(getContext(), origin);
            JSObject ret = new JSObject();
            ret.put("url", origin);
            call.resolve(ret);
            reload();
        }).start();
    }

    @PluginMethod
    public void resetServer(PluginCall call) {
        ShellConfig.clearServer(getContext());
        call.resolve();
        reload();
    }

    @PluginMethod
    public void minimize(PluginCall call) {
        Activity activity = getActivity();
        if (activity != null) activity.runOnUiThread(() -> activity.moveTaskToBack(true));
        call.resolve();
    }

    /** null si `origin` contesta como un servidor de Discord 2 (`/api/auth/me` → 200 o 401). */
    private static String checkServer(String origin) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(origin + "/api/auth/me").openConnection();
            conn.setConnectTimeout(CHECK_TIMEOUT_MS);
            conn.setReadTimeout(CHECK_TIMEOUT_MS);
            conn.setInstanceFollowRedirects(false);
            int code = conn.getResponseCode();
            if (code == 200 || code == 401) return null;
            return "El servidor respondió " + code + ": ¿es la dirección de Yo y los X?";
        } catch (Exception e) {
            return "No se pudo conectar con " + origin + " (" + e.getClass().getSimpleName() + ")";
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void reload() {
        Activity activity = getActivity();
        if (activity != null) activity.runOnUiThread(activity::recreate);
    }
}
