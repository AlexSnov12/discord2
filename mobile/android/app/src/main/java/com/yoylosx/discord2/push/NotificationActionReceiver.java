package com.yoylosx.discord2.push;

import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import androidx.core.app.NotificationManagerCompat;

/** Botón «Ignorar» de un aviso de «Llamar a todos»: solo lo quita (no avisa a nadie). */
public class NotificationActionReceiver extends BroadcastReceiver {

    static final String ACTION_DISMISS = "com.yoylosx.discord2.push.DISMISS";
    private static final String EXTRA_NOTIFICATION_ID = "notificationId";

    static PendingIntent dismissIntent(Context context, int notificationId) {
        Intent intent = new Intent(context, NotificationActionReceiver.class)
            .setAction(ACTION_DISMISS)
            .putExtra(EXTRA_NOTIFICATION_ID, notificationId);
        return PendingIntent.getBroadcast(context, notificationId, intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !ACTION_DISMISS.equals(intent.getAction())) return;
        NotificationManagerCompat.from(context).cancel(intent.getIntExtra(EXTRA_NOTIFICATION_ID, 0));
    }
}
