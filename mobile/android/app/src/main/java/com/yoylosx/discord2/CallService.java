package com.yoylosx.discord2;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.util.Log;
import android.webkit.CookieManager;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * Servicio en primer plano mientras hay una llamada de voz: mantiene vivo el proceso (y con él la WebView que
 * captura y reproduce WebRTC) con la pantalla apagada, pide el foco de audio en modo comunicación y retiene
 * WakeLock parcial y WifiLock. Lo arranca y lo para {@link CallPlugin}.
 */
public class CallService extends Service {

    public static final String ACTION_START = "com.yoylosx.discord2.call.START";
    public static final String ACTION_HANGUP = "com.yoylosx.discord2.call.HANGUP";
    /**
     * Parar va por la misma cola de intents que arrancar: si se parara con stopService() justo después de
     * startForegroundService(), el servicio moriría antes de llamar a startForeground() y Android cerraría la app
     * (ForegroundServiceDidNotStartInTimeException). Así el START pendiente siempre se atiende antes del STOP.
     */
    public static final String ACTION_STOP = "com.yoylosx.discord2.call.STOP";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_TEXT = "text";

    private static final String CHANNEL_ID = "llamada";
    private static final int NOTIFICATION_ID = 4201;

    /** Recibe los cambios de foco y la orden de colgar (la registra el plugin). */
    public interface Listener {
        void onAudioFocusChange(String state);

        void onHangupRequested();
    }

    private static volatile Listener listener;
    private static volatile boolean running;
    /** Hay un startForegroundService() en camino que aún no llegó a onStartCommand. */
    private static volatile boolean starting;

    private AudioManager audioManager;
    private AudioFocusRequest focusRequest;
    private int previousMode = AudioManager.MODE_NORMAL;
    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;

    public static void setListener(Listener l) {
        listener = l;
    }

    public static boolean isRunning() {
        return running;
    }

    /**
     * Arranca el servicio, o actualiza su notificación y sus tipos (se añade el de micrófono si ya se concedió el
     * permiso). Desde primer plano: lo exige Android 14+.
     */
    public static void start(Context context, String title, String text) {
        Intent intent = new Intent(context, CallService.class).setAction(ACTION_START);
        intent.putExtra(EXTRA_TITLE, title);
        intent.putExtra(EXTRA_TEXT, text);
        starting = true;
        try {
            ContextCompat.startForegroundService(context, intent);
        } catch (RuntimeException e) {
            starting = false;
            throw e;
        }
    }

    /** Para el servicio si está en marcha o arrancando; si no, no hace nada. */
    public static void stop(Context context) {
        if (!running && !starting) return;
        context.startService(new Intent(context, CallService.class).setAction(ACTION_STOP));
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_STOP.equals(action)) {
            stopNow(startId);
            return START_NOT_STICKY;
        }
        if (ACTION_HANGUP.equals(action)) {
            Listener l = listener;
            if (l != null) l.onHangupRequested();
            stopNow(startId);
            return START_NOT_STICKY;
        }
        String title = intent != null && intent.getStringExtra(EXTRA_TITLE) != null ? intent.getStringExtra(EXTRA_TITLE) : "En la sala";
        String text = intent != null && intent.getStringExtra(EXTRA_TEXT) != null ? intent.getStringExtra(EXTRA_TEXT) : "Voz activa";

