package com.yoylosx.discord2;

import android.app.Activity;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Cascarón: qué servidor carga la app y cómo se cambia.
 * `Shell.getServer()` → {url, version}; `Shell.checkServer({url})` → {url: origen final tras redirecciones};
 * `Shell.setServer({url, next?})` comprueba que responde como un servidor de Concord, guarda el origen final y recarga;
 *   `next` (2.13+) es la ruta de mudanza `/api/auth/handoff?token=…`, que se abre una vez para conservar la sesión;
 * `Shell.resetServer()` vuelve a la pantalla de elegir servidor;
 * `Shell.minimize()` manda la app al fondo (el botón Atrás sin nada que cerrar).
 */
@CapacitorPlugin(name = "Shell")
public class ShellPlugin extends Plugin {

    @PluginMethod
    public void getServer(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("url", ShellConfig.getServer(getContext()));
        ret.put("version", ShellConfig.versionName(getContext()));
        call.resolve(ret);
    }

    /**
     * Comprueba la dirección sin guardarla y devuelve {url}: el origen final tras las redirecciones, para avisar
     * «Se usará …» cuando no coincide con lo escrito.
     */
    @PluginMethod
    public void checkServer(PluginCall call) {
        resolveInBackground(call, false);
    }

    /** Comprueba la dirección, guarda el origen final y recarga la app con él (y abre `next` si es una mudanza). */
    @PluginMethod
    public void setServer(PluginCall call) {
        resolveInBackground(call, true);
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

    private void resolveInBackground(PluginCall call, boolean save) {
        boolean debuggable = ShellConfig.isDebuggable(getContext());
        String origin = ServerCheck.normalizeOrigin(call.getString("url"), debuggable);
        if (origin == null) {
            call.reject("Escribe una dirección https válida, por ejemplo chat.ejemplo.com", "INVALID_URL");
            return;
        }
        String next = save ? ServerCheck.handoffPath(call.getString("next")) : null;
        new Thread(() -> {
            ServerCheck.Result result = ServerCheck.resolve(origin, ServerCheck.HTTP, debuggable);
            if (result.error != null) {
                call.reject(result.error, "UNREACHABLE");
                return;
            }
            if (save) {
                ShellConfig.setServer(getContext(), result.origin);
                // Solo si el servidor no redirigió a otro sitio: el código vale para el origen pedido.
                if (next != null && result.origin.equals(origin)) ShellConfig.setPendingPath(getContext(), next);
            }
            JSObject ret = new JSObject();
            ret.put("url", result.origin);
            ret.put("requested", origin);
            call.resolve(ret);
            if (save) reload();
        }).start();
    }

    private void reload() {
        Activity activity = getActivity();
        if (activity != null) activity.runOnUiThread(activity::recreate);
    }
}
