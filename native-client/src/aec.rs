//! Acoustic echo cancellation for the native microphone (audit A1).
//!
//! Remote voices play through cpal, outside WebRTC, and the published
//! `NativeAudioSource` has no audio processing of its own, so whoever used
//! speakers (the Steam Deck without headphones, a laptop) sent everybody their
//! own voices back 100-300 ms later. This runs WebRTC's AudioProcessingModule
//! (AEC3, through `webrtc-sys` `apm.rs`) on the capture path:
//!
//! * **Reverse stream:** what we play, read from the mixer's absolute output
//!   history ([`AudioMixer::output_since_into`]) right before each capture frame,
//!   downmixed to 48 kHz mono and fed in 10 ms frames. Reading by absolute
//!   position never repeats or skips audio, whatever the output period.
//! * **Capture stream:** the microphone at 48 kHz mono, regrouped into 10 ms frames.
//! * **Delay hint:** input latency (cpal capture → callback) plus output latency
//!   (mixer → DAC, published by the output callback). AEC3 estimates the real
//!   delay itself; the hint only seeds it.
//!
//! The APM's noise suppression (WebRTC NS, "moderate") runs when the user keeps the
//! standard noise suppression on and RNNoise off; toggling it rebuilds the APM inside
//! the capture callback (AEC3 re-converges in about a second). Its gain control stays
//! off: our speech AGC follows. Echo cancellation is disabled in music mode (stereo)
//! and with `DISCORD2_NATIVE_AEC=0`; the APM then runs only for noise suppression.

use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;

use livekit::webrtc::native::apm::AudioProcessingModule;
use tracing::warn;

use crate::mixer::{AudioMixer, StreamingResampler};

/// Opt-out environment variable (`0`/`false`/`off`/`no`).
pub const AEC_ENV_VAR: &str = "DISCORD2_NATIVE_AEC";
/// Rate the canceller runs at (the capture rate of `AudioConfig::default()`).
pub const AEC_SAMPLE_RATE: u32 = 48_000;
/// 10 ms at [`AEC_SAMPLE_RATE`], mono.
pub const AEC_FRAME: usize = (AEC_SAMPLE_RATE / 100) as usize;
/// Reference kept unfed when the capture thread falls behind (250 ms): older
/// audio is useless to AEC3 and would only overflow its render queue.
const MAX_REVERSE_BACKLOG: usize = AEC_FRAME * 25;
/// Bounds of the delay hint passed to the APM.
const MAX_DELAY_HINT_MS: u32 = 500;
/// Below this reference RMS (i16 units, ≈ −54 dBFS) nothing audible is playing.
const ACTIVE_REFERENCE_RMS: f64 = 64.0;

/// `false` when `DISCORD2_NATIVE_AEC` is `0`/`false`/`off`/`no`.
pub fn aec_allowed_by_env() -> bool {
    match std::env::var(AEC_ENV_VAR) {
        Ok(v) => !matches!(v.trim().to_ascii_lowercase().as_str(), "0" | "false" | "off" | "no"),
        Err(_) => true,
    }
}

/// `true` when the canceller can run for this capture format.
pub fn aec_supported(sample_rate: u32, channels: u16) -> bool {
    sample_rate == AEC_SAMPLE_RATE && channels == 1
}

/// Counters written by the capture callback, read by the audio thread ("Mic stats").
#[derive(Debug, Default)]
pub struct AecStats {
    /// Capture frames processed.
    pub frames: AtomicU64,
    /// Capture frames processed while the reference was playing something.
    pub echo_frames: AtomicU64,
    /// Energy (sum of squares / 2^20) in / out of the canceller over `echo_frames`.
    pub echo_in_energy: AtomicU64,
    pub echo_out_energy: AtomicU64,
    /// Last delay hint in ms.
    pub delay_ms: AtomicU32,
    /// APM calls that failed (the canceller switches itself off after the first).
    pub errors: AtomicU64,
}

impl AecStats {
    /// Echo reduction over the window (dB, `None` without echo) and frames with echo;
    /// resets the window.
    pub fn take_echo_reduction(&self) -> (Option<f64>, u64) {
        let frames = self.echo_frames.swap(0, Ordering::Relaxed);
        let e_in = self.echo_in_energy.swap(0, Ordering::Relaxed) as f64;
        let e_out = self.echo_out_energy.swap(0, Ordering::Relaxed) as f64;
        self.frames.store(0, Ordering::Relaxed);
        let db = (frames > 0 && e_in > 0.0).then(|| 10.0 * (e_in / e_out.max(1.0)).log10());
        (db, frames)
    }
}

