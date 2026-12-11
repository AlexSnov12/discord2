//! Voice filters of the native microphone (speech mode: 48 kHz mono, 10 ms frames).
//!
//! The capture chain is (see `CaptureProcessor` in `audio.rs`):
//!
//! ```text
//! mic → resample → APM (high-pass, AEC3, noise suppression) → input gain
//!     → [RNNoise] → high-pass 80 Hz → clarity EQ + de-esser → speech AGC → noise gate
//! ```
//!
//! Everything here is allocation-free, works on whole 10 ms frames and adds no latency
//! (no look-ahead: a frame is measured before it is processed, so the gate opens at the
//! start of the frame that carries the onset). Cost, measured by
//! `voice_filters_cost_per_frame` in release: ~11 µs per 10 ms frame with every stage on
//! (0.11 % of one core).
//!
//! * **High-pass** (2nd-order Butterworth, 80 Hz): rumble, desk thumps, plosive pops and
//!   most mains hum, without thinning deep voices. The APM high-pass only removes DC.
//! * **Clarity**: −2.5 dB around 300 Hz (boxiness of laptop and headset mics), +3 dB
//!   shelf from 3.5 kHz (presence / intelligibility through Opus) and a de-esser that
//!   pulls the band above 5 kHz down (up to −8 dB) only while sibilance dominates, so the
//!   presence boost never makes "s" sounds harsh (a dynamic high shelf from 4 kHz).
//! * **Noise gate** with hysteresis: opens 9 dB above the measured background (or when
//!   RNNoise's voice activity says speech), closes 4 dB lower after a 220 ms hold, and
//!   fades to −40 dB (not hard zero) over ~80 ms, so word endings are not chopped.
//!   Always open above −30 dBFS.

use std::sync::atomic::{AtomicU32, Ordering};

use serde::{Deserialize, Serialize};

const SAMPLE_RATE: f32 = 48_000.0;

/// User settings of the voice filters (all live; noise suppression rebuilds the APM).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct VoiceFilterSettings {
    /// WebRTC APM noise suppression (when RNNoise is off).
    pub noise_suppression: bool,
    /// 80 Hz high-pass.
    pub high_pass: bool,
    /// Automatic noise gate.
    pub gate: bool,
    /// Clarity EQ + de-esser.
    pub clarity: bool,
}

impl Default for VoiceFilterSettings {
    fn default() -> Self {
        Self {
            noise_suppression: true,
            high_pass: true,
            gate: true,
            clarity: false,
        }
    }
}

const F_NS: u32 = 1;
const F_HPF: u32 = 2;
const F_GATE: u32 = 4;
const F_CLARITY: u32 = 8;

impl VoiceFilterSettings {
    fn to_bits(self) -> u32 {
        (self.noise_suppression as u32 * F_NS)
            | (self.high_pass as u32 * F_HPF)
            | (self.gate as u32 * F_GATE)
            | (self.clarity as u32 * F_CLARITY)
    }

    fn from_bits(bits: u32) -> Self {
        Self {
            noise_suppression: bits & F_NS != 0,
            high_pass: bits & F_HPF != 0,
            gate: bits & F_GATE != 0,
            clarity: bits & F_CLARITY != 0,
        }
    }
}

/// Lock-free holder of the current settings, read by the capture callback every frame.
#[derive(Debug)]
pub struct VoiceFilterControls(AtomicU32);

impl Default for VoiceFilterControls {
    fn default() -> Self {
        Self(AtomicU32::new(VoiceFilterSettings::default().to_bits()))
    }
}

impl VoiceFilterControls {
    pub fn set(&self, settings: VoiceFilterSettings) {
        self.0.store(settings.to_bits(), Ordering::Relaxed);
    }

    pub fn get(&self) -> VoiceFilterSettings {
        VoiceFilterSettings::from_bits(self.0.load(Ordering::Relaxed))
    }
}

// ---------------------------------------------------------------------------
// Biquads (RBJ cookbook, transposed direct form II)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
struct Biquad {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
    z1: f32,
    z2: f32,
}

impl Biquad {
    fn from_coeffs(b0: f64, b1: f64, b2: f64, a0: f64, a1: f64, a2: f64) -> Self {
        Self {
            b0: (b0 / a0) as f32,
            b1: (b1 / a0) as f32,
            b2: (b2 / a0) as f32,
            a1: (a1 / a0) as f32,
            a2: (a2 / a0) as f32,
            z1: 0.0,
            z2: 0.0,
        }
    }

