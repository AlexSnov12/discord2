//! Periodic sender-side statistics for the native screen-share track.
//!
//! Logs one line per simulcast layer every [`STATS_INTERVAL`]: capture fps (frames that
//! reached WebRTC), encoded and sent fps, bitrate vs. the target WebRTC asked for,
//! retransmissions, pacer queue delay, SFU-reported losses/jitter/RTT (`remote-inbound-rtp`),
//! average QP, and why WebRTC is limiting quality (`bandwidth`, `cpu`, ...). Comparing
//! capture fps with encoded fps shows frames dropped before the encoder; comparing
//! target and actual bitrate shows the encoder over- or undershooting.
//!
//! Also logs a `screen-share publisher transport selected` line whenever the active ICE
//! candidate pair is first observed or changes (`transport=udp/tcp`, `local_rtc`, `route`).
//!
//! Every line also says which encoder we asked for (`codec`, `backend`, `hardware`), and
//! there is always a line per interval: when WebRTC reports no outbound video layer yet
//! (libwebrtc only creates `outbound-rtp` stats once the encoder has sent packets) the line
//! says `layers=0`, and failed or stuck `get_stats` calls are logged as warnings instead of
//! being silent (2.6.1 on a Steam Deck logged capture lines but no sender stats at all).
//!
//! With the VAAPI encoder each line also carries the encoder's own counters
//! (`encoder_stats.rs`): `enc_in_fps` (frames that reached the encoder), `drop_pre_enc_fps`
//! (capture − encoder input: dropped by WebRTC's frame dropper or adaptation before the
//! encoder; on a layer capped below the capture rate, like the 30 fps `q`, it also includes
//! that cap), `drop_enc_fps` (input − output inside the encoder), the encoder's own `enc_kbps`
//! vs. `enc_target_kbps`, its rate-control mode, QP floor and largest frame.

use std::collections::HashMap;
use std::net::IpAddr;
use std::time::Duration;

use livekit::prelude::LocalVideoTrack;
use livekit::webrtc::stats::RtcStats;
use tracing::{info, warn};

use crate::capture::{CaptureFpsCap, FpsCapSource, ResolutionCap};
use crate::resolution_adapt::ResolutionAdapter;

pub const STATS_INTERVAL: Duration = Duration::from_secs(5);

/// A `get_stats` call that takes longer than this is abandoned and logged.
const GET_STATS_TIMEOUT: Duration = Duration::from_secs(4);

/// The encoder the engine asked WebRTC for (`Screen-share encoder selected`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncoderChoice {
    /// `H264`, `VP8`, ...
    pub codec: String,
    /// `Vaapi`, `Nvenc`, `Auto` (software VP8), ...
    pub backend: String,
    /// GPU encoder (VAAPI / NVENC) rather than libvpx/OpenH264 on the CPU.
    pub hardware: bool,
}

/// Failed or timed-out `get_stats` calls are logged on the 1st, 2nd, 3rd and then every
/// 12th occurrence (about once a minute), so a permanent failure stays visible without
/// flooding the log.
pub fn should_log_failure(count: u32) -> bool {
    count <= 3 || count % 12 == 0
}

/// SFU-reported reception counters for one outbound RTP stream (`remote-inbound-rtp`).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RemoteInboundCounters {
    /// Cumulative packets lost reported by the SFU (can be negative on duplicate packets).
    pub packets_lost: i64,
    /// Fraction of packets lost since the previous RTCP RR (`0.0..=1.0`).
    pub fraction_lost: f64,
    /// Interarrival jitter reported by the SFU, in milliseconds.
    pub jitter_ms: f64,
    /// Round-trip time measured from RTCP SR/RR, in milliseconds.
    pub rtt_ms: f64,
}

/// Summary of the selected ICE candidate pair for the publisher transport.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct IceTransportInfo {
    /// Transport protocol (`udp`, `tcp`, or empty if unknown).
    pub protocol: String,
    /// Whether the pair uses the local RTC shortcut / LAN path instead of the VPN/public route.
    pub local_rtc: bool,
    /// Classified route (`loopback`, `lan`, `remote`, `relay`, `unknown`).
    pub route: String,
    /// Local ICE candidate type (`host`, `srflx`, `prflx`, `relay`).
    pub local_type: String,
    /// Remote ICE candidate type (`host`, `srflx`, `prflx`, `relay`).
    pub remote_type: String,
    /// Remote ICE candidate address (IP literal or mDNS hostname).
    pub remote_addr: String,
    /// Remote ICE candidate port.
    pub remote_port: u16,
}

/// Classifies the selected remote ICE candidate into `(route, local_rtc)`.
///
/// Loopback (`127.0.0.1`, `::1`) and private/link-local LAN addresses (used by the local RTC
/// shortcut on Windows Docker Desktop or a LAN server) count as `local_rtc = true`; public
/// addresses (e.g. AirVPN tunnel) and TURN relays count as `local_rtc = false`.
pub fn classify_ice_route(remote_addr: &str, remote_type: &str) -> (&'static str, bool) {
    if remote_type.eq_ignore_ascii_case("relay") {
        return ("relay", false);
    }
    let trimmed = remote_addr.trim();
    match trimmed.parse::<IpAddr>() {
        Ok(IpAddr::V4(v4)) => {
            if v4.is_loopback() {
                ("loopback", true)
            } else if v4.is_private() || v4.is_link_local() {
                ("lan", true)
            } else {
                ("remote", false)
            }
        }
        Ok(IpAddr::V6(v6)) => {
            if v6.is_loopback() {
                ("loopback", true)
            } else {
                let seg0 = v6.segments()[0];
                let is_ula = (seg0 & 0xfe00) == 0xfc00;
                let is_link_local = (seg0 & 0xffc0) == 0xfe80;
                if is_ula || is_link_local {
                    ("lan", true)
                } else {
                    ("remote", false)
                }
            }
        }
        Err(_) => {
            if trimmed.to_ascii_lowercase().ends_with(".local") {
                ("lan", true)
            } else {
                ("unknown", false)
            }
        }
    }
}