/// Echo canceller (and WebRTC noise suppression) owned by the capture callback.
pub struct EchoCanceller {
    apm: AudioProcessingModule,
    /// AEC3 on (otherwise only the noise suppressor runs) / noise suppression on.
    echo: bool,
    ns: bool,
    mixer: Arc<AudioMixer>,
    /// Next absolute mixer frame to read as reference (`None` until the first pull).
    next_mixer_frame: Option<u64>,
    ref_resampler: StreamingResampler,
    mixer_scratch: Vec<i16>,
    /// Reference at 48 kHz mono not fed yet (less than a frame after each pull).
    reverse: Vec<i16>,
    /// Capture samples waiting for a full 10 ms frame.
    pending: Vec<i16>,
    /// Latest capture latency (cpal capture instant → callback), µs.
    capture_latency_us: u32,
    /// Reference RMS of the last fed frames (for the echo statistics).
    reference_active: bool,
    failed: bool,
    stats: Arc<AecStats>,
}

impl EchoCanceller {
    pub fn new(mixer: Arc<AudioMixer>, stats: Arc<AecStats>) -> Self {
        Self::with_stages(mixer, stats, true, false)
    }

    /// `echo`: AEC3 against the mixer output; `ns`: WebRTC noise suppression.
    pub fn with_stages(mixer: Arc<AudioMixer>, stats: Arc<AecStats>, echo: bool, ns: bool) -> Self {
        // High-pass on (removes DC/rumble AEC3 dislikes), AGC off.
        let apm = AudioProcessingModule::new(echo, false, true, ns);
        let ref_resampler =
            StreamingResampler::new(mixer.sample_rate(), mixer.channels(), AEC_SAMPLE_RATE, 1);
        Self {
            apm,
            echo,
            ns,
            mixer,
            next_mixer_frame: None,
            ref_resampler,
            mixer_scratch: Vec::with_capacity(AEC_FRAME * 16),
            reverse: Vec::with_capacity(AEC_FRAME * 8),
            pending: Vec::with_capacity(AEC_FRAME),
            capture_latency_us: 0,
            reference_active: false,
            failed: false,
            stats,
        }
    }

    /// Whether the WebRTC noise suppressor runs.
    pub fn noise_suppression(&self) -> bool {
        self.ns
    }

    /// Switches the WebRTC noise suppressor by rebuilding the APM (the FFI has no live
    /// reconfiguration). Rare (a settings change): the allocation is acceptable here.
    pub fn set_noise_suppression(&mut self, ns: bool) {
        if ns == self.ns {
            return;
        }
        self.apm = AudioProcessingModule::new(self.echo, false, true, ns);
        self.ns = ns;
        self.failed = false;
        self.next_mixer_frame = None;
        self.reverse.clear();
        tracing::info!(ns, echo = self.echo, "Microphone noise suppression (WebRTC) switched");
    }

    /// Records the capture latency reported by cpal for the current callback.
    pub fn set_capture_latency_us(&mut self, us: u32) {
        self.capture_latency_us = us;
    }

    /// Delay hint: capture latency plus the output latency published by the renderer.
    fn delay_hint_ms(&self) -> u32 {
        let us = self.capture_latency_us as u64 + self.mixer.output_latency_us() as u64;
        ((us + 500) / 1000).min(MAX_DELAY_HINT_MS as u64) as u32
    }

    /// Cancels echo from `input` (48 kHz mono, any length) and appends complete
    /// 10 ms frames to `out`. Leftover samples (< 10 ms) wait for the next call.
    pub fn process(&mut self, input: &[i16], out: &mut Vec<i16>) {
        for &s in input {
            self.pending.push(s);
            if self.pending.len() == AEC_FRAME {
                let mut frame = std::mem::take(&mut self.pending);
                self.process_frame(&mut frame);
                out.extend_from_slice(&frame);
                frame.clear();
                self.pending = frame;
            }
        }
    }

