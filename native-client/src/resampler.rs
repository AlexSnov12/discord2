//! Streaming band-limited resampler (audit N11).
//!
//! Replaces the old linear interpolation, which had no low-pass filter: a 44.1 kHz
//! microphone or DAC, or Bluetooth HFP at 16 kHz, came out aliased (metallic,
//! dull highs), and AEC3 cancels worse against an aliased reference.
//!
//! A windowed-sinc FIR (Kaiser window) evaluated as a polyphase table: 128 phases,
//! linearly interpolated, 12 zero crossings per side at the cutoff. The cutoff is
//! 92 % of the lower of the two Nyquist frequencies, so a downsample (48 → 16 kHz)
//! filters what the lower rate cannot carry and an upsample (44.1 → 48 kHz) does not
//! image. Equal rates stay a plain copy (or a channel adaptation), at no cost.
//!
//! Self-contained (no crate imports) so it can also be built alone for a benchmark.

/// Sinc zero crossings on each side of the centre tap, at the cutoff frequency.
const ZERO_CROSSINGS: f64 = 12.0;
/// Fractional positions with precomputed taps (interpolated linearly between them).
const PHASES: usize = 128;
/// About −80 dB of stop-band; the table interpolation keeps errors below that.
const KAISER_BETA: f64 = 8.0;
/// Pass band, as a fraction of the lower Nyquist frequency.
const PASSBAND: f64 = 0.92;

/// Polyphase FIR taps. Row `p` (of `PHASES + 1`) holds the `taps` coefficients for
/// an output that falls `p / PHASES` of the way between two input frames.
#[derive(Clone)]
struct Kernel {
    /// Input frames on each side of the output position.
    half: usize,
    taps: usize,
    table: Vec<f32>,
}

impl std::fmt::Debug for Kernel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Kernel").field("taps", &self.taps).finish()
    }
}

impl Kernel {
    fn new(in_rate: u32, out_rate: u32) -> Self {
        // In cycles per input sample, relative to the input Nyquist frequency.
        let cutoff = PASSBAND * (out_rate as f64 / in_rate as f64).min(1.0);
        let half = (ZERO_CROSSINGS / cutoff).ceil() as usize;
        let taps = 2 * half;
        let i0_beta = bessel_i0(KAISER_BETA);
        let mut table = Vec::with_capacity((PHASES + 1) * taps);
        for p in 0..=PHASES {
            let frac = p as f64 / PHASES as f64;
            let row: Vec<f64> = (0..taps)
                .map(|j| {
                    // Tap j reads input frame `i0 + 1 - half + j`; its distance to the output.
                    let t = j as f64 - (half as f64 - 1.0) - frac;
                    let x = t / half as f64;
                    let window = if x.abs() >= 1.0 {
                        0.0
                    } else {
                        bessel_i0(KAISER_BETA * (1.0 - x * x).sqrt()) / i0_beta
                    };
                    cutoff * sinc(cutoff * t) * window
                })
                .collect();
            // Unity gain at DC for every phase: a constant stays exactly constant.
            let sum: f64 = row.iter().sum();
            table.extend(row.iter().map(|&c| (c / sum) as f32));
        }
        Self { half, taps, table }
    }

    /// Taps for fractional position `frac` (0..1) into `out` (`taps` long).
    #[inline]
    fn taps_at(&self, frac: f64, out: &mut [f32]) {
        let phase = frac * PHASES as f64;
        let p0 = (phase as usize).min(PHASES - 1);
        let t = (phase - p0 as f64) as f32;
        let r0 = &self.table[p0 * self.taps..(p0 + 1) * self.taps];
        let r1 = &self.table[(p0 + 1) * self.taps..(p0 + 2) * self.taps];
        for ((o, &a), &b) in out.iter_mut().zip(r0).zip(r1) {
            *o = a + (b - a) * t;
        }
    }
}

fn sinc(x: f64) -> f64 {
    if x.abs() < 1e-12 {
        1.0
    } else {
        let px = std::f64::consts::PI * x;
        px.sin() / px
    }
}

/// Modified Bessel function of the first kind, order 0 (power series).
fn bessel_i0(x: f64) -> f64 {
    let q = x * x / 4.0;
    let (mut sum, mut term, mut k) = (1.0, 1.0, 1.0);
    while term > sum * 1e-12 {
        term *= q / (k * k);
        sum += term;
        k += 1.0;
    }
    sum
}

