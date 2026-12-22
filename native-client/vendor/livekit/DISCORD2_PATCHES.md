# Discord 2 patches to livekit 0.7.53

Vendored from crates.io (`livekit 0.7.53`, pristine copy in the commit that added this
directory) and used through `[patch.crates-io]` in `native-client/Cargo.toml`.

1. **Local RTC shortcut** (`src/rtc_engine/local_rtc.rs`, hooked in
   `rtc_session.rs`: `on_signal_event` Answer/Offer/Trickle and `on_rtc_event` IceCandidate).
   The Discord 2 LiveKit runs on the same PC as the desktop app, behind gluetun, and only
   advertises the AirVPN address, so a client on that PC sent its media out through the ISP
   and the VPN and back. When something listens on `127.0.0.1:<port>` over TCP (the
   Docker-published RTC port, checked on the first server UDP candidate):
   - every server UDP candidate, trickled or inside a remote SDP, is replaced by
     `127.0.0.1:<port>` (UDP, plus TCP passive); the server's TCP candidates are kept as the
     fallback;
   - the client's own candidates are not sent to the server (held up to 2 s until the decision).
   Why both: the client checks both paths from the same socket, so LiveKit (pion, controlled)
   sees two pairs of equal priority, and pion switches to a nominated pair whose priority is
   `>=` the selected one once its check succeeds; the VPN check always completes last, so the
   server ended up sending over the VPN even though the client sent over loopback.
   - besides `127.0.0.1`, the PC's own IPv4 on the route to the server gets the same candidates
     (Windows refuses to send from a socket bound to the LAN IP to 127.0.0.1; it may send to its
     own IP, where the Windows stack publishes the port: `docker-compose.windows.yml`);
   - `a=candidate` lines are stripped from the offers/answers we send (renegotiation offers
     carry the candidates gathered so far).
   Requires the gluetun DNAT rules from `infra/gluetun/local-rtc-rules.sh`.
   `DISCORD2_LOCAL_RTC=0` disables it. See `docs/historico/propuesta-publicar-local.md`.

2. **Active speaker deltas** (`src/room/mod.rs`, `active_speakers.rs`).
   Apply LiveKit speaker changes to the existing list and emit the full result.
   Remove speakers when they disconnect and clear the list on a full rejoin.

3. **H.264 Main first with the VAAPI encoder** (`src/rtc_engine/rtc_session.rs`,
   `discord2_h264_main_first`; audit 2, T5, block V). Upstream put every `profile-level-id=42e01f`
   codec first in the transceiver's codec preferences, so the H.264 Main format the patched
   VAAPI factory offers (webrtc-sys patch 14) never won the negotiation. With
   `video_encoder == Vaapi` (Linux VAAPI and Windows vaon12) `4d001f` with packetization-mode 1
   now goes first, then `42e01f` as the fallback the SFU can answer with. Other backends keep
   upstream's order: NVENC and OpenH264 only encode Constrained Baseline, and the encoder
   factory would not find the requested backend for Main. `DISCORD2_H264_PROFILE=baseline`
   restores upstream's order. Unit test: `discord2_h264_main_policy`.

4. **Encoding override that dynacast respects** (`src/room/track/local_video_track.rs`,
   `LocalVideoTrack::set_encoding_override`, `EncodingOverride`). The engine can install an
   idempotent adjustment of the sender's encodings (turn a layer off, cap frame rate, bitrate or
   downscale); it is applied at once and re-applied after every `set_publishing_layers` from the
   SFU, so dynacast cannot switch a disabled layer back on. Used when a hardware encoder falls
   back to OpenH264: 720p30 without the mid layer, no republish
   (`native-client/src/encoder_fallback.rs`).

5. **Frame rate of each publishing layer** (`src/room/track/local_video_track.rs`,
   `PublishingLayer::max_framerate`). `publishing_layers()` also reports each encoding's
   `max_framerate` (rounded up). The engine caps the capture at the fastest active layer, so
   nothing captures 60 fps while dynacast only keeps the 30 fps layers (audit N5).
