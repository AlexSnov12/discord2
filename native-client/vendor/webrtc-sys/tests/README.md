# Cierre de sesiones NVENC en Windows

**Test manual, solo para Windows.** No forma parte de `cargo test`, del build de
`scripts/build-linux-desktop.sh` ni de ningún CI: hay que compilarlo y ejecutarlo
a mano con Visual Studio, como se explica abajo.

`nvenc_teardown_test.cpp` ejecuta la implementación de `NvEncoder` contra
una API NVENC simulada. Comprueba el cierre síncrono y asíncrono, la espera
del evento EOS, el reintento si el controlador rechaza la primera destrucción
y la idempotencia de `DestroyEncoder()`. No ocupa sesiones de la GPU.

Desde `native-client/vendor/webrtc-sys`, con el compilador de Visual Studio:

```powershell
cl /EHsc /std:c++17 /I src/nvidia/NvCodec/NvCodec /I src/nvidia/NvCodec/include tests/nvenc_teardown_test.cpp /Fe:nvenc_teardown_test.exe
.\nvenc_teardown_test.exe
```

Para validar con hardware real en Windows 10 y 11, anotar el número de
sesiones antes de compartir con `nvidia-smi --query-gpu=encoder.stats.sessionCount --format=csv`,
compartir y detener la pantalla diez veces en la misma llamada, tanto con
una pantalla como con una ventana. El contador debe regresar al valor
inicial después de cada parada. En `native-client.log`, buscar `NVENC session closed`
y cualquier mensaje `NVENC teardown:`. Repetir en la ruta D3D11 y en la de CUDA.
