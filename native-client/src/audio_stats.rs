//! Real-time I/O health counters for the audio streams (microphone, speakers,
//! system-audio monitor), logged every [`REPORT_INTERVAL`] for remote diagnosis.
//!
//! cpal's ALSA backend (PipeWire through `pipewire-alsa` on Linux) silently
//! recovers from over/underruns, so we infer them from timing: every callback
//! adds its frames to a running total and compares it with wall-clock time.
//! `drift = elapsed − frames/rate` stays flat while the stream is healthy
//! (only callback jitter and the device's ppm clock offset, which a slow
//! baseline follows); a sustained step means audio was lost (an xrun):
//! the capture missed data, or the output ran dry and played silence.
//!
//! The RT callbacks never log: [`IoStats::on_callback`] is allocation-free and
//! hands a finished [`IoReport`] to a bounded channel that a normal thread
//! drains with [`log_report`].
//!
//! Remote tracks also get their WebRTC jitter-buffer (NetEq) statistics logged as
//! "Received audio NetEq stats" ([`run_inbound_audio_stats`], audit O1): packet loss,
//! jitter, buffer delay, concealment (PLC) and time-stretching.

use std::sync::mpsc::{Receiver, SyncSender, TrySendError};
use std::time::{Duration, Instant};

use livekit::prelude::RemoteAudioTrack;
use livekit::webrtc::stats::RtcStats;
use tracing::{debug, info, warn};

/// How often each stream publishes a report.
pub const REPORT_INTERVAL: Duration = Duration::from_secs(30);
/// A step in drift must last this long to count as lost audio (not a late
/// callback that catches up).
const XRUN_CONFIRM: Duration = Duration::from_millis(500);
/// Minimum drift step counted as an xrun.
const XRUN_MIN_STEP_S: f64 = 0.030;
/// Baseline tracking per callback (follows the ppm clock offset, ~50 s).
const BASELINE_FOLLOW: f64 = 0.0005;
/// Gaps between callbacks above this are worth a warning on their own.
const LONG_GAP: Duration = Duration::from_millis(100);

/// Summary of one stream over one report interval.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct IoReport {
    pub kind: &'static str,
    pub rate: u32,
    pub channels: u16,
    pub callbacks: u64,
    pub frames_min: usize,
    pub frames_max: usize,
    pub max_gap_ms: u32,
    pub xruns: u64,
    pub lost_ms: u32,
    pub xruns_total: u64,
    /// Frames per second actually delivered/consumed over the interval.
    pub measured_rate: f64,
}

/// Per-stream counters, owned by the stream's callback.
pub struct IoStats {
    kind: &'static str,
    rate: u32,
    channels: u16,
    tx: Option<SyncSender<IoReport>>,
    start: Option<Instant>,
    frames_total: u64,
    baseline: f64,
    over_since: Option<Instant>,
    xruns_total: u64,
    last_cb: Option<Instant>,
    window_start: Option<Instant>,
    window: Window,
}

#[derive(Default)]
struct Window {
    callbacks: u64,
    frames: u64,
    frames_min: usize,
    frames_max: usize,
    max_gap: Duration,
    xruns: u64,
    lost_s: f64,
}

impl IoStats {
    pub fn new(kind: &'static str, rate: u32, channels: u16, tx: Option<SyncSender<IoReport>>) -> Self {
        Self {
            kind,
            rate: rate.max(1),
            channels: channels.max(1),
            tx,
            start: None,
            frames_total: 0,
            baseline: 0.0,
            over_since: None,
            xruns_total: 0,
            last_cb: None,
            window_start: None,
            window: Window::default(),
        }
    }

    /// Records a callback carrying `samples` interleaved samples.
    #[inline]
    pub fn on_callback(&mut self, samples: usize) {
        let frames = samples / self.channels as usize;
        if let Some(report) = self.on_frames_at(Instant::now(), frames) {
            if let Some(tx) = &self.tx {
                if let Err(TrySendError::Disconnected(_)) = tx.try_send(report) {
                    self.tx = None;
                }
            }
        }
    }

