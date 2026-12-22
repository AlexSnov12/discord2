//! Latency guards for capture backends that queue frames without limit.
//!
//! `scap` 0.0.8 (Windows Graphics Capture, ScreenCaptureKit) pushes **every** frame the OS
//! delivers into an unbounded `std::sync::mpsc` channel and ignores `Options::fps` on
//! Windows. When the consumer (BGRA -> I420 conversion) is slower than the compositor, the
//! queue grows forever: frames reach WebRTC seconds late and, because they are timestamped
//! when dequeued, they play back stretched ("slow motion") while memory climbs.
//!
//! Windows now uses the same pacing before readback in its WGC callback.
//! The pieces here keep capture real-time and are platform-independent so they are unit
//! tested on Linux:
//! - [`FramePacer`]: admits frames at most at the requested fps (WGC runs at the monitor
//!   refresh rate, e.g. 144 Hz, regardless of what we asked for).
//! - [`LatestSlot`]: a one-element mailbox between the capture backend and
//!   the converter. A new frame replaces an unconsumed one, so the newest frame always wins
//!   and nothing ever queues up.
//! - [`CaptureCounters`] / [`CaptureReport`]: periodic `native capture stats` log line.
//! - [`monotonic_timestamp_us`] / [`PtsClock`]: wall-clock-anchored monotonic capture
//!   timestamps, preserving compositor `pts` spacing on Linux (E5).
//! - [`OutputSizeDebouncer`]: settles live window resizes before reconfiguring the encoder (E4).
//! - [`DeliveryMetrics`] / [`DeliverySummary`]: PipeWire delivery cadence, `pts` age/jitter,
//!   upstream sequence gaps and shared-memory bandwidth telemetry (E3 measurement).

// Linux (PipeWire) uses the pacer and the counters; the mailbox is for Windows/macOS.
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

/// Maximum divergence allowed between a compositor's `pts` timeline and the local
/// monotonic receive clock before re-anchoring (handles stream discontinuities,
/// compositor clock resets, or media clocks that pause while the screen is static).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const MAX_PTS_DRIFT_US: u64 = 2_000_000;

/// Which clock produced a frame's capture timestamp.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub enum TimestampSource {
    /// Derived from the compositor's `spa_meta_header.pts` (anchored to our monotonic clock).
    Pts,
    /// Fell back to `monotonic_timestamp_us(received)` (missing, invalid, or non-advancing `pts`).
    MonotonicFallback,
}

/// Maps compositor `pts` values (nanoseconds) onto the process's monotonic microsecond
/// timeline ([`monotonic_timestamp_us`]), falling back seamlessly when `pts` is absent,
/// invalid (`<= 0`), or non-advancing.
///
/// Anchoring `pts` onto the same timeline as `monotonic_timestamp_us(received)` keeps
/// timestamps strictly ordered across fallbacks and compatible with `FrameClock`'s idle
/// repeats (which advance by real elapsed `Instant` time while the screen is static),
/// while preserving exact compositor frame spacing without dequeue/conversion jitter.
#[derive(Debug, Default)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub struct PtsClock {
    /// `(anchor_pts_ns, anchor_us)` tying the `pts` stream to `monotonic_timestamp_us`.
    anchor: Option<(i64, u64)>,
    last_pts_ns: Option<i64>,
    last_emitted_us: Option<u64>,
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
impl PtsClock {
    /// Resolves the capture timestamp (microseconds) for a frame received at `received`.
    ///
    /// `pts_ns` is `Some(pts)` when the PipeWire buffer carried a `SPA_META_Header`
    /// with `pts > 0`. `discont` is true when `SPA_META_HEADER_FLAG_DISCONT` was set.
    pub fn resolve(
        &mut self,
        pts_ns: Option<i64>,
        discont: bool,
        received: Instant,
    ) -> (u64, TimestampSource) {
        let fallback_us = monotonic_timestamp_us(received);
        self.resolve_with_fallback(pts_ns, discont, fallback_us)
    }

    fn resolve_with_fallback(
        &mut self,
        pts_ns: Option<i64>,
        discont: bool,
        fallback_us: u64,
    ) -> (u64, TimestampSource) {
        let valid_pts = pts_ns.filter(|&p| p > 0);
        let (candidate_us, source) = match valid_pts {
            Some(pts) => {
                // Reject stuck or backwards `pts` unless the producer signalled a discontinuity.
                let non_advancing = !discont && self.last_pts_ns.is_some_and(|prev| pts <= prev);
                if non_advancing {
                    (fallback_us, TimestampSource::MonotonicFallback)
                } else {
                    let mapped = if discont {
                        None
                    } else {
                        self.anchor.and_then(|(a_pts, a_us)| {
                            let delta_us = (i128::from(pts) - i128::from(a_pts)) / 1_000;
                            u64::try_from(i128::from(a_us) + delta_us).ok()
                        })
                    };
                    let ts = match mapped {
                        Some(m) if m.abs_diff(fallback_us) <= MAX_PTS_DRIFT_US => m,
                        _ => {
                            // First valid `pts`, discontinuity, or clock drift > 2 s:
                            // (re-)anchor `pts` to the monotonic receive clock.
                            self.anchor = Some((pts, fallback_us));
                            fallback_us
                        }
                    };
                    self.last_pts_ns = Some(pts);
                    (ts, TimestampSource::Pts)
                }
            }
            None => (fallback_us, TimestampSource::MonotonicFallback),
        };

        let out = match self.last_emitted_us {
            Some(last) if candidate_us <= last => last.saturating_add(1),
            _ => candidate_us,
        };
        self.last_emitted_us = Some(out);
        (out, source)
    }
}

