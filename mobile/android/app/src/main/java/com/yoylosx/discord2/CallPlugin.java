package com.yoylosx.discord2;

import android.Manifest;
import android.content.Intent;
import android.os.Build;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;

/**
 * Puente JS ↔ {@link CallService}: `Call.start({title, text})`, `Call.stop()`, `Call.status()` y los eventos
 * `audioFocus` ({state}) y `hangup`. Los permisos `microphone` y `notifications` se piden con
 * `Call.requestPermissions()`.
 */
@CapacitorPlugin(
    name = "Call",
    permissions = {
        @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO }),
        @Permission(alias = "notifications", strings = { "android.permission.POST_NOTIFICATIONS" })
    }
)
public class CallPlugin extends Plugin implements CallService.Listener {

    @Override
    public void load() {
        CallService.setListener(this);
    }

    @PluginMethod
    public void start(PluginCall call) {
        Intent intent = new Intent(getContext(), CallService.class).setAction(CallService.ACTION_START);
        intent.putExtra(CallService.EXTRA_TITLE, call.getString("title", "En la sala"));
        intent.putExtra(CallService.EXTRA_TEXT, call.getString("text", "Voz activa"));
        try {
            ContextCompat.startForegroundService(getContext(), intent);
            call.resolve();
        } catch (RuntimeException e) {
            call.reject("No se pudo iniciar el servicio de llamada: " + e.getMessage());
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        getContext().stopService(new Intent(getContext(), CallService.class));
        call.resolve();
    }

    @PluginMethod
    public void status(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("running", CallService.isRunning());
        ret.put("sdk", Build.VERSION.SDK_INT);
        call.resolve(ret);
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