    /// Core of [`Self::on_callback`]; returns a report when an interval ends.
    fn on_frames_at(&mut self, now: Instant, frames: usize) -> Option<IoReport> {
        let start = *self.start.get_or_insert(now);
        let window_start = *self.window_start.get_or_insert(now);
        if let Some(last) = self.last_cb {
            self.window.max_gap = self.window.max_gap.max(now.saturating_duration_since(last));
        }
        self.last_cb = Some(now);

        self.frames_total += frames as u64;
        let w = &mut self.window;
        w.frames_min = if w.callbacks == 0 { frames } else { w.frames_min.min(frames) };
        w.frames_max = w.frames_max.max(frames);
        w.callbacks += 1;
        w.frames += frames as u64;

        let elapsed = now.saturating_duration_since(start).as_secs_f64();
        let drift = elapsed - self.frames_total as f64 / self.rate as f64;
        if w.callbacks == 1 && self.xruns_total == 0 && self.frames_total == frames as u64 {
            self.baseline = drift;
        }
        let lag = drift - self.baseline;
        let period_s = frames as f64 / self.rate as f64;
        let threshold = XRUN_MIN_STEP_S.max(2.0 * period_s);
        if lag <= 0.0 {
            self.baseline = drift;
            self.over_since = None;
        } else if lag > threshold {
            let since = *self.over_since.get_or_insert(now);
            if now.saturating_duration_since(since) >= XRUN_CONFIRM {
                w.xruns += 1;
                w.lost_s += lag;
                self.xruns_total += 1;
                self.baseline = drift;
                self.over_since = None;
            }
        } else {
            self.over_since = None;
            self.baseline += lag * BASELINE_FOLLOW;
        }

        let span = now.saturating_duration_since(window_start);
        if span < REPORT_INTERVAL {
            return None;
        }
        let w = std::mem::take(&mut self.window);
        self.window_start = Some(now);
        Some(IoReport {
            kind: self.kind,
            rate: self.rate,
            channels: self.channels,
            callbacks: w.callbacks,
            frames_min: w.frames_min,
            frames_max: w.frames_max,
            max_gap_ms: w.max_gap.as_millis().min(u32::MAX as u128) as u32,
            xruns: w.xruns,
            lost_ms: (w.lost_s * 1000.0).round() as u32,
            xruns_total: self.xruns_total,
            measured_rate: w.frames as f64 / span.as_secs_f64(),
        })
    }
}

/// Logs one report; `underruns` are the mixer's playback gaps (output only).
pub fn log_report(r: &IoReport, underruns: Option<u64>) {
    let underruns = underruns.unwrap_or(0);
    let troubled = r.xruns > 0 || underruns > 0 || r.max_gap_ms as u128 >= LONG_GAP.as_millis();
    {
        use crate::diag_events::{emit, Level};
        let mut f = serde_json::Map::new();
        f.insert("kind".into(), r.kind.into());
        f.insert("xruns".into(), r.xruns.into());
        f.insert("lostMs".into(), r.lost_ms.into());
        f.insert("maxGapMs".into(), r.max_gap_ms.into());
        f.insert("underruns".into(), underruns.into());
        f.insert("rate".into(), r.rate.into());
        emit("audio", "native_audio_io", if troubled { Level::Warn } else { Level::Info }, f);
    }
    let period_ms = r.frames_max as f64 * 1000.0 / r.rate as f64;
    macro_rules! emit {
        ($lvl:ident) => {
            $lvl!(
                kind = r.kind,
                rate = r.rate,
                channels = r.channels,
                measured_rate = format!("{:.1}", r.measured_rate),
                callbacks = r.callbacks,
                frames_min = r.frames_min,
                frames_max = r.frames_max,
                period_ms = format!("{period_ms:.1}"),
                max_gap_ms = r.max_gap_ms,
                xruns = r.xruns,
                lost_ms = r.lost_ms,
                xruns_total = r.xruns_total,
                underruns,
                "Audio I/O stats"
            )
        };
    }
    if troubled {
        emit!(warn);
    } else {
        emit!(info);
    }
}

/// Logs every pending report on `rx` (`underruns` is called for output reports).
pub fn drain_reports(rx: &Receiver<IoReport>, mut underruns: impl FnMut(&IoReport) -> Option<u64>) {
    while let Ok(report) = rx.try_recv() {
        let u = underruns(&report);
        log_report(&report, u);
    }
}

// ---------------------------------------------------------------------------
// NetEq (receiver jitter buffer) statistics
// ---------------------------------------------------------------------------