// ---------------------------------------------------------------------------
// Output-size debouncing (E4)
// ---------------------------------------------------------------------------

/// How long a new window/source size must stay unchanged before we commit it to the
/// encoder. Dragging a window border emits dozens of intermediate sizes per second;
/// committing each one forces a VAAPI `InitEncode` + IDR across every simulcast layer.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub const RESIZE_DEBOUNCE: Duration = Duration::from_millis(500);

/// Result of [`OutputSizeDebouncer::resolve`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub enum ResizeOutcome {
    /// First frame of the session: adopted immediately.
    Initial,
    /// Output dimensions did not change (or returned to the committed size before settling).
    Unchanged,
    /// A source resize is settling; kept the previous committed dimensions for this frame.
    Deferred,
    /// Committed a new output size (either the resize settled or `ResolutionCap` changed).
    Applied,
}

/// Debounces output-dimension changes caused by live window resizes while applying
/// bandwidth-adapter [`ResolutionCap`](super::ResolutionCap) changes immediately.
#[derive(Debug, Clone)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub struct OutputSizeDebouncer {
    delay: Duration,
    current: Option<(u32, u32)>,
    last_cap: Option<(u32, u32)>,
    pending: Option<((u32, u32), Instant)>,
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
impl OutputSizeDebouncer {
    pub fn new(delay: Duration) -> Self {
        Self {
            delay,
            current: None,
            last_cap: None,
            pending: None,
        }
    }

    /// Returns the `(dst_w, dst_h)` to encode for this frame and whether a resize was
    /// deferred or applied.
    ///
    /// - `desired`: `fit_target_dimensions(src_w, src_h, cap_w, cap_h)` for the current frame.
    /// - `cap`: `(cap_w, cap_h)` from `ResolutionCap::bounds`. Changes here already have
    ///   10-30 s hysteresis in `resolution_adapt.rs` and apply immediately.
    pub fn resolve(
        &mut self,
        desired: (u32, u32),
        cap: (u32, u32),
        now: Instant,
    ) -> ((u32, u32), ResizeOutcome) {
        let Some(cur) = self.current else {
            self.current = Some(desired);
            self.last_cap = Some(cap);
            self.pending = None;
            return (desired, ResizeOutcome::Initial);
        };

        if self.last_cap != Some(cap) {
            self.last_cap = Some(cap);
            self.pending = None;
            if desired != cur {
                self.current = Some(desired);
                return (desired, ResizeOutcome::Applied);
            }
            return (cur, ResizeOutcome::Unchanged);
        }

        if desired == cur {
            self.pending = None;
            return (cur, ResizeOutcome::Unchanged);
        }

        if self.delay.is_zero() {
            self.current = Some(desired);
            self.pending = None;
            return (desired, ResizeOutcome::Applied);
        }

        match self.pending {
            Some((pend, since)) if pend == desired => {
                if now.saturating_duration_since(since) >= self.delay {
                    self.current = Some(desired);
                    self.pending = None;
                    (desired, ResizeOutcome::Applied)
                } else {
                    (cur, ResizeOutcome::Deferred)
                }
            }
            _ => {
                self.pending = Some((desired, now));
                (cur, ResizeOutcome::Deferred)
            }
        }
    }
}

impl Default for OutputSizeDebouncer {
    fn default() -> Self {
        Self::new(RESIZE_DEBOUNCE)
    }
}

// ---------------------------------------------------------------------------
// Frame pacing
// ---------------------------------------------------------------------------

/// Admits frames at (at most) a target frame rate.
#[derive(Debug, Clone)]
pub struct FramePacer {
    fps: u32,
    interval: Duration,
    slack: Duration,
    next_due: Option<Instant>,
}

impl FramePacer {
    pub fn new(fps: u32) -> Self {
        let fps = fps.max(1);
        let interval = Duration::from_secs_f64(1.0 / f64::from(fps));
        Self {
            fps,
            interval,
            // Compositor timing jitters by a millisecond or two; without slack a 60 Hz
            // source paced to 60 fps would lose every other frame.
            slack: interval / 4,
            next_due: None,
        }
    }

    /// Changes the target rate (the live fps cap, N5). Cheap when unchanged, so the
    /// capture calls it before every `admit`. The schedule continues from the last
    /// admitted frame.
    pub fn set_fps(&mut self, fps: u32) {
        let fps = fps.max(1);
        if fps == self.fps {
            return;
        }
        let old = self.interval;
        let next = Self::new(fps);
        self.fps = fps;
        self.interval = next.interval;
        self.slack = next.slack;
        if let Some(due) = self.next_due.as_mut() {
            // `due` was last admitted + old interval.
            *due = *due - old + self.interval;
        }
    }

