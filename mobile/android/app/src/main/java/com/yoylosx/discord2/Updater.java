package com.yoylosx.discord2;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.util.Log;
import android.widget.ProgressBar;
import android.widget.Toast;
import com.yoylosx.discord2.update.UpdateFeed;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Base64;

/**
 * Auto-actualización como la de escritorio: lee `<servidor>/download/latest-android.yml`, y si hay una versión más
 * nueva con firma Ed25519 válida (desktop/src/updateKeys.js) ofrece descargarla; comprueba el sha512 firmado y la
 * instala con PackageInstaller. Android exige además que el APK nuevo venga firmado con el mismo certificado.
 */
public final class Updater {

    private static final String TAG = "D2Update";
    private static final String PREFS = "updater";
    private static final long CHECK_EVERY_MS = 6 * 60 * 60 * 1000L;
    private static final long SNOOZE_MS = 24 * 60 * 60 * 1000L;
    private static final long MAX_APK_BYTES = 300L * 1024 * 1024;
    static final String ACTION_INSTALL_STATUS = "com.yoylosx.discord2.UPDATE_INSTALL_STATUS";

    private static volatile boolean busy;
    private static final Handler MAIN = new Handler(Looper.getMainLooper());

    private Updater() {}

    /**
     * Llamado en cada onResume: como mucho una consulta cada 6 h, y retoma una instalación que esperaba permiso.
     * Nunca durante una llamada.
     */
    public static void onResume(Activity activity) {
        // En plena llamada no se ofrece nada (instalar cierra la app y corta la voz): se mira al volver después.
        if (busy || CallService.isRunning()) return;
        String server = ShellConfig.getServer(activity);
        if (server == null) return;
        SharedPreferences p = prefs(activity);
        File pending = pendingApk(activity);
        if (pending.exists() && p.getBoolean("awaitingPermission", false) && canInstall(activity)) {
            p.edit().putBoolean("awaitingPermission", false).apply();
            install(activity, pending);
            return;
        }
        long now = System.currentTimeMillis();
        if (now - p.getLong("lastCheck", 0) < CHECK_EVERY_MS) return;
        p.edit().putLong("lastCheck", now).apply();
        busy = true;
        Context app = activity.getApplicationContext();
        new Thread(() -> {
            try {
                UpdateFeed feed = fetchFeed(server);
                if (feed == null || !feed.isNewerThan(installedVersionCode(app))) return;
                if (!feed.signatureValid(BuildConfig.TEST_UPDATE_KEY)) {
                    Log.w(TAG, "latest-android.yml " + feed.version + " sin firma válida: se ignora");
                    return;
                }
                SharedPreferences sp = prefs(app);
                if (feed.version.equals(sp.getString("snoozedVersion", "")) && now - sp.getLong("snoozedAt", 0) < SNOOZE_MS) return;
                MAIN.post(() -> offer(activity, server, feed));
            } catch (Exception e) {
                Log.i(TAG, "No se pudo consultar la actualización: " + e.getMessage());
            } finally {
                busy = false;
            }
        }, "d2-update-check").start();
    }

    private static void offer(Activity activity, String server, UpdateFeed feed) {
        if (activity.isFinishing() || activity.isDestroyed() || CallService.isRunning()) return;
        String size = feed.size > 0 ? " (" + Math.max(1, feed.size / (1024 * 1024)) + " MB)" : "";
        new AlertDialog.Builder(activity, android.R.style.Theme_DeviceDefault_Dialog_Alert)
            .setTitle("Versión " + feed.version + " disponible")
            .setMessage("Hay una versión nueva de Yo y los X" + size + ". Se descarga de tu servidor y se comprueba su firma antes de instalarla.")
            .setPositiveButton("Actualizar", (d, w) -> download(activity, server, feed))
            .setNegativeButton("Ahora no", (d, w) -> prefs(activity).edit()
                .putString("snoozedVersion", feed.version)
                .putLong("snoozedAt", System.currentTimeMillis())
                .apply())
            .show();
    }

