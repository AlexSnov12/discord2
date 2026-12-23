package com.yoylosx.discord2;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;
import com.yoylosx.discord2.push.PushNotifications;
import com.yoylosx.discord2.push.PushPlugin;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(CallPlugin.class);
        registerPlugin(ShellPlugin.class);
        registerPlugin(PushPlugin.class);
        // Servidor elegido en la primera pantalla (o ninguno: entonces se muestra www/index.html).
        config = ShellConfig.build(this);
        super.onCreate(savedInstanceState);
        if (bridge != null) bridge.getWebView().setWebChromeClient(new ShellChromeClient(bridge));
        EdgeToEdge.enable(this);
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
}