    pub fn fps(&self) -> u32 {
        self.fps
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
    /// Sum / max of CPU frame preparation time, microseconds.
    pub convert_us_sum: AtomicU64,
    pub convert_us_max: AtomicU64,
    /// Sum / max of backend hand-over -> video pump latency, microseconds.
    pub latency_us_sum: AtomicU64,
    pub latency_us_max: AtomicU64,
    /// Frames converted with the scalar fallback instead of libyuv.
    pub scalar_conversions: AtomicU64,
    #[cfg(target_os = "windows")]
    pub readbacks: AtomicU64,
    #[cfg(target_os = "windows")]
    pub readback_bytes: AtomicU64,
    #[cfg(target_os = "windows")]
    pub readback_us: AtomicU64,
    #[cfg(target_os = "windows")]
    pub staging_allocations: AtomicU64,
    #[cfg(target_os = "windows")]
    pub gpu_readbacks: AtomicU64,
    #[cfg(target_os = "windows")]
    pub dxgi_frames: AtomicU64,
    #[cfg(target_os = "windows")]
    pub dxgi_pool_full: AtomicU64,
}

impl CaptureCounters {
    #[cfg(target_os = "windows")]
    pub fn record_readback(&self, bytes: usize, elapsed: Duration, recreated: bool) {
        self.readbacks.fetch_add(1, Ordering::Relaxed);
        self.readback_bytes.fetch_add(bytes as u64, Ordering::Relaxed);
        self.readback_us.fetch_add(elapsed.as_micros() as u64, Ordering::Relaxed);
        if recreated {
            self.staging_allocations.fetch_add(1, Ordering::Relaxed);
        }
    }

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
        #[cfg(target_os = "windows")]
        let readbacks = take(&self.readbacks);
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
            #[cfg(target_os = "windows")]
            readback_fps: readbacks as f64 / secs,
            #[cfg(target_os = "windows")]
            readback_mib_s: take(&self.readback_bytes) as f64 / secs / 1_048_576.0,
            #[cfg(target_os = "windows")]
            readback_ms_avg: take(&self.readback_us) as f64 / readbacks.max(1) as f64 / 1000.0,
            #[cfg(target_os = "windows")]
            staging_allocations: take(&self.staging_allocations),
            #[cfg(target_os = "windows")]
            gpu_readback_fps: take(&self.gpu_readbacks) as f64 / secs,
            #[cfg(target_os = "windows")]
            dxgi_fps: take(&self.dxgi_frames) as f64 / secs,
            #[cfg(target_os = "windows")]
            dxgi_pool_full: take(&self.dxgi_pool_full),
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
    #[cfg(target_os = "windows")]
    pub readback_fps: f64,
    #[cfg(target_os = "windows")]
    pub readback_mib_s: f64,
    #[cfg(target_os = "windows")]
    pub readback_ms_avg: f64,
    #[cfg(target_os = "windows")]
    pub staging_allocations: u64,
    #[cfg(target_os = "windows")]
    pub gpu_readback_fps: f64,
    #[cfg(target_os = "windows")]
    pub dxgi_fps: f64,
    #[cfg(target_os = "windows")]
    pub dxgi_pool_full: u64,
    pub converter_overloaded: bool,
}

/// Cap on per-interval sample vectors so even very high refresh rates stay bounded in memory
/// (~16 KB per vector; reused across intervals with no steady-state allocations).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const MAX_METRIC_SAMPLES: usize = 4096;

/// Upper bound for `CLOCK_MONOTONIC - pts` (1 s) to treat `pts` as sharing `CLOCK_MONOTONIC`.
/// Producers using `CLOCK_REALTIME` or stream-relative `pts` fall outside this range and are
/// omitted from `pts_age_ms` instead of reporting bogus latencies.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const MAX_PTS_AGE_NS: i64 = 1_000_000_000;

/// Maximum per-frame `spa_meta_header.seq` jump counted as upstream drops (guards against
/// unannounced counter resets without `SPA_META_HEADER_FLAG_DISCONT`).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const MAX_SEQ_GAP_PER_FRAME: u64 = 10_000;

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn stats_from_us(samples: &mut Vec<u32>) -> (f64, f64, f64) {
    if samples.is_empty() {
        return (0.0, 0.0, 0.0);
    }
    samples.sort_unstable();
    let n = samples.len();
    let p50 = f64::from(samples[(n * 50).div_ceil(100).saturating_sub(1).min(n - 1)]) / 1000.0;
    let p95 = f64::from(samples[(n * 95).div_ceil(100).saturating_sub(1).min(n - 1)]) / 1000.0;
    let max = f64::from(samples[n - 1]) / 1000.0;
    samples.clear();
    (p50, p95, max)
}

/// Single-thread delivery & MemFd-cost telemetry for the Linux PipeWire capture (E3).
///
/// Separates a slow source (e.g. a game running at 45 fps) from compositor GPU->CPU
/// readback stalls (`MemFd`) by tracking:
/// - inter-arrival intervals (`deliver_ms` p50/p95/max and `slow_gaps` during active motion);
/// - compositor `pts` -> `on_process` latency (`pts_age_ms`) and arrival-vs-`pts` jitter;
/// - upstream drops visible in `spa_meta_header.seq` (`seq_gaps`);
/// - raw RGB shared-memory throughput (`bw_mbs`), capture-thread busy % and conversion p95.
#[derive(Debug)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub struct DeliveryMetrics {
    slow_gap_min_us: u32,
    idle_gap_max_us: u32,
    prev_delivered_at: Option<Instant>,
    prev_pts: Option<(i64, Instant)>,
    prev_seq: Option<u64>,
    deliver_us: Vec<u32>,
    convert_us: Vec<u32>,
    pts_age_us: Vec<u32>,
    pts_age_samples: u64,
    pts_age_us_sum: u64,
    pts_jitter_samples: u64,
    pts_jitter_us_sum: u64,
    pts_jitter_us_max: u32,
    slow_gaps: u64,
    seq_gaps: u64,
    delivered_bytes: u64,
    process_us_sum: u64,
    pts_used: u64,
    pts_fallback: u64,
    resizes_applied: u64,
    resizes_deferred: u64,
}

