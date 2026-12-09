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

use std::sync::mpsc::{Receiver, SyncSender, TrySendError};
use std::time::{Duration, Instant};

use tracing::{info, warn};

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

#[cfg(test)]
mod tests {
    use super::*;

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