/// Cumulative counters of one outbound RTP stream (one simulcast layer).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct LayerCounters {
    pub rid: String,
    pub width: u32,
    pub height: u32,
    pub frames_encoded: u32,
    pub frames_sent: u32,
    pub key_frames_encoded: u32,
    pub bytes_sent: u64,
    pub packets_sent: u64,
    pub retransmitted_bytes_sent: u64,
    pub retransmitted_packets_sent: u64,
    /// Cumulative time sent packets waited in the pacer queue, in seconds.
    pub total_packet_send_delay: f64,
    pub qp_sum: u64,
    pub total_encode_time: f64,
    pub target_bitrate: f64,
    pub quality_limitation: String,
    pub encoder: String,
    pub nack_count: u32,
    pub pli_count: u32,
    pub active: bool,
    /// Matching `remote-inbound-rtp` report from the SFU, if available yet.
    pub remote_inbound: Option<RemoteInboundCounters>,
}

/// Cumulative counters of the whole video track at one instant.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Snapshot {
    /// Frames delivered by the capturer to WebRTC (`media-source.frames`).
    pub source_frames: u32,
    pub layers: Vec<LayerCounters>,
    /// Bandwidth estimate of the publisher transport, bits/s.
    pub available_outgoing_bitrate: f64,
    pub rtt_ms: f64,
    /// Selected ICE candidate pair summary, if nominated/selected.
    pub transport: Option<IceTransportInfo>,
    /// Our VAAPI encoders' own counters (empty with NVENC / software VP8).
    pub encoders: Vec<crate::encoder_stats::EncoderCounters>,
}

/// Rates for one layer over one interval.
#[derive(Debug, Clone, PartialEq)]
pub struct LayerRates {
    pub rid: String,
    pub width: u32,
    pub height: u32,
    pub encoded_fps: f64,
    pub sent_fps: f64,
    pub kbps: f64,
    pub target_kbps: f64,
    pub retrans_kbps: f64,
    pub retrans_packets: u64,
    /// Average time sent packets waited in the pacer queue over the interval, in ms.
    pub avg_pacer_ms: Option<f64>,
    pub avg_qp: Option<f64>,
    pub avg_encode_ms: Option<f64>,
    pub key_frames: u32,
    pub nacks: u32,
    pub plis: u32,
    /// Packets reported lost by the SFU over the interval (`remote-inbound-rtp`).
    pub sfu_packets_lost: Option<u64>,
    /// Latest fraction lost reported by the SFU, in percent (`0.0..=100.0`).
    pub sfu_loss_pct: Option<f64>,
    /// Latest interarrival jitter reported by the SFU, in milliseconds.
    pub sfu_jitter_ms: Option<f64>,
    /// Latest RTCP round-trip time reported by the SFU, in milliseconds.
    pub sfu_rtt_ms: Option<f64>,
    pub quality_limitation: String,
    pub encoder: String,
    pub active: bool,
}

#[derive(Debug, Clone)]
struct CandidateSummary {
    protocol: String,
    address: String,
    port: u16,
    candidate_type: String,
}