/// Per-interval summary emitted by [`DeliveryMetrics::take_summary`].
#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub struct DeliverySummary {
    pub deliver_ms_p50: f64,
    pub deliver_ms_p95: f64,
    pub deliver_ms_max: f64,
    pub convert_ms_p95: f64,
    pub pts_age_samples: u64,
    pub pts_age_ms_avg: f64,
    pub pts_age_ms_p95: f64,
    pub pts_age_ms_max: f64,
    pub pts_jitter_samples: u64,
    pub pts_jitter_ms_avg: f64,
    pub pts_jitter_ms_max: f64,
    pub slow_gaps: u64,
    pub seq_gaps: u64,
    pub bw_mbs: f64,
    pub capture_busy_pct: f64,
    pub pts_used: u64,
    pub pts_fallback: u64,
    pub resizes_applied: u64,
    pub resizes_deferred: u64,
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
impl DeliveryMetrics {
    pub fn new(target_fps: u32) -> Self {
        let target_period_us = 1_000_000u32 / target_fps.max(1);
        let slow_gap_min_us = target_period_us.saturating_add(target_period_us / 2);
        let idle_gap_max_us = target_period_us.saturating_mul(10).max(250_000);
        Self {
            slow_gap_min_us,
            idle_gap_max_us,
            prev_delivered_at: None,
            prev_pts: None,
            prev_seq: None,
            deliver_us: Vec::with_capacity(512),
            convert_us: Vec::with_capacity(512),
            pts_age_us: Vec::with_capacity(512),
            pts_age_samples: 0,
            pts_age_us_sum: 0,
            pts_jitter_samples: 0,
            pts_jitter_us_sum: 0,
            pts_jitter_us_max: 0,
            slow_gaps: 0,
            seq_gaps: 0,
            delivered_bytes: 0,
            process_us_sum: 0,
            pts_used: 0,
            pts_fallback: 0,
            resizes_applied: 0,
            resizes_deferred: 0,
        }
    }

    /// Records every frame delivered by PipeWire (before pacing).
    pub fn record_delivery(
        &mut self,
        at: Instant,
        frame_bytes: u64,
        pts_ns: Option<i64>,
        mono_now_ns: Option<i64>,
        seq: Option<u64>,
        discont: bool,
    ) {
        self.delivered_bytes = self.delivered_bytes.saturating_add(frame_bytes);

        if let Some(prev_at) = self.prev_delivered_at {
            let gap_us = at
                .saturating_duration_since(prev_at)
                .as_micros()
                .min(u128::from(u32::MAX)) as u32;
            if self.deliver_us.len() < MAX_METRIC_SAMPLES {
                self.deliver_us.push(gap_us);
            }
            if gap_us > self.slow_gap_min_us && gap_us <= self.idle_gap_max_us {
                self.slow_gaps += 1;
            }
        }
        self.prev_delivered_at = Some(at);

        let valid_pts = pts_ns.filter(|&p| p > 0);
        if let Some(pts) = valid_pts {
            if let Some(mono) = mono_now_ns {
                let age_ns = i128::from(mono) - i128::from(pts);
                if (0..=i128::from(MAX_PTS_AGE_NS)).contains(&age_ns) {
                    let age_us = (age_ns / 1_000) as u32;
                    self.pts_age_samples += 1;
                    self.pts_age_us_sum = self.pts_age_us_sum.saturating_add(u64::from(age_us));
                    if self.pts_age_us.len() < MAX_METRIC_SAMPLES {
                        self.pts_age_us.push(age_us);
                    }
                }
            }
            if !discont {
                if let Some((prev_pts, prev_at)) = self.prev_pts {
                    let pts_delta_ns = i128::from(pts) - i128::from(prev_pts);
                    if pts_delta_ns > 0 {
                        let pts_delta_us = pts_delta_ns / 1_000;
                        let recv_delta_us =
                            at.saturating_duration_since(prev_at).as_micros() as i128;
                        let idle_max = i128::from(self.idle_gap_max_us);
                        if pts_delta_us > 0 && pts_delta_us <= idle_max && recv_delta_us <= idle_max
                        {
                            let jitter_us = (recv_delta_us - pts_delta_us)
                                .unsigned_abs()
                                .min(u128::from(u32::MAX))
                                as u32;
                            self.pts_jitter_samples += 1;
                            self.pts_jitter_us_sum =
                                self.pts_jitter_us_sum.saturating_add(u64::from(jitter_us));
                            self.pts_jitter_us_max = self.pts_jitter_us_max.max(jitter_us);
                        }
                    }
                }
            }
            self.prev_pts = Some((pts, at));
        } else if discont {
            self.prev_pts = None;
        }

        if let Some(s) = seq {
            if !discont {
                if let Some(prev) = self.prev_seq {
                    if s > prev.saturating_add(1) {
                        let missed = s - prev - 1;
                        if missed <= MAX_SEQ_GAP_PER_FRAME {
                            self.seq_gaps = self.seq_gaps.saturating_add(missed);
                        }
                    }
                }
            }
            self.prev_seq = Some(s);
        } else if discont {
            self.prev_seq = None;
        }
    }

