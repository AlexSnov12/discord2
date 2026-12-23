package com.yoylosx.discord2.push;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;

/**
 * Red de seguridad cada ~15 min (el mínimo de Android): si el servicio murió lo vuelve a arrancar y, si Android no
 * lo deja, recoge con `poll=1` lo que llegó desde el último aviso. Sin WorkManager: JobScheduler del sistema.
 */
public class PushPollJob extends JobService {

    private static final int JOB_ID = 4103;
    private static final long PERIOD_MS = 15 * 60 * 1000L;

    public static void schedule(Context context) {
        JobScheduler js = context.getSystemService(JobScheduler.class);
        if (js == null) return;
        if (js.getPendingJob(JOB_ID) != null) return;
        JobInfo job = new JobInfo.Builder(JOB_ID, new ComponentName(context, PushPollJob.class))
            .setPeriodic(PERIOD_MS)
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
            .setPersisted(true)
            .build();
        try {
            js.schedule(job);
        } catch (RuntimeException e) {
            // Sin el sondeo el servicio sigue funcionando; nunca debe tumbar la app.
            android.util.Log.w("D2Push", "No se pudo programar el sondeo de avisos: " + e);
        }
    }

    public static void cancel(Context context) {
        JobScheduler js = context.getSystemService(JobScheduler.class);
        if (js != null) js.cancel(JOB_ID);
    }

    @Override
    public boolean onStartJob(JobParameters params) {
        if (!PushStore.isConfigured(this)) {
            cancel(this);
            return false;
        }
        new Thread(() -> {
            if (!PushService.start(this)) poll();
            jobFinished(params, false);
        }, "d2-ntfy-poll").start();
        return true;
    }

    private void poll() {
        String server = PushStore.server(this);
        String topic = PushStore.topic(this);
        if (server == null || topic == null) return;
        try {
            NtfyClient.read(NtfyClient.subscribeUrl(server, topic, PushStore.lastId(this), true), 20_000, line -> PushNotifications.handle(this, line), null);
        } catch (Exception ignored) {
            // sin red o servidor caído: el siguiente turno lo intenta otra vez
        }
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        return true;
    }
}
