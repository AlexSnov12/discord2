package com.yoylosx.discord2.push;

import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import java.net.HttpURLConnection;

/**
 * Servicio en primer plano que mantiene abierta la suscripción a ntfy y muestra los avisos.
 * Tipo `remoteMessaging` en Android 14+ (sin límite de horas y permitido al arrancar el teléfono) y `dataSync` antes.
 * Si Android no deja arrancarlo (segundo plano sin excepción de batería), {@link PushPollJob} sondea cada 15 min.
 */
public class PushService extends Service {

    private static final String TAG = "D2Push";
    private static final int NOTIFICATION_ID = 4102;

    private volatile boolean running;
    /** La conexión se cortó a propósito (cambio de red, nueva configuración): reabrir ya, sin contar un fallo. */
    private volatile boolean reconnectRequested;
    private Thread worker;
    private final HttpURLConnection[] current = new HttpURLConnection[1];
    private final Object wake = new Object();
    private ConnectivityManager.NetworkCallback networkCallback;

    /** Arranca (o reinicia) la suscripción si hay una configurada. Devuelve false si Android no lo permitió. */
    public static boolean start(Context context) {
        if (!PushStore.isConfigured(context)) return false;
        try {
            ContextCompat.startForegroundService(context, new Intent(context, PushService.class));
            return true;
        } catch (RuntimeException e) {
            // ForegroundServiceStartNotAllowedException (Android 12+) u otra negativa: queda el sondeo.
            Log.w(TAG, "No se pudo arrancar el servicio de avisos: " + e);
            return false;
        }
    }

    public static void stop(Context context) {
        context.stopService(new Intent(context, PushService.class));
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        int type = 0;
        if (Build.VERSION.SDK_INT >= 34) type = ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING;
        else if (Build.VERSION.SDK_INT >= 29) type = ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC;
        try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, PushNotifications.serviceNotification(this), type);
        } catch (RuntimeException e) {
            Log.w(TAG, "startForeground rechazado: " + e);
            stopSelf();
            return START_NOT_STICKY;
        }
        if (!PushStore.isConfigured(this)) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (worker == null || !worker.isAlive()) {
            running = true;
            worker = new Thread(this::loop, "d2-ntfy");
            worker.start();
            registerNetworkCallback();
        } else {
            reconnectNow();
        }
        return START_STICKY;
    }

    private void loop() {
        int failures = 0;
        while (running) {
            String server = PushStore.server(this);
            String topic = PushStore.topic(this);
            if (server == null || topic == null) break;
            String url = NtfyClient.subscribeUrl(server, topic, PushStore.lastId(this), false);
            long openedAt = System.currentTimeMillis();
            try {
                NtfyClient.read(url, NtfyClient.STREAM_READ_TIMEOUT_MS, line -> PushNotifications.handle(this, line), current);
                failures = NtfyClient.failuresAfterCleanClose(System.currentTimeMillis() - openedAt, failures);
            } catch (NtfyClient.HttpStatusException e) {
                Log.w(TAG, "ntfy respondió " + e.code);
                failures++;
            } catch (Exception e) {
                if (!running) break;
                if (reconnectRequested) {
                    reconnectRequested = false;
                    failures = 0;
                    continue;
                }
                Log.i(TAG, "Conexión de avisos perdida: " + e.getMessage());
                failures++;
            }
            if (!running) break;
            sleep(failures == 0 ? NtfyClient.CLEAN_CLOSE_PAUSE_MS : NtfyClient.backoffMs(failures - 1));
        }
        if (running) stopSelf();
    }

    private void sleep(long ms) {
        synchronized (wake) {
            try {
                wake.wait(ms);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }
    }

    /** Corta la conexión actual y salta la espera: al volver la red no hay que esperar al backoff. */
    private void reconnectNow() {
        HttpURLConnection conn = current[0];
        if (conn != null) {
            reconnectRequested = true;
            new Thread(conn::disconnect).start();
        }
        synchronized (wake) {
            wake.notifyAll();
        }
    }

    private void registerNetworkCallback() {
        ConnectivityManager cm = getSystemService(ConnectivityManager.class);
        if (cm == null || networkCallback != null) return;
        networkCallback = new ConnectivityManager.NetworkCallback() {
            private Network last;

            @Override
            public void onAvailable(Network network) {
                if (last != null && !network.equals(last)) reconnectNow();
                else synchronized (wake) {
                    wake.notifyAll();
                }
                last = network;
            }
        };
        try {
            cm.registerDefaultNetworkCallback(networkCallback);
        } catch (RuntimeException e) {
            networkCallback = null;
        }
    }

    @Override
    public void onDestroy() {
        running = false;
        reconnectNow();
        if (networkCallback != null) {
            try {
                getSystemService(ConnectivityManager.class).unregisterNetworkCallback(networkCallback);
            } catch (RuntimeException ignored) {
                // ya no estaba registrado
            }
            networkCallback = null;
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