pub fn snapshot_from_stats(stats: &[RtcStats]) -> Snapshot {
    let mut snap = Snapshot::default();
    let mut selected_pair_id: Option<&str> = None;
    let mut remote_by_id: HashMap<&str, RemoteInboundCounters> = HashMap::new();
    let mut remote_by_local_id: HashMap<&str, RemoteInboundCounters> = HashMap::new();
    let mut remote_by_ssrc: HashMap<u32, RemoteInboundCounters> = HashMap::new();
    let mut local_candidates: HashMap<&str, CandidateSummary> = HashMap::new();
    let mut remote_candidates: HashMap<&str, CandidateSummary> = HashMap::new();

    // Pass 1: collect transport selection, ICE candidates and remote-inbound reports so the
    // order of entries in `stats` does not matter.
    // TODO(verificar-compilación): confirmar nombres exactos de variantes y campos en
    // `libwebrtc::stats::RtcStats` (v0.3.42): `Transport.transport.selected_candidate_pair_id`,
    // `RemoteInboundRtp.{rtc.id, stream.{kind, ssrc}, received.{packets_lost, jitter},
    // remote_inbound.{local_id, fraction_lost, round_trip_time}}`, y
    // `LocalCandidate`/`RemoteCandidate.{rtc.id, candidate.{protocol, address, port, candidate_type}}`.
    for stat in stats {
        match stat {
            RtcStats::Transport(tr) => {
                if !tr.transport.selected_candidate_pair_id.is_empty() {
                    selected_pair_id = Some(tr.transport.selected_candidate_pair_id.as_str());
                }
            }
            RtcStats::RemoteInboundRtp(r)
                if r.stream.kind == "video" || r.stream.kind.is_empty() =>
            {
                let counters = RemoteInboundCounters {
                    packets_lost: r.received.packets_lost as i64,
                    fraction_lost: r.remote_inbound.fraction_lost,
                    jitter_ms: r.received.jitter * 1000.0,
                    rtt_ms: r.remote_inbound.round_trip_time * 1000.0,
                };
                if !r.rtc.id.is_empty() {
                    remote_by_id.insert(r.rtc.id.as_str(), counters.clone());
                }
                if !r.remote_inbound.local_id.is_empty() {
                    remote_by_local_id
                        .insert(r.remote_inbound.local_id.as_str(), counters.clone());
                }
                if r.stream.ssrc != 0 {
                    remote_by_ssrc.insert(r.stream.ssrc, counters);
                }
            }
            RtcStats::LocalCandidate(c) => {
                local_candidates.insert(
                    c.rtc.id.as_str(),
                    CandidateSummary {
                        protocol: c.local_candidate.protocol.to_ascii_lowercase(),
                        address: c.local_candidate.address.clone(),
                        port: u16::try_from(c.local_candidate.port).unwrap_or(0),
                        candidate_type: c.local_candidate.candidate_type.as_ref().map(|t| format!("{t:?}").to_lowercase()).unwrap_or_default(),
                    },
                );
            }
            RtcStats::RemoteCandidate(c) => {
                remote_candidates.insert(
                    c.rtc.id.as_str(),
                    CandidateSummary {
                        protocol: c.remote_candidate.protocol.to_ascii_lowercase(),
                        address: c.remote_candidate.address.clone(),
                        port: u16::try_from(c.remote_candidate.port).unwrap_or(0),
                        candidate_type: c.remote_candidate.candidate_type.as_ref().map(|t| format!("{t:?}").to_lowercase()).unwrap_or_default(),
                    },
                );
            }
            _ => {}
        }
    }

    // Pass 2: extract media source, outbound layers (linked with remote-inbound) and the
    // selected/nominated ICE candidate pair.
    // TODO(verificar-compilación): confirmar campos nuevos en `OutboundRtp`
    // (`rtc.id`, `stream.ssrc`, `sent.packets_sent`, `outbound.{remote_id,
    // retransmitted_bytes_sent, retransmitted_packets_sent, total_packet_send_delay}`) y en
    // `CandidatePair` (`rtc.id`, `candidate_pair.{local_candidate_id, remote_candidate_id}`).
    let mut matched_selected_pair = false;
    for stat in stats {
        match stat {
            RtcStats::MediaSource(src) if src.source.kind == "video" => {
                snap.source_frames = snap.source_frames.max(src.video.frames);
            }
            RtcStats::OutboundRtp(out) if out.stream.kind == "video" => {
                let o = &out.outbound;
                let remote_inbound = (!o.remote_id.is_empty())
                    .then(|| remote_by_id.get(o.remote_id.as_str()))
                    .flatten()
                    .or_else(|| {
                        (!out.rtc.id.is_empty())
                            .then(|| remote_by_local_id.get(out.rtc.id.as_str()))
                            .flatten()
                    })
                    .or_else(|| {
                        (out.stream.ssrc != 0)
                            .then(|| remote_by_ssrc.get(&out.stream.ssrc))
                            .flatten()
                    })
                    .cloned();
                snap.layers.push(LayerCounters {
                    rid: o.rid.clone(),
                    width: o.frame_width,
                    height: o.frame_height,
                    frames_encoded: o.frames_encoded,
                    frames_sent: o.frames_sent,
                    key_frames_encoded: o.key_frames_encoded,
                    bytes_sent: out.sent.bytes_sent,
                    packets_sent: out.sent.packets_sent,
                    retransmitted_bytes_sent: o.retransmitted_bytes_sent,
                    retransmitted_packets_sent: o.retransmitted_packets_sent,
                    total_packet_send_delay: o.total_packet_send_delay,
                    qp_sum: o.qp_sum,
                    total_encode_time: o.total_encode_time,
                    target_bitrate: o.target_bitrate,
                    quality_limitation: format!("{:?}", o.quality_limitation_reason)
                        .to_lowercase(),
                    encoder: o.encoder_implementation.clone(),
                    nack_count: o.nack_count,
                    pli_count: o.pli_count,
                    active: o.active,
                    remote_inbound,
                });
            }
            RtcStats::CandidatePair(pair) => {
                let is_selected = selected_pair_id == Some(pair.rtc.id.as_str());
                if is_selected || (!matched_selected_pair && pair.candidate_pair.nominated) {
                    if is_selected {
                        matched_selected_pair = true;
                    }
                    let p = &pair.candidate_pair;
                    snap.available_outgoing_bitrate = p.available_outgoing_bitrate;
                    snap.rtt_ms = p.current_round_trip_time * 1000.0;
                    let local = local_candidates.get(p.local_candidate_id.as_str());
                    let remote = remote_candidates.get(p.remote_candidate_id.as_str());
                    if local.is_some() || remote.is_some() {
                        let protocol = remote
                            .map(|c| c.protocol.as_str())
                            .filter(|s| !s.is_empty())
                            .or_else(|| local.map(|c| c.protocol.as_str()))
                            .unwrap_or("")
                            .to_string();
                        let remote_addr = remote.map(|c| c.address.as_str()).unwrap_or("");
                        let remote_type = remote.map(|c| c.candidate_type.as_str()).unwrap_or("");
                        let (route, local_rtc) = classify_ice_route(remote_addr, remote_type);
                        snap.transport = Some(IceTransportInfo {
                            protocol,
                            local_rtc,
                            route: route.to_string(),
                            local_type: local.map(|c| c.candidate_type.clone()).unwrap_or_default(),
                            remote_type: remote_type.to_string(),
                            remote_addr: remote_addr.to_string(),
                            remote_port: remote.map(|c| c.port).unwrap_or(0),
                        });
                    }
                }
            }
            _ => {}
        }
    }
    // Highest layer first, like the publish encodings.
    snap.layers
        .sort_by(|a, b| (b.width * b.height).cmp(&(a.width * a.height)));
    snap
}

