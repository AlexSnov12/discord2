package com.yoylosx.discord2;

import android.os.Bundle;
import android.util.Log;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;
import com.yoylosx.discord2.push.PushNotifications;
import com.yoylosx.discord2.push.PushPlugin;

public class MainActivity extends BridgeActivity {

    private static final String TAG = "MainActivity";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(CallPlugin.class);
        registerPlugin(ShellPlugin.class);
        registerPlugin(PushPlugin.class);
        // Servidor elegido en la primera pantalla (o ninguno: entonces se muestra www/index.html).
        config = ShellConfig.build(this);
        super.onCreate(savedInstanceState);
        if (bridge != null) {
            bridge.getWebView().setWebChromeClient(new ShellChromeClient(bridge));
            bridge.addWebViewListener(new RendererWatch());
            RendererPriority.attach(bridge.getWebView());
            openPendingPath();
        }
        EdgeToEdge.enable(this);
    }

    /** Tras una mudanza de servidor (Shell.setServer con `next`), abre la ruta que pasa la sesión al nuevo. */
    private void openPendingPath() {
        String path = ShellConfig.takePendingPath(this);
        String server = ShellConfig.getServer(this);
        if (path == null || server == null) return;
        WebView webView = bridge.getWebView();
        webView.post(() -> webView.loadUrl(server + path, ServerCheck.handoffHeaders(ShellConfig.versionName(this))));
    }

    @Override
    public void onResume() {
        super.onResume();
        // Con la app delante no hacen falta avisos: el chat ya lo muestra.
        PushNotifications.appInForeground = true;
        Updater.onResume(this);
    }

    @Override
    public void onPause() {
        PushNotifications.appInForeground = false;
        super.onPause();
    }

    @Override
    public void onDestroy() {
        if (bridge != null) RendererPriority.detach(bridge.getWebView());
        super.onDestroy();
    }

    /**
     * El renderizador de la WebView murió (Android lo mató por memoria con la pantalla apagada, o falló). Si nadie
     * lo atiende, Android cierra el proceso entero, servicio de llamada incluido. Aquí se atiende: la llamada de esa
     * página ya no existe, así que se para su servicio, y la actividad se recrea con una WebView nueva, que carga
     * el servidor otra vez.
     */
    private final class RendererWatch extends WebViewListener {
        @Override
        public boolean onRenderProcessGone(WebView webView, RenderProcessGoneDetail detail) {
            boolean crashed = detail != null && detail.didCrash();
            Log.w(TAG, "Renderizador de la WebView perdido (" + (crashed ? "fallo" : "falta de memoria") + "): se recrea la actividad");
            RendererPriority.detach(webView);
            try {
                CallService.stop(getApplicationContext());
            } catch (RuntimeException e) {
                // Sin servicio en marcha: nada que parar.
            }
            runOnUiThread(() -> {
                if (!isFinishing() && !isDestroyed()) recreate();
            });
            return true;
        }
    }
}