/// Cumulative counters of one remote audio track (`inbound-rtp`, kind audio).
#[derive(Debug, Default, Clone, Copy, PartialEq)]
pub struct NetEqSnapshot {
    packets_received: u64,
    packets_lost: i64,
    jitter_s: f64,
    jitter_buffer_delay_s: f64,
    jitter_buffer_target_delay_s: f64,
    emitted: u64,
    samples_received: u64,
    concealed: u64,
    silent_concealed: u64,
    concealment_events: u64,
    inserted_for_deceleration: u64,
    removed_for_acceleration: u64,
}

impl NetEqSnapshot {
    /// The audio `inbound-rtp` entry of a track's stats, if any.
    pub fn from_stats(stats: &[RtcStats]) -> Option<Self> {
        stats.iter().find_map(|s| match s {
            RtcStats::InboundRtp(r) if r.stream.kind == "audio" => Some(Self {
                packets_received: r.received.packets_received,
                packets_lost: r.received.packets_lost,
                jitter_s: r.received.jitter,
                jitter_buffer_delay_s: r.inbound.jitter_buffer_delay,
                jitter_buffer_target_delay_s: r.inbound.jitter_buffer_target_delay,
                emitted: r.inbound.jitter_buffer_emitted_count,
                samples_received: r.inbound.total_samples_received,
                concealed: r.inbound.concealed_samples,
                silent_concealed: r.inbound.silent_concealed_samples,
                concealment_events: r.inbound.concealment_events,
                inserted_for_deceleration: r.inbound.inserted_samples_for_deceleration,
                removed_for_acceleration: r.inbound.removed_samples_for_acceleration,
            }),
            _ => None,
        })
    }
}

/// What happened to a track between two snapshots.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct NetEqReport {
    pub packets: u64,
    pub lost: i64,
    pub jitter_ms: f64,
    /// Average time a sample waited in the jitter buffer, and NetEq's target.
    pub buffer_delay_ms: f64,
    pub target_delay_ms: f64,
    /// Share of the played samples that NetEq invented (loss/late packets), excluding
    /// concealment of silence (DTX).
    pub concealed_pct: f64,
    pub concealment_events: u64,
    /// Share of samples stretched (buffer too low) or squeezed out (buffer too high).
    pub decelerated_pct: f64,
    pub accelerated_pct: f64,
}

impl NetEqReport {
    pub fn between(prev: &NetEqSnapshot, cur: &NetEqSnapshot) -> Option<Self> {
        let packets = cur.packets_received.saturating_sub(prev.packets_received);
        let samples = cur.samples_received.saturating_sub(prev.samples_received);
        if packets == 0 || samples == 0 {
            return None;
        }
        let emitted = cur.emitted.saturating_sub(prev.emitted);
        let per_emitted = |a: f64, b: f64| {
            if emitted == 0 { 0.0 } else { (a - b).max(0.0) / emitted as f64 * 1000.0 }
        };
        let pct = |a: u64, b: u64| a.saturating_sub(b) as f64 * 100.0 / samples as f64;
        let concealed = cur.concealed.saturating_sub(prev.concealed);
        let silent = cur.silent_concealed.saturating_sub(prev.silent_concealed);
        Some(Self {
            packets,
            lost: cur.packets_lost - prev.packets_lost,
            jitter_ms: cur.jitter_s * 1000.0,
            buffer_delay_ms: per_emitted(cur.jitter_buffer_delay_s, prev.jitter_buffer_delay_s),
            target_delay_ms: per_emitted(cur.jitter_buffer_target_delay_s, prev.jitter_buffer_target_delay_s),
            concealed_pct: concealed.saturating_sub(silent) as f64 * 100.0 / samples as f64,
            concealment_events: cur.concealment_events.saturating_sub(prev.concealment_events),
            decelerated_pct: pct(cur.inserted_for_deceleration, prev.inserted_for_deceleration),
            accelerated_pct: pct(cur.removed_for_acceleration, prev.removed_for_acceleration),
        })
    }

    /// Worth a warning: audible concealment or loss.
    pub fn troubled(&self) -> bool {
        let loss_pct = self.lost.max(0) as f64 * 100.0 / (self.packets as f64 + self.lost.max(0) as f64);
        self.concealed_pct >= 2.0 || loss_pct >= 2.0
    }
}

