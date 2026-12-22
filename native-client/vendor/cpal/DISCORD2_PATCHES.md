# Cambios de Discord 2 en cpal 0.15.3

La copia conserva la licencia Apache-2.0 del paquete de crates.io. Solo añade una forma de abrir
un PCM de ALSA por nombre con argumentos, que la enumeración por «hints» nunca lista:

- `host/alsa/mod.rs`: `Device::with_pcm_name(name)`. No abre nada hasta que se pide una
  configuración o un stream, y entonces solo en esa dirección.
- `platform/mod.rs` (Linux y BSD): `cpal::platform::alsa_device_with_pcm_name(name)`, que lo
  envuelve en el `Device` público.

El motor lo usa para abrir `pipewire:NODE="<node.name>"` (auditoría N9). Antes fijaba
`PIPEWIRE_NODE` con `std::env::set_var` con el proceso ya multihilo: `setenv` puede reubicar
`environ` mientras otro hilo de C (libwebrtc, PipeWire, D-Bus) llama a `getenv`.