    fn process_frame(&mut self, frame: &mut [i16]) {
        if self.echo {
            self.feed_reference();
        }
        if self.failed {
            return;
        }
        let in_energy = self.reference_active.then(|| energy(frame));
        let delay = self.delay_hint_ms();
        self.stats.delay_ms.store(delay, Ordering::Relaxed);
        let _ = self.apm.set_stream_delay_ms(delay as i32);
        if self
            .apm
            .process_stream(frame, AEC_SAMPLE_RATE as i32, 1)
            .is_err()
        {
            self.fail("process_stream");
            return;
        }
        self.stats.frames.fetch_add(1, Ordering::Relaxed);
        if let Some(e_in) = in_energy {
            self.stats.echo_frames.fetch_add(1, Ordering::Relaxed);
            self.stats.echo_in_energy.fetch_add(e_in, Ordering::Relaxed);
            self.stats
                .echo_out_energy
                .fetch_add(energy(frame), Ordering::Relaxed);
        }
    }

    /// Pulls everything the mixer produced since the last call and feeds it in 10 ms frames.
    fn feed_reference(&mut self) {
        let silent_end = match self.next_mixer_frame {
            // T12: nothing has played since the last pull: append zeros directly instead of
            // copying and down-mixing the history (same rate: the resampler is stateless).
            Some(from) if self.mixer.sample_rate() == AEC_SAMPLE_RATE => {
                self.mixer.silent_output_until(from).map(|end| (from, end))
            }
            _ => None,
        };
        if let Some((from, end)) = silent_end {
            let frames = ((end - from) as usize).min(MAX_REVERSE_BACKLOG + AEC_FRAME);
            self.reverse.resize(self.reverse.len() + frames, 0);
            self.next_mixer_frame = Some(end);
        } else {
            let from = self.next_mixer_frame.unwrap_or(u64::MAX);
            let start = self.mixer.output_since_into(from, &mut self.mixer_scratch);
            let ch = self.mixer.channels().max(1) as usize;
            self.next_mixer_frame = Some(start + (self.mixer_scratch.len() / ch) as u64);
            if !self.mixer_scratch.is_empty() {
                self.ref_resampler
                    .process(&self.mixer_scratch, &mut self.reverse);
            }
        }
        if self.reverse.len() > MAX_REVERSE_BACKLOG {
            let excess = (self.reverse.len() - MAX_REVERSE_BACKLOG).div_ceil(AEC_FRAME) * AEC_FRAME;
            self.reverse.drain(..excess.min(self.reverse.len()));
        }
        let mut fed = 0;
        let mut ref_energy = 0u64;
        while self.reverse.len() - fed >= AEC_FRAME {
            let chunk = &mut self.reverse[fed..fed + AEC_FRAME];
            ref_energy += energy(chunk);
            if !self.failed
                && self
                    .apm
                    .process_reverse_stream(chunk, AEC_SAMPLE_RATE as i32, 1)
                    .is_err()
            {
                self.fail("process_reverse_stream");
            }
            fed += AEC_FRAME;
        }
        if fed > 0 {
            self.reverse.drain(..fed);
            let rms = ((ref_energy as f64 * (1u64 << 20) as f64) / fed as f64).sqrt();
            self.reference_active = rms >= ACTIVE_REFERENCE_RMS;
        }
    }

    fn fail(&mut self, call: &str) {
        self.stats.errors.fetch_add(1, Ordering::Relaxed);
        if !self.failed {
            self.failed = true;
            warn!(call, "Echo canceller failed; microphone continues without it");
        }
    }
}

