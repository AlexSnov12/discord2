package com.yoylosx.discord2.push;

import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import androidx.core.app.NotificationManagerCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import android.content.pm.ApplicationInfo;

/**
 * Puente JS ↔ avisos: la web pide al backend su tópico (`POST /api/push/devices`) y lo pasa aquí.
 * `Push.configure({server, topic})`, `Push.clear()`, `Push.status()`, `Push.requestBatteryExemption()` y el permiso
 * `notifications` con `Push.requestPermissions()`.
 */
@CapacitorPlugin(
    name = "Push",
    permissions = { @Permission(alias = "notifications", strings = { "android.permission.POST_NOTIFICATIONS" }) }
)
public class PushPlugin extends Plugin {

    @PluginMethod
    public void configure(PluginCall call) {
        String server = call.getString("server", "");
        String topic = call.getString("topic", "");
        if (!validServer(server) || !topic.matches("[A-Za-z0-9_-]{16,64}")) {
            call.reject("Suscripción de avisos no válida");
            return;
        }
        PushStore.save(getContext(), server, topic);
        PushNotifications.ensureChannels(getContext());
        PushPollJob.schedule(getContext());
        boolean running = PushService.start(getContext());
        JSObject ret = new JSObject();
        ret.put("running", running);
        call.resolve(ret);
    }

    @PluginMethod
    public void clear(PluginCall call) {
        PushService.stop(getContext());
        PushPollJob.cancel(getContext());
        PushStore.clear(getContext());
        call.resolve();
    }

    @PluginMethod
    public void status(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("configured", PushStore.isConfigured(getContext()));
        ret.put("notifications", NotificationManagerCompat.from(getContext()).areNotificationsEnabled());
        ret.put("batteryExempt", batteryExempt());
        call.resolve(ret);
    }

    /** Abre el diálogo del sistema para quitar la optimización de batería (si ya está quitada, no hace nada). */
    @PluginMethod
    public void requestBatteryExemption(PluginCall call) {
        if (!batteryExempt()) {
            try {
                Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getContext().getPackageName()));
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(intent);
            } catch (RuntimeException e) {
                call.reject("No se pudo abrir el ajuste de batería");
                return;
            }
        }
        call.resolve();
    }

    private boolean batteryExempt() {
        PowerManager pm = getContext().getSystemService(PowerManager.class);
        return pm != null && pm.isIgnoringBatteryOptimizations(getContext().getPackageName());
    }

    /** https siempre; http solo en debug (servidor de pruebas local). */
    private boolean validServer(String server) {
        try {
            Uri uri = Uri.parse(server);
            String scheme = uri.getScheme();
            if (uri.getHost() == null || uri.getHost().isEmpty()) return false;
            return "https".equals(scheme) || ((getContext().getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0 && "http".equals(scheme));
        } catch (RuntimeException e) {
            return false;
        }
    }
}