    private static void download(Activity activity, String server, UpdateFeed feed) {
        ProgressBar bar = new ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal);
        bar.setIndeterminate(feed.size <= 0);
        bar.setMax(1000);
        int pad = (int) (24 * activity.getResources().getDisplayMetrics().density);
        bar.setPadding(pad, pad / 2, pad, 0);
        AlertDialog dialog = new AlertDialog.Builder(activity, android.R.style.Theme_DeviceDefault_Dialog_Alert)
            .setTitle("Descargando " + feed.version + "…")
            .setView(bar)
            .setCancelable(false)
            .show();
        busy = true;
        Context app = activity.getApplicationContext();
        new Thread(() -> {
            File target = pendingApk(app);
            String error = null;
            try {
                downloadVerified(server + "/download/" + feed.path, target, feed, done -> MAIN.post(() -> {
                    if (feed.size > 0) bar.setProgress((int) (done * 1000 / feed.size));
                }));
            } catch (Exception e) {
                target.delete();
                error = e.getMessage();
            } finally {
                busy = false;
            }
            String err = error;
            MAIN.post(() -> {
                try {
                    dialog.dismiss();
                } catch (RuntimeException ignored) {
                    // la actividad ya no está
                }
                if (err != null) {
                    Toast.makeText(app, "No se pudo actualizar: " + err, Toast.LENGTH_LONG).show();
                    return;
                }
                if (!canInstall(activity)) {
                    askInstallPermission(activity);
                    return;
                }
                install(activity, target);
            });
        }, "d2-update-download").start();
    }

    interface Progress {
        void onBytes(long done);
    }

    /** Descarga a `target` comprobando tamaño y sha512 (el firmado). Lanza con un mensaje para el usuario. */
    static void downloadVerified(String url, File target, UpdateFeed feed, Progress progress) throws IOException {
        File dir = target.getParentFile();
        if (dir != null && !dir.isDirectory() && !dir.mkdirs()) throw new IOException("sin espacio para la descarga");
        File tmp = new File(target.getPath() + ".part");
        HttpURLConnection conn = open(url, 30_000);
        MessageDigest sha;
        try {
            sha = MessageDigest.getInstance("SHA-512");
        } catch (java.security.NoSuchAlgorithmException e) {
            throw new IOException("sin SHA-512");
        }
        long done = 0;
        long lastReport = 0;
        try {
            if (conn.getResponseCode() != 200) throw new IOException("el servidor respondió " + conn.getResponseCode());
            try (InputStream in = conn.getInputStream(); OutputStream out = new FileOutputStream(tmp)) {
                byte[] buf = new byte[64 * 1024];
                int n;
                while ((n = in.read(buf)) > 0) {
                    done += n;
                    if (done > MAX_APK_BYTES || (feed.size > 0 && done > feed.size)) throw new IOException("el archivo es más grande de lo anunciado");
                    sha.update(buf, 0, n);
                    out.write(buf, 0, n);
                    if (done - lastReport > 256 * 1024) {
                        lastReport = done;
                        progress.onBytes(done);
                    }
                }
            }
        } finally {
            conn.disconnect();
        }
        String digest = Base64.getEncoder().encodeToString(sha.digest());
        if (!digest.equals(feed.sha512)) {
            tmp.delete();
            throw new IOException("el archivo descargado no coincide con la firma");
        }
        if (!tmp.renameTo(target)) throw new IOException("no se pudo guardar la descarga");
    }

    private static void install(Activity activity, File apk) {
        Context app = activity.getApplicationContext();
        PackageInstaller installer = app.getPackageManager().getPackageInstaller();
        PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        params.setAppPackageName(app.getPackageName());
        if (Build.VERSION.SDK_INT >= 31) params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
        try {
            int id = installer.createSession(params);
            try (PackageInstaller.Session session = installer.openSession(id)) {
                try (InputStream in = new FileInputStream(apk); OutputStream out = session.openWrite("base.apk", 0, apk.length())) {
                    byte[] buf = new byte[64 * 1024];
                    int n;
                    while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                    session.fsync(out);
                }
                Intent status = new Intent(app, UpdateInstallReceiver.class).setAction(ACTION_INSTALL_STATUS);
                int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
                session.commit(PendingIntent.getBroadcast(app, id, status, flags).getIntentSender());
            }
        } catch (IOException | RuntimeException e) {
            Toast.makeText(app, "No se pudo instalar: " + e.getMessage(), Toast.LENGTH_LONG).show();
        }
    }

    private static boolean canInstall(Context context) {
        return context.getPackageManager().canRequestPackageInstalls();
    }

    private static void askInstallPermission(Activity activity) {
        new AlertDialog.Builder(activity, android.R.style.Theme_DeviceDefault_Dialog_Alert)
            .setTitle("Permitir actualizaciones")
            .setMessage("Para instalar la versión nueva, Android pide que permitas a Yo y los X instalar apps. Actívalo y vuelve: la instalación sigue sola.")
            .setPositiveButton("Abrir ajuste", (d, w) -> {
                prefs(activity).edit().putBoolean("awaitingPermission", true).apply();
                try {
                    activity.startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + activity.getPackageName())));
                } catch (RuntimeException e) {
                    Toast.makeText(activity, "No se pudo abrir el ajuste", Toast.LENGTH_LONG).show();
                }
            })
            .setNegativeButton("Ahora no", null)
            .show();
    }

    /** Tras instalar (la app se reinicia) se borra la descarga. */
    static void cleanUp(Context context) {
        File apk = pendingApk(context);
        if (apk.exists()) apk.delete();
        prefs(context).edit().putBoolean("awaitingPermission", false).apply();
    }

    private static UpdateFeed fetchFeed(String server) throws IOException {
        HttpURLConnection conn = open(server + "/download/latest-android.yml", 15_000);
        try {
            if (conn.getResponseCode() != 200) return null; // sin APK publicado: nada que hacer
            try (InputStream in = conn.getInputStream()) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buf = new byte[4096];
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    if (out.size() > 64 * 1024) return null;
                }
                return UpdateFeed.parse(new String(out.toByteArray(), StandardCharsets.UTF_8));
            }
        } finally {
            conn.disconnect();
        }
    }

    private static HttpURLConnection open(String url, int readTimeoutMs) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(15_000);
        conn.setReadTimeout(readTimeoutMs);
        conn.setUseCaches(false);
        conn.setInstanceFollowRedirects(true);
        return conn;
    }

    @SuppressWarnings("deprecation")
    static int installedVersionCode(Context context) {
        try {
            PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            return Build.VERSION.SDK_INT >= 28 ? (int) info.getLongVersionCode() : info.versionCode;
        } catch (PackageManager.NameNotFoundException e) {
            return Integer.MAX_VALUE;
        }
    }

    private static File pendingApk(Context context) {
        return new File(new File(context.getCacheDir(), "updates"), "pending.apk");
    }

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }
}
