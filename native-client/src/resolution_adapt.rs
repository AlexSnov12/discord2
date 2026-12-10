//! Lowers the resolution of a *motion* screen share (games, video) when the measured upload
//! cannot carry it, and raises it back when it can (2.5.1).
//!
//! The hardware H.264 encoder (Constrained Baseline) needs roughly 0.05–0.1 bits per pixel per
//! frame to avoid blocks. A real test at 1080p60 / 5 Mbps (0.04 bpp) was fluid but full of
//! blocks in dark scenes, and WebRTC's own quality scaler cannot help here: it is disabled for
//! simulcast tracks with multiple active layers (ours: full + optional 720p mid + 360p low).
//! So every stats interval (`screen_stats.rs`, 5 s) this compares the bitrate the top layer
//! can get — `min(bandwidth estimate − other tracks, configured max)` — with what each step of
//! the ladder (configured height → 1080p → 720p → 540p) needs, with hysteresis:
//!
//! * down when the budget stays below [`BPP_DOWN`] for [`DOWN_AFTER`] intervals (10 s), but
//!   never during the first [`WARMUP`] intervals (20 s): the bandwidth estimate starts low
//!   (start bitrate ~1 Mbps) and needs that long to ramp up, so judging it then dropped a good
//!   connection to 540p at every start;
//! * up when it stays above [`BPP_UP`] (or ~the configured max) for [`UP_AFTER`] intervals
//!   (15 s), never sooner than [`MIN_HOLD`] intervals after the last change.
//!
//! The new height goes to [`crate::capture::ResolutionCap`]; the capture converter scales
//! the next frame and WebRTC reconfigures the encoder (one keyframe). Text/UI shares
//! ("detail") keep their resolution and are not adapted.
//!
//! ## Simulcast lower layers while adapted (E7)
//!
//! `livekit` (`vendor/livekit`) keeps `LocalVideoTrack::transceiver()` crate-private and
//! exposes neither live `RtpSender::set_parameters` updates nor SFU `VideoLayer` dimension
//! re-signaling, so `scale_resolution_down_by` remains fixed at the initial publication ratio
//! (`configured_height / preset_height`). For a 1080p share with 720p (`1.5×`) and 360p
//! (`3.0×`) lower layers, adapting to 720p makes those layers encode at 480p and 240p
//! (and 360p / 180p at 540p), while the SFU continues advertising the initial layer
//! dimensions (`1080 / 720 / 360`). To prevent hardware H.264 encoders from choking on tiny
//! micro-layers on 1440p/4K shares, [`ResolutionAdapter::with_simulcast`] drops ladder steps
//! that would shrink the lowest layer below [`MIN_LOW_LAYER_HEIGHT`] (180 px).

/// Bits per pixel per frame below which the current step is too expensive.
pub const BPP_DOWN: f64 = 0.045;
/// Bits per pixel per frame the next step up needs before we go back to it.
pub const BPP_UP: f64 = 0.065;
/// Bandwidth reserved for audio tracks (microphone + system audio).
pub const AUDIO_RESERVED_BPS: f64 = 200_000.0;
/// Default bandwidth reserved for the other published tracks (360p preview layer, system audio,
/// mic) when no explicit simulcast lower-layer budget is supplied via
/// [`ResolutionAdapter::with_simulcast`].
pub const RESERVED_BPS: f64 = 700_000.0;
/// Lowest acceptable height (px) for the lowest simulcast layer under a fixed
/// `scale_resolution_down_by` (E7). Keeps hardware H.264 encoders well above minimum coded
/// dimensions (typically 128–160 px).
pub const MIN_LOW_LAYER_HEIGHT: u32 = 180;
pub const DOWN_AFTER: u32 = 2;
pub const UP_AFTER: u32 = 3;
pub const MIN_HOLD: u32 = 6;
/// Intervals after the share starts during which the resolution is never lowered.
pub const WARMUP: u32 = 4;
/// Candidate steps below the configured height: below 540p the share keeps 540p and lets
/// the bitrate fall.
const LADDER: [u32; 3] = [1080, 720, 540];