/// Sample `out_c` of frame `frame` adapted from `in_ch` to `out_ch` channels
/// (down-mix to mono averages, mono up-mix copies, otherwise clamps the channel).
#[inline]
fn adapt_sample(input: &[i16], in_ch: usize, frame: usize, out_c: usize, out_ch: usize) -> i32 {
    let base = frame * in_ch;
    if in_ch == out_ch {
        input[base + out_c] as i32
    } else if out_ch == 1 {
        let sum: i32 = input[base..base + in_ch].iter().map(|&s| s as i32).sum();
        sum / in_ch as i32
    } else if in_ch == 1 {
        input[base] as i32
    } else {
        input[base + out_c.min(in_ch - 1)] as i32
    }
}

/// Stateful resampler and channel adapter for continuous streams (a `cpal`
/// callback, the AEC reference). Keeps the input history and the fractional read
/// position, so chunk boundaries are seamless and rates do not drift.
///
/// Latency: `half` input frames (14 at 44.1 → 48 kHz, 0.3 ms; 40 at 48 → 16 kHz,
/// 0.8 ms). The stream starts by repeating its first frame, so there is no click.
#[derive(Debug, Clone)]
pub struct StreamingResampler {
    in_ch: usize,
    out_ch: usize,
    step: f64,
    /// `None` when both rates are equal.
    kernel: Option<Kernel>,
    /// Channel-adapted input not yet fully consumed (interleaved `out_ch`).
    history: Vec<f32>,
    /// Position of the next output, in frames of `history`.
    pos: f64,
    started: bool,
    taps: Vec<f32>,
}

impl StreamingResampler {
    pub fn new(in_rate: u32, in_ch: u16, out_rate: u32, out_ch: u16) -> Self {
        let in_rate = in_rate.max(1);
        let out_rate = out_rate.max(1);
        let kernel = (in_rate != out_rate).then(|| Kernel::new(in_rate, out_rate));
        let taps = vec![0.0; kernel.as_ref().map_or(0, |k| k.taps)];
        Self {
            in_ch: in_ch.max(1) as usize,
            out_ch: out_ch.max(1) as usize,
            step: in_rate as f64 / out_rate as f64,
            kernel,
            history: Vec::new(),
            pos: 0.0,
            started: false,
            taps,
        }
    }

    /// `true` when input is forwarded unchanged.
    pub fn is_passthrough(&self) -> bool {
        self.kernel.is_none() && self.in_ch == self.out_ch
    }

    /// Appends resampled/adapted output for `input` to `out`.
    pub fn process(&mut self, input: &[i16], out: &mut Vec<i16>) {
        let (in_ch, out_ch) = (self.in_ch, self.out_ch);
        let new_frames = input.len() / in_ch;
        if new_frames == 0 {
            return;
        }
        let Some(kernel) = self.kernel.as_ref() else {
            if in_ch == out_ch {
                out.extend_from_slice(&input[..new_frames * in_ch]);
            } else {
                for f in 0..new_frames {
                    for c in 0..out_ch {
                        out.push(adapt_sample(input, in_ch, f, c, out_ch) as i16);
                    }
                }
            }
            return;
        };
        let half = kernel.half;

        if !self.started {
            // Edge extension: the frames before the stream are its first frame.
            self.started = true;
            for _ in 0..half - 1 {
                for c in 0..out_ch {
                    self.history.push(adapt_sample(input, in_ch, 0, c, out_ch) as f32);
                }
            }
            self.pos = (half - 1) as f64;
        }
        self.history.reserve(new_frames * out_ch);
        for f in 0..new_frames {
            for c in 0..out_ch {
                self.history.push(adapt_sample(input, in_ch, f, c, out_ch) as f32);
            }
        }

        let frames = self.history.len() / out_ch;
        out.reserve(((new_frames as f64 / self.step) as usize + 1) * out_ch);
        loop {
            let i0 = self.pos as usize;
            if i0 + half >= frames {
                break;
            }
            kernel.taps_at(self.pos - i0 as f64, &mut self.taps);
            let start = (i0 + 1 - half) * out_ch;
            let window = &self.history[start..start + kernel.taps * out_ch];
            if out_ch == 1 {
                let acc: f32 = window.iter().zip(&self.taps).map(|(&s, &k)| s * k).sum();
                out.push(to_i16(acc));
            } else {
                for c in 0..out_ch {
                    let acc: f32 = window[c..]
                        .iter()
                        .step_by(out_ch)
                        .zip(&self.taps)
                        .map(|(&s, &k)| s * k)
                        .sum();
                    out.push(to_i16(acc));
                }
            }
            self.pos += self.step;
        }

        // Drop the frames no future output can reach.
        let keep_from = (self.pos as usize + 1).saturating_sub(half).min(frames);
        self.history.drain(..keep_from * out_ch);
        self.pos -= keep_from as f64;
    }
}