/// Per-layer rates between two snapshots taken `elapsed` apart. Layers missing from
/// `prev` (just started) are skipped.
pub fn layer_rates(prev: &Snapshot, cur: &Snapshot, elapsed: Duration) -> Vec<LayerRates> {
    let secs = elapsed.as_secs_f64();
    if secs <= 0.0 {
        return Vec::new();
    }
    let prev_by_rid: HashMap<&str, &LayerCounters> =
        prev.layers.iter().map(|l| (l.rid.as_str(), l)).collect();
    cur.layers
        .iter()
        .filter_map(|l| {
            let p = prev_by_rid.get(l.rid.as_str())?;
            let encoded = l.frames_encoded.saturating_sub(p.frames_encoded);
            let sent = l.frames_sent.saturating_sub(p.frames_sent);
            let bytes = l.bytes_sent.saturating_sub(p.bytes_sent);
            let packets = l.packets_sent.saturating_sub(p.packets_sent);
            let retrans_bytes = l
                .retransmitted_bytes_sent
                .saturating_sub(p.retransmitted_bytes_sent);
            let retrans_packets = l
                .retransmitted_packets_sent
                .saturating_sub(p.retransmitted_packets_sent);
            let pacer_delay = (l.total_packet_send_delay - p.total_packet_send_delay).max(0.0);
            let qp = l.qp_sum.saturating_sub(p.qp_sum);
            let encode_time = (l.total_encode_time - p.total_encode_time).max(0.0);
            let sfu_packets_lost = match (&p.remote_inbound, &l.remote_inbound) {
                (Some(pr), Some(cr)) => {
                    Some(cr.packets_lost.saturating_sub(pr.packets_lost).max(0) as u64)
                }
                _ => None,
            };
            let sfu_loss_pct = l
                .remote_inbound
                .as_ref()
                .map(|r| (r.fraction_lost * 100.0).clamp(0.0, 100.0));
            let sfu_jitter_ms = l.remote_inbound.as_ref().map(|r| r.jitter_ms.max(0.0));
            let sfu_rtt_ms = l.remote_inbound.as_ref().map(|r| r.rtt_ms.max(0.0));
            Some(LayerRates {
                rid: l.rid.clone(),
                width: l.width,
                height: l.height,
                encoded_fps: encoded as f64 / secs,
                sent_fps: sent as f64 / secs,
                kbps: bytes as f64 * 8.0 / secs / 1000.0,
                target_kbps: l.target_bitrate / 1000.0,
                retrans_kbps: retrans_bytes as f64 * 8.0 / secs / 1000.0,
                retrans_packets,
                avg_pacer_ms: (packets > 0).then(|| pacer_delay * 1000.0 / packets as f64),
                avg_qp: (encoded > 0 && l.qp_sum > 0).then(|| qp as f64 / encoded as f64),
                avg_encode_ms: (encoded > 0).then(|| encode_time * 1000.0 / encoded as f64),
                key_frames: l.key_frames_encoded.saturating_sub(p.key_frames_encoded),
                nacks: l.nack_count.saturating_sub(p.nack_count),
                plis: l.pli_count.saturating_sub(p.pli_count),
                sfu_packets_lost,
                sfu_loss_pct,
                sfu_jitter_ms,
                sfu_rtt_ms,
                quality_limitation: l.quality_limitation.clone(),
                encoder: l.encoder.clone(),
                active: l.active,
            })
        })
        .collect()
}

/// Frames the capturer handed to WebRTC per second between two snapshots.
pub fn capture_fps(prev: &Snapshot, cur: &Snapshot, elapsed: Duration) -> f64 {
    let secs = elapsed.as_secs_f64();
    if secs <= 0.0 {
        return 0.0;
    }
    cur.source_frames.saturating_sub(prev.source_frames) as f64 / secs
}

/// Encoder-counter fields of one log line, already formatted; blank without VAAPI.
#[derive(Debug, Default, PartialEq)]
pub struct EncoderFields {
    pub in_fps: String,
    pub drop_pre_enc_fps: String,
    pub drop_enc_fps: String,
    pub kbps: String,
    pub target_kbps: String,
    pub qp: String,
    pub max_frame_kb: String,
    pub failed: String,
    /// e.g. `vbr/qp20-51`.
    pub rc: String,
}

impl EncoderFields {
    pub fn new(enc: Option<&crate::encoder_stats::EncoderRates>, capture_fps: f64) -> Self {
        use crate::encoder_stats::{drop_fps, rc_mode_name};
        let Some(e) = enc else {
            return Self::default();
        };
        Self {
            in_fps: format!("{:.1}", e.in_fps),
            drop_pre_enc_fps: format!("{:.1}", drop_fps(capture_fps, e.in_fps)),
            drop_enc_fps: format!("{:.1}", drop_fps(e.in_fps, e.out_fps)),
            kbps: format!("{:.0}", e.kbps),
            target_kbps: format!("{:.0}", e.target_kbps),
            qp: e.avg_qp.map(|q| format!("{q:.1}")).unwrap_or_default(),
            max_frame_kb: format!("{:.0}", e.max_frame_bytes as f64 / 1000.0),
            failed: e.failed.to_string(),
            rc: format!("{}/qp{}-{}", rc_mode_name(e.rc_mode), e.min_qp, e.max_qp),
        }
    }
}

/// Lowers the capture frame rate while WebRTC is limited by CPU (audit N5, case c). For a
/// screencast WebRTC drops frames first, so the capture went on producing 60 fps that the
/// encoder threw away, on exactly the machine with the least CPU to spare.
///
/// Fed once per stats interval with the top active layer. Two intervals in a row with
/// `limited_by=cpu` and fewer than 60 % of the expected frames encoded set the cap to
/// `max(encoded × 1.25, 15)`. Three clean intervals raise it by half, until it is gone.
#[derive(Debug, Clone)]
pub struct CpuFpsGovernor {
    target: u32,
    cap: u32,
    strikes: u32,
    clean: u32,
}

const CPU_FPS_STRIKES: u32 = 2;
const CPU_FPS_CLEAN_TO_RAISE: u32 = 3;
const CPU_FPS_FLOOR: u32 = 15;

impl CpuFpsGovernor {
    pub fn new(target_fps: u32) -> Self {
        Self { target: target_fps.max(1), cap: 0, strikes: 0, clean: 0 }
    }

