# Discord 2 patches to livekit 0.7.53

Vendored from crates.io (`livekit 0.7.53`, pristine copy in the commit that added this
directory) and used through `[patch.crates-io]` in `native-client/Cargo.toml`.

1. **Local RTC shortcut** (`src/rtc_engine/local_rtc.rs`, hooked in
   `rtc_session.rs::on_signal_event`, `Trickle` branch). The Discord 2 LiveKit runs on the
   same PC as the desktop app, behind gluetun, and only advertises the AirVPN address, so a
   client on that PC sent its media out through the ISP and the VPN and back. For each UDP
   host/srflx candidate the server trickles, if something listens on `127.0.0.1:<port>`
   over TCP (the Docker-published RTC port), the client also adds the remote candidates
   `127.0.0.1:<port>` (UDP, and TCP passive as fallback) to the same PeerConnection. ICE picks
   the loopback pair when it works. Requires the gluetun DNAT rules from
   `infra/gluetun/local-rtc-rules.sh`. `DISCORD2_LOCAL_RTC=0` disables it.
   See `docs/propuesta-publicar-local.md`.
