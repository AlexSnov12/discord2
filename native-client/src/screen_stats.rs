//! Periodic sender-side statistics for the native screen-share track.
//!
//! Logs one line per simulcast layer every [`STATS_INTERVAL`]: capture fps (frames that
//! reached WebRTC), encoded and sent fps, bitrate vs. the target WebRTC asked for,
//! average QP, and why WebRTC is limiting quality (`bandwidth`, `cpu`, ...). Comparing
//! capture fps with encoded fps shows frames dropped before the encoder; comparing
//! target and actual bitrate shows the encoder over- or undershooting.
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
use std::time::Duration;

use livekit::prelude::LocalVideoTrack;
use livekit::webrtc::stats::RtcStats;
use tracing::{info, warn};

use crate::capture::ResolutionCap;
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
    pub qp_sum: u64,
    pub total_encode_time: f64,
    pub target_bitrate: f64,
    pub quality_limitation: String,
    pub encoder: String,
    pub nack_count: u32,
    pub pli_count: u32,
    pub active: bool,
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
    pub avg_qp: Option<f64>,
    pub avg_encode_ms: Option<f64>,
    pub key_frames: u32,
    pub nacks: u32,
    pub plis: u32,
    pub quality_limitation: String,
    pub encoder: String,
    pub active: bool,
}

pub fn snapshot_from_stats(stats: &[RtcStats]) -> Snapshot {
    let mut snap = Snapshot::default();
    for stat in stats {
        match stat {
            RtcStats::MediaSource(src) if src.source.kind == "video" => {
                snap.source_frames = snap.source_frames.max(src.video.frames);
            }
            RtcStats::OutboundRtp(out) if out.stream.kind == "video" => {
                let o = &out.outbound;
                snap.layers.push(LayerCounters {
                    rid: o.rid.clone(),
                    width: o.frame_width,
                    height: o.frame_height,
                    frames_encoded: o.frames_encoded,
                    frames_sent: o.frames_sent,
                    key_frames_encoded: o.key_frames_encoded,
                    bytes_sent: out.sent.bytes_sent,
                    qp_sum: o.qp_sum,
                    total_encode_time: o.total_encode_time,
                    target_bitrate: o.target_bitrate,
                    quality_limitation: format!("{:?}", o.quality_limitation_reason)
                        .to_lowercase(),
                    encoder: o.encoder_implementation.clone(),
                    nack_count: o.nack_count,
                    pli_count: o.pli_count,
                    active: o.active,
                });
            }
            RtcStats::CandidatePair(pair) if pair.candidate_pair.nominated => {
                let p = &pair.candidate_pair;
                snap.available_outgoing_bitrate = p.available_outgoing_bitrate;
                snap.rtt_ms = p.current_round_trip_time * 1000.0;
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
            let qp = l.qp_sum.saturating_sub(p.qp_sum);
            let encode_time = (l.total_encode_time - p.total_encode_time).max(0.0);
            Some(LayerRates {
                rid: l.rid.clone(),
                width: l.width,
                height: l.height,
                encoded_fps: encoded as f64 / secs,
                sent_fps: sent as f64 / secs,
                kbps: bytes as f64 * 8.0 / secs / 1000.0,
                target_kbps: l.target_bitrate / 1000.0,
                avg_qp: (encoded > 0 && l.qp_sum > 0).then(|| qp as f64 / encoded as f64),
                avg_encode_ms: (encoded > 0).then(|| encode_time * 1000.0 / encoded as f64),
                key_frames: l.key_frames_encoded.saturating_sub(p.key_frames_encoded),
                nacks: l.nack_count.saturating_sub(p.nack_count),
                plis: l.pli_count.saturating_sub(p.pli_count),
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

/// Logs sender stats for `track` every [`STATS_INTERVAL`] until aborted and, for motion
/// shares, feeds the bandwidth estimate to the resolution adapter.
pub async fn run_screen_share_stats(
    track: LocalVideoTrack,
    mut adapt: Option<(ResolutionAdapter, ResolutionCap)>,
    encoder: EncoderChoice,
) {
    info!(
        codec = %encoder.codec,
        backend = %encoder.backend,
        hardware = encoder.hardware,
        interval_s = STATS_INTERVAL.as_secs(),
        "screen-share sender stats started"
    );
    let mut prev: Option<(Snapshot, tokio::time::Instant)> = None;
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
        snap.encoders = crate::encoder_stats::snapshot();
        if let Some((prev_snap, prev_at)) = &prev {
            let elapsed = now - *prev_at;
            let capture_fps = capture_fps(prev_snap, &snap, elapsed);
            let rates = layer_rates(prev_snap, &snap, elapsed);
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
                    stats_entries = stats.len(),
                    codec = %encoder.codec,
                    backend = %encoder.backend,
                    hardware = encoder.hardware,
                    "screen-share sender stats (no outbound video layer yet: nothing encoded/sent)"
                );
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
                    bwe_kbps = format!("{:.0}", snap.available_outgoing_bitrate / 1000.0),
                    rtt_ms = format!("{:.0}", snap.rtt_ms),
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
            if let Some((adapter, cap)) = adapt.as_mut() {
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
}