#[derive(Debug, Clone)]
pub struct ResolutionAdapter {
    fps: u32,
    max_bitrate_bps: f64,
    reserved_bps: f64,
    /// Heights from the configured one down, e.g. `[1080, 720, 540]`.
    steps: Vec<u32>,
    current: usize,
    below: u32,
    above: u32,
    since_change: u32,
    /// Stats intervals seen since the share started.
    intervals: u32,
}

/// What [`ResolutionAdapter::on_stats`] decided.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Change {
    /// New maximum height (equal to the configured height when going back to full).
    pub height: u32,
    /// `0` = remove the cap (configured resolution).
    pub cap: u32,
    pub budget_kbps: u32,
}

/// Width of a 16:9 frame of this height (the common case; only used to estimate pixels).
fn width_for(height: u32) -> u64 {
    (u64::from(height) * 16 / 9) & !1
}

pub fn required_bps(height: u32, fps: u32, bpp: f64) -> f64 {
    (width_for(height) * u64::from(height) * u64::from(fps.max(1))) as f64 * bpp
}

/// Actual encoded height of each lower simulcast layer when capture height is adapted from
/// `configured_height` to `adapted_height` while `scale_resolution_down_by` stays fixed at
/// `max(1.0, configured_height / target_height)` (E7).
pub fn effective_layer_heights(
    configured_height: u32,
    adapted_height: u32,
    target_heights: &[u32],
) -> Vec<u32> {
    if configured_height == 0 || adapted_height == 0 {
        return vec![0; target_heights.len()];
    }
    target_heights
        .iter()
        .map(|&target| {
            if target == 0 {
                return 0;
            }
            let scale = (f64::from(configured_height) / f64::from(target)).max(1.0);
            (f64::from(adapted_height) / scale).round() as u32
        })
        .collect()
}

impl ResolutionAdapter {
    /// `configured_height` = the share's max height (e.g. 1080). `None` when there is nothing
    /// to adapt (unknown size or already at or below the lowest step).
    pub fn new(configured_height: u32, fps: u32, max_bitrate_bps: u64) -> Option<Self> {
        if configured_height == 0 || configured_height <= *LADDER.last().unwrap() {
            return None;
        }
        let mut steps = vec![configured_height];
        steps.extend(LADDER.iter().copied().filter(|&h| h < configured_height));
        Some(Self {
            fps: fps.max(1),
            max_bitrate_bps: max_bitrate_bps as f64,
            reserved_bps: RESERVED_BPS,
            steps,
            current: 0,
            below: 0,
            above: 0,
            since_change: MIN_HOLD,
            intervals: 0,
        })
    }

    /// Configures the adapter for the actual simulcast layers published alongside the top
    /// layer: reserves `lower_layers_bps + AUDIO_RESERVED_BPS` (R1) and drops ladder steps
    /// that would shrink the lowest layer (`low_layer_height`) below [`MIN_LOW_LAYER_HEIGHT`]
    /// under fixed `scale_resolution_down_by` (E7). Returns `None` if no usable lower step
    /// remains.
    pub fn with_simulcast(
        mut self,
        lower_layers_bps: u64,
        low_layer_height: Option<u32>,
    ) -> Option<Self> {
        self.reserved_bps = lower_layers_bps as f64 + AUDIO_RESERVED_BPS;
        let configured = self.steps[0];
        if let Some(low_h) = low_layer_height.filter(|&h| h > 0 && h < configured) {
            self.steps.retain(|&h| {
                h == configured
                    || (u64::from(h) * u64::from(low_h)) / u64::from(configured)
                        >= u64::from(MIN_LOW_LAYER_HEIGHT)
            });
        }
        (self.steps.len() > 1).then_some(self)
    }

    pub fn current_height(&self) -> u32 {
        self.steps[self.current]
    }

    pub fn steps(&self) -> &[u32] {
        &self.steps
    }

    pub fn reserved_bps(&self) -> f64 {
        self.reserved_bps
    }

