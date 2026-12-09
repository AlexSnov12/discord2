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
//   * every server UDP candidate (trickled or in an SDP) is replaced by local ones (UDP and TCP
//     passive, see below); the server's TCP candidates are kept as the fallback (lower priority);
//   * the client's own candidates are not sent to the server, so LiveKit cannot start checks over
//     the VPN either; it learns the local path as a peer-reflexive candidate from our checks.
//     Renegotiation offers carry the candidates already gathered (libwebrtc copies them into every
//     new offer), so their `a=candidate` lines are stripped from what we send as well.
// Until the first server UDP candidate tells us the port, client candidates are held back
// (at most `HOLD`), then either dropped (local) or sent (remote).
//
// Local candidates: `127.0.0.1:<port>` and `<this PC's IP on the route to the server>:<port>`.
// libwebrtc binds one socket per network interface (e.g. 192.168.1.10). Linux lets such a socket
// send to 127.0.0.1, but Windows (strong host model) refuses it with WSAEADDRNOTAVAIL, for UDP and
// TCP, so on Windows the loopback candidate never got checked and the app fell back to the VPN. A
// socket bound to the LAN IP may send to that same IP, and the Windows stack publishes the RTC port
// on every interface (docker-compose.windows.yml), so the second candidate works there. On Linux it
// simply fails (only 127.0.0.1 is published).
//
// "Local" means something accepts TCP on 127.0.0.1:<port> (the docker-proxy of the published port),
// so remote users never take this path. `DISCORD2_LOCAL_RTC=0` disables it.

use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream, UdpSocket},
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

/// Address (when it is an IP literal) and port of a server UDP candidate of type host/srflx, e.g.
/// `candidate:1 1 udp 2130706431 203.0.113.7 20208 typ host` (an `a=` prefix is accepted).
pub(crate) fn server_udp_candidate(candidate: &str) -> Option<(Option<IpAddr>, u16)> {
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
    let port = fields[5].parse::<u16>().ok().filter(|p| *p != 0)?;
    Some((fields[4].parse::<IpAddr>().ok(), port))
}

/// Port of a server UDP host/srflx candidate.
pub(crate) fn server_udp_port(candidate: &str) -> Option<u16> {
    server_udp_candidate(candidate).map(|(_, port)| port)
}

/// The local candidate lines for `port`: for each host, UDP first and TCP passive as fallback.
/// Each host has its own foundations and a slightly lower local preference than the previous one,
/// so `127.0.0.1` (first) wins a tie.
pub(crate) fn loopback_candidate_lines(port: u16, hosts: &[Ipv4Addr]) -> Vec<String> {
    let mut lines = Vec::with_capacity(hosts.len() * 2);
    for (i, host) in hosts.iter().enumerate() {
        let i = i as u32;
        let foundation = 3_735_928_559u32.wrapping_add(i * 2);
        let udp_prio = 2_130_706_431u32 - (i << 8);
        let tcp_prio = 1_518_280_447u32 - (i << 8);
        lines.push(format!("candidate:{foundation} 1 udp {udp_prio} {host} {port} typ host generation 0"));
        lines.push(format!(
            "candidate:{} 1 tcp {tcp_prio} {host} {port} typ host tcptype passive generation 0",
            foundation.wrapping_add(1)
        ));
    }
    lines
}

/// Where a local server can be reached: `127.0.0.1` and, if found, this PC's own IPv4 address on
/// the route towards `server_ip` (found with a route lookup; no packet is sent).
pub(crate) fn local_hosts(server_ip: Option<IpAddr>) -> Vec<Ipv4Addr> {
    let mut hosts = vec![Ipv4Addr::LOCALHOST];
    if let Some(ip) = server_ip.and_then(route_source_ip) {
        if is_usable_local_ip(ip) && !hosts.contains(&ip) {
            hosts.push(ip);
        }
    }
    hosts
}

fn is_usable_local_ip(ip: Ipv4Addr) -> bool {
    !(ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_link_local()
        || ip.is_multicast()
        || ip.is_broadcast())
}

