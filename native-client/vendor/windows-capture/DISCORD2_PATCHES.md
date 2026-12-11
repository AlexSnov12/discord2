# Cambios de Discord 2 en windows-capture 1.4.4

La copia conserva la licencia MIT del paquete de crates.io. La función
`discord2-temporary-border` añade un control de borde a las sesiones WGC
que usan la configuración predeterminada de Windows. `scap` sigue iniciando
las capturas de monitor y ventana. El control llama a WinRT en un hilo aparte,
espera el consentimiento y aplica la propiedad sobre la misma sesión.

Al cerrar la sesión se cancela la espera. Los errores de la API de borde
se registran en la salida de diagnóstico del motor y la captura continúa.
