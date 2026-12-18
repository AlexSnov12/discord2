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

`GpuVideoReadback` convierte y escala BGRA a NV12 BT.601 de rango limitado
con el procesador de vídeo D3D11 del dispositivo de captura. Comprueba la
conversión exacta y deja al motor decidir el respaldo en CPU si falla. Retiene
la textura de salida NV12, su textura de lectura y, si fuese necesaria, una
textura de entrada auxiliar. La lectura usa el paso de fila de D3D11 para
empaquetar los planos Y y UV, con `Unmap` garantizado tras cada `Map` exitoso.

`process_texture` permite al motor usar la salida NV12 sin mapearla. La
textura de lectura se crea bajo demanda cuando se utiliza la ruta de RAM.
El puntero devuelto es prestado: el consumidor copia la superficie dentro
de D3D11 antes de que el procesador pueda volver a escribirla.
