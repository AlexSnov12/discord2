package com.yoylosx.discord2;

import android.webkit.WebView;
import java.lang.ref.WeakReference;

/**
 * Prioridad del renderizador de la WebView. Fuera de llamada, la de siempre (Android la baja cuando la app no se
 * ve). Durante una llamada, «importante» también sin verse: con la pantalla apagada Android mata antes otras apps
 * que el renderizador que lleva el audio. {@link CallService} avisa al empezar y al acabar.
 */
final class RendererPriority {

    private static WeakReference<WebView> webViewRef = new WeakReference<>(null);
    private static int defaultPriority = WebView.RENDERER_PRIORITY_IMPORTANT;
    private static boolean defaultWaived = true;

    private RendererPriority() {}

    /** La actividad registra su WebView (y se aplica el estado actual de la llamada). */
    static void attach(WebView webView) {
        if (webView == null) return;
        defaultPriority = webView.getRendererRequestedPriority();
        defaultWaived = webView.getRendererPriorityWaivedWhenNotVisible();
        webViewRef = new WeakReference<>(webView);
        apply(CallService.isRunning());
    }

    static void detach(WebView webView) {
        if (webViewRef.get() == webView) webViewRef = new WeakReference<>(null);
    }

    /** En llamada o no; se puede llamar desde cualquier hilo. */
    static void apply(boolean inCall) {
        WebView webView = webViewRef.get();
        if (webView == null) return;
        webView.post(() -> {
            try {
                if (inCall) webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
                else webView.setRendererPriorityPolicy(defaultPriority, defaultWaived);
            } catch (RuntimeException e) {
                // WebView ya destruida: nada que hacer.
            }
        });
    }
}