    fn omega(freq: f64) -> (f64, f64) {
        let w = 2.0 * std::f64::consts::PI * freq / SAMPLE_RATE as f64;
        (w.cos(), w.sin())
    }

    fn highpass(freq: f64, q: f64) -> Self {
        let (cos, sin) = Self::omega(freq);
        let alpha = sin / (2.0 * q);
        Self::from_coeffs(
            (1.0 + cos) / 2.0,
            -(1.0 + cos),
            (1.0 + cos) / 2.0,
            1.0 + alpha,
            -2.0 * cos,
            1.0 - alpha,
        )
    }

    fn peaking(freq: f64, q: f64, gain_db: f64) -> Self {
        let (cos, sin) = Self::omega(freq);
        let a = 10f64.powf(gain_db / 40.0);
        let alpha = sin / (2.0 * q);
        Self::from_coeffs(
            1.0 + alpha * a,
            -2.0 * cos,
            1.0 - alpha * a,
            1.0 + alpha / a,
            -2.0 * cos,
            1.0 - alpha / a,
        )
    }

    fn high_shelf(freq: f64, gain_db: f64) -> Self {
        let (cos, sin) = Self::omega(freq);
        let a = 10f64.powf(gain_db / 40.0);
        // Shelf slope S = 1.
        let alpha = sin / 2.0 * 2f64.sqrt();
        let sa = 2.0 * a.sqrt() * alpha;
        Self::from_coeffs(
            a * ((a + 1.0) + (a - 1.0) * cos + sa),
            -2.0 * a * ((a - 1.0) + (a + 1.0) * cos),
            a * ((a + 1.0) + (a - 1.0) * cos - sa),
            (a + 1.0) - (a - 1.0) * cos + sa,
            2.0 * ((a - 1.0) - (a + 1.0) * cos),
            (a + 1.0) - (a - 1.0) * cos - sa,
        )
    }

    #[inline]
    fn run(&mut self, x: f32) -> f32 {
        let y = self.b0 * x + self.z1;
        self.z1 = self.b1 * x - self.a1 * y + self.z2;
        self.z2 = self.b2 * x - self.a2 * y;
        y
    }

    fn reset(&mut self) {
        self.z1 = 0.0;
        self.z2 = 0.0;
    }

    /// Flushes denormals after silence (cheap insurance on x86 without FTZ).
    #[inline]
    fn flush(&mut self) {
        if self.z1.abs() < 1e-20 {
            self.z1 = 0.0;
        }
        if self.z2.abs() < 1e-20 {
            self.z2 = 0.0;
        }
    }
}

// ---------------------------------------------------------------------------
// Clarity: EQ + de-esser
// ---------------------------------------------------------------------------

/// De-esser detection band (above 5 kHz) and corner of its dynamic shelf (4 kHz, so the
/// whole sibilance band, 5-9 kHz, gets the full reduction).
const DEESS_SPLIT_HZ: f64 = 5_000.0;
const DEESS_SHELF_HZ: f64 = 4_000.0;
/// The high band must carry at least this share of the energy to count as sibilance…
const DEESS_RATIO: f32 = 0.35;
/// …and be louder than this (≈ −34 dBFS RMS).
const DEESS_MIN_RMS: f32 = 0.02;
/// Largest reduction of the high band (−8 dB).
const DEESS_MIN_GAIN: f32 = 0.4;
/// Analysis block (1 ms) and gain smoothing per block (attack fast, release ~40 ms).
const DEESS_BLOCK: usize = 48;
const DEESS_ATTACK: f32 = 0.6;
const DEESS_RELEASE: f32 = 0.025;

#[derive(Debug, Clone)]
struct Clarity {
    mud: Biquad,
    presence: Biquad,
    split_a: Biquad,
    split_b: Biquad,
    /// Dynamic high shelf at the split frequency applying the de-esser gain.
    deess: Biquad,
    deess_db: f32,
    deess_gain: f32,
}

impl Clarity {
    fn new() -> Self {
        let q = std::f64::consts::FRAC_1_SQRT_2;
        Self {
            mud: Biquad::peaking(300.0, 1.0, -2.5),
            presence: Biquad::high_shelf(3_500.0, 3.0),
            // 4th-order (two 2nd-order Butterworth) high-pass for the sibilance band.
            split_a: Biquad::highpass(DEESS_SPLIT_HZ, q),
            split_b: Biquad::highpass(DEESS_SPLIT_HZ, q),
            deess: Biquad::high_shelf(DEESS_SHELF_HZ, 0.0),
            deess_db: 0.0,
            deess_gain: 1.0,
        }
    }

