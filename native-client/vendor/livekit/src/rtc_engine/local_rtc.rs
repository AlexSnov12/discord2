// Discord 2 patch (see DISCORD2_PATCHES.md): local RTC shortcut.
//
// The Discord 2 LiveKit server runs on the same PC as the desktop app, inside the gluetun network
// namespace, and only advertises the AirVPN address. Without help, a client on that PC sends its
// media out through the ISP, into the VPN and back. The server stack publishes the RTC port on the
// host's 127.0.0.1 (and gluetun DNATs it onto the tun0 socket), so a client on that PC can reach
// LiveKit over loopback.
//
// Adding a loopback candidate next to the VPN one is not enough: the client checks both paths from
// the same socket, so LiveKit (pion, controlled role) sees two pairs with equal priority, and pion
// switches to a nominated pair when its priority is `>=` the selected one once its check succeeds.
// The VPN check always completes last (~180 ms), so LiveKit ended up sending over the VPN.
// So, once we know the server is local:
//   * every server UDP candidate (trickled or in an SDP) is replaced by `127.0.0.1:<port>` (UDP and
//     TCP passive); the server's TCP candidates are kept as the fallback (lower priority);
//   * the client's own candidates are not sent to the server, so LiveKit cannot start checks over
//     the VPN either; it learns the loopback path as a peer-reflexive candidate from our checks.
// Until the first server UDP candidate tells us the port, client candidates are held back
// (at most `HOLD`), then either dropped (local) or sent (remote).
//
// "Local" means something accepts TCP on 127.0.0.1:<port> (the docker-proxy of the published port),
// so remote users never take this path. `DISCORD2_LOCAL_RTC=0` disables it.

use std::{
    net::{Ipv4Addr, SocketAddr, TcpStream},
    sync::OnceLock,
    time::Duration,
};

use libwebrtc::prelude::IceCandidate;
use livekit_protocol as proto;
use parking_lot::Mutex;

const ENV_SWITCH: &str = "DISCORD2_LOCAL_RTC";

/// Longest time client candidates are held back waiting for the first server candidate.
pub(crate) const HOLD: Duration = Duration::from_secs(2);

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
/// `candidate:1 1 udp 2130706431 203.0.113.7 20208 typ host` (an `a=` prefix is accepted).
pub(crate) fn server_udp_port(candidate: &str) -> Option<u16> {
    let line = candidate.trim();
    let line = line.strip_prefix("a=").unwrap_or(line);
    let fields: Vec<&str> = line.split_whitespace().collect();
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

/// First server UDP candidate port found in an SDP.
pub(crate) fn sdp_server_udp_port(sdp: &str) -> Option<u16> {
    sdp.lines().filter(|l| l.starts_with("a=candidate:")).find_map(server_udp_port)
}

/// The SDP without its server UDP candidates (TCP and other lines untouched).
pub(crate) fn strip_server_udp_candidates(sdp: &str) -> String {
    let mut out = String::with_capacity(sdp.len());
    for line in sdp.split_inclusive('\n') {
        if line.starts_with("a=candidate:") && server_udp_port(line).is_some() {
            continue;
        }
        out.push_str(line);
    }
    out
}

/// First `a=mid:` value of an SDP.
pub(crate) fn first_mid(sdp: &str) -> Option<String> {
    sdp.lines().find_map(|l| l.strip_prefix("a=mid:")).map(|m| m.trim().to_string())
}

fn listening_on_loopback(port: u16) -> bool {
    // Loopback connect either succeeds or is refused immediately; the timeout is only a guard.
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(200)).is_ok()
}

