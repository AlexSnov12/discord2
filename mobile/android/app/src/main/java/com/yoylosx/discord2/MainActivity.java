package com.yoylosx.discord2;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(CallPlugin.class);
        registerPlugin(ShellPlugin.class);
        // Servidor elegido en la primera pantalla (o ninguno: entonces se muestra www/index.html).
        config = ShellConfig.build(this);
        super.onCreate(savedInstanceState);
        if (bridge != null) bridge.getWebView().setWebChromeClient(new ShellChromeClient(bridge));
        EdgeToEdge.enable(this);
    }
}
