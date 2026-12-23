# deep_filter (libDF) vendorizado

- Origen: https://github.com/Rikorose/DeepFilterNet, commit `7b14b895fe7fc42cab72b4a4c1e49c982bd6404b`
  (`libDF/src/{lib,transforms,tract,logging}.rs` y `models/DeepFilterNet3_onnx.tar.gz`).
- Licencia: MIT o Apache-2.0, código y pesos del modelo (README del proyecto, sección «License»).
- Por qué vendorizado: el crate `deep_filter` de crates.io está parado en 0.2.5 (2022, sin DFN3).

## Cambios respecto al original

1. `Cargo.toml` recortado: solo inferencia (tract + modelo DFN3 por defecto); sin dataset/hdf5,
   binarios, C API ni WASM. Dependencias no opcionales.
2. `src/tract.rs`: ruta del `include_bytes!` del modelo → `../models/` (aquí el modelo está
   dentro de la carpeta del crate).
3. `src/util.rs` eliminado (solo lo usaba el dataset).

Para actualizar: copiar de nuevo esos archivos del commit nuevo y repetir 2.