/// Loopback candidates for `port`, attached to `mid` / `index`.
pub(crate) fn loopback_candidates(port: u16, mid: &str, index: i32) -> Vec<IceCandidate> {
    loopback_candidate_lines(port)
        .iter()
        .filter_map(|line| match IceCandidate::parse(mid, index, line) {
            Ok(c) => Some(c),
            Err(err) => {
                log::warn!("local RTC shortcut: could not parse {line:?}: {err:?}");
                None
            }
        })
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Decision {
    Unknown,
    Local(u16),
    Remote,
}

pub(crate) enum LocalAction {
    /// Send this client candidate to the server now.
    Send(IceCandidate, proto::SignalTarget),
    /// Held back; when `arm_timer`, the caller must call [`LocalRtc::expire`] after [`HOLD`].
    Held { arm_timer: bool },
    /// Not sent: the server is on this PC.
    Dropped,
}

/// Per-session state of the shortcut.
pub(crate) struct LocalRtc {
    inner: Mutex<Inner>,
}

struct Inner {
    decision: Decision,
    held: Vec<(IceCandidate, proto::SignalTarget)>,
    timer_armed: bool,
}

impl LocalRtc {
    pub(crate) fn new() -> Self {
        let decision = if enabled() { Decision::Unknown } else { Decision::Remote };
        Self { inner: Mutex::new(Inner { decision, held: Vec::new(), timer_armed: false }) }
    }

    /// Decides from a server UDP candidate port. Returns whether the server is local and the held
    /// client candidates to send now (only when it is not).
    pub(crate) fn decide(&self, port: u16) -> (bool, Vec<(IceCandidate, proto::SignalTarget)>) {
        match self.inner.lock().decision {
            Decision::Local(_) => return (true, Vec::new()),
            Decision::Remote => return (false, Vec::new()),
            Decision::Unknown => {}
        }
        let local = listening_on_loopback(port);
        let mut inner = self.inner.lock();
        if inner.decision != Decision::Unknown {
            return (matches!(inner.decision, Decision::Local(_)), Vec::new());
        }
        let held = std::mem::take(&mut inner.held);
        if local {
            inner.decision = Decision::Local(port);
            log::info!(
                "local RTC shortcut: LiveKit is on this PC (127.0.0.1:{port}); using loopback, \
                 not sending {} local candidates",
                held.len()
            );
            (true, Vec::new())
        } else {
            inner.decision = Decision::Remote;
            (false, held)
        }
    }

    pub(crate) fn on_local_candidate(
        &self,
        candidate: IceCandidate,
        target: proto::SignalTarget,
    ) -> LocalAction {
        let mut inner = self.inner.lock();
        match inner.decision {
            Decision::Remote => LocalAction::Send(candidate, target),
            Decision::Local(_) => LocalAction::Dropped,
            Decision::Unknown => {
                inner.held.push((candidate, target));
                let arm_timer = !inner.timer_armed;
                inner.timer_armed = true;
                LocalAction::Held { arm_timer }
            }
        }
    }

    /// Gives up waiting: treats the server as remote and returns the held candidates to send.
    pub(crate) fn expire(&self) -> Vec<(IceCandidate, proto::SignalTarget)> {
        let mut inner = self.inner.lock();
        if inner.decision != Decision::Unknown {
            return Vec::new();
        }
        inner.decision = Decision::Remote;
        log::debug!("local RTC shortcut: no server candidate within {HOLD:?}, sending candidates");
        std::mem::take(&mut inner.held)
    }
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
            server_udp_port("a=candidate:2 1 UDP 1677729535 203.0.113.7 20208 typ srflx raddr 0.0.0.0 rport 0"),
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

    #[test]
    fn strips_only_server_udp_candidates_from_sdp() {
        let sdp = "v=0\r\na=mid:0\r\n\
                   a=candidate:1 1 udp 2130706431 198.44.159.43 20208 typ host\r\n\
                   a=candidate:2 1 tcp 1671430143 198.44.159.43 20208 typ host tcptype passive\r\n\
                   a=end-of-candidates\r\n";
        assert_eq!(sdp_server_udp_port(sdp), Some(20208));
        assert_eq!(first_mid(sdp).as_deref(), Some("0"));
        let out = strip_server_udp_candidates(sdp);
        assert!(!out.contains(" udp "));
        assert!(out.contains(" tcp ") && out.contains("a=end-of-candidates\r\n") && out.contains("a=mid:0\r\n"));
        assert_eq!(sdp_server_udp_port(&out), None);
    }
}
