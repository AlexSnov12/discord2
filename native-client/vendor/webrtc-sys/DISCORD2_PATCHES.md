# Discord 2 patches to webrtc-sys 0.3.39

Vendored from crates.io (`webrtc-sys 0.3.39`, pristine copy in the commit that added
this directory) and used through `[patch.crates-io]` in `native-client/Cargo.toml`.
Changes: the VAAPI H.264 encoder (`src/vaapi/`), its Windows build (`build.rs`) and the
software fallback around it (`src/video_encoder_factory.cpp`).

1. **Frame rate signalled correctly** (`vaapi_h264_encoder_wrapper.cpp`,
   `render_sequence`). Upstream hard-coded `time_scale = 900`,
   `num_units_in_tick = 15` (= 30 fps) and never sent `VAEncMiscParameterFrameRate`.
   Mesa (radeonsi) derives the rate-control frame rate from those fields, so a 60 fps
   share got a per-frame bit budget for 30 fps and overshot its target bitrate ~2x;
   WebRTC's frame dropper then threw frames away (~45 fps sent instead of 60).
   Now `time_scale = 2 * fps`, `num_units_in_tick = 1`, and the frame rate is also
   sent as a misc parameter.
2. **Bitrate/frame-rate updates applied immediately** (`UpdateRates` +
   `render_rate_control`). Upstream only stored the values from `SetRates()`; they were
   sent to the driver at the next IDR (every 5 s). Now a changed rate is rendered with
   the next frame. The new misc buffers are destroyed after `vaEndPicture()`.
3. **Optional trusted rate controller** (`h264_encoder_impl.cpp`).
   `DISCORD2_VAAPI_TRUSTED_RC=1` sets `EncoderInfo::has_trusted_rate_controller`, which
   disables WebRTC's own frame dropper. Off by default; for A/B measurements.

4. **Slice header field overflow** (`slice_header`, `bitstream_put_ui`). The full POC
   was written into the 8-bit `pic_order_cnt_lsb`, and `bitstream_put_ui` did not mask,
   so from frame 256 of every 300-frame GOP the extra bit set the low bit of `frame_num`.
   Consecutive reference frames shared a `frame_num` and decoders showed stale frames
   (A-B-A-B) for ~0.7 s every 5 s. Now writes `slice_param.pic_order_cnt_lsb` and masks
   every fixed-width field.
5. **Per-encoder POC state and SPS-consistent ranges.** `calc_poc()` used function
   statics shared by both simulcast encoder instances (now in `VA264Context`);
   `MaxFrameNum`/`MaxPicOrderCntLsb` were twice the range the SPS declares, and
   `frame_num` wrapped with `>` instead of `>=`.

6. **VAAPI on Windows through D3D12 (vaon12).** Upstream left this path commented out.
   `build.rs` compiles `src/vaapi/` on Windows when `DISCORD2_LIBVA_WIN32_DIR` points at
   `build/native/x64` of the NuGet package `Microsoft.Direct3D.VideoAccelerationCompatibilityPack`
   (fetched and SHA-pinned by `.github/workflows/build-native-client.yml`, which also ships
   `va.dll`, `va_win32.dll`, `vaon12_drv_video.dll` and `dxil.dll` next to the executable).
   `vaapi_display_win32.cpp` was rewritten: no DXCore adapter selection or `exit()`, it sets
   `LIBVA_DRIVER_NAME=vaon12` / `LIBVA_DRIVERS_PATH=<exe dir>` unless already set, and
   `Open()` only succeeds when the GPU exposes an H.264 encode entrypoint.
   `IsSupported()` checks the DLLs with `LoadLibraryEx` first; `native-client/build.rs`
   delay-loads `va.dll`/`va_win32.dll`, so a missing DLL means software VP8, not a crash.
   `WIN32` guards became `_WIN32` (MSVC only predefines the latter).
