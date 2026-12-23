package com.yoylosx.discord2.push;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import com.yoylosx.discord2.MainActivity;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Convierte un mensaje de ntfy (una línea JSON de `/<tópico>/json`) en un aviso de Android.
 * Las etiquetas que pone el backend (`d2-mention|reply|everyone|ring`, `ch-<id>`) eligen el canal y agrupan.
 * No avisa si la app está en primer plano: lo está viendo en el propio chat.
 */
public final class PushNotifications {

    static final String CHANNEL_MESSAGES = "avisos";
    static final String CHANNEL_CALLS = "llamadas";
    static final String CHANNEL_SERVICE = "avisos_conexion";

    /** true mientras MainActivity está en primer plano (lo marca la propia actividad). */
    public static volatile boolean appInForeground;

    private PushNotifications() {}

    public static void ensureChannels(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        NotificationChannel messages = new NotificationChannel(CHANNEL_MESSAGES, "Menciones y respuestas", NotificationManager.IMPORTANCE_HIGH);
        messages.setDescription("Cuando te mencionan, te responden o avisan a todos");
        NotificationChannel calls = new NotificationChannel(CHANNEL_CALLS, "Llamadas", NotificationManager.IMPORTANCE_HIGH);
        calls.setDescription("«Llamar a todos» desde una sala de voz");
        NotificationChannel service = new NotificationChannel(CHANNEL_SERVICE, "Conexión de avisos", NotificationManager.IMPORTANCE_MIN);
        service.setDescription("Aviso fijo mientras la app espera avisos (puedes ocultarlo)");
        service.setShowBadge(false);
        nm.createNotificationChannel(messages);
        nm.createNotificationChannel(calls);
        nm.createNotificationChannel(service);
    }

    /** Aviso fijo del servicio en primer plano. */
    static Notification serviceNotification(Context context) {
        ensureChannels(context);
        return new NotificationCompat.Builder(context, CHANNEL_SERVICE)
            .setSmallIcon(android.R.drawable.stat_notify_chat)
            .setContentTitle("Recibiendo avisos")
            .setContentText("Menciones, respuestas y llamadas de Yo y los X")
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setContentIntent(openApp(context, 0))
            .build();
    }

    /** Procesa una línea JSON de ntfy. Devuelve true si era un mensaje nuevo (se haya mostrado o no). */
    static boolean handle(Context context, String line) {
        JSONObject json;
        try {
            json = new JSONObject(line);
        } catch (Exception e) {
            return false;
        }
        if (!"message".equals(json.optString("event"))) return false;
        String id = json.optString("id", "");
        if (id.isEmpty() || !PushStore.markSeen(context, id)) return false;
        if (appInForeground) return true;

        String kind = "mention";
        String channelTag = null;
        JSONArray tags = json.optJSONArray("tags");
        for (int i = 0; tags != null && i < tags.length(); i++) {
            String t = tags.optString(i, "");
            if (t.startsWith("d2-")) kind = t.substring(3);
            else if (t.startsWith("ch-")) channelTag = t;
        }
        boolean ring = "ring".equals(kind);
        ensureChannels(context);
        NotificationCompat.Builder b = new NotificationCompat.Builder(context, ring ? CHANNEL_CALLS : CHANNEL_MESSAGES)
            .setSmallIcon(ring ? android.R.drawable.ic_menu_call : android.R.drawable.stat_notify_chat)
            .setContentTitle(json.optString("title", "Yo y los X"))
            .setContentText(json.optString("message", ""))
            .setStyle(new NotificationCompat.BigTextStyle().bigText(json.optString("message", "")))
            .setCategory(ring ? NotificationCompat.CATEGORY_CALL : NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setWhen(json.optLong("time", System.currentTimeMillis() / 1000) * 1000)
            .setContentIntent(openApp(context, id.hashCode()));
        if (channelTag != null) b.setGroup(channelTag);
        try {
            NotificationManagerCompat.from(context).notify(id.hashCode(), b.build());
        } catch (SecurityException e) {
            // Sin permiso de notificaciones (Android 13+): el aviso se pierde, la app lo verá al abrirse.
        }
        return true;
    }

    private static PendingIntent openApp(Context context, int requestCode) {
        Intent open = new Intent(context, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(context, requestCode, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }
}
