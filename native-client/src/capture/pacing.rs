//! Latency guards for capture backends that queue frames without limit.
//!
//! `scap` 0.0.8 (Windows Graphics Capture, ScreenCaptureKit) pushes **every** frame the OS
//! delivers into an unbounded `std::sync::mpsc` channel and ignores `Options::fps` on
//! Windows. When the consumer (BGRA -> I420 conversion) is slower than the compositor, the
//! queue grows forever: frames reach WebRTC seconds late and, because they are timestamped
//! when dequeued, they play back stretched ("slow motion") while memory climbs.
//!
//! The pieces here keep that path real-time and are platform-independent so they are unit
//! tested on Linux:
//! - [`FramePacer`]: admits frames at most at the requested fps (WGC runs at the monitor
//!   refresh rate, e.g. 144 Hz, regardless of what we asked for).
//! - [`LatestSlot`]: a one-element mailbox between the thread that drains the backend and
//!   the converter. A new frame replaces an unconsumed one, so the newest frame always wins
//!   and nothing ever queues up.
//! - [`CaptureCounters`] / [`CaptureReport`]: periodic `native capture stats` log line.
//! - [`monotonic_timestamp_us`]: wall-clock-anchored but monotonic capture timestamps.

// Linux (PipeWire) uses the pacer and the counters; the mailbox is only for scap.
#![cfg_attr(target_os = "linux", allow(dead_code))]

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// Interval of the `native capture stats` log line.
pub const CAPTURE_STATS_INTERVAL: Duration = Duration::from_secs(5);

// ---------------------------------------------------------------------------
// Timestamps
// ---------------------------------------------------------------------------

fn clock_anchor() -> &'static (Instant, u64) {
    static ANCHOR: OnceLock<(Instant, u64)> = OnceLock::new();
    ANCHOR.get_or_init(|| {
        let wall_us = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_micros() as u64)
            .unwrap_or(0);
        (Instant::now(), wall_us)
    })
}

/// Microseconds since the Unix epoch for `at`, derived from a monotonic clock anchored once
/// per process. Unlike `SystemTime::now()` it never jumps when Windows resyncs the clock,
/// so frame timestamps stay strictly ordered and evenly spaced.
pub fn monotonic_timestamp_us(at: Instant) -> u64 {
    let (anchor, wall_us) = *clock_anchor();
    match at.checked_duration_since(anchor) {
        Some(after) => wall_us.saturating_add(after.as_micros() as u64),
        None => wall_us.saturating_sub(anchor.duration_since(at).as_micros() as u64),
    }
}

// ---------------------------------------------------------------------------
// Frame pacing
// ---------------------------------------------------------------------------

/// Admits frames at (at most) a target frame rate.
#[derive(Debug, Clone)]
pub struct FramePacer {
    interval: Duration,
    slack: Duration,
    next_due: Option<Instant>,
}

impl FramePacer {
    pub fn new(fps: u32) -> Self {
        let interval = Duration::from_secs_f64(1.0 / f64::from(fps.max(1)));
        Self {
            interval,
            // Compositor timing jitters by a millisecond or two; without slack a 60 Hz
            // source paced to 60 fps would lose every other frame.
            slack: interval / 4,
            next_due: None,
        }
    }

    /// Returns `true` if a frame arriving at `now` should be kept.
    pub fn admit(&mut self, now: Instant) -> bool {
        let Some(due) = self.next_due else {
            self.next_due = Some(now + self.interval);
            return true;
        };
        if now + self.slack < due {
            return false;
        }
        // After a gap (static screen, stall) restart the schedule from now instead of
        // letting a burst of frames through to "catch up".
        let base = if now > due + self.interval { now } else { due };
        self.next_due = Some(base + self.interval);
        true
    }
}

// ---------------------------------------------------------------------------
// Latest-frame mailbox
// ---------------------------------------------------------------------------

struct SlotState<T> {
    item: Option<T>,
    closed: bool,
}

/// One-element mailbox: `put` replaces any unconsumed item, `take` waits for one.
pub struct LatestSlot<T> {
    state: Mutex<SlotState<T>>,
    ready: Condvar,
}

impl<T> Default for LatestSlot<T> {
    fn default() -> Self {
        Self::new()
    }
}

impl<T> LatestSlot<T> {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(SlotState {
                item: None,
                closed: false,
            }),
            ready: Condvar::new(),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, SlotState<T>> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Stores `item`. Returns `true` if it replaced an item nobody had taken yet
    /// (i.e. a stale frame was dropped). Items put after [`close`](Self::close) are dropped.
    pub fn put(&self, item: T) -> bool {
        let mut state = self.lock();
        if state.closed {
            return false;
        }
        let replaced = state.item.replace(item).is_some();
        drop(state);
        self.ready.notify_one();
        replaced
    }