    /// Records conversion cost and timestamp source for each admitted frame we processed.
    pub fn record_processed_frame(
        &mut self,
        convert: Duration,
        process_total: Duration,
        ts_source: TimestampSource,
    ) {
        let conv_us = convert.as_micros().min(u128::from(u32::MAX)) as u32;
        if self.convert_us.len() < MAX_METRIC_SAMPLES {
            self.convert_us.push(conv_us);
        }
        self.process_us_sum = self
            .process_us_sum
            .saturating_add(process_total.as_micros() as u64);
        match ts_source {
            TimestampSource::Pts => self.pts_used += 1,
            TimestampSource::MonotonicFallback => self.pts_fallback += 1,
        }
    }

    /// Records whether a frame's output resize was applied or deferred by [`OutputSizeDebouncer`].
    pub fn record_resize(&mut self, outcome: ResizeOutcome) {
        match outcome {
            ResizeOutcome::Applied => self.resizes_applied += 1,
            ResizeOutcome::Deferred => self.resizes_deferred += 1,
            ResizeOutcome::Initial | ResizeOutcome::Unchanged => {}
        }
    }

    /// Summarises and resets per-interval accumulators, keeping inter-frame continuity
    /// (`prev_delivered_at`, `prev_pts`, `prev_seq`) across window boundaries.
    pub fn take_summary(&mut self, elapsed: Duration) -> DeliverySummary {
        let secs = elapsed.as_secs_f64().max(1e-3);
        let (deliver_ms_p50, deliver_ms_p95, deliver_ms_max) =
            stats_from_us(&mut self.deliver_us);
        let (_, convert_ms_p95, _) = stats_from_us(&mut self.convert_us);
        let (_, pts_age_ms_p95, pts_age_ms_max) = stats_from_us(&mut self.pts_age_us);
        let pts_age_samples = std::mem::take(&mut self.pts_age_samples);
        let pts_age_us_sum = std::mem::take(&mut self.pts_age_us_sum);
        let pts_age_ms_avg = if pts_age_samples == 0 {
            0.0
        } else {
            pts_age_us_sum as f64 / pts_age_samples as f64 / 1000.0
        };
        let pts_jitter_samples = std::mem::take(&mut self.pts_jitter_samples);
        let pts_jitter_us_sum = std::mem::take(&mut self.pts_jitter_us_sum);
        let pts_jitter_us_max = std::mem::take(&mut self.pts_jitter_us_max);
        let pts_jitter_ms_avg = if pts_jitter_samples == 0 {
            0.0
        } else {
            pts_jitter_us_sum as f64 / pts_jitter_samples as f64 / 1000.0
        };
        let delivered_bytes = std::mem::take(&mut self.delivered_bytes);
        let process_us_sum = std::mem::take(&mut self.process_us_sum);

        DeliverySummary {
            deliver_ms_p50,
            deliver_ms_p95,
            deliver_ms_max,
            convert_ms_p95,
            pts_age_samples,
            pts_age_ms_avg,
            pts_age_ms_p95,
            pts_age_ms_max,
            pts_jitter_samples,
            pts_jitter_ms_avg,
            pts_jitter_ms_max: f64::from(pts_jitter_us_max) / 1000.0,
            slow_gaps: std::mem::take(&mut self.slow_gaps),
            seq_gaps: std::mem::take(&mut self.seq_gaps),
            bw_mbs: delivered_bytes as f64 / secs / 1_000_000.0,
            capture_busy_pct: (process_us_sum as f64 / (secs * 1_000_000.0)) * 100.0,
            pts_used: std::mem::take(&mut self.pts_used),
            pts_fallback: std::mem::take(&mut self.pts_fallback),
            resizes_applied: std::mem::take(&mut self.resizes_applied),
            resizes_deferred: std::mem::take(&mut self.resizes_deferred),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn pacer_follows_a_live_fps_cap() {
        let mut pacer = FramePacer::new(60);
        let start = Instant::now();
        let period = Duration::from_micros(1_000_000 / 144);
        let mut admitted = [0u32; 3];
        for i in 0..144u32 * 3 {
            let second = (i / 144) as usize;
            // 60 → 30 (encoder fallback) → back to 60.
            pacer.set_fps(if second == 1 { 30 } else { 60 });
            if pacer.admit(start + period * i) {
                admitted[second] += 1;
            }
        }
        assert!((58..=61).contains(&admitted[0]), "{admitted:?}");
        assert!((29..=31).contains(&admitted[1]), "{admitted:?}");
        assert!((58..=61).contains(&admitted[2]), "{admitted:?}");
        assert_eq!(pacer.fps(), 60);
    }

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

    #[cfg(target_os = "windows")]
    #[test]
    fn report_measures_successful_readbacks_and_staging_reuse() {
        let counters = CaptureCounters::default();
        counters.record_readback(1_048_576, Duration::from_millis(2), true);
        counters.record_readback(1_048_576, Duration::from_millis(4), false);
        counters.gpu_readbacks.store(1, Ordering::Relaxed);
        let report = counters.take_report(Duration::from_secs(2));
        assert_eq!(report.readback_fps, 1.0);
        assert_eq!(report.readback_mib_s, 1.0);
        assert_eq!(report.readback_ms_avg, 3.0);
        assert_eq!(report.staging_allocations, 1);
        assert_eq!(report.gpu_readback_fps, 0.5);
        let report = counters.take_report(Duration::from_secs(2));
        assert_eq!(report.readback_fps, 0.0);
        assert_eq!(report.readback_mib_s, 0.0);
        assert_eq!(report.staging_allocations, 0);
        assert_eq!(report.gpu_readback_fps, 0.0);
    }

    #[test]
    fn pts_clock_tracks_compositor_spacing_despite_receive_jitter() {
        let mut clock = PtsClock::default();
        let base_pts = 50_000_000_000i64; // 50 s in ns
        let base_wall = 1_700_000_000_000_000u64;

        // Frame 0 arrives 5 ms late; frames 1 and 2 have 0 ms and +12 ms receive jitter,
        // yet the emitted timestamps must keep the compositor's exact 16.667 ms cadence.
        let (t0, s0) = clock.resolve_with_fallback(Some(base_pts), false, base_wall + 5_000);
        let (t1, s1) =
            clock.resolve_with_fallback(Some(base_pts + 16_666_667), false, base_wall + 16_667);
        let (t2, s2) =
            clock.resolve_with_fallback(Some(base_pts + 33_333_333), false, base_wall + 45_333);

        assert_eq!((s0, s1, s2), (TimestampSource::Pts, TimestampSource::Pts, TimestampSource::Pts));
        assert_eq!(t1 - t0, 16_666);
        assert_eq!(t2 - t1, 16_667);
    }

    #[test]
    fn pts_clock_falls_back_on_missing_invalid_or_stuck_pts() {
        let mut clock = PtsClock::default();
        let w = 1_700_000_000_000_000u64;

        let (t0, s0) = clock.resolve_with_fallback(None, false, w);
        let (t1, s1) = clock.resolve_with_fallback(Some(0), false, w + 16_000);
        let (t2, s2) = clock.resolve_with_fallback(Some(i64::MIN), false, w + 32_000);
        let (t3, s3) = clock.resolve_with_fallback(Some(-1), false, w + 48_000);
        assert_eq!(
            [s0, s1, s2, s3],
            [TimestampSource::MonotonicFallback; 4]
        );
        assert!(t0 < t1 && t1 < t2 && t2 < t3);

        // First positive pts anchors; a repeated identical pts falls back cleanly.
        let (t4, s4) = clock.resolve_with_fallback(Some(9_000_000_000), false, w + 64_000);
        let (t5, s5) = clock.resolve_with_fallback(Some(9_000_000_000), false, w + 80_000);
        let (t6, s6) = clock.resolve_with_fallback(Some(8_000_000_000), false, w + 96_000);
        assert_eq!(s4, TimestampSource::Pts);
        assert_eq!(s5, TimestampSource::MonotonicFallback);
        assert_eq!(s6, TimestampSource::MonotonicFallback);
        assert!(t3 < t4 && t4 < t5 && t5 < t6);
    }

    #[test]
    fn pts_clock_reanchors_on_discontinuity_and_large_drift_without_going_backwards() {
        let mut clock = PtsClock::default();
        let w = 1_700_000_000_000_000u64;

        let (t0, _) = clock.resolve_with_fallback(Some(100_000_000_000), false, w);
        // Discontinuity resets pts to a lower positive value: must re-anchor and advance.
        let (t1, s1) = clock.resolve_with_fallback(Some(1_000_000_000), true, w + 20_000);
        assert_eq!(s1, TimestampSource::Pts);
        assert_eq!(t1, w + 20_000);
        assert!(t1 > t0);

        // Subsequent frame tracks the new anchor accurately.
        let (t2, s2) =
            clock.resolve_with_fallback(Some(1_016_667_000), false, w + 36_667);
        assert_eq!(s2, TimestampSource::Pts);
        assert_eq!(t2 - t1, 16_667);

        // Pausing media clock: wall time jumps 10 s while pts only moved 16 ms (> 2 s drift).
        let (t3, s3) =
            clock.resolve_with_fallback(Some(1_033_334_000), false, w + 10_036_667);
        assert_eq!(s3, TimestampSource::Pts);
        assert_eq!(t3, w + 10_036_667);
        let (t4, s4) =
            clock.resolve_with_fallback(Some(1_050_000_000), false, w + 10_053_000);
        assert_eq!(s4, TimestampSource::Pts);
        assert_eq!(t4 - t3, 16_666);
    }

    #[test]
    fn pts_clock_resolve_anchors_to_monotonic_instant_clock() {
        let mut clock = PtsClock::default();
        let t0 = Instant::now();
        let p0 = 42_000_000_000i64;
        let (ts0, s0) = clock.resolve(Some(p0), false, t0);
        let (ts1, s1) =
            clock.resolve(Some(p0 + 16_667_000), false, t0 + Duration::from_millis(20));
        assert_eq!((s0, s1), (TimestampSource::Pts, TimestampSource::Pts));
        assert_eq!(ts1 - ts0, 16_667);
    }

    #[test]
    fn pts_clock_keeps_monotonic_pts_across_long_static_pause() {
        let mut clock = PtsClock::default();
        let w = 1_700_000_000_000_000u64;
        let p0 = 20_000_000_000i64;
        let (t0, _) = clock.resolve_with_fallback(Some(p0), false, w);
        // 60 s later, both CLOCK_MONOTONIC pts and wall time advanced 60 s.
        let (t1, s1) =
            clock.resolve_with_fallback(Some(p0 + 60_000_000_000), false, w + 60_000_000);
        assert_eq!(s1, TimestampSource::Pts);
        assert_eq!(t1 - t0, 60_000_000);
    }

    #[test]
    fn size_debouncer_adopts_initial_size_and_suppresses_rapid_drag_resizes() {
        let mut d = OutputSizeDebouncer::new(Duration::from_millis(500));
        let t0 = Instant::now();
        let cap = (1920, 1080);

        assert_eq!(d.resolve((1280, 720), cap, t0), ((1280, 720), ResizeOutcome::Initial));

        // 30 frames of continuous dragging (16 ms apart): every intermediate size is deferred.
        for i in 1..=30u32 {
            let at = t0 + Duration::from_millis(u64::from(i) * 16);
            let desired = (1280 + i * 10, 720 + i * 6);
            assert_eq!(d.resolve(desired, cap, at), ((1280, 720), ResizeOutcome::Deferred));
        }

        // Drag stops at 1600x900; still deferred until 500 ms have elapsed at that size.
        let settled_start = t0 + Duration::from_millis(500);
        assert_eq!(
            d.resolve((1600, 900), cap, settled_start),
            ((1280, 720), ResizeOutcome::Deferred)
        );
        assert_eq!(
            d.resolve((1600, 900), cap, settled_start + Duration::from_millis(499)),
            ((1280, 720), ResizeOutcome::Deferred)
        );
        assert_eq!(
            d.resolve((1600, 900), cap, settled_start + Duration::from_millis(500)),
            ((1600, 900), ResizeOutcome::Applied)
        );
        assert_eq!(
            d.resolve((1600, 900), cap, settled_start + Duration::from_millis(516)),
            ((1600, 900), ResizeOutcome::Unchanged)
        );
    }

    #[test]
    fn size_debouncer_cancels_pending_when_returning_to_committed_size() {
        let mut d = OutputSizeDebouncer::new(Duration::from_millis(500));
        let t0 = Instant::now();
        let cap = (1920, 1080);

        assert_eq!(d.resolve((1280, 720), cap, t0), ((1280, 720), ResizeOutcome::Initial));
        assert_eq!(
            d.resolve((1282, 720), cap, t0 + Duration::from_millis(100)),
            ((1280, 720), ResizeOutcome::Deferred)
        );
        // Back to committed size cancels the pending timer.
        assert_eq!(
            d.resolve((1280, 720), cap, t0 + Duration::from_millis(200)),
            ((1280, 720), ResizeOutcome::Unchanged)
        );
        // Changing again starts a fresh 500 ms timer.
        assert_eq!(
            d.resolve((1282, 720), cap, t0 + Duration::from_millis(650)),
            ((1280, 720), ResizeOutcome::Deferred)
        );
    }

    #[test]
    fn size_debouncer_applies_resolution_cap_changes_immediately() {
        let mut d = OutputSizeDebouncer::new(Duration::from_millis(500));
        let t0 = Instant::now();

        assert_eq!(
            d.resolve((1920, 1080), (1920, 1080), t0),
            ((1920, 1080), ResizeOutcome::Initial)
        );
        // Bandwidth adapter drops cap to 720p: must apply immediately without waiting 500 ms.
        assert_eq!(
            d.resolve((1280, 720), (1920, 720), t0 + Duration::from_millis(16)),
            ((1280, 720), ResizeOutcome::Applied)
        );
        // Cap change that leaves a smaller window unchanged does not report Applied.
        let mut small = OutputSizeDebouncer::new(Duration::from_millis(500));
        assert_eq!(
            small.resolve((640, 480), (1920, 1080), t0),
            ((640, 480), ResizeOutcome::Initial)
        );
        assert_eq!(
            small.resolve((640, 480), (1920, 720), t0 + Duration::from_millis(16)),
            ((640, 480), ResizeOutcome::Unchanged)
        );
    }

    #[test]
    fn delivery_metrics_computes_cadence_percentiles_slow_gaps_and_bandwidth() {
        let mut m = DeliveryMetrics::new(60);
        let t0 = Instant::now();
        let frame_bytes = 2560 * 1440 * 4u64; // 14.7456 MB per frame
        let mut t = t0;

        // 21 frames (20 intervals): 17 normal 16.7 ms steps, 2 stalled 33.4 ms steps,
        // and 1 static 1 s pause.
        m.record_delivery(t, frame_bytes, None, None, None, false);
        for i in 0..20 {
            let step = match i {
                5 | 12 => Duration::from_micros(33_400),
                19 => Duration::from_secs(1),
                _ => Duration::from_micros(16_700),
            };
            t += step;
            m.record_delivery(t, frame_bytes, None, None, None, false);
            m.record_processed_frame(
                Duration::from_micros(if i == 10 || i == 15 { 6_000 } else { 2_500 }),
                Duration::from_micros(3_000),
                TimestampSource::MonotonicFallback,
            );
        }

        let s = m.take_summary(Duration::from_secs(2));
        assert!((s.deliver_ms_p50 - 16.7).abs() < 0.05, "p50 {}", s.deliver_ms_p50);
        // p95 of 20 sorted intervals picks the 19th (33.4 ms stall), not the 1 s static pause.
        assert!((s.deliver_ms_p95 - 33.4).abs() < 0.05, "p95 {}", s.deliver_ms_p95);
        assert!((s.deliver_ms_max - 1000.0).abs() < 0.1, "max {}", s.deliver_ms_max);
        // Only the two 33.4 ms stalls count as slow gaps; the 1 s static pause is ignored.
        assert_eq!(s.slow_gaps, 2);
        assert!((s.convert_ms_p95 - 6.0).abs() < 0.05, "conv_p95 {}", s.convert_ms_p95);
        let expected_bw = (21 * frame_bytes) as f64 / 2.0 / 1_000_000.0;
        assert!((s.bw_mbs - expected_bw).abs() < 0.1);
        // 20 frames * 3 ms = 60 ms over 2000 ms = 3.0 %.
        assert!((s.capture_busy_pct - 3.0).abs() < 0.05, "busy {}", s.capture_busy_pct);
        assert_eq!((s.pts_used, s.pts_fallback), (0, 20));

        // Window counters reset after take_summary.
        let empty = m.take_summary(Duration::from_secs(5));
        assert_eq!((empty.slow_gaps, empty.pts_fallback), (0, 0));
        assert_eq!(empty.bw_mbs, 0.0);
    }

    #[test]
    fn delivery_metrics_measures_pts_age_jitter_seq_gaps_and_resizes() {
        let mut m = DeliveryMetrics::new(60);
        let t0 = Instant::now();
        let p0 = 100_000_000_000i64; // 100 s on CLOCK_MONOTONIC

        // Frame 0: age = 4 ms, seq = 10
        m.record_delivery(t0, 1000, Some(p0), Some(p0 + 4_000_000), Some(10), false);
        // Frame 1: pts +16.667 ms, arrived +20.667 ms -> age = 8 ms, jitter = 4 ms, seq = 11
        m.record_delivery(
            t0 + Duration::from_micros(20_667),
            1000,
            Some(p0 + 16_667_000),
            Some(p0 + 24_667_000),
            Some(11),
            false,
        );
        // Frame 2: seq jumped 11 -> 14 (2 frames missed upstream), age = 12 ms, jitter = 4 ms
        m.record_delivery(
            t0 + Duration::from_micros(41_334),
            1000,
            Some(p0 + 33_334_000),
            Some(p0 + 45_334_000),
            Some(14),
            false,
        );
        // Frame 3: discont resets seq 14 -> 50 (must NOT count as seq gap) and non-monotonic
        // pts outside [0..1 s] age range (must NOT skew pts_age_ms).
        m.record_delivery(
            t0 + Duration::from_micros(58_000),
            1000,
            Some(500_000_000),
            Some(p0 + 62_000_000),
            Some(50),
            true,
        );

        m.record_processed_frame(
            Duration::from_millis(2),
            Duration::from_millis(2),
            TimestampSource::Pts,
        );
        m.record_resize(ResizeOutcome::Deferred);
        m.record_resize(ResizeOutcome::Deferred);
        m.record_resize(ResizeOutcome::Applied);

        let s = m.take_summary(Duration::from_secs(5));
        assert_eq!(s.pts_age_samples, 3);
        assert!((s.pts_age_ms_avg - 8.0).abs() < 0.05, "age_avg {}", s.pts_age_ms_avg);
        assert!((s.pts_age_ms_max - 12.0).abs() < 0.05, "age_max {}", s.pts_age_ms_max);
        assert_eq!(s.pts_jitter_samples, 2);
        assert!((s.pts_jitter_ms_avg - 4.0).abs() < 0.05, "jit_avg {}", s.pts_jitter_ms_avg);
        assert!((s.pts_jitter_ms_max - 4.0).abs() < 0.05, "jit_max {}", s.pts_jitter_ms_max);
        assert_eq!(s.seq_gaps, 2);
        assert_eq!((s.pts_used, s.pts_fallback), (1, 0));
        assert_eq!((s.resizes_applied, s.resizes_deferred), (1, 2));
    }

    #[test]
    fn delivery_metrics_ignores_unset_zero_seq_and_missing_pts() {
        let mut m = DeliveryMetrics::new(60);
        let t0 = Instant::now();
        for i in 0..5u64 {
            m.record_delivery(
                t0 + Duration::from_millis(i * 16),
                1000,
                Some(0),
                Some(50_000_000_000),
                Some(0),
                false,
            );
        }
        let s = m.take_summary(Duration::from_secs(1));
        assert_eq!(s.seq_gaps, 0);
        assert_eq!(s.pts_age_samples, 0);
        assert_eq!(s.pts_jitter_samples, 0);
    }
}
