# Discord 2 — libwebrtc 0.3.42

Copia de la versión fijada en Cargo.lock (archivo crates.io SHA-256
`6f5497ff0694ddcee8f88129c78139defa5ec3fc434c3e182906ed0a72372bd9`, Apache-2.0).
El único cambio funcional expone un búfer nativo DXGI y su pool en Windows.
Se conserva la API normal `NativeVideoSource::capture_frame` y su adaptación
WebRTC. Los demás formatos y plataformas conservan la implementación upstream.
