# App Android (Capacitor) — fase 0

Cascarón Android de Discord 2. Por ahora es solo la **prueba de viabilidad** de la voz en segundo plano:
`www/` es una página de medición (micro → WebRTC en bucle → altavoz, con un latido `MEDIR` por segundo en logcat)
y el plugin nativo `Call` (`CallPlugin.java` + `CallService.java`) arranca un servicio en primer plano
(`microphone|mediaPlayback`) con foco de audio en modo comunicación, WakeLock parcial y WifiLock.

```bash
cd mobile && npm install
export JAVA_HOME=$HOME/Android/jdk-21 ANDROID_HOME=$HOME/Android/Sdk
npm run build:debug          # APK en android/app/build/outputs/apk/debug/
```

Sin `@capacitor/core` empaquetado, la página usa los plugins con `window.Capacitor.Plugins.Call`.