    fn reset(&mut self) {
        *self = Self::new();
    }

    fn process(&mut self, frame: &mut [f32]) {
        for block in frame.chunks_mut(DEESS_BLOCK) {
            // EQ; the split high-pass only measures the sibilance band.
            let (mut e_full, mut e_high) = (0.0f32, 0.0f32);
            for x in block.iter_mut() {
                let y = self.presence.run(self.mud.run(*x));
                let h = self.split_b.run(self.split_a.run(y));
                e_full += y * y;
                e_high += h * h;
                *x = y;
            }
            let rms_high = (e_high / block.len().max(1) as f32).sqrt();
            let target = if rms_high > DEESS_MIN_RMS && e_high > DEESS_RATIO * e_full {
                // Amplitude cut equal to the excess energy share (≈ 2:1 on the band's
                // share): mild sibilance −1 dB, pure hiss −5 dB, bounded at −8 dB.
                (DEESS_RATIO * e_full / e_high).max(DEESS_MIN_GAIN)
            } else {
                1.0
            };
            let prev = self.deess_gain;
            let coeff = if target < prev { DEESS_ATTACK } else { DEESS_RELEASE };
            let next = prev + (target - prev) * coeff;
            self.deess_gain = if (next - 1.0).abs() < 1e-3 { 1.0 } else { next };
            // A dynamic shelf, not "x − (1−g)·highpass": the high-pass is phase-shifted, so
            // subtracting it boosted instead of cutting. Coefficients follow the gain in
            // ≥ 0.1 dB steps once per 1 ms block, keeping the filter state (no clicks).
            let db = 20.0 * self.deess_gain.log10();
            if (db - self.deess_db).abs() >= 0.1 || (db == 0.0 && self.deess_db != 0.0) {
                let (z1, z2) = (self.deess.z1, self.deess.z2);
                self.deess = Biquad::high_shelf(DEESS_SHELF_HZ, db as f64);
                self.deess.z1 = z1;
                self.deess.z2 = z2;
                self.deess_db = db;
            }
            if self.deess_db != 0.0 {
                for x in block.iter_mut() {
                    *x = self.deess.run(*x);
                }
            } else {
                self.deess.reset();
            }
        }
        self.mud.flush();
        self.presence.flush();
        self.split_a.flush();
        self.split_b.flush();
        self.deess.flush();
    }
}

// ---------------------------------------------------------------------------
// Noise gate
// ---------------------------------------------------------------------------

/// Opens this far above the background estimate (×2.82 ≈ +9 dB)…
const GATE_OPEN_OVER_FLOOR: f32 = 2.82;
/// …and closes this much lower (hysteresis, −4 dB from the open threshold).
const GATE_HYSTERESIS: f32 = 0.63;
/// Absolute bounds of the open threshold (−62 dBFS … −36 dBFS RMS).
const GATE_MIN_OPEN: f32 = 0.0008;
const GATE_MAX_OPEN: f32 = 0.016;
/// Above this (−30 dBFS RMS) the gate is always open.
const GATE_ALWAYS_OPEN: f32 = 0.0316;
/// Frames kept open after the level falls below the close threshold (220 ms).
const GATE_HOLD_FRAMES: u32 = 22;
/// Gain when closed (−40 dB): quiet enough to vanish, no hard digital edge.
const GATE_FLOOR_GAIN: f32 = 0.01;
/// Per-10 ms release toward the floor gain (~80 ms to −40 dB).
const GATE_RELEASE: f32 = 0.56;
/// Background tracking: falls at once, rises 1 dB/s while closed, 0.1 dB/s while open.
const FLOOR_RISE_CLOSED: f32 = 1.0116;
const FLOOR_RISE_OPEN: f32 = 1.00115;
/// RNNoise voice probability that opens the gate (with the level above the floor).
const GATE_VAD_OPEN: f32 = 0.6;

#[derive(Debug, Clone)]
struct NoiseGate {
    floor: f32,
    open: bool,
    hold: u32,
    gain: f32,
}

