package com.yoylosx.discord2.push;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.os.Build;
import android.os.Bundle;
import android.service.notification.StatusBarNotification;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import com.yoylosx.discord2.MainActivity;
import com.yoylosx.discord2.R;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Convierte un mensaje de ntfy (una línea JSON de `/<tópico>/json`) en un aviso de Android.
 * Las etiquetas que pone el backend (`d2-mention|reply|everyone|ring`, `ch-<id>`) eligen el canal del aviso, a qué
 * canal de la app lleva al tocarlo y cómo se agrupa. No avisa si la app está en primer plano: lo está viendo en el
 * propio chat.
 *
 * - Menciones y respuestas: agrupadas por canal con un aviso resumen; tocar abre ese canal ({@link PushPlugin}
 *   lo pasa a la web) y la web los borra al leer el canal ({@link #clearChannel}).
 * - «Llamar a todos»: suena como una llamada, trae Unirme / Ignorar y caduca sola a los {@link #RING_TIMEOUT_MS}.
 */
public final class PushNotifications {

    static final String CHANNEL_MESSAGES = "avisos";
    /**
     * Un canal ya creado no cambia de sonido: «llamadas2» suena con el tono de llamada y sustituye al antiguo
     * «llamadas» (que sonaba como un mensaje), que se borra.
     */
    static final String CHANNEL_CALLS = "llamadas2";
    static final String CHANNEL_CALLS_OLD = "llamadas";
    static final String CHANNEL_SERVICE = "avisos_conexion";

    /** Extras del intent que abre la app desde un aviso (los lee {@link PushPlugin}). */
    public static final String EXTRA_CHANNEL_ID = "com.yoylosx.discord2.push.CHANNEL_ID";
    public static final String EXTRA_JOIN = "com.yoylosx.discord2.push.JOIN";
    /** Canal de la app al que pertenece un aviso (en sus extras): así se borran los de un canal. */
    static final String NOTIFICATION_CHANNEL_KEY = "d2.channelId";
    static final long RING_TIMEOUT_MS = 45_000;
    /** Líneas del resumen de un canal. */
    private static final int SUMMARY_LINES = 5;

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
        calls.setSound(
            RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE),
            new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()
        );
        calls.enableVibration(true);
        NotificationChannel service = new NotificationChannel(CHANNEL_SERVICE, "Conexión de avisos", NotificationManager.IMPORTANCE_MIN);
        service.setDescription("Aviso fijo mientras la app espera avisos (puedes ocultarlo)");
        service.setShowBadge(false);
        nm.createNotificationChannel(messages);
        nm.createNotificationChannel(calls);
        nm.createNotificationChannel(service);
        nm.deleteNotificationChannel(CHANNEL_CALLS_OLD);
    }

    /** Aviso fijo del servicio en primer plano. */
    static Notification serviceNotification(Context context) {
        ensureChannels(context);
        return new NotificationCompat.Builder(context, CHANNEL_SERVICE)
            .setSmallIcon(R.drawable.ic_stat_d2)
            .setContentTitle("Recibiendo avisos")
            .setContentText("Menciones, respuestas y llamadas de Yo y los X")
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setContentIntent(openApp(context, 0, -1, false))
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
        int channelId = -1;
        JSONArray tags = json.optJSONArray("tags");
        for (int i = 0; tags != null && i < tags.length(); i++) {
            String t = tags.optString(i, "");
            if (t.startsWith("d2-")) kind = t.substring(3);
            else if (t.startsWith("ch-")) channelId = parseChannelId(t);
        }
        ensureChannels(context);
        String title = json.optString("title", "Yo y los X");
        String body = json.optString("message", "");
        long when = json.optLong("time", System.currentTimeMillis() / 1000) * 1000;
        int notificationId = id.hashCode();
        if ("ring".equals(kind)) notify(context, notificationId, ring(context, notificationId, channelId, title, body, when));
        else showMessage(context, notificationId, channelId, title, body, when);
        return true;
    }

    /** `ch-12` → 12; -1 si no es un número válido. */
    static int parseChannelId(String tag) {
        try {
            int id = Integer.parseInt(tag.substring(3));
            return id > 0 ? id : -1;
        } catch (RuntimeException e) {
            return -1;
        }
    }

    private static void showMessage(Context context, int notificationId, int channelId, String title, String body, long when) {
        NotificationCompat.Builder b = new NotificationCompat.Builder(context, CHANNEL_MESSAGES)
            .setSmallIcon(R.drawable.ic_stat_d2)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setWhen(when)
            .setExtras(channelExtras(channelId))
            .setContentIntent(openApp(context, notificationId, channelId, false));
        if (channelId > 0) {
            // El resumen avisa una sola vez; los hijos, en silencio, para que diez menciones no suenen diez veces.
            b.setGroup(groupKey(channelId)).setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_SUMMARY);
        }
        notify(context, notificationId, b.build());
        if (channelId > 0) notify(context, summaryId(channelId), summary(context, notificationId, channelId, title, body, when));
    }

    /** Aviso resumen del canal (Android agrupa bajo él los de ese canal), con las últimas líneas. */
    private static Notification summary(Context context, int newestId, int channelId, String title, String body, long when) {
        // El aviso recién publicado puede no salir aún en getActiveNotifications: va primero, a mano.
        List<String> lines = new ArrayList<>();
        lines.add(title + (body.isEmpty() ? "" : ": " + body));
        int count = 1;
        for (StatusBarNotification sbn : activeOf(context, channelId)) {
            Notification n = sbn.getNotification();
            if ((n.flags & Notification.FLAG_GROUP_SUMMARY) != 0 || sbn.getId() == newestId) continue;
            count++;
            if (lines.size() < SUMMARY_LINES) {
                CharSequence t = n.extras.getCharSequence(Notification.EXTRA_TITLE);
                CharSequence x = n.extras.getCharSequence(Notification.EXTRA_TEXT);
                lines.add((t != null ? t : "") + (x != null && x.length() > 0 ? ": " + x : ""));
            }
        }
        NotificationCompat.InboxStyle style = new NotificationCompat.InboxStyle().setSummaryText(count == 1 ? "1 aviso" : count + " avisos");
        for (String l : lines) style.addLine(l);
        return new NotificationCompat.Builder(context, CHANNEL_MESSAGES)
            .setSmallIcon(R.drawable.ic_stat_d2)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(style)
            .setNumber(count)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setGroup(groupKey(channelId))
            .setGroupSummary(true)
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_SUMMARY)
            .setAutoCancel(true)
            .setWhen(when)
            .setExtras(channelExtras(channelId))
            .setContentIntent(openApp(context, summaryId(channelId), channelId, false))
            .build();
    }

    /** «Llamar a todos»: Unirme (abre la app y entra en la sala) e Ignorar; caduca solo. */
    private static Notification ring(Context context, int notificationId, int channelId, String title, String body, long when) {
        NotificationCompat.Builder b = new NotificationCompat.Builder(context, CHANNEL_CALLS)
            .setSmallIcon(R.drawable.ic_stat_d2)
            .setContentTitle(title)
            .setContentText(body)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setWhen(when)
            .setTimeoutAfter(RING_TIMEOUT_MS)
            .setExtras(channelExtras(channelId))
            .setContentIntent(openApp(context, notificationId, channelId, false));
        if (channelId > 0) b.addAction(0, "Unirme", openApp(context, notificationId + 1, channelId, true));
        b.addAction(0, "Ignorar", NotificationActionReceiver.dismissIntent(context, notificationId));
        return b.build();
    }

    /** Borra los avisos de un canal (la web lo pide al mostrarlo: ya está leído). */
    public static void clearChannel(Context context, int channelId) {
        if (channelId <= 0) return;
        NotificationManagerCompat nm = NotificationManagerCompat.from(context);
        for (StatusBarNotification sbn : activeOf(context, channelId)) nm.cancel(sbn.getTag(), sbn.getId());
    }

    private static List<StatusBarNotification> activeOf(Context context, int channelId) {
        List<StatusBarNotification> out = new ArrayList<>();
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm == null) return out;
        try {
            for (StatusBarNotification sbn : nm.getActiveNotifications()) {
                if (sbn.getNotification().extras.getInt(NOTIFICATION_CHANNEL_KEY, -1) == channelId) out.add(sbn);
            }
        } catch (RuntimeException e) {
            // Algún fabricante lo restringe: entonces no se agrupan las líneas ni se borran, sin más.
        }
        return out;
    }

    private static Bundle channelExtras(int channelId) {
        Bundle extras = new Bundle();
        extras.putInt(NOTIFICATION_CHANNEL_KEY, channelId);
        return extras;
    }

    static String groupKey(int channelId) {
        return "ch-" + channelId;
    }

    static int summaryId(int channelId) {
        return ("resumen-ch-" + channelId).hashCode();
    }

    private static void notify(Context context, int id, Notification n) {
        try {
            NotificationManagerCompat.from(context).notify(id, n);
        } catch (SecurityException e) {
            // Sin permiso de notificaciones (Android 13+): el aviso se pierde, la app lo verá al abrirse.
        }
    }

    /** Abre la app; con canal, también ese canal (y con `join`, entra en la sala de voz). */
    private static PendingIntent openApp(Context context, int requestCode, int channelId, boolean join) {
        Intent open = new Intent(context, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        if (channelId > 0) {
            open.putExtra(EXTRA_CHANNEL_ID, channelId);
            open.putExtra(EXTRA_JOIN, join);
        }
        return PendingIntent.getActivity(context, requestCode, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }
}