/// Sum of squares of `frame` scaled down by 2^20 (fits an `AtomicU64` for hours).
fn energy(frame: &[i16]) -> u64 {
    let sum: u64 = frame.iter().map(|&s| (s as i64 * s as i64) as u64).sum();
    sum >> 20
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Deterministic white noise at about `rms` (i16 units).
    fn noise(len: usize, rms: f32, seed: &mut u32) -> Vec<i16> {
        (0..len)
            .map(|_| {
                *seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                let u = (*seed >> 8) as f32 / (1u32 << 24) as f32 * 2.0 - 1.0;
                (u / 0.577 * rms) as i16
            })
            .collect()
    }

    fn power(x: &[i16]) -> f64 {
        x.iter().map(|&s| (s as f64).powi(2)).sum::<f64>() / x.len().max(1) as f64
    }

    /// Simulates speakers → room → microphone: every 10 ms the mixer plays a remote
    /// voice (noise), and the mic hears it `delay_frames` later at `echo_gain`, plus
    /// `near` (the local talker). Returns (mic, canceller output) for the last second.
    fn run(seconds: usize, delay_frames: usize, echo_gain: f32, near: impl Fn(usize) -> Vec<i16>) -> (Vec<i16>, Vec<i16>) {
        let mixer = AudioMixer::new(48_000, 2);
        let stats = Arc::new(AecStats::default());
        let mut aec = EchoCanceller::new(Arc::clone(&mixer), Arc::clone(&stats));
        aec.set_capture_latency_us(10_000);
        mixer.set_output_latency_us(20_000);
        let mut seed = 7u32;
        let mut played: Vec<Vec<i16>> = Vec::new();
        let mut mic_tail = Vec::new();
        let mut out_tail = Vec::new();
        let total = seconds * 100;
        for n in 0..total {
            let remote = noise(AEC_FRAME, 3000.0, &mut seed);
            let stereo: Vec<i16> = remote.iter().flat_map(|&s| [s, s]).collect();
            mixer.push_remote_samples("alice", &stereo, 48_000, 2);
            let mut out = vec![0i16; AEC_FRAME * 2];
            mixer.mix_into(&mut out, 48_000, 2);
            played.push(out.chunks(2).map(|c| c[0]).collect());

            let echo: Vec<i16> = if n >= delay_frames {
                played[n - delay_frames].iter().map(|&s| (s as f32 * echo_gain) as i16).collect()
            } else {
                vec![0; AEC_FRAME]
            };
            let near = near(n);
            let mic: Vec<i16> = echo
                .iter()
                .zip(near.iter())
                .map(|(&e, &v)| e.saturating_add(v))
                .collect();
            let mut processed = Vec::new();
            aec.process(&mic, &mut processed);
            assert_eq!(processed.len(), AEC_FRAME);
            if n >= total - 100 {
                mic_tail.extend_from_slice(&mic);
                out_tail.extend_from_slice(&processed);
            }
        }
        assert_eq!(stats.errors.load(Ordering::Relaxed), 0);
        (mic_tail, out_tail)
    }

    #[test]
    fn cancels_a_delayed_echo_of_the_playback() {
        // 60 ms acoustic path, echo at −6 dB, nobody talking locally.
        let (mic, out) = run(6, 6, 0.5, |_| vec![0; AEC_FRAME]);
        let reduction = 10.0 * (power(&mic) / power(&out).max(1.0)).log10();
        assert!(reduction > 15.0, "echo reduced only {reduction:.1} dB");
    }

    #[test]
    fn keeps_the_local_voice_when_nothing_plays() {
        let mixer = AudioMixer::new(48_000, 2);
        let mut aec = EchoCanceller::new(Arc::clone(&mixer), Arc::default());
        let tone = |n: usize| -> Vec<i16> {
            (0..AEC_FRAME)
                .map(|i| {
                    let t = (n * AEC_FRAME + i) as f32 / 48_000.0;
                    (6000.0 * (2.0 * std::f32::consts::PI * 440.0 * t).sin()) as i16
                })
                .collect()
        };
        let mut mic_tail = Vec::new();
        let mut out_tail = Vec::new();
        for n in 0..300 {
            let mut out = vec![0i16; AEC_FRAME * 2];
            mixer.mix_into(&mut out, 48_000, 2); // silence playing
            let mic = tone(n);
            let mut processed = Vec::new();
            aec.process(&mic, &mut processed);
            if n >= 200 {
                mic_tail.extend_from_slice(&mic);
                out_tail.extend_from_slice(&processed);
            }
        }
        let change = 10.0 * (power(&out_tail) / power(&mic_tail)).log10();
        assert!(change.abs() < 3.0, "near-end level changed {change:.1} dB");
    }

    #[test]
    fn regroups_arbitrary_chunks_into_10ms_frames() {
        let mixer = AudioMixer::new(48_000, 2);
        let mut aec = EchoCanceller::new(mixer, Arc::default());
        let mut out = Vec::new();
        aec.process(&vec![100; 2048], &mut out);
        assert_eq!(out.len(), 4 * AEC_FRAME);
        aec.process(&vec![100; 352], &mut out);
        assert_eq!(out.len(), 5 * AEC_FRAME);
    }

    #[test]
    fn env_switch_and_supported_formats() {
        assert!(aec_supported(48_000, 1));
        assert!(!aec_supported(48_000, 2));
        assert!(!aec_supported(44_100, 1));
    }
}