        Notification notification = buildNotification(title, text);
        try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, foregroundTypes(hasMicPermission()));
        } catch (SecurityException e) {
            // Android 14+ niega el tipo micrófono si falta el permiso o la app no está en primer plano: se sigue
            // solo con reproducción (la sala se oye; el micro vuelve con la siguiente orden START de la web).
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, foregroundTypes(false));
        }
        starting = false;
        if (!running) {
            running = true;
            acquireLocks();
            requestAudioFocus();
        }
        return START_NOT_STICKY;
    }

    /**
     * Tipos del servicio en primer plano. El de micrófono exige (targetSdk 34+) el permiso RECORD_AUDIO ya
     * concedido: pedirlo sin él lanza SecurityException y cierra la app. Por eso solo se incluye si está concedido;
     * la web vuelve a llamar a {@code Call.start} en cuanto obtiene el micro y entonces se añade.
     */
    private static int foregroundTypes(boolean withMic) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return 0;
        int types = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK;
        if (withMic) types |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
        return types;
    }

    private boolean hasMicPermission() {
        return ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
    }

    private Notification buildNotification(String title, String text) {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && nm.getNotificationChannel(CHANNEL_ID) == null) {
            NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "Llamada en curso", NotificationManager.IMPORTANCE_LOW);
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
        }
        Intent open = new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent openPi = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE);
        Intent hangup = new Intent(this, CallService.class).setAction(ACTION_HANGUP);
        PendingIntent hangupPi = PendingIntent.getService(this, 1, hangup, PendingIntent.FLAG_IMMUTABLE);
        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle(title)
            .setContentText(text)
            .setOngoing(true)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setContentIntent(openPi)
            .addAction(0, "Colgar", hangupPi)
            .build();
    }

    private void acquireLocks() {
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "discord2:llamada");
        wakeLock.setReferenceCounted(false);
        wakeLock.acquire();
        WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
        int mode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ? WifiManager.WIFI_MODE_FULL_LOW_LATENCY : WifiManager.WIFI_MODE_FULL_HIGH_PERF;
        wifiLock = wm.createWifiLock(mode, "discord2:llamada");
        wifiLock.setReferenceCounted(false);
        wifiLock.acquire();
    }

    private void requestAudioFocus() {
        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        previousMode = audioManager.getMode();
        audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);
        AudioAttributes attrs = new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build();
        focusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
            .setAudioAttributes(attrs)
            .setOnAudioFocusChangeListener(this::onFocusChange)
            .build();
        int result = audioManager.requestAudioFocus(focusRequest);
        notifyFocus(result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED ? "gain" : "denied");
    }

    private void onFocusChange(int change) {
        switch (change) {
            case AudioManager.AUDIOFOCUS_GAIN:
                notifyFocus("gain");
                break;
            case AudioManager.AUDIOFOCUS_LOSS:
                notifyFocus("loss");
                break;
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT:
                notifyFocus("loss_transient");
                break;
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK:
                notifyFocus("duck");
                break;
            default:
                notifyFocus("other:" + change);
        }
    }

    private void notifyFocus(String state) {
        Listener l = listener;
        if (l != null) l.onAudioFocusChange(state);
    }

    /**
     * Para el servicio salvo que ya haya otro arranque en cola (entrar y salir de una sala muy seguido):
     * stopSelfResult solo para si {@code startId} es la última orden recibida.
     */
    private void stopNow(int startId) {
        if (stopSelfResult(startId)) {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        }
    }

    /**
     * Quitaron la app de recientes en plena llamada: la WebView muere sin colgar y LiveKit tardaría unos 30 s en
     * notarlo. Desde aquí (código nativo, el JS ya no corre) se avisa al servidor con la cookie de sesión de la
     * WebView, que saca al usuario de la sala al momento, y después se para el servicio.
     */
    @Override
    public void onTaskRemoved(Intent rootIntent) {
        if (!running) {
            stopSelf();
            return;
        }
        final String server = ShellConfig.getServer(getApplicationContext());
        new Thread(() -> {
            try {
                if (server != null) avisarSalida(server);
            } finally {
                stopSelf();
            }
        }, "discord2-colgar").start();
    }

    private static final int LEAVE_TIMEOUT_MS = 3000;

    private static void avisarSalida(String server) {
        HttpURLConnection conn = null;
        try {
            String cookies = CookieManager.getInstance().getCookie(server);
            if (cookies == null || cookies.isEmpty()) return;
            conn = (HttpURLConnection) new URL(server.replaceAll("/+$", "") + "/api/voice/leave").openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(LEAVE_TIMEOUT_MS);
            conn.setReadTimeout(LEAVE_TIMEOUT_MS);
            conn.setInstanceFollowRedirects(false);
            conn.setRequestProperty("Cookie", cookies);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setDoOutput(true);
            conn.getOutputStream().write("{}".getBytes("UTF-8"));
            conn.getResponseCode();
        } catch (Exception e) {
            Log.w("CallService", "No se pudo avisar de la salida de la llamada", e);
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    @Override
    public void onDestroy() {
        running = false;
        starting = false;
        if (audioManager != null) {
            if (focusRequest != null) audioManager.abandonAudioFocusRequest(focusRequest);
            audioManager.setMode(previousMode);
        }
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