7. **Software fallback for VAAPI encoders** (`video_encoder_factory.cpp`,
   `WithSoftwareFallback`). VAAPI encoders are wrapped in WebRTC's
   `VideoEncoderSoftwareFallbackWrapper` with the built-in software encoder of the same
   codec (OpenH264), so an `InitEncode` failure or `FALLBACK_SOFTWARE` keeps the stream alive.

When upgrading `livekit`/`webrtc-sys`, check whether upstream fixed these, re-vendor,
and re-apply the diff of `src/vaapi/`, `build.rs` and `src/video_encoder_factory.cpp`
from git history.

8. **Encoder GPU chosen by the engine (2.5.1)** (`vaapi_display_win32.cpp`). Upstream and
   patch 6 opened `vaGetDisplayWin32(nullptr)`: the default adapter, i.e. the integrated
   GPU on a hybrid laptop, which also presents the game. `Open()` now tries the LUIDs in
   `DISCORD2_VAAPI_ADAPTER_LUIDS` (set by `native-client/src/gpu.rs` from
   `IDXGIFactory6::EnumAdapterByGpuPreference(HIGH_PERFORMANCE)`) in order, keeps the
   first with H.264 encode for every later encoder, writes it to
   `DISCORD2_VAAPI_ADAPTER_SELECTED` for the engine's log, and only then falls back to
   the default adapter.
9. **H.264 level from the real macroblock rate (2.5.1)** (`render_sequence`). Upstream
   always signalled level 4.1 (1080p30 at most); 1080p60 now signals 4.2 (MaxMBPS).
10. **SPS/PPS in every key frame (2.5.2)** (`h264_parameter_sets.h`, `h264_encoder_impl.cpp`).
    vaon12 (D3D12) writes SPS/PPS only before the first IDR of a session; IDRs forced by a
    PLI come out as a bare IDR slice (`nals=[5]`). LiveKit only treats an H.264 packet as a
    key frame when it carries an SPS, so a subscriber that joined after the first frame
    never got its layer locked: black video, "sending PLI for layer lock" every 200 ms and
    a storm of ever larger key frames. Before 2.5.2 the picture usually showed up when the
    resolution adapter restarted the encoder (new SPS). The encoder now keeps the last
    SPS/PPS the driver emitted and puts them in front of any key frame that lacks them.
    Standalone test: `src/vaapi/h264_parameter_sets_test.cpp` (not part of the cargo build;
    build line in the file). `DISCORD2_VAAPI_NAL_LOG=1` prints the NAL types of key frames
    to the sidecar log.