/// This PC's source address for packets to `dest`: connecting a UDP socket only does a route lookup.
fn route_source_ip(dest: IpAddr) -> Option<Ipv4Addr> {
    let IpAddr::V4(dest) = dest else { return None };
    if dest.is_loopback() || dest.is_unspecified() {
        return None;
    }
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    socket.connect((dest, 9)).ok()?;
    match socket.local_addr().ok()?.ip() {
        IpAddr::V4(ip) => Some(ip),
        IpAddr::V6(_) => None,
    }
}

/// First server UDP candidate (address, port) found in an SDP.
pub(crate) fn sdp_server_udp_candidate(sdp: &str) -> Option<(Option<IpAddr>, u16)> {
    sdp.lines().filter(|l| l.starts_with("a=candidate:")).find_map(server_udp_candidate)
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

/// The SDP without any `a=candidate` line: what we send to a local server, so it cannot learn
/// (and start checks to) our VPN-routed addresses from a renegotiation offer or an answer.
pub(crate) fn strip_all_candidates(sdp: &str) -> String {
    let mut out = String::with_capacity(sdp.len());
    for line in sdp.split_inclusive('\n') {
        if line.starts_with("a=candidate:") {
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

/// Local candidates for `port` on `hosts`, attached to `mid` / `index`.
pub(crate) fn loopback_candidates(
    port: u16,
    hosts: &[Ipv4Addr],
    mid: &str,
    index: i32,
) -> Vec<IceCandidate> {
    loopback_candidate_lines(port, hosts)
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
    /// Where the local server is reachable (set together with `Decision::Local`).
    hosts: Vec<Ipv4Addr>,
    held: Vec<(IceCandidate, proto::SignalTarget)>,
    timer_armed: bool,
}

impl LocalRtc {
    pub(crate) fn new() -> Self {
        let decision = if enabled() { Decision::Unknown } else { Decision::Remote };
        Self {
            inner: Mutex::new(Inner {
                decision,
                hosts: Vec::new(),
                held: Vec::new(),
                timer_armed: false,
            }),
        }
    }

    /// Whether the server was found to be on this PC.
    pub(crate) fn is_local(&self) -> bool {
        matches!(self.inner.lock().decision, Decision::Local(_))
    }

    /// Hosts for the local candidates (empty unless the server is local).
    pub(crate) fn hosts(&self) -> Vec<Ipv4Addr> {
        self.inner.lock().hosts.clone()
    }

    /// Decides from a server UDP candidate (address, port). Returns whether the server is local and
    /// the held client candidates to send now (only when it is not).
    pub(crate) fn decide(
        &self,
        server_ip: Option<IpAddr>,
        port: u16,
    ) -> (bool, Vec<(IceCandidate, proto::SignalTarget)>) {
        match self.inner.lock().decision {
            Decision::Local(_) => return (true, Vec::new()),
            Decision::Remote => return (false, Vec::new()),
            Decision::Unknown => {}
        }
        let local = listening_on_loopback(port);
        let hosts = if local { local_hosts(server_ip) } else { Vec::new() };
        let mut inner = self.inner.lock();
        if inner.decision != Decision::Unknown {
            return (matches!(inner.decision, Decision::Local(_)), Vec::new());
        }
        let held = std::mem::take(&mut inner.held);
        if local {
            inner.decision = Decision::Local(port);
            log::info!(
                "local RTC shortcut: LiveKit is on this PC (127.0.0.1:{port}); candidates on \
                 {hosts:?}, not sending {} local candidates",
                held.len()
            );
            inner.hosts = hosts;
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

    fn field(line: &str, i: usize) -> &str {
        line.split_whitespace().nth(i).unwrap()
    }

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
        assert_eq!(
            server_udp_candidate("candidate:1 1 udp 2130706431 198.44.159.43 20208 typ host"),
            Some((Some(IpAddr::V4(Ipv4Addr::new(198, 44, 159, 43))), 20208))
        );
        assert_eq!(
            server_udp_candidate("candidate:1 1 udp 2130706431 abc.local 20208 typ host"),
            Some((None, 20208))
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
        let lines = loopback_candidate_lines(20208, &[Ipv4Addr::LOCALHOST]);
        assert_eq!(lines.len(), 2);
        assert!(lines[0].contains(" udp ") && lines[0].contains("127.0.0.1 20208 typ host"));
        assert!(lines[1].contains(" tcp ") && lines[1].contains("tcptype passive"));
        // Unchanged from the original single-host lines.
        assert_eq!(field(&lines[0], 3), "2130706431");
        assert_eq!(field(&lines[1], 3), "1518280447");
    }

    #[test]
    fn lan_host_lines_have_own_foundations_and_lower_priority() {
        let lan = Ipv4Addr::new(192, 168, 1, 10);
        let lines = loopback_candidate_lines(20208, &[Ipv4Addr::LOCALHOST, lan]);
        assert_eq!(lines.len(), 4);
        assert!(lines[2].contains(" udp ") && lines[2].contains("192.168.1.10 20208 typ host generation"));
        assert!(lines[3].contains(" tcp ") && lines[3].contains("192.168.1.10 20208 typ host tcptype passive"));
        let foundations: std::collections::HashSet<_> = lines.iter().map(|l| field(l, 0)).collect();
        assert_eq!(foundations.len(), 4);
        let prio = |l: &str| field(l, 3).parse::<u32>().unwrap();
        // loopback UDP > LAN UDP > loopback TCP > LAN TCP
        assert!(prio(&lines[0]) > prio(&lines[2]));
        assert!(prio(&lines[2]) > prio(&lines[1]));
        assert!(prio(&lines[1]) > prio(&lines[3]));
    }

    #[test]
    fn local_hosts_start_with_loopback_and_skip_bad_routes() {
        assert_eq!(local_hosts(None), vec![Ipv4Addr::LOCALHOST]);
        assert_eq!(local_hosts(Some(IpAddr::V4(Ipv4Addr::LOCALHOST))), vec![Ipv4Addr::LOCALHOST]);
        assert_eq!(local_hosts(Some("::1".parse().unwrap())), vec![Ipv4Addr::LOCALHOST]);
        // With a route to a public address, the PC's own source IP may follow (never loopback).
        let hosts = local_hosts(Some(IpAddr::V4(Ipv4Addr::new(192, 0, 2, 1))));
        assert_eq!(hosts[0], Ipv4Addr::LOCALHOST);
        assert!(hosts.len() <= 2);
        assert!(hosts.iter().skip(1).all(|ip| is_usable_local_ip(*ip)));
    }

    #[test]
    fn strips_only_server_udp_candidates_from_sdp() {
        let sdp = "v=0\r\na=mid:0\r\n\
                   a=candidate:1 1 udp 2130706431 198.44.159.43 20208 typ host\r\n\
                   a=candidate:2 1 tcp 1671430143 198.44.159.43 20208 typ host tcptype passive\r\n\
                   a=end-of-candidates\r\n";
        assert_eq!(
            sdp_server_udp_candidate(sdp),
            Some((Some(IpAddr::V4(Ipv4Addr::new(198, 44, 159, 43))), 20208))
        );
        assert_eq!(first_mid(sdp).as_deref(), Some("0"));
        let out = strip_server_udp_candidates(sdp);
        assert!(!out.contains(" udp "));
        assert!(out.contains(" tcp ") && out.contains("a=end-of-candidates\r\n") && out.contains("a=mid:0\r\n"));
        assert_eq!(sdp_server_udp_candidate(&out), None);
    }

    #[test]
    fn strips_every_candidate_from_outgoing_sdp() {
        let sdp = "v=0\r\na=mid:0\r\n\
                   a=candidate:1 1 udp 2122260223 192.168.1.10 50000 typ host generation 0\r\n\
                   a=candidate:2 1 udp 1686052607 66.9.176.1 50000 typ srflx raddr 192.168.1.10 rport 50000\r\n\
                   a=ice-ufrag:abcd\r\n";
        assert_eq!(strip_all_candidates(sdp), "v=0\r\na=mid:0\r\na=ice-ufrag:abcd\r\n");
    }
}
