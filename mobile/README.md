# App Android (Capacitor)

Cascarón Android de Discord 2. La WebView carga la web del servidor elegido (no lleva el frontend dentro) y añade lo
que el navegador no puede hacer en Android. El detalle está en `docs/ARQUITECTURA.md` (módulo `mobile/`).

- `www/`: páginas locales. `index.html` sirve para elegir el servidor, `error.html` se muestra sin conexión y
  `medir.html` es la prueba de voz en segundo plano de la fase 0.
- `android/app/src/main/java/com/yoylosx/discord2/`:
  - `MainActivity` y `ShellConfig`: configuración en tiempo de ejecución;
  - `CallPlugin` y `CallService`: servicio de llamada y foco de audio;
  - `ShellPlugin`: servidor y minimizar;
  - `ShellChromeClient`: añade la cámara al selector de archivos.

```bash
cd mobile && npm install
export JAVA_HOME=$HOME/Android/jdk-21 ANDROID_HOME=$HOME/Android/Sdk
npm run build:debug          # APK en android/app/build/outputs/apk/debug/
```

Pruebas de la lógica Java pura (sin descargar JUnit): `npm test` (necesita `JAVA_HOME`).

Para probar contra un servidor de desarrollo:
1. Arranca el backend y `vite` en tu máquina.
2. Ejecuta `adb reverse tcp:5173 tcp:5173`.
3. En la app, escribe `http://localhost:5173`. El HTTP solo se acepta en builds de depuración.