    /// Waits up to `timeout` for an item. `None` on timeout or once closed and empty.
    pub fn take(&self, timeout: Duration) -> Option<T> {
        let state = self.lock();
        let (mut state, _) = self
            .ready
            .wait_timeout_while(state, timeout, |s| s.item.is_none() && !s.closed)
            .unwrap_or_else(|p| p.into_inner());
        state.item.take()
    }

    /// Wakes the consumer and rejects further items.
    pub fn close(&self) {
        self.lock().closed = true;
        self.ready.notify_all();
    }

    pub fn is_closed(&self) -> bool {
        self.lock().closed
    }
}

// ---------------------------------------------------------------------------
// Telemetry
// ---------------------------------------------------------------------------

/// Counters shared by the drain thread and the converter thread.
#[derive(Debug, Default)]
pub struct CaptureCounters {
    /// Frames handed over by the OS backend.
    pub delivered: AtomicU64,
    /// Frames skipped because they arrived faster than the requested fps.
    pub paced_out: AtomicU64,
    /// Admitted frames replaced by a newer one before the converter took them
    /// (the converter was too slow; dropped instead of queued).
    pub stale_dropped: AtomicU64,
    /// Frames converted and handed to the video pump.
    pub sent: AtomicU64,
    /// Converted frames dropped because the video pump channel was full.
    pub channel_full: AtomicU64,
    /// Sum / max of BGRA -> I420 conversion time, microseconds.
    pub convert_us_sum: AtomicU64,
    pub convert_us_max: AtomicU64,
    /// Sum / max of backend hand-over -> video pump latency, microseconds.
    pub latency_us_sum: AtomicU64,
    pub latency_us_max: AtomicU64,
    /// Frames converted with the scalar fallback instead of libyuv.
    pub scalar_conversions: AtomicU64,
}

impl CaptureCounters {
    pub fn record_sent(&self, convert: Duration, latency: Duration, scalar: bool) {
        let c = convert.as_micros() as u64;
        let l = latency.as_micros() as u64;
        self.sent.fetch_add(1, Ordering::Relaxed);
        self.convert_us_sum.fetch_add(c, Ordering::Relaxed);
        self.convert_us_max.fetch_max(c, Ordering::Relaxed);
        self.latency_us_sum.fetch_add(l, Ordering::Relaxed);
        self.latency_us_max.fetch_max(l, Ordering::Relaxed);
        if scalar {
            self.scalar_conversions.fetch_add(1, Ordering::Relaxed);
        }
    }

    /// Reads and resets all counters, returning rates over `elapsed`.
    pub fn take_report(&self, elapsed: Duration) -> CaptureReport {
        let take = |a: &AtomicU64| a.swap(0, Ordering::Relaxed);
        let delivered = take(&self.delivered);
        let paced_out = take(&self.paced_out);
        let stale_dropped = take(&self.stale_dropped);
        let sent = take(&self.sent);
        let channel_full = take(&self.channel_full);
        let convert_sum = take(&self.convert_us_sum);
        let convert_max = take(&self.convert_us_max);
        let latency_sum = take(&self.latency_us_sum);
        let latency_max = take(&self.latency_us_max);
        let scalar = take(&self.scalar_conversions);
        let secs = elapsed.as_secs_f64().max(1e-3);
        let avg_ms = |sum: u64| {
            if sent == 0 {
                0.0
            } else {
                sum as f64 / sent as f64 / 1000.0
            }
        };
        let admitted = delivered.saturating_sub(paced_out);
        CaptureReport {
            source_fps: delivered as f64 / secs,
            sent_fps: sent as f64 / secs,
            paced_out,
            stale_dropped,
            channel_full,
            convert_ms_avg: avg_ms(convert_sum),
            convert_ms_max: convert_max as f64 / 1000.0,
            latency_ms_avg: avg_ms(latency_sum),
            latency_ms_max: latency_max as f64 / 1000.0,
            scalar_conversions: scalar,
            // More than 10 % of the admitted frames lost to a slow converter or pump.
            converter_overloaded: admitted > 0
                && (stale_dropped + channel_full) * 10 > admitted,
        }
    }
}

/// One `native capture stats` interval.
#[derive(Debug, Clone, PartialEq)]
pub struct CaptureReport {
    pub source_fps: f64,
    pub sent_fps: f64,
    pub paced_out: u64,
    pub stale_dropped: u64,
    pub channel_full: u64,
    pub convert_ms_avg: f64,
    pub convert_ms_max: f64,
    pub latency_ms_avg: f64,
    pub latency_ms_max: f64,
    pub scalar_conversions: u64,
    pub converter_overloaded: bool,
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    fn admitted_over(fps: u32, source_hz: f64, jitter_us: i64, seconds: u32) -> u32 {
        let mut pacer = FramePacer::new(fps);
        let start = Instant::now();
        let period_us = 1_000_000.0 / source_hz;
        let total = (source_hz * f64::from(seconds)) as u32;
        (0..total)
            .filter(|i| {
                let j = if i % 2 == 0 { jitter_us } else { -jitter_us };
                let t_us = (f64::from(*i) * period_us) as i64 + j + 10_000;
                pacer.admit(start + Duration::from_micros(t_us.max(0) as u64))
            })
            .count() as u32
    }