    /// Bitrate the top layer can get with this bandwidth estimate.
    pub fn budget_bps(&self, bwe_bps: f64) -> f64 {
        (bwe_bps - self.reserved_bps).max(0.0).min(self.max_bitrate_bps)
    }

    fn down_threshold(&self, height: u32) -> f64 {
        required_bps(height, self.fps, BPP_DOWN).min(self.max_bitrate_bps * 0.6)
    }

    fn up_threshold(&self, height: u32) -> f64 {
        // A configured max below the "comfortable" rate must still allow going back up.
        required_bps(height, self.fps, BPP_UP).min(self.max_bitrate_bps * 0.9)
    }

    /// Feeds one stats interval. `bwe_bps` = publisher bandwidth estimate (0 = unknown).
    pub fn on_stats(&mut self, bwe_bps: f64) -> Option<Change> {
        self.since_change = self.since_change.saturating_add(1);
        self.intervals = self.intervals.saturating_add(1);
        if !(bwe_bps.is_finite() && bwe_bps > 0.0) {
            return None;
        }
        let budget = self.budget_bps(bwe_bps);
        let height = self.current_height();

        if self.current + 1 < self.steps.len() && budget < self.down_threshold(height) {
            if self.intervals <= WARMUP {
                // Still ramping up: do not count it.
                self.below = 0;
                self.above = 0;
                return None;
            }
            self.below += 1;
            self.above = 0;
            if self.below >= DOWN_AFTER {
                return Some(self.switch_to(self.current + 1, budget));
            }
            return None;
        }
        self.below = 0;

        if self.current > 0 && budget >= self.up_threshold(self.steps[self.current - 1]) {
            self.above += 1;
            if self.above >= UP_AFTER && self.since_change >= MIN_HOLD {
                return Some(self.switch_to(self.current - 1, budget));
            }
        } else {
            self.above = 0;
        }
        None
    }

