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
