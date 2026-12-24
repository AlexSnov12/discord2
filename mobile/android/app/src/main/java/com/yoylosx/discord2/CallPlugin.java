package com.yoylosx.discord2;

import android.Manifest;
import android.os.Build;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * Puente JS ↔ {@link CallService}: `Call.start({title, text})`, `Call.stop()`, `Call.status()` y los eventos
 * `audioFocus` ({state}) y `hangup`. Los permisos `microphone` y `notifications` se piden con
 * `Call.requestPermissions()`.
 *
 * Además (A6/A7): `Call.setMuted({muted})` refleja el micro en la notificación, cuyo botón «Silenciar» manda el
 * evento `muteToggle`; `Call.routes()` y `Call.setRoute({route})` eligen la salida (speaker, earpiece, wired,
 * bluetooth) y el evento `routes` avisa al conectar o quitar un dispositivo. `Call.requestBluetooth()` pide
 * BLUETOOTH_CONNECT (Android 12+), sin el que la WebView no puede llevar la llamada a unos auriculares BT.
 */
@CapacitorPlugin(
    name = "Call",
    permissions = {
        @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO }),
        @Permission(alias = "notifications", strings = { "android.permission.POST_NOTIFICATIONS" }),
        @Permission(alias = "bluetooth", strings = { "android.permission.BLUETOOTH_CONNECT" })
    }
)
public class CallPlugin extends Plugin implements CallService.Listener {

    @Override
    public void load() {
        CallService.setListener(this);
    }

    @PluginMethod
    public void start(PluginCall call) {
        try {
            CallService.start(getContext(), call.getString("title", "En la sala"), call.getString("text", "Voz activa"));
            call.resolve();
        } catch (RuntimeException e) {
            call.reject("No se pudo iniciar el servicio de llamada: " + e.getMessage());
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        try {
            CallService.stop(getContext());
        } catch (RuntimeException e) {
            // Sin servicio en marcha no hay nada que parar.
        }
        call.resolve();
    }

    @PluginMethod
    public void status(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("running", CallService.isRunning());
        ret.put("sdk", Build.VERSION.SDK_INT);
        call.resolve(ret);
    }

    @PluginMethod
    public void setMuted(PluginCall call) {
        CallService.setMuted(Boolean.TRUE.equals(call.getBoolean("muted", false)));
        call.resolve();
    }

    @PluginMethod
    public void routes(PluginCall call) {
        call.resolve(routesInfo());
    }

    @PluginMethod
    public void setRoute(PluginCall call) {
        CallAudio audio = CallService.audio();
        String route = call.getString("route", "");
        if (audio == null || !audio.select(route)) {
            call.reject("Salida de audio no disponible: " + route);
            return;
        }
        call.resolve(routesInfo());
    }

    /** Pide BLUETOOTH_CONNECT; antes de Android 12 no es un permiso en tiempo de ejecución. */
    @PluginMethod
    public void requestBluetooth(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || getPermissionState("bluetooth") == PermissionState.GRANTED) {
            call.resolve(routesInfo());
            return;
        }
        requestPermissionForAlias("bluetooth", call, "bluetoothResult");
    }

    @PermissionCallback
    private void bluetoothResult(PluginCall call) {
        call.resolve(routesInfo());
    }

    private String bluetoothPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return "granted";
        PermissionState state = getPermissionState("bluetooth");
        return state == PermissionState.GRANTED ? "granted" : state == PermissionState.DENIED ? "denied" : "prompt";
    }

    private JSObject routesInfo() {
        JSObject ret = new JSObject();
        CallAudio audio = CallService.audio();
        JSArray list = new JSArray();
        if (audio != null) for (String k : audio.available()) list.put(k);
        ret.put("routes", list);
        ret.put("current", audio != null ? audio.current() : null);
        ret.put("bluetoothPermission", bluetoothPermission());
        return ret;
    }

    @Override
    public void onMuteToggleRequested() {
        notifyListeners("muteToggle", new JSObject());
    }

    @Override
    public void onRoutesChanged() {
        notifyListeners("routes", routesInfo());
    }

    @Override
    public void onAudioFocusChange(String state) {
        JSObject data = new JSObject();
        data.put("state", state);
        notifyListeners("audioFocus", data);
    }

    @Override
    public void onHangupRequested() {
        notifyListeners("hangup", new JSObject());
    }
}