    fn switch_to(&mut self, index: usize, budget: f64) -> Change {
        self.current = index;
        self.below = 0;
        self.above = 0;
        self.since_change = 0;
        let height = self.current_height();
        Change {
            height,
            cap: if index == 0 { 0 } else { height },
            budget_kbps: (budget / 1000.0).round() as u32,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An adapter past the start-up warm-up (fed with unknown estimates, which change nothing).
    fn warmed(height: u32, fps: u32, max_bps: u64) -> ResolutionAdapter {
        let mut a = ResolutionAdapter::new(height, fps, max_bps).unwrap();
        for _ in 0..WARMUP {
            assert_eq!(a.on_stats(0.0), None);
        }
        a
    }

    #[test]
    fn does_not_go_down_while_the_estimate_ramps_up() {
        // Real start: the estimate climbs from ~1 Mbps for ~20 s, then is fine.
        let mut a = ResolutionAdapter::new(1080, 60, 8_000_000).unwrap();
        for bwe in [800_000.0, 1_500_000.0, 3_000_000.0, 5_000_000.0] {
            assert_eq!(a.on_stats(bwe), None);
        }
        assert_eq!(a.current_height(), 1080);
        for _ in 0..10 {
            assert_eq!(a.on_stats(9_000_000.0), None);
        }
        assert_eq!(a.current_height(), 1080);
    }

    #[test]
    fn still_goes_down_after_the_warm_up_if_the_upload_stays_low() {
        let mut a = ResolutionAdapter::new(1080, 60, 8_000_000).unwrap();
        let mut changes = Vec::new();
        for i in 0..(WARMUP + DOWN_AFTER) {
            if let Some(c) = a.on_stats(3_000_000.0) {
                changes.push((i, c.height));
            }
        }
        assert_eq!(changes, [(WARMUP + DOWN_AFTER - 1, 720)]);
    }

    #[test]
    fn ladder_starts_at_the_configured_height() {
        assert_eq!(ResolutionAdapter::new(1080, 60, 8_000_000).unwrap().steps, [1080, 720, 540]);
        assert_eq!(ResolutionAdapter::new(720, 60, 6_000_000).unwrap().steps, [720, 540]);
        assert!(ResolutionAdapter::new(540, 60, 3_000_000).is_none());
        assert!(ResolutionAdapter::new(0, 60, 3_000_000).is_none());
    }

    #[test]
    fn thresholds_for_1080p60_and_720p60() {
        // 1080p60 needs ~5.5 Mbps before dropping; 720p60 ~2.5 Mbps.
        assert!((required_bps(1080, 60, BPP_DOWN) / 1e6 - 5.6).abs() < 0.1);
        assert!((required_bps(720, 60, BPP_DOWN) / 1e6 - 2.5).abs() < 0.1);
    }

    #[test]
    fn drops_to_720p_after_two_low_intervals_and_comes_back_with_hysteresis() {
        let mut a = warmed(1080, 60, 8_000_000);
        // The test case: ~5 Mbps of upload for the whole share.
        assert_eq!(a.on_stats(5_000_000.0), None);
        let change = a.on_stats(5_000_000.0).expect("drops after 10 s");
        assert_eq!(change, Change { height: 720, cap: 720, budget_kbps: 4300 });
        // 720p60 is fine at ~4.3 Mbps: stays.
        for _ in 0..10 {
            assert_eq!(a.on_stats(5_000_000.0), None);
        }
        // Bandwidth recovers: back to the configured resolution after 15 s.
        assert_eq!(a.on_stats(9_500_000.0), None);
        assert_eq!(a.on_stats(9_500_000.0), None);
        let up = a.on_stats(9_500_000.0).expect("goes back up");
        assert_eq!(up.height, 1080);
        assert_eq!(up.cap, 0, "full resolution removes the cap");
    }

    #[test]
    fn a_short_dip_does_not_change_anything() {
        let mut a = warmed(1080, 60, 8_000_000);
        assert_eq!(a.on_stats(3_000_000.0), None);
        assert_eq!(a.on_stats(9_000_000.0), None);
        assert_eq!(a.on_stats(3_000_000.0), None);
        assert_eq!(a.current_height(), 1080);
    }

    #[test]
    fn very_low_bandwidth_goes_down_to_540p_and_no_further() {
        let mut a = warmed(1080, 60, 8_000_000);
        let mut heights = Vec::new();
        for _ in 0..10 {
            if let Some(c) = a.on_stats(1_500_000.0) {
                heights.push(c.height);
            }
        }
        assert_eq!(heights, [720, 540]);
    }

    #[test]
    fn going_up_waits_for_the_minimum_hold() {
        let mut a = warmed(1080, 60, 8_000_000);
        a.on_stats(2_000_000.0);
        assert!(a.on_stats(2_000_000.0).is_some());
        // Immediately plenty of bandwidth: the 3 "above" intervals are not enough, it also
        // waits MIN_HOLD intervals since the last change.
        let mut ups = 0;
        for i in 0..MIN_HOLD {
            if a.on_stats(20_000_000.0).is_some() {
                ups += 1;
                assert!(i + 1 >= MIN_HOLD);
            }
        }
        assert_eq!(ups, 1);
        assert_eq!(a.current_height(), 1080);
    }

    #[test]
    fn configured_max_below_the_comfortable_rate_still_allows_full_resolution() {
        // 1080p60 at a user-chosen 6 Mbps: never "comfortable" (8 Mbps), but with the whole
        // 6 Mbps available it must not stay at 720p forever.
        let mut a = warmed(1080, 60, 6_000_000);
        a.on_stats(2_000_000.0);
        a.on_stats(2_000_000.0);
        assert_eq!(a.current_height(), 720);
        let mut back = false;
        for _ in 0..10 {
            back |= a.on_stats(7_000_000.0).is_some();
        }
        assert!(back);
        assert_eq!(a.current_height(), 1080);
        // ...and 6 Mbps of budget does not push it down again.
        for _ in 0..10 {
            assert_eq!(a.on_stats(7_000_000.0), None);
        }
    }

    #[test]
    fn unknown_bandwidth_is_ignored() {
        let mut a = ResolutionAdapter::new(1080, 60, 8_000_000).unwrap();
        for _ in 0..5 {
            assert_eq!(a.on_stats(0.0), None);
            assert_eq!(a.on_stats(f64::NAN), None);
        }
        assert_eq!(a.current_height(), 1080);
    }

    #[test]
    fn with_simulcast_reserves_lower_layers_and_audio_for_r1() {
        // 1080p60 (8 Mbps) + 720p30 mid (2.5 Mbps) + 360p30 low (500 kbps) + 200 kbps audio.
        let mut a = ResolutionAdapter::new(1080, 60, 8_000_000)
            .unwrap()
            .with_simulcast(3_000_000, Some(360))
            .unwrap();
        assert_eq!(a.steps(), &[1080, 720, 540]);
        assert_eq!(a.reserved_bps(), 3_200_000.0);
        for _ in 0..WARMUP {
            assert_eq!(a.on_stats(0.0), None);
        }
        // 7.5 Mbps total upload leaves only 4.3 Mbps for the 1080p top layer (< 4.8 Mbps): drops.
        assert_eq!(a.on_stats(7_500_000.0), None);
        let drop = a.on_stats(7_500_000.0).expect("drops to 720p when 3-layer budget is tight");
        assert_eq!(drop, Change { height: 720, cap: 720, budget_kbps: 4300 });

        // Hold + recover at 11 Mbps (7.8 Mbps left for the top layer >= 7.2 Mbps): back to 1080p.
        let mut recovered = None;
        for _ in 0..MIN_HOLD {
            if let Some(c) = a.on_stats(11_000_000.0) {
                recovered = Some(c);
            }
        }
        let up = recovered.expect("recovers to 1080p once upload fits all 3 layers");
        assert_eq!(up.height, 1080);
        assert_eq!(up.cap, 0);
    }

    #[test]
    fn with_simulcast_keeps_low_layer_above_minimum_height() {
        // 1080p -> 540p keeps q at 540 / 3 = 180p (allowed).
        let h1080 = ResolutionAdapter::new(1080, 60, 8_000_000)
            .unwrap()
            .with_simulcast(3_000_000, Some(360))
            .unwrap();
        assert_eq!(h1080.steps(), &[1080, 720, 540]);

        // 720p -> 540p keeps q at 540 / 2 = 270p (allowed).
        let h720 = ResolutionAdapter::new(720, 60, 6_000_000)
            .unwrap()
            .with_simulcast(500_000, Some(360))
            .unwrap();
        assert_eq!(h720.steps(), &[720, 540]);

        // 1440p -> 540p would shrink q (scale 4x) to 135p (< 180p), so it stops at 720p.
        let h1440 = ResolutionAdapter::new(1440, 60, 12_000_000)
            .unwrap()
            .with_simulcast(3_000_000, Some(360))
            .unwrap();
        assert_eq!(h1440.steps(), &[1440, 1080, 720]);

        // 2160p -> 720p would shrink q (scale 6x) to 120p (< 180p), so it stops at 1080p.
        let h2160 = ResolutionAdapter::new(2160, 60, 12_000_000)
            .unwrap()
            .with_simulcast(3_000_000, Some(360))
            .unwrap();
        assert_eq!(h2160.steps(), &[2160, 1080]);

        // When no lower step can keep q >= 180p, adaptation is disabled cleanly.
        assert!(ResolutionAdapter::new(2160, 60, 12_000_000)
            .unwrap()
            .with_simulcast(500_000, Some(180))
            .is_none());
    }

    #[test]
    fn effective_layer_heights_reflects_fixed_scale_factors() {
        assert_eq!(effective_layer_heights(1080, 1080, &[360, 720]), vec![360, 720]);
        assert_eq!(effective_layer_heights(1080, 720, &[360, 720]), vec![240, 480]);
        assert_eq!(effective_layer_heights(1080, 540, &[360, 720]), vec![180, 360]);
        assert_eq!(effective_layer_heights(1440, 720, &[360, 720]), vec![180, 360]);
        assert_eq!(effective_layer_heights(0, 720, &[360]), vec![0]);
    }
}
