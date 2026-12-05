// Discord 2 patch (see DISCORD2_PATCHES.md): local RTC shortcut.
//
// The Discord 2 LiveKit server runs on the same PC as the desktop app, inside the gluetun network
// namespace, and only advertises the AirVPN address. Without help, a client on that PC sends its
// media out through the ISP, into the VPN and back. The server stack publishes the RTC port on the
// host's 127.0.0.1 (and gluetun DNATs it onto the tun0 socket), so here we add a remote ICE
// candidate `127.0.0.1:<port>` next to each UDP candidate the server trickles. ICE then picks the
// loopback pair (RTT ~0) when it works and keeps the VPN pair otherwise.
//
// Only done when something is actually listening on 127.0.0.1:<port> over TCP (the docker-proxy of
// the published port), so remote users never add it. `DISCORD2_LOCAL_RTC=0` disables it.

use std::{
    net::{Ipv4Addr, SocketAddr, TcpStream},
    sync::OnceLock,
    time::Duration,
};

use libwebrtc::prelude::IceCandidate;

const ENV_SWITCH: &str = "DISCORD2_LOCAL_RTC";

fn enabled() -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| {
        !matches!(
            std::env::var(ENV_SWITCH).as_deref().map(str::trim),
            Ok("0") | Ok("false") | Ok("off") | Ok("no")
        )
    })
}

/// Port of a server UDP candidate of type host/srflx, e.g.
/// `candidate:1 1 udp 2130706431 203.0.113.7 20208 typ host`.
pub(crate) fn server_udp_port(candidate: &str) -> Option<u16> {
    let fields: Vec<&str> = candidate.trim().split_whitespace().collect();
    // foundation component transport priority address port "typ" type ...
    if fields.len() < 8 || !fields[0].starts_with("candidate:") {
        return None;
    }
    if !fields[2].eq_ignore_ascii_case("udp") || fields[6] != "typ" {
        return None;
    }
    if fields[4].starts_with("127.") {
        return None;
    }
    if !matches!(fields[7], "host" | "srflx") {
        return None;
    }
    fields[5].parse::<u16>().ok().filter(|p| *p != 0)
}

/// The loopback candidate lines (UDP first, TCP passive as fallback) for `port`.
pub(crate) fn loopback_candidate_lines(port: u16) -> [String; 2] {
    [
        format!("candidate:3735928559 1 udp 2130706431 127.0.0.1 {port} typ host generation 0"),
        format!(
            "candidate:3735928560 1 tcp 1518280447 127.0.0.1 {port} typ host tcptype passive generation 0"
        ),
    ]
}

fn listening_on_loopback(port: u16) -> bool {
    // Loopback connect either succeeds or is refused immediately; the timeout is only a guard.
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(200)).is_ok()
}

/// Extra remote candidates to add after the server candidate `remote`, if the shortcut applies.
pub(crate) fn extra_candidates(remote: &IceCandidate) -> Vec<IceCandidate> {
    if !enabled() {
        return Vec::new();
    }
    let Some(port) = server_udp_port(&remote.candidate()) else {
        return Vec::new();
    };
    if !listening_on_loopback(port) {
        log::debug!("local RTC shortcut: nothing listening on 127.0.0.1:{port}, skipping");
        return Vec::new();
    }
    let mid = remote.sdp_mid();
    let index = remote.sdp_mline_index();
    loopback_candidate_lines(port)
        .iter()
        .filter_map(|line| match IceCandidate::parse(&mid, index, line) {
            Ok(c) => Some(c),
            Err(err) => {
                log::warn!("local RTC shortcut: could not parse {line:?}: {err:?}");
                None
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_server_udp_host_candidate() {
        assert_eq!(
            server_udp_port("candidate:1 1 udp 2130706431 203.0.113.7 20208 typ host generation 0"),
            Some(20208)
        );
        assert_eq!(
            server_udp_port("candidate:2 1 UDP 1677729535 203.0.113.7 20208 typ srflx raddr 0.0.0.0 rport 0"),
            Some(20208)
        );
    }

    #[test]
    fn ignores_tcp_relay_loopback_and_garbage() {
        assert_eq!(
            server_udp_port("candidate:1 1 tcp 1518280447 203.0.113.7 20208 typ host tcptype passive"),
            None
        );
        assert_eq!(server_udp_port("candidate:1 1 udp 2 203.0.113.7 3478 typ relay raddr 1.2.3.4 rport 5"), None);
        assert_eq!(server_udp_port("candidate:1 1 udp 2130706431 127.0.0.1 20208 typ host"), None);
        assert_eq!(server_udp_port("candidate:1 1 udp 2130706431 203.0.113.7 0 typ host"), None);
        assert_eq!(server_udp_port(""), None);
        assert_eq!(server_udp_port("a=end-of-candidates"), None);
    }

    #[test]
    fn loopback_lines_use_port() {
        let [udp, tcp] = loopback_candidate_lines(20208);
        assert!(udp.contains(" udp ") && udp.contains("127.0.0.1 20208 typ host"));
        assert!(tcp.contains(" tcp ") && tcp.contains("tcptype passive"));
    }
}