/// Logs the NetEq statistics of a remote audio track every [`REPORT_INTERVAL`]. Never
/// returns (run it next to the track's PCM pump and drop both together).
pub async fn run_inbound_audio_stats(track: RemoteAudioTrack, key: String) {
    let mut prev: Option<NetEqSnapshot> = None;
    let mut interval = tokio::time::interval(REPORT_INTERVAL);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        interval.tick().await;
        let stats = match track.get_stats().await {
            Ok(stats) => stats,
            Err(err) => {
                debug!(track = %key, error = %err, "Remote audio stats unavailable");
                continue;
            }
        };
        let Some(cur) = NetEqSnapshot::from_stats(&stats) else {
            continue;
        };
        if let Some(r) = prev.as_ref().and_then(|p| NetEqReport::between(p, &cur)) {
            log_neteq(&key, &r);
            emit_neteq(&key, &r);
        }
        prev = Some(cur);
    }
}

/// The same figures for the server's logs (`native_audio_in`, one per peer and track).
fn emit_neteq(key: &str, r: &NetEqReport) {
    use crate::diag_events::{emit, num, peer_of, Level};
    let lost = r.lost.max(0) as f64;
    let mut f = serde_json::Map::new();
    f.insert("peer".into(), peer_of(key).into());
    f.insert("src".into(), (if key.contains('#') { "pantalla" } else { "mic" }).into());
    f.insert("lossPct".into(), num(lost * 100.0 / (r.packets as f64 + lost), 1));
    f.insert("jitterMs".into(), num(r.jitter_ms, 0));
    f.insert("concealedPct".into(), num(r.concealed_pct, 2));
    f.insert("concealEvents".into(), r.concealment_events.into());
    f.insert("bufferMs".into(), num(r.buffer_delay_ms, 0));
    f.insert("targetMs".into(), num(r.target_delay_ms, 0));
    f.insert("accelPct".into(), num(r.accelerated_pct, 2));
    f.insert("decelPct".into(), num(r.decelerated_pct, 2));
    emit("voz", "native_audio_in", if r.troubled() { Level::Warn } else { Level::Info }, f);
}

