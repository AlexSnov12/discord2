# Discord 2 — libwebrtc 0.3.42

Copia de la versión fijada en Cargo.lock (archivo crates.io SHA-256
`6f5497ff0694ddcee8f88129c78139defa5ec3fc434c3e182906ed0a72372bd9`, Apache-2.0).
El único cambio funcional expone un búfer nativo DXGI y su pool en Windows.
Se conserva la API normal `NativeVideoSource::capture_frame` y su adaptación
WebRTC. Los demás formatos y plataformas conservan la implementación upstream.

## Nivel de los logs de WebRTC (`src/native/peer_connection_factory.rs`)

Upstream reenviaba todo `RTC_LOG` como `log::debug!`, sin mirar la gravedad: con el filtro por
defecto del motor no se veía, por ejemplo, `Failed Initialize NvEncoder` cuando una GeForce se
queda sin sesiones NVENC. Ahora `LS_ERROR` sale como `warn` y `LS_WARNING` como `info`
(target `libwebrtc`); el resto sigue en `debug`. Límite contra ráfagas: 20 líneas promovidas cada
10 s; las sobrantes quedan en `debug` y se cuentan en una línea `… suppressed (rate limit)`.
Test: `log_limit_tests`.
