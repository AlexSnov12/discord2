# Discord 2 patches to webrtc-sys 0.3.39

Vendored from crates.io (`webrtc-sys 0.3.39`, pristine copy in the commit that added
this directory) and used through `[patch.crates-io]` in `native-client/Cargo.toml`.
Only the Linux VAAPI H.264 encoder (`src/vaapi/`) is changed.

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

When upgrading `livekit`/`webrtc-sys`, check whether upstream fixed these, re-vendor,
and re-apply the diff of `src/vaapi/` from git history.