fn log_neteq(key: &str, r: &NetEqReport) {
    macro_rules! emit {
        ($lvl:ident) => {
            $lvl!(
                track = %key,
                packets = r.packets,
                lost = r.lost,
                jitter_ms = format!("{:.1}", r.jitter_ms),
                buffer_delay_ms = format!("{:.0}", r.buffer_delay_ms),
                target_delay_ms = format!("{:.0}", r.target_delay_ms),
                concealed_pct = format!("{:.2}", r.concealed_pct),
                concealment_events = r.concealment_events,
                decelerated_pct = format!("{:.2}", r.decelerated_pct),
                accelerated_pct = format!("{:.2}", r.accelerated_pct),
                "Received audio NetEq stats"
            )
        };
    }
    if r.troubled() {
        emit!(warn);
    } else {
        emit!(info);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn inbound(packets: u64, lost: i64, samples: u64, concealed: u64, silent: u64, delay_s: f64, emitted: u64, removed: u64) -> RtcStats {
        let mut r = livekit::webrtc::stats::InboundRtpStats::default();
        r.stream.kind = "audio".into();
        r.received.packets_received = packets;
        r.received.packets_lost = lost;
        r.received.jitter = 0.004;
        r.inbound.total_samples_received = samples;
        r.inbound.concealed_samples = concealed;
        r.inbound.silent_concealed_samples = silent;
        r.inbound.jitter_buffer_delay = delay_s;
        r.inbound.jitter_buffer_target_delay = delay_s * 0.8;
        r.inbound.jitter_buffer_emitted_count = emitted;
        r.inbound.removed_samples_for_acceleration = removed;
        RtcStats::InboundRtp(r)
    }

    #[test]
    fn neteq_report_is_the_delta_between_snapshots() {
        let a = NetEqSnapshot::from_stats(&[inbound(100, 0, 48_000, 0, 0, 60.0, 1000, 0)]).unwrap();
        // 30 s later: 1500 packets, 15 lost, 1.44 M samples, 1 % concealed (+0.5 % silent).
        let b = NetEqSnapshot::from_stats(&[inbound(1600, 15, 1_488_000, 14_400 + 7_200, 7_200, 60.0 + 60.0, 1000 + 1000, 4_800)]).unwrap();
        let r = NetEqReport::between(&a, &b).unwrap();
        assert_eq!(r.packets, 1500);
        assert_eq!(r.lost, 15);
        assert!((r.jitter_ms - 4.0).abs() < 1e-9);
        assert!((r.buffer_delay_ms - 60.0).abs() < 1e-6, "{}", r.buffer_delay_ms);
        assert!((r.target_delay_ms - 48.0).abs() < 1e-6);
        assert!((r.concealed_pct - 1.0).abs() < 1e-6, "{}", r.concealed_pct);
        assert!((r.accelerated_pct - 0.333).abs() < 0.01);
        assert!(!r.troubled());
        // No new packets (nobody talking, DTX): nothing to report.
        assert!(NetEqReport::between(&b, &b).is_none());
    }

    #[test]
    fn neteq_ignores_video_and_flags_heavy_concealment() {
        let mut video = livekit::webrtc::stats::InboundRtpStats::default();
        video.stream.kind = "video".into();
        assert!(NetEqSnapshot::from_stats(&[RtcStats::InboundRtp(video)]).is_none());
        let a = NetEqSnapshot::from_stats(&[inbound(0, 0, 0, 0, 0, 0.0, 0, 0)]).unwrap();
        let b = NetEqSnapshot::from_stats(&[inbound(1000, 0, 480_000, 24_000, 0, 10.0, 500, 0)]).unwrap();
        assert!(NetEqReport::between(&a, &b).unwrap().troubled());
    }

    const RATE: u32 = 48_000;

    /// Feeds `secs` of regular callbacks of `period_ms`; `skip` returns true for
    /// callback indices whose audio is lost (time passes, no frames delivered).
    fn run(stats: &mut IoStats, t0: Instant, from_ms: u64, secs: u64, period_ms: u64, mut lost: impl FnMut(u64) -> bool) -> Vec<IoReport> {
        let mut out = Vec::new();
        let frames = (RATE as u64 * period_ms / 1000) as usize;
        let mut t = from_ms;
        while t < from_ms + secs * 1000 {
            t += period_ms;
            if lost(t) {
                continue;
            }
            if let Some(r) = stats.on_frames_at(t0 + Duration::from_millis(t), frames) {
                out.push(r);
            }
        }
        out
    }

    #[test]
    fn healthy_stream_reports_rate_and_no_xruns() {
        let mut s = IoStats::new("input", RATE, 1, None);
        let t0 = Instant::now();
        let reports = run(&mut s, t0, 0, 31, 25, |_| false);
        assert_eq!(reports.len(), 1);
        let r = reports[0];
        assert_eq!(r.xruns, 0);
        assert_eq!(r.frames_min, 1200);
        assert_eq!(r.frames_max, 1200);
        assert_eq!(r.max_gap_ms, 25);
        assert!((r.measured_rate - 48_000.0).abs() < 100.0, "{}", r.measured_rate);
    }

    #[test]
    fn lost_audio_counts_as_xrun_but_late_callbacks_do_not() {
        let mut s = IoStats::new("output", RATE, 2, None);
        let t0 = Instant::now();
        // A 200 ms stall at t=10 s whose audio is lost (callbacks resume at the normal pace).
        let reports = run(&mut s, t0, 0, 31, 25, |t| (10_000..10_200).contains(&t));
        assert_eq!(reports[0].xruns, 1);
        assert!((150..=250).contains(&reports[0].lost_ms), "{}", reports[0].lost_ms);
        assert!(reports[0].max_gap_ms >= 200);

        // A late callback that catches up (same frames, delivered in one burst) is no xrun.
        let mut s = IoStats::new("input", RATE, 1, None);
        let mut t = 0u64;
        let mut xruns = 0;
        let mut pending = 0usize;
        while t < 31_000 {
            t += 25;
            pending += 1200;
            if (10_000..10_100).contains(&t) {
                continue;
            }
            if let Some(r) = s.on_frames_at(t0 + Duration::from_millis(t), pending) {
                xruns += r.xruns;
            }
            pending = 0;
        }
        assert_eq!(xruns, 0);
    }

    #[test]
    fn slow_clock_offset_is_not_an_xrun() {
        // Device clock 200 ppm slow for 5 minutes.
        let mut s = IoStats::new("output", RATE, 2, None);
        let t0 = Instant::now();
        let frames = 1200usize;
        let mut total_xruns = 0;
        for i in 1..=(300_000 / 25) as u64 {
            let t = Duration::from_secs_f64(i as f64 * 0.025 * 1.0002);
            if let Some(r) = s.on_frames_at(t0 + t, frames) {
                total_xruns += r.xruns;
            }
        }
        assert_eq!(total_xruns, 0);
    }
}
