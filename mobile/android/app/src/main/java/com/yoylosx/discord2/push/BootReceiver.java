package com.yoylosx.discord2.push;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Al encender el teléfono o tras actualizar la app, vuelve a abrir la suscripción de avisos. */
public class BootReceiver extends BroadcastReceiver {

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent.getAction();
        if (!Intent.ACTION_BOOT_COMPLETED.equals(action) && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) return;
        if (!PushStore.isConfigured(context)) return;
        PushPollJob.schedule(context);
        PushService.start(context);
    }
}