impl NoiseGate {
    fn new() -> Self {
        Self { floor: f32::NAN, open: true, hold: GATE_HOLD_FRAMES, gain: 1.0 }
    }

    fn reset(&mut self) {
        *self = Self::new();
    }

    /// Gates one frame in place; `vad` is RNNoise's speech probability when it runs.
    fn process(&mut self, frame: &mut [f32], vad: Option<f32>) {
        if frame.is_empty() {
            return;
        }
        let rms = (frame.iter().map(|x| x * x).sum::<f32>() / frame.len() as f32).sqrt();
        if !rms.is_finite() {
            return;
        }
        // Background estimate (a slowly rising minimum).
        if !self.floor.is_finite() || rms < self.floor {
            self.floor = rms.max(1e-6);
        } else {
            self.floor *= if self.open { FLOOR_RISE_OPEN } else { FLOOR_RISE_CLOSED };
        }
        let open_at = (self.floor * GATE_OPEN_OVER_FLOOR).clamp(GATE_MIN_OPEN, GATE_MAX_OPEN);
        let close_at = open_at * GATE_HYSTERESIS;
        let voiced = vad.is_some_and(|p| p >= GATE_VAD_OPEN) && rms > self.floor * 1.4;
        let above = rms >= GATE_ALWAYS_OPEN
            || voiced
            || if self.open { rms >= close_at } else { rms >= open_at };
        if above {
            self.open = true;
            self.hold = GATE_HOLD_FRAMES;
        } else if self.hold > 0 {
            self.hold -= 1;
        } else {
            self.open = false;
        }

        let prev = self.gain;
        let next = if self.open {
            1.0
        } else {
            (prev * GATE_RELEASE).max(GATE_FLOOR_GAIN)
        };
        if prev == 1.0 && next == 1.0 {
            return;
        }
        // Opening: 2 ms ramp at the start of the frame; closing: over the whole frame.
        let n = frame.len();
        let ramp = if next > prev { (n / 5).max(1) } else { n };
        for (i, x) in frame.iter_mut().enumerate() {
            let g = if i + 1 >= ramp { next } else { prev + (next - prev) * (i + 1) as f32 / ramp as f32 };
            *x *= g;
        }
        self.gain = next;
    }
}

// ---------------------------------------------------------------------------
// Chain
// ---------------------------------------------------------------------------

/// Pre-AGC (high-pass, clarity) and post-AGC (gate) stages, owned by the capture callback.
pub struct VoiceFilters {
    hpf: Biquad,
    clarity: Clarity,
    gate: NoiseGate,
    scratch: Vec<f32>,
    last: VoiceFilterSettings,
}

impl Default for VoiceFilters {
    fn default() -> Self {
        Self::new()
    }
}

impl VoiceFilters {
    pub fn new() -> Self {
        Self {
            hpf: Biquad::highpass(80.0, std::f64::consts::FRAC_1_SQRT_2),
            clarity: Clarity::new(),
            gate: NoiseGate::new(),
            scratch: Vec::with_capacity(480),
            last: VoiceFilterSettings::default(),
        }
    }

    /// Resets the state of stages switched on since the previous frame (no stale tails).
    fn follow(&mut self, s: VoiceFilterSettings) {
        if s.high_pass && !self.last.high_pass {
            self.hpf.reset();
        }
        if s.clarity && !self.last.clarity {
            self.clarity.reset();
        }
        if s.gate && !self.last.gate {
            self.gate.reset();
        }
        self.last = s;
    }

    fn load(&mut self, frame: &[i16]) {
        self.scratch.clear();
        self.scratch.extend(frame.iter().map(|&s| s as f32 * (1.0 / 32768.0)));
    }

    fn store(&self, frame: &mut [i16]) {
        for (o, &x) in frame.iter_mut().zip(self.scratch.iter()) {
            *o = (x * 32768.0).round().clamp(i16::MIN as f32, i16::MAX as f32) as i16;
        }
    }

    /// High-pass and clarity, before the AGC.
    pub fn pre_agc(&mut self, frame: &mut [i16], s: VoiceFilterSettings) {
        self.follow(s);
        if !s.high_pass && !s.clarity {
            return;
        }
        self.load(frame);
        if s.high_pass {
            for x in self.scratch.iter_mut() {
                *x = self.hpf.run(*x);
            }
            self.hpf.flush();
        }
        if s.clarity {
            let mut scratch = std::mem::take(&mut self.scratch);
            self.clarity.process(&mut scratch);
            self.scratch = scratch;
        }
        self.store(frame);
    }