    /// `expected_fps`: what the top layer should encode now (the capture's effective
    /// rate). Returns the new cap when it changes (`0` = removed).
    pub fn on_interval(&mut self, cpu_limited: bool, encoded_fps: f64, expected_fps: u32) -> Option<u32> {
        if !cpu_limited {
            self.strikes = 0;
            if self.cap == 0 {
                return None;
            }
            self.clean += 1;
            if self.clean < CPU_FPS_CLEAN_TO_RAISE {
                return None;
            }
            self.clean = 0;
            let raised = self.cap.saturating_mul(3).div_ceil(2);
            self.cap = if raised >= self.target { 0 } else { raised };
            return Some(self.cap);
        }
        self.clean = 0;
        if encoded_fps >= 0.6 * f64::from(expected_fps.max(1)) {
            self.strikes = 0;
            return None;
        }
        self.strikes += 1;
        if self.strikes < CPU_FPS_STRIKES {
            return None;
        }
        self.strikes = 0;
        let lowered = ((encoded_fps * 1.25).ceil() as u32).max(CPU_FPS_FLOOR).min(self.target);
        let current = if self.cap == 0 { self.target } else { self.cap };
        if lowered >= current {
            return None;
        }
        self.cap = lowered;
        Some(lowered)
    }
}

/// Logs sender stats for `track` every [`STATS_INTERVAL`] until aborted and, for motion
/// shares, feeds the bandwidth estimate to the resolution adapter.
/// How often the screen-share figures go to the server's logs (the loop ticks every [`STATS_INTERVAL`]).
const DIAG_EVERY: Duration = Duration::from_secs(30);

/// The top active layer for the server's logs (`native_share_stats`): what is encoded and sent, what
/// limits it and how the network takes it. A CPU/bandwidth limit or SFU loss goes out at once as a warning.
fn emit_share_stats(rates: &[LayerRates], snap: &Snapshot, capture_fps: f64, encoder: &EncoderChoice) {
    use crate::diag_events::{emit_every, num, Level};
    let Some(top) = rates.iter().filter(|l| l.active).max_by_key(|l| l.height) else {
        return;
    };
    let lossy = top.sfu_loss_pct.is_some_and(|p| p >= 5.0);
    let limited = top.quality_limitation == "cpu" || top.quality_limitation == "bandwidth";
    let mut f = serde_json::Map::new();
    f.insert("res".into(), format!("{}x{}", top.width, top.height).into());
    f.insert("layers".into(), rates.iter().filter(|l| l.active).count().into());
    f.insert("captureFps".into(), num(capture_fps, 1));
    f.insert("encodedFps".into(), num(top.encoded_fps, 1));
    f.insert("sentFps".into(), num(top.sent_fps, 1));
    f.insert("kbps".into(), num(top.kbps, 0));
    f.insert("targetKbps".into(), num(top.target_kbps, 0));
    f.insert("retransKbps".into(), num(top.retrans_kbps, 0));
    f.insert("bweKbps".into(), num(snap.available_outgoing_bitrate / 1000.0, 0));
    f.insert("rttMs".into(), num(snap.rtt_ms, 0));
    f.insert("sfuLossPct".into(), top.sfu_loss_pct.map(|p| num(p, 1)).unwrap_or(serde_json::Value::Null));
    f.insert("sfuJitterMs".into(), top.sfu_jitter_ms.map(|j| num(j, 1)).unwrap_or(serde_json::Value::Null));
    f.insert("qp".into(), top.avg_qp.map(|q| num(q, 1)).unwrap_or(serde_json::Value::Null));
    f.insert("encodeMs".into(), top.avg_encode_ms.map(|t| num(t, 1)).unwrap_or(serde_json::Value::Null));
    f.insert("nacks".into(), top.nacks.into());
    f.insert("plis".into(), top.plis.into());
    f.insert("keyframes".into(), top.key_frames.into());
    f.insert("limitedBy".into(), top.quality_limitation.clone().into());
    f.insert("encoder".into(), top.encoder.clone().into());
    f.insert("codec".into(), encoder.codec.clone().into());
    f.insert("hardware".into(), encoder.hardware.into());
    if let Some(t) = snap.transport.as_ref() {
        f.insert("proto".into(), t.protocol.clone().into());
        f.insert("route".into(), t.route.clone().into());
    }
    f.insert("backend".into(), encoder.backend.clone().into());
    let level = if lossy || limited { Level::Warn } else { Level::Info };
    // Its own key for warnings, so a quiet interval just before does not hide one.
    let key = if level == Level::Warn { "native_share_stats_warn" } else { "native_share_stats" };
    emit_every(key, DIAG_EVERY, "pantalla", "native_share_stats", level, f);
}

