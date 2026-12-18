# Cambios de Discord 2 en windows-capture 1.4.4

La copia conserva la licencia MIT del paquete de crates.io. La función
`discord2-temporary-border` añade un control de borde a las sesiones WGC
que usan la configuración predeterminada de Windows. El control llama a WinRT en un hilo aparte,
espera el consentimiento y aplica la propiedad sobre la misma sesión.

Al cerrar la sesión se cancela la espera. Los errores de la API de borde
se registran en la salida de diagnóstico del motor y la captura continúa.

En Windows, el motor usa directamente el callback WGC para capturar monitores
y ventanas (conserva `scap` para enumerar las fuentes). `StagingReadback`
reutiliza una textura D3D11 de solo lectura hasta que cambian las dimensiones,
el formato o el dispositivo. Solo se llama después de admitir un fotograma.
El búfer de CPU se copia por filas sin relleno y se desmapea incluso si falla
la lectura. El búfer auxiliar genérico de la biblioteca se reserva bajo demanda.
El pool WGC descarta los tamaños vacíos y libera el fotograma anterior antes
de recrearse al cambiar de tamaño.