11. **Rate control that respects WebRTC's target (after 2.6.3)** (`rate_control_params.h`,
    `render_rate_control`, `init_va`, `h264_encoder_impl.cpp`). Upstream asked for CBR with
    `min_qp = 0`, no `max_qp`, no HRD buffer and bit stuffing on (the misc buffer was zeroed).
    On a Steam Deck (radeonsi, 720p60, 6 Mbps) easy frames came out at QP 5-12 padded with
    filler data, the next complex frame started from that QP and overshot the per-frame
    budget several times (Mesa's default VBV above 2 Mbps is 1 s), so the stream sat above
    the target (6517 kbps for 5193) and WebRTC's frame dropper threw away a quarter of the
    frames: 37-39 fps encoded from 50 captured with 16 Mbps of spare bandwidth.
    Now: peak-constrained **VBR** (`bits_per_second` = WebRTC's target as the peak,
    `target_percentage = 90`), `min_qp` 20 for motion content (`kRealtimeVideo`) / 18 for
    text (`kScreensharing`), `max_qp = 51` (Mesa uses both bounds once one is set), a
    `VAEncMiscParameterHRD` of 500 ms of the target, `disable_bit_stuffing` and
    `disable_frame_skip`. Rate control, HRD and frame rate are rendered with every IDR and
    with the next picture after any `SetRates()` change. If the driver lacks VBR it falls back
    to CBR, then VBR_CONSTRAINED; CQP (which ignores the bitrate) only when nothing else
    exists — upstream fell back to CQP second. The same code runs on Windows through vaon12
    (D3D12 maps VBR to `D3D12_VIDEO_ENCODER_RATE_CONTROL_MODE_VBR`; a QP range the GPU cannot
    honour is ignored by the driver). NVENC (`src/nvidia`) is untouched.
    `InitEncode` now fails (and the software fallback of patch 7 takes over) when
    `Initialize()` fails; before, the failure was ignored. The sequence parameter buffer is
    freed after `vaEndPicture()` like the misc buffers (it leaked once per IDR).
    Overrides for A/B tests: `DISCORD2_VAAPI_RC=cbr`, `DISCORD2_VAAPI_MIN_QP=<0..51>`
    (and `DISCORD2_VAAPI_TRUSTED_RC=1` from patch 3).
    **Counters** (`src/discord2_encoder_stats.{h,cpp}`, always built): every VAAPI encoder
    registers a slot with frames received / produced / failed, bytes, QP sum, largest frame,
    target and RC mode; `discord2_encoder_stats_snapshot()` is read by the engine
    (`native-client/src/encoder_stats.rs`) so `screen-share sender stats` can tell frames
    dropped by WebRTC before the encoder (`drop_pre_enc_fps`) from frames lost inside it.
    `discord2_encoder_stats_size()` returns `sizeof(Discord2EncoderStats)`: the engine reads
    nothing if its Rust mirror has a different size (audit N17).
    Standalone test: `src/vaapi/rate_control_params_test.cpp` (build line in the file).

12. **Real key-frame type, long GOP and NVENC rate updates (audit block E, after 2.6.5)**
    (`gop_params.h`, `vaapi_h264_encoder_wrapper.{h,cpp}`, `h264_encoder_impl.cpp` in
    `src/vaapi` and `src/nvidia`, `vaapi_encoder_factory.cpp`, `video_encoder_factory.cpp`).
    See E1, E2, E6 and O3 in `docs/historico/auditoria-transmision.md`.
    - **VAAPI frame type (E2/O3).** The encoder made an IDR every 5 s of frames
      (`intra_idr_period = 300` at 60 fps) but `h264_encoder_impl.cpp` labelled frames with
      `send_key_frame`, i.e. only WebRTC's requests: those periodic IDRs went out as
      `kVideoFrameDelta`, without `idr_frame`, without the SPS/PPS of patch 10 (vaon12),
      `keyframes=0` in the stats, and WebRTC's frame dropper charged a key-frame-sized burst to
      a delta frame. The wrapper now reports the type it really coded
      (`last_frame_idr()`), and the frame type, `idr_frame`, `EnsureParameterSets` and the
      `DISCORD2_VAAPI_NAL_LOG` line (`key=` real, `requested=` WebRTC's request) use it.
    - **Long GOP instead of 5 s (E2).** One IDR every **4096 frames** (~68 s at 60 fps);
      receivers get IDRs through key frame requests (PLI). Not a truly infinite GOP
      (`intra_idr_period = 0`) because older Mesa frontends divide by `intra_idr_period`
      (gop_coeff), and Mesa's D3D12 frontend (vaon12) derives the `frame_num` /
      `pic_order_cnt_lsb` ranges of the SPS it writes from the GOP length (a GOP of 0 would
      give a 4-bit `frame_num` while the wrapper counts to 2^16; 4096 gives 12/13 bits and
      the declared GOP stays real). `frame_num` is reset by every IDR and never reaches
      `MaxFrameNum` (2^16), so its wrap (where the P reference list, sorted by `frame_idx`,
      would be wrong) is never exercised. Override for A/B: `DISCORD2_VAAPI_IDR_FRAMES=<n>`
      (30..16384; `300` is the old behaviour at 60 fps). The `VAAPI H264 encoder` log line
      prints `idr_period=`. Standalone test: `src/vaapi/gop_params_test.cpp`.
    - **NVENC rate updates (E1).** `SetRates()` only stored the target, so NVENC kept its
      start bitrate for the whole session. It now calls `NvEncoder::Reconfigure()` (no reset,
      no forced IDR) whenever the target bitrate or the rounded frame rate changes, with CBR,
      `averageBitRate = maxBitRate = target`, a VBV of 5 frames and `frameRateNum = fps` (the
      same rate control upstream set once in `InitEncode`). A failed `Reconfigure()` is logged
      and retried with the next change. Also: `nv_profile_guid_` was never initialised (an
      indeterminate GUID went to NVENC as the profile; now Baseline/Main/High from the SDP
      profile), the level is `NV_ENC_LEVEL_AUTOSELECT` (the SDP's 3.1 does not cover
      1080p60), `idr_frame` is set on IDRs, and a failed `CreateEncoder()` frees the session.
    - **Software fallback for NVENC (E1).** `WithSoftwareFallback` (patch 7) now wraps NVENC
      too, so an `InitEncode` failure (GeForce session limit, old driver) gives OpenH264
      instead of no video. H.265 has no software encoder and is left unwrapped.
    - **H.264 Main, opt-in (E6).** `DISCORD2_H264_PROFILE=main` makes the VAAPI factory offer
      `4d001f` (Main, CABAC) before `42e01f`. Off by default: not yet checked that the LiveKit
      SFU and every receiver (Firefox uses OpenH264) negotiate and decode it. *Superseded by
      patch 14 (on by default); it never took effect anyway, because the LiveKit SDK put
      `42e01f` first in the codec preferences.*
    - **NVENC build status at the time of patch 12.** `build.rs` compiled `src/nvidia` only on Linux
      when `$CUDA_HOME/include/cuda.h` exists, and the AppImage builder
      (`scripts/build-linux-desktop.sh`, Ubuntu 24.04 without CUDA) has none; Windows never
      compiled it at the time. See patch 15 for Windows. The NVENC changes were syntax-checked
      against the vendored NVENC headers
      and a stub `cuda.h`, not built or run.

13. **Frame upload with libyuv (audit 2, T4, block V)** (`src/vaapi/surface_upload.h`,
    `upload_surface_yuv` in `vaapi_h264_encoder_wrapper.cpp`, `h264_encoder_impl.cpp`).
    - Upstream copied Y row by row and then interleaved U and V into the NV12 surface one
      byte at a time, for every frame and every simulcast layer, on mapped surface memory
      that is usually write-combined on a dedicated GPU. Now `libyuv::I420ToNV12` (SIMD,
      sequential writes) writes straight into the `vaDeriveImage` mapping. Off-GPU
      micro-benchmark (ordinary RAM, so the real gain on write-combined memory should be
      larger): 1080p 0.29 → 0.06 ms, 720p 0.13 → 0.03 ms, 360p 0.03 → 0.01 ms.
    - The real plane strides are passed down (`Encode()` took only the plane pointers and
      assumed `width` / `width / 2`); odd sizes use `(w + 1) / 2` chroma.
    - `vaMapBuffer` is checked (upstream asserted on the previous status).
    - Latent defect fixed: when `vaDeriveImage` fails, upstream created an I420 `VAImage`,
      filled it and destroyed it without `vaPutImage`, so the encoder got a surface without
      the frame. The fallback image is now NV12 (the surface's own layout) and is uploaded
      with `vaPutImage`; the first use is logged once. radeonsi and vaon12 both derive, so
      this path is not expected to run.
    - The capture still produces I420 (`ToI420()` is unchanged); NV12 sources are already
      accepted by `CopyToImage` for the second step (capture in NV12, one copy per plane).
    - Standalone test: `src/vaapi/surface_upload_test.cpp` (against upstream's scalar loop,
      padded strides, odd sizes, YV12/NV12 sources, I420 images; build line in the file).

14. **H.264 Main (CABAC) by default with VAAPI/vaon12 (audit 2, T5, block V)**
    (`h264_profile_policy.h`, `vaapi_encoder_factory.cpp`, `init_va` in
    `vaapi_h264_encoder_wrapper.cpp`; the LiveKit side is livekit patch "H.264 Main first").
    - The VAAPI factory offers `4d001f` (Main, packetization-mode 1) before `42e01f` by
      default. `DISCORD2_H264_PROFILE=baseline` is the emergency switch: CB only, in both the
      factory and the SDK's codec preferences.
    - Negotiation and fallback: the publisher offers Main and CB; the LiveKit SFU (v1.13,
      registers `42001f`, `42e01f`, `4d001f`, `64001f`) answers with Main, or with CB if a
      server does not take Main. LiveKit forwards without transcoding, so the fallback per
      receiver does not exist: every subscriber gets the publisher's profile. Chrome,
      Electron and the native client (FFmpeg decoder, `SupportedH264DecoderCodecs` lists
      Main) decode Main; Firefox only lists `42e01f`/`42801f` in its SDP, so it relies on the
      SFU binding by MIME type and on its decoder (OpenH264 or FFmpeg) handling CABAC: test it.
    - If the GPU has no encode entrypoint for the negotiated profile, `init_va` falls back to
      Constrained Baseline instead of failing (CB is a subset of Main, so the receiver still
      decodes it). Upstream would have failed `InitEncode` and dropped to OpenH264.
    - Entropy coder from the profile actually used: CABAC for Main/High, CAVLC for
      Constrained Baseline. Upstream set CABAC for every profile, so the packed PPS of a CB
      stream claimed `entropy_coding_mode_flag=1`, which Baseline forbids (and a driver that
      forces CAVLC for Baseline would make header and slices disagree).
    - High (`64001f`) is not offered: without `transform_8x8_mode_flag` (not enabled; driver
      support differs and the PPS must match what the driver writes) it is just Main.
    - The `VAAPI H264 encoder` log line adds `profile=` (`main` / `constrained-baseline`),
      `cabac=` and `sdp_profile=` (the negotiated `profile-level-id`).
    - Standalone test: `src/vaapi/surface_upload_test.cpp` also covers the policy header.

15. **NVENC on Windows.** `DISCORD2_CUDA_WIN32_DIR` points to the pinned NVIDIA
    redistributable with `include/cuda.h` and `lib/x64/cuda.lib`. The Windows build
    enables the NVENC encoders and delay-loads `nvcuda.dll`. The probe loads the
    system driver DLLs, opens a CUDA encode session, and checks its H.264 codec GUID.
    The screen-share selector tries VAAPI first, then NVENC, then software VP8.
    NVDEC is excluded from the Windows build.

16. **Media Foundation hardware H.264 on Windows.** The Windows build includes
    `src/media_foundation/`. It enumerates hardware MFTs by adapter LUID
    with MFTEnum2 when available and uses MFTEnumEx as the general fallback.
    A low-resolution NV12 encode probe verifies that a driver actually
    produces output before the generic `Hardware` backend is advertised.
    The engine prefers VAAPI and NVENC, then this H.264 backend, then VP8.
    The MFT consumes system-memory NV12 with bounded asynchronous input,
    pending frame timestamps, bitrate changes and key-frame requests. Large
    bitrate changes reopen the probed hardware MFT because legacy Intel
    Quick Sync can accept a new target while continuing to encode at the old
    bitrate. The next frame is forced to be an IDR.
    Optional Media Foundation functions are resolved from the system DLL at
    runtime. The existing same-codec WebRTC software fallback covers runtime
    errors. See `docs/historico/mediciones-pantalla-compartida.md` for verification.

## Windows: superficies DXGI para Media Foundation

`dxgi_frame.cpp` mantiene pools acotados de texturas NV12 y escala las capas
en la GPU. `DxgiVideoFrameBuffer` transporta la propiedad como `kNative`, con
conversión I420 bajo demanda. Media Foundation negocia el MFT del adaptador
de la textura, configura su administrador DXGI y conserva cada superficie
mediante el callback de `IMFTrackedSample`. Si falla, se reabre la ruta de
memoria y se fuerza un fotograma clave. Se conserva la adaptación de WebRTC.

Prueba de hardware independiente (`test/dxgi_media_foundation_test.cc`), en
una consola MSVC desde este directorio:

```powershell
cl /std:c++20 /EHsc /DNOMINMAX /Iinclude test/dxgi_media_foundation_test.cc src/dxgi_frame.cpp src/media_foundation/mf_session.cpp /link d3d11.lib dxgi.lib ole32.lib oleaut32.lib mfuuid.lib strmiids.lib
.\dxgi_media_foundation_test.exe
```

Comprueba saturación/reutilización del pool, escalado NV12 y emisión de 60
fotogramas mediante Media Foundation; devuelve 77 si el hardware no admite
la ruta necesaria.

## Windows: NVENC con entrada Direct3D 11 (fase 3.2.1)

`nvenc_d3d11.cpp` añade una sesión NVENC con texturas NV12 GPU-only, utilizando
el mismo dispositivo NVIDIA que la captura. Las ranuras de entrada registradas
se reutilizan mediante una copia GPU→GPU; se conserva el control de salida del
SDK y la selección CUDA de respaldo. Se comprueban los errores de inicio y de
espera del SDK para poder recuperar una sesión DirectX fallida. Las rutas Linux,
H.265 y otros codificadores conservan su entrada habitual.

Prueba de hardware independiente desde este directorio en una consola MSVC:

```powershell
cl /std:c++20 /EHsc /DNOMINMAX /DWIN32_LEAN_AND_MEAN /Iinclude /Isrc/nvidia/NvCodec/include /Isrc/nvidia/NvCodec/NvCodec test/nvenc_d3d11_test.cc src/nvidia/nvenc_d3d11.cpp src/nvidia/NvCodec/NvCodec/NvEncoder/NvEncoder.cpp src/dxgi_frame.cpp /link ws2_32.lib
.\nvenc_d3d11_test.exe
```

Usa un dispositivo NVIDIA explícito y texturas sintéticas, verifica 120
fotogramas a 720p60, 60 a 360p60 mediante `DxgiScaler`, y cambia bitrate a mitad
de cada secuencia. Puede recibir una ruta de salida para el H.264 de 720p.

## Windows: reutilización de lectura DXGI e I420 (fase 3.3)

`DxgiFramePool` asigna una caché por dispositivo/tamaño, compartida por las
superficies que siguen en vuelo. `DxgiVideoFrameBuffer::ToI420` crea la textura
staging solo cuando hace falta, la reutiliza con exclusión mutua y emplea
`VideoFrameBufferPool` para reciclar hasta cuatro búferes I420 que ya no tienen
consumidores. Un búfer adicional de uso temporal permite continuar si los
cuatro están ocupados. Si falla la lectura, se libera la textura y se conserva
el tratamiento anterior (fotograma negro y desactivación de la ruta directa).
NVENC y MF reutilizan sus búferes I420 de escalado de respaldo. La fábrica CXX
permanece en `video_frame_buffer.cpp` y el lector DXGI puede probarse sin las
cabeceras generadas por Rust.

`test/dxgi_readback_test.cc` es una prueba de hardware que requiere las
cabeceras y la biblioteca estática WebRTC de la misma versión que el motor,
además de D3D11. Compilar junto a `src/dxgi_frame.cpp` y
`src/dxgi_video_frame_buffer.cpp`, usando las rutas de include de `build.rs`
(WebRTC, abseil y libyuv). Verifica reutilización de RAM, orden Y/U/V, lectura
concurrente, saturación y conservación de fotogramas después de redimensionar,
cambiar de dispositivo o destruir el pool. Devuelve 77 si la ruta D3D11 NV12
no está disponible. Revisar también los totales de staging del log.

## Windows: escalado de vista previa en GPU (fase 3.4)

`DxgiPreviewReader` reutiliza `DxgiScaler` para generar una textura NV12 de
vista previa, con una caché de lectura propia. En el puente CXX devuelve I420
con las dimensiones realmente leídas, reducidas si el escalado funcionó o
las originales si fue necesario el respaldo. Una lectura de miniatura fallida
devuelve un resultado vacío y conserva el transporte directo del codificador.
El motor utiliza este lector solo en el *worker* de miniaturas. La variable
`DISCORD2_WGC_GPU_PREVIEW=0` permite comparar la lectura completa por CPU.

`test/dxgi_readback_test.cc` añade comprobaciones de miniaturas pequeñas en
GPU cuando el escalador está disponible, valores Y/U/V, retorno a lectura
completa por CPU, independencia de la caché del codificador y cambios de
dispositivo/tamaño. La compilación y las dependencias son las de la prueba
de lectura DXGI de la fase 3.3.

## Windows: entrada NV12 para VAOn12 (fase 3.5.1)

El `VAAPIH264EncoderWrapper` de Windows anuncia NV12 e I420 y pasa los dos
planos Y/UV directamente a `VaapiH264EncoderWrapper::Encode` si el búfer que
recibe de WebRTC es NV12. Se mantienen los strides reales, el escalado de
WebRTC y el respaldo I420. El cargador de superficies del parche 13 realiza
una copia plana para una imagen NV12 y convierte solo cuando el driver expone
I420/YV12. El log `VAOn12 NV12 upload into ...` registra el formato de destino,
y `VAOn12 input totals` permite comprobar las entradas NV12 e I420 de cada
instancia al cerrar. No cambia la carga de texturas mediante D3D12 ni la
prioridad de los codificadores. `surface_upload_test.cpp` añade verificaciones
de pitches independientes, formatos de imagen planares y datos de croma.

17. **NVENC sessions released when a share stops (Juan Diego, `2796222`, plus fixes).**
    The NVIDIA SDK sample code under `src/nvidia/NvCodec/NvCodec/NvEncoder/` is patched, so
    re-vendoring it overwrites this: `NvEncoder.{h,cpp}`, `NvEncoderCuda.{h,cpp}` and the new
    `nvenc_log.h`, plus `src/nvidia/{h264,h265}_encoder_impl.cpp`, `h264_encoder_impl.h` and
    `nvenc_d3d11.{h,cpp}`.
    - `DestroyEncoder()` returns whether the driver closed the session. Every release call is
      checked, a failed `nvEncDestroyEncoder` is retried once, and `CloseSession()` refuses to
      open a new session while the old one is alive (GeForce session limit).
    - CUDA path: the session is destroyed with its context current, and the CUDA memory is
      freed afterwards (upstream did it the other way round). Async EOS has its own event.
    - A failed teardown marks the encoder unusable (`IsUsable()`): `Encode()` returns
      `WEBRTC_VIDEO_CODEC_FALLBACK_SOFTWARE` instead of touching released buffers.
    - The teardown drain (pending frames + EOS) has one 1.5 s budget per encoder
      (`kTeardownBudgetMs`) instead of 20 s per wait; on timeout the release goes on.
    - If the session is still open in a destructor, it is logged and the NVENC library is not
      unloaded under it.
    - Logging goes through `NVENC_LOG` (`RTC_LOG` in the engine, so it reaches
      `native-client.log`; stderr in the standalone test).
    - Manual Windows-only test: `tests/nvenc_teardown_test.cpp` (see `tests/README.md`).