pub async fn run_screen_share_stats(
    track: LocalVideoTrack,
    mut adapt: Option<(ResolutionAdapter, ResolutionCap)>,
    encoder: EncoderChoice,
    mut on_fallback: impl FnMut(crate::encoder_fallback::FallbackChange) + Send,
    mut cpu_fps: Option<(CpuFpsGovernor, CaptureFpsCap)>,
) {
    let mut fallback = crate::encoder_fallback::FallbackTracker::default();
    info!(
        codec = %encoder.codec,
        backend = %encoder.backend,
        hardware = encoder.hardware,
        interval_s = STATS_INTERVAL.as_secs(),
        "screen-share sender stats started"
    );
    let mut prev: Option<(Snapshot, tokio::time::Instant)> = None;
    let mut last_transport: Option<IceTransportInfo> = None;
    let mut failures: u32 = 0;
    let mut ticker = tokio::time::interval(STATS_INTERVAL);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        ticker.tick().await;
        let stats = match tokio::time::timeout(GET_STATS_TIMEOUT, track.get_stats()).await {
            Ok(Ok(s)) => {
                failures = 0;
                s
            }
            Ok(Err(err)) => {
                failures = failures.saturating_add(1);
                if should_log_failure(failures) {
                    warn!(error = %err, failures, "screen-share get_stats failed; no sender stats this interval");
                }
                continue;
            }
            Err(_) => {
                failures = failures.saturating_add(1);
                if should_log_failure(failures) {
                    warn!(
                        timeout_s = GET_STATS_TIMEOUT.as_secs(),
                        failures,
                        "screen-share get_stats did not answer; no sender stats this interval"
                    );
                }
                continue;
            }
        };
        let now = tokio::time::Instant::now();
        let mut snap = snapshot_from_stats(&stats);
        // P2: the encoder WebRTC really runs (`encoder=`) against the one we asked for.
        if let Some(change) =
            fallback.update(encoder.hardware, snap.layers.iter().map(|l| l.encoder.as_str()))
        {
            on_fallback(change);
        }
        snap.encoders = crate::encoder_stats::snapshot();
        if let Some(tr) = snap.transport.as_ref() {
            if last_transport.as_ref() != Some(tr) {
                info!(
                    target: "discord2_native_client::screen_stats",
                    transport = %tr.protocol,
                    local_rtc = tr.local_rtc,
                    route = %tr.route,
                    local_type = %tr.local_type,
                    remote_type = %tr.remote_type,
                    remote_addr = %tr.remote_addr,
                    remote_port = tr.remote_port,
                    "screen-share publisher transport selected"
                );
                last_transport = Some(tr.clone());
            }
        }
        if let Some((prev_snap, prev_at)) = &prev {
            let elapsed = now - *prev_at;
            let capture_fps = capture_fps(prev_snap, &snap, elapsed);
            let rates = layer_rates(prev_snap, &snap, elapsed);
            emit_share_stats(&rates, &snap, capture_fps, &encoder);
            let transport_proto = snap
                .transport
                .as_ref()
                .map(|t| t.protocol.as_str())
                .unwrap_or("");
            let local_rtc_flag = snap
                .transport
                .as_ref()
                .map(|t| if t.local_rtc { "true" } else { "false" })
                .unwrap_or("");
            if rates.is_empty() {
                // No outbound video layer to compare: the encoder has not sent anything yet
                // (or a layer just appeared). Still say what reaches WebRTC.
                info!(
                    target: "discord2_native_client::screen_stats",
                    rid = "-",
                    layers = snap.layers.len(),
                    capture_fps = format!("{capture_fps:.1}"),
                    bwe_kbps = format!("{:.0}", snap.available_outgoing_bitrate / 1000.0),
                    rtt_ms = format!("{:.0}", snap.rtt_ms),
                    transport = %transport_proto,
                    local_rtc = %local_rtc_flag,
                    stats_entries = stats.len(),
                    codec = %encoder.codec,
                    backend = %encoder.backend,
                    hardware = encoder.hardware,
                    "screen-share sender stats (no outbound video layer yet: nothing encoded/sent)"
                );
            }
            // N5 (c): the top active layer says whether CPU starves the encoder.
            if let Some((governor, cap)) = cpu_fps.as_mut() {
                if let Some(top) = rates.iter().filter(|l| l.active).max_by_key(|l| l.height) {
                    let expected = cap.effective(governor.target);
                    let cpu = top.quality_limitation == "cpu";
                    if let Some(new_cap) = governor.on_interval(cpu, top.encoded_fps, expected) {
                        cap.set(FpsCapSource::Cpu, new_cap);
                        info!(
                            fps_cap = new_cap,
                            encoded_fps = format!("{:.1}", top.encoded_fps),
                            limited_by = %top.quality_limitation,
                            "Screen-share capture fps follows the CPU limit (0 = no cap)"
                        );
                    }
                }
            }
            for l in rates {
                let enc = crate::encoder_stats::rates_for_layer(
                    &prev_snap.encoders,
                    &snap.encoders,
                    l.width,
                    l.height,
                    elapsed,
                );
                let f = EncoderFields::new(enc.as_ref(), capture_fps);
                info!(
                    target: "discord2_native_client::screen_stats",
                    rid = %l.rid,
                    res = %format!("{}x{}", l.width, l.height),
                    capture_fps = format!("{capture_fps:.1}"),
                    encoded_fps = format!("{:.1}", l.encoded_fps),
                    sent_fps = format!("{:.1}", l.sent_fps),
                    kbps = format!("{:.0}", l.kbps),
                    target_kbps = format!("{:.0}", l.target_kbps),
                    retrans_kbps = format!("{:.0}", l.retrans_kbps),
                    retrans_pkts = l.retrans_packets,
                    pacer_ms = l.avg_pacer_ms.map(|d| format!("{d:.1}")).unwrap_or_default(),
                    bwe_kbps = format!("{:.0}", snap.available_outgoing_bitrate / 1000.0),
                    rtt_ms = format!("{:.0}", snap.rtt_ms),
                    sfu_lost = l.sfu_packets_lost.map(|n| n.to_string()).unwrap_or_default(),
                    sfu_loss_pct = l.sfu_loss_pct.map(|p| format!("{p:.1}")).unwrap_or_default(),
                    sfu_jitter_ms = l.sfu_jitter_ms.map(|j| format!("{j:.1}")).unwrap_or_default(),
                    sfu_rtt_ms = l.sfu_rtt_ms.map(|r| format!("{r:.0}")).unwrap_or_default(),
                    transport = %transport_proto,
                    local_rtc = %local_rtc_flag,
                    qp = l.avg_qp.map(|q| format!("{q:.1}")).unwrap_or_default(),
                    encode_ms = l.avg_encode_ms.map(|t| format!("{t:.1}")).unwrap_or_default(),
                    keyframes = l.key_frames,
                    nacks = l.nacks,
                    plis = l.plis,
                    limited_by = %l.quality_limitation,
                    enc_in_fps = %f.in_fps,
                    drop_pre_enc_fps = %f.drop_pre_enc_fps,
                    drop_enc_fps = %f.drop_enc_fps,
                    enc_kbps = %f.kbps,
                    enc_target_kbps = %f.target_kbps,
                    enc_qp = %f.qp,
                    enc_max_frame_kb = %f.max_frame_kb,
                    enc_failed = %f.failed,
                    rc = %f.rc,
                    encoder = %l.encoder,
                    codec = %encoder.codec,
                    backend = %encoder.backend,
                    hardware = encoder.hardware,
                    active = l.active,
                    "screen-share sender stats"
                );
            }
            // With every layer paused by dynacast (nobody watches, T2) nothing is sent and
            // the estimate is meaningless: do not let it lower the resolution meanwhile.
            let all_paused = !snap.layers.is_empty() && snap.layers.iter().all(|l| !l.active);
            if let Some((adapter, cap)) = adapt.as_mut().filter(|_| !all_paused) {
                let from = adapter.current_height();
                if let Some(change) = adapter.on_stats(snap.available_outgoing_bitrate) {
                    cap.set(change.cap);
                    info!(
                        from_height = from,
                        to_height = change.height,
                        budget_kbps = change.budget_kbps,
                        bwe_kbps = format!("{:.0}", snap.available_outgoing_bitrate / 1000.0),
                        "Screen-share resolution adapted to the available upload"
                    );
                }
            }
        }
        prev = Some((snap, now));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cpu_governor_lowers_after_two_starved_intervals_and_climbs_back() {
        let mut g = CpuFpsGovernor::new(60);
        // CPU-limited but still encoding enough: nothing.
        assert_eq!(g.on_interval(true, 50.0, 60), None);
        assert_eq!(g.on_interval(true, 50.0, 60), None);
        // Starved: 30 of 60 for two intervals → 30 × 1.25 = 38.
        assert_eq!(g.on_interval(true, 30.0, 60), None);
        assert_eq!(g.on_interval(true, 30.0, 60), Some(38));
        // At the cap, encoding all of it: no further change.
        assert_eq!(g.on_interval(true, 37.0, 38), None);
        // Starved again at the cap → floor of 15.
        assert_eq!(g.on_interval(true, 8.0, 38), None);
        assert_eq!(g.on_interval(true, 8.0, 38), Some(15));
        // Three clean intervals per step: 15 → 23 → 35 → 53 → none.
        for expected in [Some(23), Some(35), Some(53), Some(0)] {
            assert_eq!(g.on_interval(false, 15.0, 15), None);
            assert_eq!(g.on_interval(false, 15.0, 15), None);
            assert_eq!(g.on_interval(false, 15.0, 15), expected);
        }
        assert_eq!(g.on_interval(false, 60.0, 60), None, "no cap, nothing to raise");
    }

    #[test]
    fn cpu_governor_needs_consecutive_strikes() {
        let mut g = CpuFpsGovernor::new(60);
        assert_eq!(g.on_interval(true, 20.0, 60), None);
        assert_eq!(g.on_interval(false, 60.0, 60), None);
        assert_eq!(g.on_interval(true, 20.0, 60), None, "the clean interval reset the count");
        assert_eq!(g.on_interval(true, 20.0, 60), Some(25));
    }

    fn layer(rid: &str, w: u32, frames: u32, bytes: u64, qp_sum: u64) -> LayerCounters {
        LayerCounters {
            rid: rid.into(),
            width: w,
            height: w * 9 / 16,
            frames_encoded: frames,
            frames_sent: frames,
            bytes_sent: bytes,
            qp_sum,
            total_encode_time: frames as f64 * 0.004,
            target_bitrate: 6_000_000.0,
            ..Default::default()
        }
    }

    #[test]
    fn rates_are_computed_per_layer_over_the_interval() {
        let prev = Snapshot {
            layers: vec![layer("f", 1920, 100, 1_000_000, 2_500), layer("q", 640, 50, 100_000, 0)],
            ..Default::default()
        };
        let cur = Snapshot {
            layers: vec![
                layer("f", 1920, 100 + 300, 1_000_000 + 3_750_000, 2_500 + 9_000),
                layer("q", 640, 50 + 150, 100_000 + 312_500, 0),
            ],
            ..Default::default()
        };
        let rates = layer_rates(&prev, &cur, Duration::from_secs(5));
        assert_eq!(rates.len(), 2);
        let f = &rates[0];
        assert_eq!(f.rid, "f");
        assert!((f.encoded_fps - 60.0).abs() < 1e-9);
        assert!((f.kbps - 6000.0).abs() < 1e-9);
        assert!((f.target_kbps - 6000.0).abs() < 1e-9);
        assert_eq!(f.avg_qp, Some(30.0));
        assert!((f.avg_encode_ms.unwrap() - 4.0).abs() < 1e-9);
        let q = &rates[1];
        assert!((q.encoded_fps - 30.0).abs() < 1e-9);
        assert_eq!(q.avg_qp, None, "no QP reported for this layer");
    }

    #[test]
    fn new_layers_and_zero_intervals_are_skipped() {
        let prev = Snapshot::default();
        let cur = Snapshot {
            layers: vec![layer("f", 1920, 10, 10, 10)],
            ..Default::default()
        };
        assert!(layer_rates(&prev, &cur, Duration::from_secs(5)).is_empty());
        assert!(layer_rates(&cur, &cur, Duration::ZERO).is_empty());
    }

    #[test]
    fn counter_resets_do_not_underflow() {
        let prev = Snapshot {
            layers: vec![layer("f", 1920, 500, 5_000, 100)],
            ..Default::default()
        };
        let cur = Snapshot {
            layers: vec![layer("f", 1920, 10, 100, 5)],
            ..Default::default()
        };
        let r = &layer_rates(&prev, &cur, Duration::from_secs(5))[0];
        assert_eq!(r.encoded_fps, 0.0);
        assert_eq!(r.kbps, 0.0);
        assert_eq!(r.avg_qp, None);
    }

    #[test]
    fn capture_fps_works_without_any_layer() {
        let prev = Snapshot { source_frames: 100, ..Default::default() };
        let cur = Snapshot { source_frames: 225, ..Default::default() };
        let secs = Duration::from_secs(5);
        assert!((capture_fps(&prev, &cur, secs) - 25.0).abs() < 1e-9);
        assert!(layer_rates(&prev, &cur, secs).is_empty(), "the stats loop must log a layers=0 line");
        assert_eq!(capture_fps(&cur, &prev, secs), 0.0);
        assert_eq!(capture_fps(&prev, &cur, Duration::ZERO), 0.0);
    }

    #[test]
    fn encoder_fields_are_blank_without_vaapi_and_formatted_with_it() {
        assert_eq!(EncoderFields::new(None, 50.0), EncoderFields::default());
        let e = crate::encoder_stats::EncoderRates {
            in_fps: 37.6,
            out_fps: 37.6,
            kbps: 6005.0,
            target_kbps: 5978.0,
            avg_qp: Some(21.4),
            failed: 0,
            max_frame_bytes: 61_000,
            rc_mode: 0x4,
            min_qp: 20,
            max_qp: 51,
        };
        let f = EncoderFields::new(Some(&e), 50.6);
        assert_eq!(f.in_fps, "37.6");
        assert_eq!(f.drop_pre_enc_fps, "13.0");
        assert_eq!(f.drop_enc_fps, "0.0");
        assert_eq!(f.max_frame_kb, "61");
        assert_eq!(f.rc, "vbr/qp20-51");
    }

    #[test]
    fn get_stats_failures_are_logged_but_rate_limited() {
        let logged: Vec<u32> = (1..=48).filter(|n| should_log_failure(*n)).collect();
        assert_eq!(logged, vec![1, 2, 3, 12, 24, 36, 48]);
    }

    #[test]
    fn retransmissions_pacer_and_remote_inbound_rates_are_computed() {
        let mut p_layer = layer("h", 1920, 100, 1_000_000, 2_500);
        p_layer.packets_sent = 1_000;
        p_layer.retransmitted_bytes_sent = 50_000;
        p_layer.retransmitted_packets_sent = 40;
        p_layer.total_packet_send_delay = 5.0;
        p_layer.remote_inbound = Some(RemoteInboundCounters {
            packets_lost: 10,
            fraction_lost: 0.01,
            jitter_ms: 4.5,
            rtt_ms: 165.0,
        });

        let mut c_layer = layer("h", 1920, 400, 4_750_000, 11_500);
        c_layer.packets_sent = 3_000;
        c_layer.retransmitted_bytes_sent = 50_000 + 125_000;
        c_layer.retransmitted_packets_sent = 40 + 100;
        c_layer.total_packet_send_delay = 5.0 + 25.0; // 25 s across 2000 packets = 12.5 ms avg
        c_layer.remote_inbound = Some(RemoteInboundCounters {
            packets_lost: 27,
            fraction_lost: 0.035,
            jitter_ms: 12.4,
            rtt_ms: 172.0,
        });

        let rates = layer_rates(
            &Snapshot { layers: vec![p_layer], ..Default::default() },
            &Snapshot { layers: vec![c_layer], ..Default::default() },
            Duration::from_secs(5),
        );
        assert_eq!(rates.len(), 1);
        let h = &rates[0];
        assert!((h.retrans_kbps - 200.0).abs() < 1e-9);
        assert_eq!(h.retrans_packets, 100);
        assert!((h.avg_pacer_ms.unwrap() - 12.5).abs() < 1e-9);
        assert_eq!(h.sfu_packets_lost, Some(17));
        assert!((h.sfu_loss_pct.unwrap() - 3.5).abs() < 1e-9);
        assert!((h.sfu_jitter_ms.unwrap() - 12.4).abs() < 1e-9);
        assert!((h.sfu_rtt_ms.unwrap() - 172.0).abs() < 1e-9);
    }

    #[test]
    fn remote_inbound_and_pacer_handle_missing_data_and_resets() {
        let mut p_layer = layer("h", 1920, 100, 1_000_000, 0);
        p_layer.packets_sent = 500;
        p_layer.total_packet_send_delay = 10.0;
        p_layer.remote_inbound = Some(RemoteInboundCounters {
            packets_lost: 50,
            fraction_lost: 0.02,
            jitter_ms: 5.0,
            rtt_ms: 100.0,
        });

        let mut c_layer = layer("h", 1920, 200, 2_000_000, 0);
        c_layer.packets_sent = 500; // no packets sent in interval
        c_layer.total_packet_send_delay = 8.0; // went backwards
        c_layer.remote_inbound = Some(RemoteInboundCounters {
            packets_lost: 40, // negative delta (duplicates / reset)
            fraction_lost: 1.5, // clamped
            jitter_ms: -1.0, // clamped
            rtt_ms: 0.0,
        });

        let r = &layer_rates(
            &Snapshot { layers: vec![p_layer], ..Default::default() },
            &Snapshot { layers: vec![c_layer], ..Default::default() },
            Duration::from_secs(5),
        )[0];
        assert_eq!(r.avg_pacer_ms, None);
        assert_eq!(r.sfu_packets_lost, Some(0));
        assert_eq!(r.sfu_loss_pct, Some(100.0));
        assert_eq!(r.sfu_jitter_ms, Some(0.0));
    }

    #[test]
    fn ice_route_classification_distinguishes_local_lan_remote_and_relay() {
        assert_eq!(classify_ice_route("127.0.0.1", "host"), ("loopback", true));
        assert_eq!(classify_ice_route("::1", "host"), ("loopback", true));
        assert_eq!(classify_ice_route("192.168.1.184", "host"), ("lan", true));
        assert_eq!(classify_ice_route("10.0.0.5", "prflx"), ("lan", true));
        assert_eq!(classify_ice_route("172.18.0.1", "prflx"), ("lan", true));
        assert_eq!(classify_ice_route("fe80::1", "host"), ("lan", true));
        assert_eq!(classify_ice_route("abc123.local", "host"), ("lan", true));
        assert_eq!(classify_ice_route("198.44.159.43", "host"), ("remote", false));
        assert_eq!(classify_ice_route("198.44.159.43", "srflx"), ("remote", false));
        assert_eq!(classify_ice_route("192.168.1.10", "relay"), ("relay", false));
        assert_eq!(classify_ice_route("", ""), ("unknown", false));
    }
}
