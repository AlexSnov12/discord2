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
   `DISCORD2_LOCAL_RTC=0` disables it. See `docs/propuesta-publicar-local.md`.

2. **Active speaker deltas** (`src/room/mod.rs`, `active_speakers.rs`).
   Apply LiveKit speaker changes to the existing list and emit the full result.
   Remove speakers when they disconnect and clear the list on a full rejoin.