    /// Noise gate, after the AGC (so it sees the level that is actually sent).
    pub fn post_agc(&mut self, frame: &mut [i16], s: VoiceFilterSettings, vad: Option<f32>) {
        if !s.gate {
            return;
        }
        self.load(frame);
        let mut scratch = std::mem::take(&mut self.scratch);
        self.gate.process(&mut scratch, vad);
        self.scratch = scratch;
        self.store(frame);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(freq: f32, amp: f32, n: usize, phase0: usize) -> Vec<f32> {
        (0..n)
            .map(|i| amp * (2.0 * std::f32::consts::PI * freq * (i + phase0) as f32 / SAMPLE_RATE).sin())
            .collect()
    }

    fn rms(x: &[f32]) -> f32 {
        (x.iter().map(|v| v * v).sum::<f32>() / x.len() as f32).sqrt()
    }

    fn to_i16(x: &[f32]) -> Vec<i16> {
        x.iter().map(|&v| (v * 32768.0).round().clamp(-32768.0, 32767.0) as i16).collect()
    }

    fn from_i16(x: &[i16]) -> Vec<f32> {
        x.iter().map(|&v| v as f32 / 32768.0).collect()
    }

    /// Gain of a filter chain at `freq` after it settles (last 100 ms of 400 ms).
    fn steady_gain(freq: f32, mut f: impl FnMut(&mut [f32])) -> f32 {
        let input = sine(freq, 0.25, 19_200, 0);
        let mut out = input.clone();
        for chunk in out.chunks_mut(480) {
            f(chunk);
        }
        rms(&out[14_400..]) / rms(&input[14_400..])
    }

    #[test]
    fn settings_round_trip_through_bits() {
        for bits in 0..16 {
            assert_eq!(VoiceFilterSettings::from_bits(bits).to_bits(), bits);
        }
        let c = VoiceFilterControls::default();
        assert_eq!(c.get(), VoiceFilterSettings::default());
        let s = VoiceFilterSettings { noise_suppression: false, high_pass: true, gate: false, clarity: true };
        c.set(s);
        assert_eq!(c.get(), s);
    }

    #[test]
    fn settings_deserialize_with_defaults() {
        let s: VoiceFilterSettings = serde_json::from_str(r#"{"clarity":true}"#).unwrap();
        assert_eq!(s, VoiceFilterSettings { clarity: true, ..VoiceFilterSettings::default() });
    }

    #[test]
    fn high_pass_cuts_rumble_and_keeps_voice() {
        let mut hpf = Biquad::highpass(80.0, std::f64::consts::FRAC_1_SQRT_2);
        let g30 = steady_gain(30.0, |c| c.iter_mut().for_each(|x| *x = hpf.run(*x)));
        let mut hpf = Biquad::highpass(80.0, std::f64::consts::FRAC_1_SQRT_2);
        let g300 = steady_gain(300.0, |c| c.iter_mut().for_each(|x| *x = hpf.run(*x)));
        assert!(g30 < 0.16, "30 Hz should drop > 16 dB, gain {g30}");
        assert!(g300 > 0.95, "300 Hz should pass, gain {g300}");
    }

    #[test]
    fn clarity_shapes_the_spectrum_without_touching_level_much() {
        let mut c = Clarity::new();
        let g300 = steady_gain(300.0, |x| c.process(x));
        let mut c = Clarity::new();
        let g1k = steady_gain(1_000.0, |x| c.process(x));
        assert!((0.70..0.85).contains(&g300), "mud cut at 300 Hz: {g300}");
        assert!((0.9..1.15).contains(&g1k), "1 kHz nearly flat: {g1k}");
        // A quiet 4 kHz tone gets the presence boost (no de-essing below the threshold).
        let mut c = Clarity::new();
        let input = sine(4_000.0, 0.01, 19_200, 0);
        let mut out = input.clone();
        out.chunks_mut(480).for_each(|x| c.process(x));
        let g4k = rms(&out[14_400..]) / rms(&input[14_400..]);
        assert!(g4k > 1.2, "presence boost at 4 kHz: {g4k}");
    }

    #[test]
    fn de_esser_tames_loud_sibilance() {
        let mut c = Clarity::new();
        let input = sine(7_000.0, 0.3, 19_200, 0);
        let mut out = input.clone();
        out.chunks_mut(480).for_each(|x| c.process(x));
        let g = rms(&out[14_400..]) / rms(&input[14_400..]);
        // Without de-essing the shelf would give ≈ +3 dB (×1.41).
        assert!(g < 1.0, "loud 7 kHz should be pulled down: {g}");
    }

    #[test]
    fn gate_closes_on_background_and_opens_on_speech() {
        let mut gate = NoiseGate::new();
        // 2 s of −60 dBFS hiss-like tone: learns the floor, then closes.
        let noise = sine(1_234.0, 0.0014, 96_000, 0);
        let mut out = noise.clone();
        out.chunks_mut(480).for_each(|f| gate.process(f, None));
        assert!(!gate.open);
        let tail = rms(&out[86_400..]) / rms(&noise[86_400..]);
        assert!(tail < 0.02, "background attenuated ≥ 34 dB: {tail}");
        // Speech at −26 dBFS opens it within the first frame.
        let mut speech = sine(220.0, 0.07, 480, 0);
        let before = rms(&speech);
        gate.process(&mut speech, None);
        assert!(gate.open);
        assert!(rms(&speech[96..]) > before * 0.95);
    }

    #[test]
    fn gate_holds_through_short_pauses_and_has_hysteresis() {
        let mut gate = NoiseGate::new();
        let mut noise = sine(1_234.0, 0.0014, 96_000, 0);
        noise.chunks_mut(480).for_each(|f| gate.process(f, None));
        // Quiet speech between the close and open thresholds keeps an open gate open.
        let open_at = (gate.floor * GATE_OPEN_OVER_FLOOR).clamp(GATE_MIN_OPEN, GATE_MAX_OPEN);
        let mut loud = sine(220.0, 0.05, 480, 0);
        gate.process(&mut loud, None);
        let mid_amp = open_at * 0.8 * std::f32::consts::SQRT_2;
        for _ in 0..50 {
            let mut f = sine(220.0, mid_amp, 480, 0);
            gate.process(&mut f, None);
            assert!(gate.open, "hysteresis keeps it open");
        }
        // A pause shorter than the hold does not close it.
        for _ in 0..(GATE_HOLD_FRAMES - 2) {
            let mut f = sine(1_234.0, 0.0014, 480, 0);
            gate.process(&mut f, None);
        }
        assert!(gate.open);
    }

    #[test]
    fn gate_follows_rnnoise_voice_activity() {
        let mut gate = NoiseGate::new();
        let mut noise = sine(1_234.0, 0.0014, 96_000, 0);
        noise.chunks_mut(480).for_each(|f| gate.process(f, None));
        assert!(!gate.open);
        // A soft voice just 4 dB over the floor: the level alone would not open it.
        let mut soft = sine(220.0, 0.0014 * 1.6, 480, 0);
        gate.process(&mut soft, Some(0.9));
        assert!(gate.open);
    }

    #[test]
    fn chain_is_transparent_when_everything_is_off() {
        let mut f = VoiceFilters::new();
        let off = VoiceFilterSettings { noise_suppression: false, high_pass: false, gate: false, clarity: false };
        let input = to_i16(&sine(440.0, 0.3, 480, 0));
        let mut frame = input.clone();
        f.pre_agc(&mut frame, off);
        f.post_agc(&mut frame, off, None);
        assert_eq!(frame, input);
        let back = from_i16(&frame);
        assert!((rms(&back) - 0.3 / std::f32::consts::SQRT_2).abs() < 0.01);
    }

    /// Prints the cost per 10 ms frame (run with `--release -- --nocapture`).
    #[test]
    fn voice_filters_cost_per_frame() {
        let all = VoiceFilterSettings { noise_suppression: true, high_pass: true, gate: true, clarity: true };
        let mut f = VoiceFilters::new();
        let mut frame = to_i16(&sine(440.0, 0.2, 480, 0));
        let n = 2_000;
        let t = std::time::Instant::now();
        for _ in 0..n {
            f.pre_agc(&mut frame, all);
            f.post_agc(&mut frame, all, Some(0.9));
            std::hint::black_box(&mut frame);
        }
        let us = t.elapsed().as_secs_f64() * 1e6 / n as f64;
        println!("voice filters: {us:.2} µs per 10 ms frame ({:.3} % of one core)", us / 100.0);
        assert!(us < 2_000.0);
    }
}