    #[test]
    fn pacer_caps_high_refresh_sources_to_target_fps() {
        let n = admitted_over(60, 144.0, 0, 10);
        assert!((570..=610).contains(&n), "admitted {n} of 1440 at 144 Hz for 60 fps");
        let n = admitted_over(30, 60.0, 0, 10);
        assert!((295..=305).contains(&n), "admitted {n} of 600 at 60 Hz for 30 fps");
    }

    /// A source between 1x and 2x the target (a game at 40–55 fps shared at 30, or a 90 Hz
    /// Steam Deck OLED shared at 60) must reach the target. The Linux capture used a plain
    /// "minimum interval since the last kept frame" up to 2.6.1, which keeps every other
    /// frame there: 50 fps -> 25, 90 Hz -> 45.
    #[test]
    fn pacer_reaches_the_target_from_sources_below_twice_its_rate() {
        for (source_hz, fps) in [(40.0, 30), (45.0, 30), (50.0, 30), (55.0, 30), (90.0, 60)] {
            let n = admitted_over(fps, source_hz, 0, 10);
            let want = fps * 10;
            assert!(
                n + 5 >= want && n <= want + 5,
                "admitted {n} frames in 10 s from {source_hz} Hz for {fps} fps"
            );
            let jittery = admitted_over(fps, source_hz, 2_000, 10);
            assert!(jittery + 10 >= want, "jittery {source_hz} Hz for {fps} fps: {jittery}");
        }
    }

    #[test]
    fn pacer_keeps_every_frame_of_a_jittery_source_at_the_target_rate() {
        let n = admitted_over(60, 60.0, 1_500, 10);
        assert!(n >= 590, "admitted only {n} of 600 jittery 60 Hz frames");
    }

    #[test]
    fn pacer_does_not_burst_after_a_gap() {
        let mut pacer = FramePacer::new(60);
        let t0 = Instant::now();
        assert!(pacer.admit(t0));
        let later = t0 + Duration::from_secs(2);
        assert!(pacer.admit(later));
        // A frame 1 ms after the resync must wait for the next slot.
        assert!(!pacer.admit(later + Duration::from_millis(1)));
        assert!(pacer.admit(later + Duration::from_millis(17)));
    }

    #[test]
    fn latest_slot_keeps_only_the_newest_item() {
        let slot = LatestSlot::new();
        assert!(!slot.put(1));
        assert!(slot.put(2));
        assert!(slot.put(3));
        assert_eq!(slot.take(Duration::from_millis(1)), Some(3));
        assert_eq!(slot.take(Duration::from_millis(1)), None);
    }

    #[test]
    fn latest_slot_wakes_a_waiting_consumer_and_closes() {
        let slot = Arc::new(LatestSlot::new());
        let producer = Arc::clone(&slot);
        let handle = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            producer.put(7u32);
        });
        assert_eq!(slot.take(Duration::from_secs(5)), Some(7));
        handle.join().unwrap();

        let closer = Arc::clone(&slot);
        let start = Instant::now();
        let handle = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            closer.close();
        });
        assert_eq!(slot.take(Duration::from_secs(5)), None);
        assert!(start.elapsed() < Duration::from_secs(4));
        assert!(slot.is_closed());
        assert!(!slot.put(8));
        handle.join().unwrap();
    }

    #[test]
    fn monotonic_timestamps_are_ordered_and_track_instant_deltas() {
        let t0 = Instant::now();
        let a = monotonic_timestamp_us(t0);
        let b = monotonic_timestamp_us(t0 + Duration::from_millis(16));
        // Each side truncates to whole microseconds independently.
        assert!((15_999..=16_001).contains(&(b - a)), "delta {}", b - a);
        let wall = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_micros() as u64;
        assert!(a.abs_diff(wall) < 5_000_000, "anchored to the wall clock");
    }

    #[test]
    fn report_computes_rates_and_flags_an_overloaded_converter() {
        let c = CaptureCounters::default();
        c.delivered.store(600, Ordering::Relaxed);
        c.paced_out.store(300, Ordering::Relaxed);
        c.stale_dropped.store(100, Ordering::Relaxed);
        for _ in 0..200 {
            c.record_sent(Duration::from_millis(20), Duration::from_millis(25), false);
        }
        let r = c.take_report(Duration::from_secs(5));
        assert_eq!(r.source_fps, 120.0);
        assert_eq!(r.sent_fps, 40.0);
        assert!((r.convert_ms_avg - 20.0).abs() < 1e-9);
        assert!((r.latency_ms_max - 25.0).abs() < 1e-9);
        assert!(r.converter_overloaded);
        // Counters were reset.
        let r = c.take_report(Duration::from_secs(5));
        assert_eq!((r.sent_fps, r.converter_overloaded), (0.0, false));
    }
}