#[inline]
fn to_i16(v: f32) -> i16 {
    v.round().clamp(i16::MIN as f32, i16::MAX as f32) as i16
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(rate: u32, freq: f64, secs: f64, amp: f64) -> Vec<i16> {
        let n = (rate as f64 * secs) as usize;
        (0..n)
            .map(|i| (amp * (2.0 * std::f64::consts::PI * freq * i as f64 / rate as f64).sin()) as i16)
            .collect()
    }

    /// Amplitude of `freq` in `x` (single-bin DFT, Hann window).
    fn tone_level(x: &[i16], rate: u32, freq: f64) -> f64 {
        let n = x.len() as f64;
        let (mut re, mut im) = (0.0, 0.0);
        for (i, &s) in x.iter().enumerate() {
            let w = 0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / n).cos();
            let ph = 2.0 * std::f64::consts::PI * freq * i as f64 / rate as f64;
            re += s as f64 * w * ph.cos();
            im += s as f64 * w * ph.sin();
        }
        4.0 * (re * re + im * im).sqrt() / n
    }

    fn run_chunked(rs: &mut StreamingResampler, input: &[i16], chunk_frames: usize, ch: usize) -> Vec<i16> {
        let mut out = Vec::new();
        for chunk in input.chunks(chunk_frames * ch) {
            rs.process(chunk, &mut out);
        }
        out
    }

    #[test]
    fn keeps_a_tone_in_the_pass_band_at_its_level() {
        // 1 kHz from a 44.1 kHz microphone to 48 kHz.
        let input = sine(44_100, 1000.0, 0.5, 10_000.0);
        let mut rs = StreamingResampler::new(44_100, 1, 48_000, 1);
        let out = run_chunked(&mut rs, &input, 441, 1);
        let level = tone_level(&out[2000..], 48_000, 1000.0);
        assert!((level - 10_000.0).abs() < 100.0, "level {level}");
    }

    #[test]
    fn downsampling_removes_what_the_lower_rate_cannot_carry() {
        // 10 kHz at 48 kHz → 16 kHz: above the new 8 kHz Nyquist. Linear interpolation
        // folds it to 6 kHz; the filter has to remove it.
        let input = sine(48_000, 10_000.0, 0.5, 10_000.0);
        let mut rs = StreamingResampler::new(48_000, 1, 16_000, 1);
        let out = run_chunked(&mut rs, &input, 480, 1);
        let alias = tone_level(&out[1000..], 16_000, 6000.0);
        assert!(alias < 10.0, "alias at 6 kHz: {alias} (−60 dB = 10)");
        // A 3 kHz tone passes.
        let input = sine(48_000, 3000.0, 0.5, 10_000.0);
        let mut rs = StreamingResampler::new(48_000, 1, 16_000, 1);
        let out = run_chunked(&mut rs, &input, 480, 1);
        let level = tone_level(&out[1000..], 16_000, 3000.0);
        assert!((level - 10_000.0).abs() < 100.0, "level {level}");
    }

    #[test]
    fn chunk_size_does_not_change_the_output() {
        let input = sine(44_100, 440.0, 0.2, 8000.0);
        let stereo: Vec<i16> = input.iter().flat_map(|&s| [s, s / 2]).collect();
        let mut a = StreamingResampler::new(44_100, 2, 48_000, 2);
        let mut b = StreamingResampler::new(44_100, 2, 48_000, 2);
        let out_a = run_chunked(&mut a, &stereo, 441, 2);
        let out_b = run_chunked(&mut b, &stereo, 37, 2);
        let n = out_a.len().min(out_b.len());
        assert!(n > 17_000);
        // Same samples; at most one LSB apart from rounding of the read position.
        assert!(out_a[..n].iter().zip(&out_b[..n]).all(|(a, b)| (a - b).abs() <= 1));
    }

    #[test]
    fn a_constant_stays_constant_from_the_first_sample() {
        for (from, to) in [(44_100, 48_000), (48_000, 16_000), (16_000, 48_000), (48_000, 44_100)] {
            let mut rs = StreamingResampler::new(from, 1, to, 1);
            let out = run_chunked(&mut rs, &vec![-1234i16; from as usize / 10], 100, 1);
            assert!(!out.is_empty());
            assert!(out.iter().all(|&s| s == -1234), "{from} → {to}");
        }
    }
}
