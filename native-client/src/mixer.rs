//! Real-time mixer for remote participant audio plus linear resampling helpers.
//!
//! Remote PCM (pushed from the async LiveKit side) is converted to the mixer's
//! internal format and buffered per participant. The `cpal` output callback
//! pulls mixed audio with [`AudioMixer::mix_into`], which converts to whatever
//! rate/channel layout the output device negotiated.
//!
//! The internal lock is held only for short, allocation-free sections
//! (buffer append / drain + sum) so the RT callback never waits on long work.
//! Resampling of incoming remote audio happens *outside* the lock.

use std::collections::{HashMap, VecDeque};
use std::sync::{
    atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
    Arc, Mutex, MutexGuard,
};

use crate::audio::{gain_ramp, soft_limit, InputControls, SpeechAgc, LIMITER_KNEE};

/// Maximum audio buffered per participant before old samples are discarded
/// (bounds playback latency when the producer outruns the output device).
const MAX_BUFFER_MS: usize = 200;
/// Length of the recent-output history kept for echo subtraction.
const SNAPSHOT_MS: usize = 1000;
/// Upper bound for per-participant gain (400 %).
const MAX_PARTICIPANT_VOLUME: f32 = 4.0;
/// Upper bound for the general voice gain.
const MAX_VOICE_VOLUME: f32 = 4.0;
/// Output limiter: peaks above this level are pulled down by a smoothed gain, so the
/// sample-wise soft clipper (knee 0.80, ceiling 0.95) only catches what slips through.
const OUTPUT_LIMIT_LEVEL: f32 = LIMITER_KNEE * 0.98;
/// Limiter release time (gain recovers toward unity after a loud peak).
const OUTPUT_LIMIT_RELEASE_S: f64 = 0.15;
/// Stream (screen share) audio is limited on its own to this level (≈ −6 dBFS) before it
/// joins the voices: mastered music or games peak near full scale and would otherwise
/// drive the output limiter, which turns *everything* down — voices included.
const STREAM_LIMIT_LEVEL: f32 = 0.5;
/// Playback cushion rebuilt after a participant runs dry: the output callback asks for
/// whole device periods (25 ms on cpal/ALSA, often more under load) while remote audio
/// arrives in 10 ms frames. Playing a half-filled request and padding the rest with
/// silence used to cut every voice into tiny gaps (crackle, "estática"), and the buffer
/// never grew a margin. Now a dry participant pauses (with a short fade) until this much
/// audio is queued again: the typical request plus [`PREBUFFER_MARGIN_MS`].
const PREBUFFER_MARGIN_MS: f64 = 20.0;
const PREBUFFER_MIN_MS: f64 = 30.0;
const PREBUFFER_MAX_MS: f64 = 150.0;
/// Fade applied at the edges of a gap so it never clicks.
const GAP_FADE_MS: usize = 2;
/// Smoothing of the typical output request size.
const REQUEST_EMA_ALPHA: f64 = 0.2;
/// Clock drift (audit A4): remote audio arrives at the sender's/WebRTC's pace (10 ms per
/// 10 ms of system clock) while cpal consumes at the sound card's. Each participant keeps
/// the audio left after every output request (its *margin*) near
/// [`PREBUFFER_MARGIN_MS`]: the lowest margin of each window decides whether the next
/// window plays a hair faster or slower (inaudible ±0.1 %, ±0.3 % when far off).
const DRIFT_WINDOW_MS: f64 = 1000.0;
/// Margin above which playback speeds up / below which it slows down.
const DRIFT_HIGH_MS: f64 = PREBUFFER_MARGIN_MS + 20.0;
const DRIFT_FAR_MS: f64 = PREBUFFER_MARGIN_MS + 60.0;
/// The margin moves in steps of a network frame (10 ms) against the output period,
/// so the lowest margin of a healthy window reads 0, 5, 10… ms: react at 10.
const DRIFT_LOW_MS: f64 = 10.0;
const DRIFT_STEP: f64 = 0.001;
const DRIFT_FAR_STEP: f64 = 0.003;
/// Cross-fade applied when old audio is cut at [`MAX_BUFFER_MS`] (no click).
const TRIM_FADE_MS: usize = 2;

#[derive(Debug, Clone, Copy)]
struct ParticipantSettings {
    volume: f32,
    muted: bool,
}

impl Default for ParticipantSettings {
    fn default() -> Self {
        Self {
            volume: 1.0,
            muted: false,
        }
    }
}

#[derive(Debug)]
struct ParticipantState {
    buffer: VecDeque<i16>,
    /// `false` after running dry: waits for the prebuffer before playing again.
    playing: bool,
    /// Fade the first samples in (set when playback resumes after a gap).
    fade_in: bool,
    /// Playback speed correction (1.0 = none) and fractional read position.
    ratio: f64,
    frac: f64,
    /// Lowest margin (frames left after a request) in the current drift window.
    window_min_margin: usize,
    window_frames: usize,
    /// What playback did with this track (diagnosis).
    playout: PlayoutStats,
}

/// How a remote track was played over a report interval (audit O1).
#[derive(Debug, Default, Clone, Copy, PartialEq)]
pub struct PlayoutStats {
    /// Output requests served while playing.
    pub requests: u64,
    /// Sum / max of the buffered audio at each request (frames).
    level_sum: u64,
    level_max: usize,
    /// Times this track ran dry (a gap).
    pub underruns: u64,
    /// Cuts at the buffer cap and audio thrown away by them (frames).
    pub trims: u64,
    pub trimmed_frames: u64,
    /// Requests played faster / slower to follow the clock drift.
    pub speedup_requests: u64,
    pub slowdown_requests: u64,
    per_ms: f64,
}

impl PlayoutStats {
    pub fn level_avg_ms(&self) -> f64 {
        if self.requests == 0 || self.per_ms <= 0.0 {
            0.0
        } else {
            self.level_sum as f64 / self.requests as f64 / self.per_ms
        }
    }

    pub fn level_max_ms(&self) -> f64 {
        if self.per_ms <= 0.0 { 0.0 } else { self.level_max as f64 / self.per_ms }
    }

    pub fn trimmed_ms(&self) -> f64 {
        if self.per_ms <= 0.0 { 0.0 } else { self.trimmed_frames as f64 / self.per_ms }
    }

    fn take(&mut self) -> Self {
        let out = *self;
        *self = Self { per_ms: self.per_ms, ..Self::default() };
        out
    }
}

/// Per-track statistics of one report interval.
#[derive(Debug, Clone, PartialEq)]
pub struct TrackStats {
    pub key: String,
    pub received: ReceivedStats,
    pub playout: PlayoutStats,
}

/// Measurements of a remote track as decoded, before our volume/limiter: tells sender-side
/// problems (clipping mic, inserted silences) apart from local playback ones.
#[derive(Debug, Default, Clone, Copy, PartialEq)]
pub struct ReceivedStats {
    /// 10 ms frames received.
    pub frames: u64,
    /// Frames above −50 dBFS RMS (someone talking / something playing).
    pub active_frames: u64,
    /// Sum of squared RMS of active frames (for the average level).
    active_sum_sq: f64,
    /// Highest absolute sample.
    pub peak: u16,
    /// Samples at or above −0.3 dBFS: the sender clipped (mic gain too high) or its limiter.
    pub near_clip: u64,
    /// Isolated ~10 ms holes (−30 dB or more below both neighbours) in the middle of sound:
    /// silence inserted by the sender's audio source or packet loss concealment.
    pub dips: u64,
    prev_rms: f32,
    dip_candidate: bool,
}

impl ReceivedStats {
    const ACTIVE_RMS: f32 = 0.0032; // −50 dBFS
    const LOUD_RMS: f32 = 0.01; // −40 dBFS
    const NEAR_CLIP: u16 = 31_650; // −0.3 dBFS

    fn observe(&mut self, frame: &[i16]) {
        if frame.is_empty() {
            return;
        }
        let mut sum_sq = 0.0f64;
        for &s in frame {
            let a = s.unsigned_abs();
            self.peak = self.peak.max(a);
            if a >= Self::NEAR_CLIP {
                self.near_clip += 1;
            }
            let x = s as f64 / 32768.0;
            sum_sq += x * x;
        }
        let rms = (sum_sq / frame.len() as f64).sqrt() as f32;
        self.frames += 1;
        if rms >= Self::ACTIVE_RMS {
            self.active_frames += 1;
            self.active_sum_sq += (rms as f64) * (rms as f64);
        }
        if self.dip_candidate && rms >= Self::LOUD_RMS && rms > 30.0 * self.prev_rms {
            self.dips += 1;
        }
        self.dip_candidate = self.prev_rms >= Self::LOUD_RMS && rms * 30.0 < self.prev_rms;
        self.prev_rms = rms;
    }

    /// Average RMS of the active frames, in dBFS (`None` if silent).
    pub fn active_dbfs(&self) -> Option<f32> {
        (self.active_frames > 0).then(|| {
            let rms = (self.active_sum_sq / self.active_frames as f64).sqrt();
            (20.0 * rms.log10()) as f32
        })
    }

    pub fn peak_dbfs(&self) -> f32 {
        20.0 * (self.peak.max(1) as f32 / 32768.0).log10()
    }

    fn take(&mut self) -> Self {
        let out = *self;
        *self = Self { prev_rms: self.prev_rms, ..Self::default() };
        out
    }
}

/// Mixer diagnosis for one report interval ([`AudioMixer::take_stats`]).
#[derive(Debug, Default, Clone)]
pub struct MixerStats {
    pub underruns: u64,
    /// Output blocks where the limiter pulled the mix down by more than ~1 dB.
    pub limited_blocks: u64,
    /// Samples that reached the soft clipper (above the knee after the limiter).
    pub soft_clipped: u64,
    pub tracks: Vec<TrackStats>,
}

/// Per-track state touched only by the producer (the LiveKit pump), behind its own lock
/// so leveling and measurements never hold the lock the output callback needs (T10).
#[derive(Debug, Default)]
struct ProducerState {
    /// Per-voice leveling ("igualar volumen de voces"), used only when enabled.
    leveler: SpeechAgc,
    /// What arrived from the network for this track (diagnosis).
    received: ReceivedStats,
}

thread_local! {
    /// Conversion / leveling scratch of the producer threads (no allocation per frame).
    static PUSH_SCRATCH: std::cell::RefCell<Vec<i16>> = const { std::cell::RefCell::new(Vec::new()) };
}

impl Default for ParticipantState {
    fn default() -> Self {
        Self {
            buffer: VecDeque::new(),
            // A new track starts right away; the cushion is rebuilt only after a gap.
            playing: true,
            fade_in: false,
            ratio: 1.0,
            frac: 0.0,
            window_min_margin: usize::MAX,
            window_frames: 0,
            playout: PlayoutStats::default(),
        }
    }
}

#[derive(Debug, Default)]
struct MixerState {
    participants: HashMap<String, ParticipantState>,
    /// Local volume / mute per mixer key. Kept apart from `participants` so it
    /// survives the track being removed (unpublish, reconnect, leave/rejoin) and
    /// applies again to the next track of that person.
    settings: HashMap<String, ParticipantSettings>,
    /// Reusable i32 accumulator (internal format).
    accum: Vec<i32>,
    /// Reusable clamped mix (internal format).
    mixed: Vec<i16>,
    /// Ring of the most recent mixed output (internal format).
    recent: VecDeque<i16>,
    /// Fractional internal-frame carry so non-integer rate ratios don't drift.
    frac_carry: f64,
    /// Total internal frames ever mixed (absolute stream position of the
    /// end of `recent`). Lets consumers align against the playback stream
    /// without depending on *when* the bursty output callback ran.
    total_frames: u64,
    /// Current gain reduction of the output limiter (`0.0` = none, gain = `1 - value`).
    limiter_reduction: f32,
    /// Reusable accumulator for stream (screen share) audio.
    stream_accum: Vec<i32>,
    /// Reusable per-participant block (after drift resampling).
    block: Vec<i16>,
    /// Current gain reduction of the stream sub-mix limiter.
    stream_reduction: f32,
    /// Stream audio volume per *identity* (applies to every `identity#sid` key).
    stream_volumes: HashMap<String, f32>,
    /// Typical output request in internal frames (sizes the prebuffer).
    request_ema_frames: f64,
    /// Times a playing participant ran dry since the last [`AudioMixer::take_underruns`].
    underruns: u64,
    limited_blocks: u64,
    soft_clipped: u64,
}

/// Mixes remote participants' audio for local playback.
#[derive(Debug)]
pub struct AudioMixer {
    sample_rate: u32,
    channels: u16,
    max_buffered: usize,
    snapshot_capacity: usize,
    deafened: AtomicBool,
    /// General gain of all voices (`f32` bits); stream audio has its own volumes.
    voice_volume: AtomicU32,
    /// Microphone input gain and level meter (owned here so they outlive the
    /// capture pipeline, which restarts on device changes).
    input: Arc<InputControls>,
    /// Per-voice automatic leveling of microphones.
    voice_leveling: AtomicBool,
    /// Latency from the mixer to the DAC (µs), published by the output callback;
    /// the echo canceller uses it as its delay hint.
    output_latency_us: AtomicU32,
    /// Absolute end of the mixed output and end of its last non-silent block (internal
    /// frames), so the echo canceller can skip copying a silent reference (T12).
    out_total: AtomicU64,
    out_audible_end: AtomicU64,
    /// Producer-side state per mixer key (see [`ProducerState`]).
    producers: Mutex<HashMap<String, ProducerState>>,
    state: Mutex<MixerState>,
}

impl AudioMixer {
    /// Creates a mixer whose internal format is `sample_rate` Hz / `channels`.
    pub fn new(sample_rate: u32, channels: u16) -> Arc<Self> {
        let sample_rate = sample_rate.max(1);
        let channels = channels.max(1);
        let frame_samples = channels as usize;
        let per_ms = (sample_rate as usize * frame_samples) / 1000;
        Arc::new(Self {
            sample_rate,
            channels,
            max_buffered: (per_ms * MAX_BUFFER_MS).max(frame_samples),
            snapshot_capacity: (per_ms * SNAPSHOT_MS).max(frame_samples),
            deafened: AtomicBool::new(false),
            voice_volume: AtomicU32::new(1.0f32.to_bits()),
            input: Arc::new(InputControls::default()),
            voice_leveling: AtomicBool::new(false),
            output_latency_us: AtomicU32::new(0),
            out_total: AtomicU64::new(0),
            out_audible_end: AtomicU64::new(0),
            producers: Mutex::new(HashMap::new()),
            state: Mutex::new(MixerState::default()),
        })
    }

    /// Internal sample rate of the mixer.
    pub fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    /// Internal channel count of the mixer.
    pub fn channels(&self) -> u16 {
        self.channels
    }

    /// Records the output latency (mixer → DAC) measured by the output callback.
    pub fn set_output_latency_us(&self, us: u32) {
        self.output_latency_us.store(us, Ordering::Relaxed);
    }

    pub fn output_latency_us(&self) -> u32 {
        self.output_latency_us.load(Ordering::Relaxed)
    }

    fn lock(&self) -> MutexGuard<'_, MixerState> {
        self.state
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    fn lock_producers(&self) -> MutexGuard<'_, HashMap<String, ProducerState>> {
        self.producers
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    /// Queues interleaved PCM from a remote participant.
    ///
    /// Mono input at the mixer rate (remote microphones, T13) is up-mixed while it is
    /// queued; anything else is converted first. Measurements and per-voice leveling run
    /// before the playback lock is taken, so the output callback never waits on them.
    pub fn push_remote_samples(
        &self,
        participant_id: &str,
        samples: &[i16],
        sample_rate: u32,
        channels: u16,
    ) {
        if samples.is_empty() || sample_rate == 0 || channels == 0 {
            return;
        }
        PUSH_SCRATCH.with(|cell| {
            let mut scratch = cell.borrow_mut();
            self.push_with_scratch(participant_id, samples, sample_rate, channels, &mut scratch);
        });
    }

    fn push_with_scratch(
        &self,
        participant_id: &str,
        samples: &[i16],
        sample_rate: u32,
        channels: u16,
        scratch: &mut Vec<i16>,
    ) {
        let ch = self.channels as usize;
        let in_ch = channels as usize;
        // Leveling applies to microphones only (stream audio keys look like `identity#sid`).
        let level = self.voice_leveling() && !participant_id.contains('#');

        // The queued audio is in `data_ch` channels at the mixer rate (1 or `ch`): the
        // input itself, or `scratch` when it had to be converted or will be leveled.
        let direct = sample_rate == self.sample_rate && (in_ch == ch || in_ch == 1);
        let usable = samples.len() - samples.len() % in_ch;
        let data_ch = if direct { in_ch } else { ch };
        let use_scratch = !direct || level;
        if !direct {
            resample_linear_into(samples, sample_rate, channels, self.sample_rate, self.channels, scratch);
        } else if level {
            scratch.clear();
            scratch.extend_from_slice(&samples[..usable]);
        }
        if (use_scratch && scratch.is_empty()) || (!use_scratch && usable == 0) {
            return;
        }

        {
            let mut producers = self.lock_producers();
            let producer = match producers.get_mut(participant_id) {
                Some(p) => p,
                None => producers.entry(participant_id.to_string()).or_default(),
            };
            let data: &[i16] = if use_scratch { scratch } else { &samples[..usable] };
            let frame_len = (self.sample_rate as usize / 100 * data_ch).max(data_ch);
            for frame in data.chunks(frame_len) {
                producer.received.observe(frame);
            }
            if level {
                producer.leveler.process(scratch);
            }
        }
        let data: &[i16] = if use_scratch { scratch } else { &samples[..usable] };

        let mut state = self.lock();
        let participant = match state.participants.get_mut(participant_id) {
            Some(p) => p,
            None => state.participants.entry(participant_id.to_string()).or_default(),
        };
        if data_ch == ch {
            participant.buffer.extend(data.iter().copied());
        } else {
            // Mono → `ch` channels: duplicate each sample.
            for &v in data {
                for _ in 0..ch {
                    participant.buffer.push_back(v);
                }
            }
        }

        let len = participant.buffer.len();
        if len > self.max_buffered {
            // Drop the oldest samples, keeping frame alignment, and cross-fade the audio
            // that would have played next into what plays now: no click at the cut.
            let excess = (len - self.max_buffered).div_ceil(ch) * ch;
            let excess = excess.min(len);
            let fade = (self.sample_rate as usize * TRIM_FADE_MS / 1000).max(1);
            let fade_samples = (fade * ch).min(len - excess);
            for i in 0..fade_samples {
                let w = ((i / ch) + 1) as f32 / (fade + 1) as f32;
                let old = participant.buffer[i] as f32;
                let new = participant.buffer[excess + i] as f32;
                participant.buffer[excess + i] = (old + (new - old) * w).round() as i16;
            }
            participant.buffer.drain(..excess);
            participant.playout.per_ms = self.sample_rate as f64 / 1000.0;
            participant.playout.trims += 1;
            participant.playout.trimmed_frames += (excess / ch) as u64;
        }
    }

    /// Forgets a participant's buffered audio (their local volume and mute stay).
    pub fn remove_participant(&self, participant_id: &str) {
        self.lock_producers().remove(participant_id);
        self.lock().participants.remove(participant_id);
    }

    /// When deafened, all output is silence (remote audio is still drained).
    pub fn set_deafened(&self, deafened: bool) {
        self.deafened.store(deafened, Ordering::Relaxed);
    }

    pub fn is_deafened(&self) -> bool {
        self.deafened.load(Ordering::Relaxed)
    }

    /// Sets the general gain of all voices (`1.0` = unity, clamped to `0.0..=4.0`),
    /// on top of each person's volume. Stream audio is not affected (it has its own
    /// per-identity volumes). The output limiter keeps boosted mixes from clipping.
    pub fn set_voice_volume(&self, volume: f32) {
        let volume = if volume.is_finite() {
            volume.clamp(0.0, MAX_VOICE_VOLUME)
        } else {
            1.0
        };
        self.voice_volume.store(volume.to_bits(), Ordering::Relaxed);
    }

    pub fn voice_volume(&self) -> f32 {
        f32::from_bits(self.voice_volume.load(Ordering::Relaxed))
    }

    /// Microphone input gain and level meter.
    pub fn input_controls(&self) -> Arc<InputControls> {
        Arc::clone(&self.input)
    }

    /// Enables per-voice automatic leveling of remote microphones (quiet voices
    /// are raised, loud ones tamed). Resets each voice's leveler on change.
    pub fn set_voice_leveling(&self, enabled: bool) {
        if self.voice_leveling.swap(enabled, Ordering::Relaxed) != enabled {
            for producer in self.lock_producers().values_mut() {
                producer.leveler = SpeechAgc::new();
            }
        }
    }

    pub fn voice_leveling(&self) -> bool {
        self.voice_leveling.load(Ordering::Relaxed)
    }

    /// Sets a participant's playback gain (`1.0` = unity, clamped to `0.0..=4.0`).
    pub fn set_participant_volume(&self, participant_id: &str, volume: f32) {
        let volume = if volume.is_finite() {
            volume.clamp(0.0, MAX_PARTICIPANT_VOLUME)
        } else {
            1.0
        };
        self.lock()
            .settings
            .entry(participant_id.to_string())
            .or_default()
            .volume = volume;
    }

    /// Sets the playback gain of a participant's stream (screen share) audio,
    /// independent from their voice (`1.0` = unity, clamped to `0.0..=4.0`).
    /// Kept across stream restarts and participant leave/rejoin.
    pub fn set_stream_volume(&self, identity: &str, volume: f32) {
        let volume = if volume.is_finite() {
            volume.clamp(0.0, MAX_PARTICIPANT_VOLUME)
        } else {
            1.0
        };
        self.lock()
            .stream_volumes
            .insert(identity.to_string(), volume);
    }

    /// Locally mutes/unmutes a single participant.
    pub fn set_participant_muted(&self, participant_id: &str, muted: bool) {
        self.lock()
            .settings
            .entry(participant_id.to_string())
            .or_default()
            .muted = muted;
    }

    /// Fills `out` (interleaved, `out_channels`, `out_sample_rate`) with the
    /// current mix. Missing audio is rendered as silence.
    pub fn mix_into(&self, out: &mut [i16], out_sample_rate: u32, out_channels: u16) {
        if out.is_empty() {
            return;
        }
        let out_ch = out_channels.max(1) as usize;
        let out_rate = out_sample_rate.max(1);
        let out_frames = out.len() / out_ch;
        let ch = self.channels as usize;
        let deafened = self.is_deafened();

        let mut guard = self.lock();
        let state = &mut *guard;

        let exact =
            out_frames as f64 * self.sample_rate as f64 / out_rate as f64 + state.frac_carry;
        let in_frames = exact.floor().max(0.0) as usize;
        state.frac_carry = exact - in_frames as f64;
        let in_len = in_frames * ch;

        state.accum.clear();
        state.accum.resize(in_len, 0);
        state.stream_accum.clear();
        state.stream_accum.resize(in_len, 0);
        let mut has_stream = false;
        let voice_volume = self.voice_volume();

        let per_ms = self.sample_rate as f64 / 1000.0;
        if state.request_ema_frames <= 0.0 {
            state.request_ema_frames = 10.0 * per_ms;
        }
        state.request_ema_frames += (in_frames as f64 - state.request_ema_frames) * REQUEST_EMA_ALPHA;
        let prebuffer_frames = prebuffer_frames(state.request_ema_frames, per_ms);
        let fade_frames = (GAP_FADE_MS as f64 * per_ms).round().max(1.0) as usize;

        let window_frames = (DRIFT_WINDOW_MS * per_ms) as usize;
        let MixerState {
            participants,
            settings,
            accum,
            stream_accum,
            stream_volumes,
            underruns,
            block,
            ..
        } = &mut *state;
        let mut audible_flag = false;
        let audible = &mut audible_flag;
        for (key, participant) in participants.iter_mut() {
            let avail_frames = participant.buffer.len() / ch;
            participant.playout.per_ms = per_ms;
            if !participant.playing {
                if avail_frames < prebuffer_frames.max(1) {
                    continue;
                }
                participant.playing = true;
                participant.fade_in = true;
                participant.window_min_margin = usize::MAX;
                participant.window_frames = 0;
            }
            participant.playout.requests += 1;
            participant.playout.level_sum += avail_frames as u64;
            participant.playout.level_max = participant.playout.level_max.max(avail_frames);

            // Frames this request consumes at the current playback speed.
            let mut consume = (participant.frac + in_frames as f64 * participant.ratio).floor() as usize;
            if consume > avail_frames && avail_frames >= in_frames {
                // Speeding up but not enough queued for it: this request plays at 1×.
                participant.ratio = 1.0;
                participant.frac = 0.0;
                consume = in_frames;
            }
            let n_frames = in_frames.min(avail_frames);
            let starving = n_frames < in_frames;
            if starving {
                participant.playing = false;
                participant.ratio = 1.0;
                participant.frac = 0.0;
                participant.playout.underruns += 1;
                *underruns += 1;
            }
            let fade_in = std::mem::take(&mut participant.fade_in);
            let n = n_frames * ch;
            if n == 0 {
                continue;
            }
            // Voices and stream audio are summed apart: streams get their own volume
            // (by identity) and their own limiter below.
            let stream_identity = key.split_once('#').map(|(identity, _)| identity);
            let local = settings.get(key).copied().unwrap_or_default();
            let gain = if deafened || local.muted {
                0.0
            } else if let Some(identity) = stream_identity {
                stream_volumes.get(identity).copied().unwrap_or(1.0)
            } else {
                local.volume * voice_volume
            };
            let exact_path = starving || (participant.ratio == 1.0 && participant.frac == 0.0);
            block.clear();
            if exact_path {
                if gain > 0.0 {
                    block.extend(participant.buffer.drain(..n));
                } else {
                    // T12: silenced (deafened, muted, volume 0): consume without copying.
                    participant.buffer.drain(..n);
                }
            } else {
                if gain > 0.0 {
                    read_stretched(&participant.buffer, ch, participant.frac, participant.ratio, in_frames, block);
                }
                let exact = participant.frac + in_frames as f64 * participant.ratio;
                participant.buffer.drain(..consume * ch);
                participant.frac = exact - consume as f64;
            }
            if !starving {
                drift_step(participant, avail_frames - consume.min(avail_frames), in_frames, window_frames, per_ms);
            }
            let target = if stream_identity.is_some() {
                has_stream = true;
                &mut *stream_accum
            } else {
                &mut *accum
            };
            if gain > 0.0 {
                *audible = true;
                let unity = (gain - 1.0).abs() < f32::EPSILON;
                let fade_out_from = if starving {
                    n_frames.saturating_sub(fade_frames)
                } else {
                    usize::MAX
                };
                for (i, (acc, &s)) in target.iter_mut().zip(block.iter()).enumerate() {
                    let f = i / ch;
                    let env = gap_envelope(f, n_frames, fade_frames, fade_in, fade_out_from);
                    *acc += if unity && env == 1.0 {
                        s as i32
                    } else {
                        (s as f32 * gain * env).round() as i32
                    };
                }
            }
        }

        // Stream sub-mix limiter: same instant-attack / smooth-release law as the
        // output limiter, at STREAM_LIMIT_LEVEL, so loud streams keep headroom for voices.
        const SCALE: f32 = 1.0 / 32768.0;
        let release_coeff =
            (1.0 - (-(in_frames as f64) / (OUTPUT_LIMIT_RELEASE_S * self.sample_rate as f64)).exp())
                as f32;
        if has_stream || state.stream_reduction > 0.0 {
            let peak = state
                .stream_accum
                .iter()
                .fold(0.0f32, |m, &v| m.max((v as f32 * SCALE).abs()));
            let (prev, next) =
                limiter_step(1.0 - state.stream_reduction, peak, STREAM_LIMIT_LEVEL, release_coeff);
            state.stream_reduction = 1.0 - next;
            let MixerState { accum, stream_accum, .. } = &mut *state;
            for (i, (acc, &st)) in accum.iter_mut().zip(stream_accum.iter()).enumerate() {
                if st != 0 {
                    let g = gain_ramp(prev, next, i / ch, in_frames);
                    *acc += (st as f32 * g).round() as i32;
                }
            }
        }

        // Output stage: a peak limiter (instant attack, smooth
        // release, gain ramped across the block) and a soft clipper, so boosted
        // voices or several loud people at once never hard-clip.
        // T12: nothing audible this block (silence, deafened, everyone muted): the
        // limiter only recovers and the output is zeros, without per-sample work.
        let peak = if audible_flag {
            state
                .accum
                .iter()
                .fold(0.0f32, |m, &v| m.max((v as f32 * SCALE).abs()))
        } else {
            0.0
        };
        let (prev_gain, next_gain) = limiter_step(
            1.0 - state.limiter_reduction,
            peak,
            OUTPUT_LIMIT_LEVEL,
            release_coeff,
        );
        state.limiter_reduction = 1.0 - next_gain;
        if next_gain < 0.9 {
            state.limited_blocks += 1;
        }

        let MixerState { accum, mixed, soft_clipped, .. } = &mut *state;
        mixed.clear();
        // Also true for decoded silence (DTX): a zero peak means an all-zero mix.
        if peak == 0.0 {
            mixed.resize(in_len, 0);
        } else {
        mixed.extend(accum.iter().enumerate().map(|(i, &v)| {
            let g = gain_ramp(prev_gain, next_gain, i / ch, in_frames);
            let x = v as f32 * SCALE * g;
            if x.abs() > LIMITER_KNEE {
                *soft_clipped += 1;
            }
            let y = soft_limit(x);
            (y * 32768.0)
                .round()
                .clamp(i16::MIN as f32, i16::MAX as f32) as i16
        }));
        }

        // Keep the recent-output history (zeros while deafened).
        state.recent.extend(state.mixed.iter().copied());
        state.total_frames += in_frames as u64;
        if peak > 0.0 {
            self.out_audible_end.store(state.total_frames, Ordering::Relaxed);
        }
        self.out_total.store(state.total_frames, Ordering::Release);
        if state.recent.len() > self.snapshot_capacity {
            let excess = state.recent.len() - self.snapshot_capacity;
            state.recent.drain(..excess);
        }

        let used = out_frames * out_ch;
        if out_rate == self.sample_rate && out_ch == ch && state.mixed.len() == used {
            out[..used].copy_from_slice(&state.mixed);
        } else {
            stretch_frames_into(&state.mixed, ch, &mut out[..used], out_ch);
        }
        out[used..].fill(0);
    }

    /// Returns (and resets) how many times a playing participant ran dry: each one is a
    /// short gap heard locally (network jitter, or the output asking for more than arrived).
    pub fn take_underruns(&self) -> u64 {
        std::mem::take(&mut self.lock().underruns)
    }

    /// Returns (and resets) the playback and per-track reception counters.
    pub fn take_stats(&self) -> MixerStats {
        // Producer side first (never both locks at once).
        let mut received: HashMap<String, ReceivedStats> = self
            .lock_producers()
            .iter_mut()
            .map(|(k, p)| (k.clone(), p.received.take()))
            .collect();
        let mut state = self.lock();
        let mut tracks: Vec<TrackStats> = state
            .participants
            .iter_mut()
            .map(|(k, p)| TrackStats {
                key: k.clone(),
                received: received.remove(k).unwrap_or_default(),
                playout: p.playout.take(),
            })
            .collect();
        tracks.extend(received.into_iter().map(|(key, received)| TrackStats {
            key,
            received,
            playout: PlayoutStats::default(),
        }));
        tracks.retain(|t| t.received.frames > 0 || t.playout.requests > 0 || t.playout.trims > 0);
        tracks.sort_by(|a, b| a.key.cmp(&b.key));
        MixerStats {
            underruns: std::mem::take(&mut state.underruns),
            limited_blocks: std::mem::take(&mut state.limited_blocks),
            soft_clipped: std::mem::take(&mut state.soft_clipped),
            tracks,
        }
    }

    /// Returns the last `len` interleaved samples sent to the output (internal
    /// format), left-padded with zeros when less history is available.
    #[cfg(test)]
    pub fn recent_output_snapshot(&self, len: usize) -> Vec<i16> {
        let state = self.lock();
        let available = state.recent.len().min(len);
        let mut snapshot = vec![0i16; len - available];
        snapshot.extend(
            state
                .recent
                .iter()
                .skip(state.recent.len() - available)
                .copied(),
        );
        snapshot
    }

    /// Returns `(start_frame, samples)`: the mixed output (internal format)
    /// from absolute frame `from_frame` up to the newest mixed frame. When
    /// `from_frame` is older than the retained history, `start_frame` is the
    /// oldest frame still available (callers detect the gap by comparing).
    #[cfg(test)]
    pub fn output_since(&self, from_frame: u64) -> (u64, Vec<i16>) {
        let mut out = Vec::new();
        let start = self.output_since_into(from_frame, &mut out);
        (start, out)
    }

    /// `Some(end)` when everything mixed from absolute frame `from_frame` up to `end`
    /// (the newest frame) is digital silence; lock-free, so the echo canceller can feed
    /// zeros without copying the history.
    pub fn silent_output_until(&self, from_frame: u64) -> Option<u64> {
        let end = self.out_total.load(Ordering::Acquire);
        (self.out_audible_end.load(Ordering::Relaxed) <= from_frame && from_frame <= end).then_some(end)
    }

    /// Same as [`Self::output_since`], writing into `out` (cleared first) so a real-time
    /// caller reuses its buffer. Returns the start frame.
    pub fn output_since_into(&self, from_frame: u64, out: &mut Vec<i16>) -> u64 {
        out.clear();
        let state = self.lock();
        let ch = self.channels as usize;
        let retained = (state.recent.len() / ch) as u64;
        let oldest = state.total_frames - retained;
        let start = from_frame.clamp(oldest, state.total_frames);
        let skip = ((start - oldest) as usize) * ch;
        let (a, b) = state.recent.as_slices();
        if skip < a.len() {
            out.extend_from_slice(&a[skip..]);
            out.extend_from_slice(b);
        } else {
            out.extend_from_slice(&b[skip - a.len()..]);
        }
        start
    }
}

/// Reads `out_frames` frames from `buffer` starting at fractional position `frac`,
/// advancing `ratio` input frames per output frame (linear interpolation; the last
/// frame repeats when the lookahead is not queued yet).
fn read_stretched(buffer: &VecDeque<i16>, ch: usize, frac: f64, ratio: f64, out_frames: usize, out: &mut Vec<i16>) {
    let avail = buffer.len() / ch;
    if avail == 0 {
        return;
    }
    for j in 0..out_frames {
        let pos = frac + j as f64 * ratio;
        let i0 = (pos as usize).min(avail - 1);
        let i1 = (i0 + 1).min(avail - 1);
        let t = pos - pos.floor();
        for c in 0..ch {
            let a = buffer[i0 * ch + c] as i32;
            let b = buffer[i1 * ch + c] as i32;
            out.push(lerp_i16(a, b, t));
        }
    }
}

/// Updates the drift window of a playing participant with the `margin` (frames left
/// after this request) and picks the playback speed for the next window.
fn drift_step(p: &mut ParticipantState, margin: usize, request: usize, window: usize, per_ms: f64) {
    p.window_min_margin = p.window_min_margin.min(margin);
    p.window_frames += request;
    if p.ratio > 1.0 {
        p.playout.speedup_requests += 1;
    } else if p.ratio < 1.0 {
        p.playout.slowdown_requests += 1;
    }
    if p.window_frames < window.max(1) {
        return;
    }
    let low_ms = p.window_min_margin as f64 / per_ms;
    p.ratio = if low_ms > DRIFT_HIGH_MS {
        // Far off, or still high after a faster window: the card is slower than that.
        if low_ms > DRIFT_FAR_MS || p.ratio > 1.0 { 1.0 + DRIFT_FAR_STEP } else { 1.0 + DRIFT_STEP }
    } else if low_ms <= DRIFT_LOW_MS {
        // Nearly dry, or still short after a slower window: the card is faster than that.
        if p.ratio < 1.0 || low_ms < DRIFT_LOW_MS / 2.0 { 1.0 - DRIFT_FAR_STEP } else { 1.0 - DRIFT_STEP }
    } else if (p.ratio > 1.0 && low_ms <= PREBUFFER_MARGIN_MS) || (p.ratio < 1.0 && low_ms >= PREBUFFER_MARGIN_MS) {
        1.0 // back at the target: play at the card's pace again
    } else {
        p.ratio
    };
    if p.ratio == 1.0 {
        // Back to the exact path (a sub-sample jump, inaudible).
        p.frac = 0.0;
    }
    p.window_min_margin = usize::MAX;
    p.window_frames = 0;
}

/// Frames to queue before a participant resumes after running dry.
fn prebuffer_frames(request_ema_frames: f64, per_ms: f64) -> usize {
    let ms = (request_ema_frames / per_ms + PREBUFFER_MARGIN_MS).clamp(PREBUFFER_MIN_MS, PREBUFFER_MAX_MS);
    (ms * per_ms).round() as usize
}

/// Gain envelope at frame `f` of a block of `n_frames`: linear fade-in over the first
/// `fade` frames after a gap, fade-out over the last ones before a gap.
#[inline]
fn gap_envelope(f: usize, n_frames: usize, fade: usize, fade_in: bool, fade_out_from: usize) -> f32 {
    let mut env = 1.0f32;
    if fade_in && f < fade {
        env *= (f + 1) as f32 / (fade + 1) as f32;
    }
    if f >= fade_out_from {
        env *= (n_frames - f) as f32 / (fade + 1) as f32;
    }
    env
}

/// One block of a peak limiter: returns `(previous_gain, next_gain)`. The gain drops
/// at once to keep `peak` under `level` and recovers with `release_coeff` per block.
fn limiter_step(prev: f32, peak: f32, level: f32, release_coeff: f32) -> (f32, f32) {
    let prev = if prev.is_finite() { prev.clamp(0.0, 1.0) } else { 1.0 };
    let target = if peak > level { level / peak } else { 1.0 };
    let next = if target < prev {
        target
    } else {
        prev + (target - prev) * release_coeff
    };
    let next = if next.is_finite() { next.clamp(0.0, 1.0) } else { 1.0 };
    (prev, next)
}

/// Reads channel `out_c` of `frame`, adapting from `in_ch` to `out_ch` channels
/// (average for down-mix to mono, duplication for up-mix from mono).
#[inline]
fn frame_sample(input: &[i16], in_ch: usize, frame: usize, out_c: usize, out_ch: usize) -> i32 {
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

#[inline]
fn lerp_i16(a: i32, b: i32, frac: f64) -> i16 {
    let v = a as f64 + (b - a) as f64 * frac;
    v.round().clamp(i16::MIN as f64, i16::MAX as f64) as i16
}

/// Stretches `input` (frames of `in_ch`) to exactly fill `out` (frames of `out_ch`).
fn stretch_frames_into(input: &[i16], in_ch: usize, out: &mut [i16], out_ch: usize) {
    let in_frames = input.len() / in_ch.max(1);
    let out_frames = out.len() / out_ch.max(1);
    if in_frames == 0 || out_frames == 0 {
        out.fill(0);
        return;
    }
    let step = in_frames as f64 / out_frames as f64;
    for i in 0..out_frames {
        let pos = i as f64 * step;
        let i0 = (pos as usize).min(in_frames - 1);
        let i1 = (i0 + 1).min(in_frames - 1);
        let frac = pos - i0 as f64;
        for c in 0..out_ch {
            let a = frame_sample(input, in_ch, i0, c, out_ch);
            let b = frame_sample(input, in_ch, i1, c, out_ch);
            out[i * out_ch + c] = lerp_i16(a, b, frac);
        }
    }
}

/// Stateless linear resampler + channel adapter for a self-contained buffer.
#[cfg(test)]
pub fn resample_linear_i16(
    input: &[i16],
    in_rate: u32,
    in_ch: u16,
    out_rate: u32,
    out_ch: u16,
) -> Vec<i16> {
    let mut out = Vec::new();
    resample_linear_into(input, in_rate, in_ch, out_rate, out_ch, &mut out);
    out
}

/// [`resample_linear_i16`] into a reused buffer (cleared first).
pub fn resample_linear_into(
    input: &[i16],
    in_rate: u32,
    in_ch: u16,
    out_rate: u32,
    out_ch: u16,
    out: &mut Vec<i16>,
) {
    out.clear();
    if in_rate == 0 || out_rate == 0 || in_ch == 0 || out_ch == 0 {
        return;
    }
    let (in_ch, out_ch) = (in_ch as usize, out_ch as usize);
    let in_frames = input.len() / in_ch;
    if in_frames == 0 {
        return;
    }
    let out_frames = ((in_frames as u64 * out_rate as u64) / in_rate as u64) as usize;
    let step = in_rate as f64 / out_rate as f64;
    out.reserve(out_frames * out_ch);
    for i in 0..out_frames {
        let pos = i as f64 * step;
        let i0 = (pos as usize).min(in_frames - 1);
        let i1 = (i0 + 1).min(in_frames - 1);
        let frac = pos - i0 as f64;
        for c in 0..out_ch {
            let a = frame_sample(input, in_ch, i0, c, out_ch);
            let b = frame_sample(input, in_ch, i1, c, out_ch);
            out.push(lerp_i16(a, b, frac));
        }
    }
}

/// Stateful linear resampler for continuous streams (e.g. a `cpal` input
/// callback). Keeps the fractional read position and the previous frame so
/// chunk boundaries are seamless and rates don't drift.
#[derive(Debug, Clone)]
pub struct StreamingResampler {
    in_ch: usize,
    out_ch: usize,
    same_rate: bool,
    step: f64,
    pos: f64,
    last: Vec<i32>,
    has_last: bool,
}

impl StreamingResampler {
    pub fn new(in_rate: u32, in_ch: u16, out_rate: u32, out_ch: u16) -> Self {
        let in_rate = in_rate.max(1);
        let out_rate = out_rate.max(1);
        let out_ch = out_ch.max(1) as usize;
        Self {
            in_ch: in_ch.max(1) as usize,
            out_ch,
            same_rate: in_rate == out_rate,
            step: in_rate as f64 / out_rate as f64,
            pos: 0.0,
            last: vec![0; out_ch],
            has_last: false,
        }
    }

    /// `true` when input is forwarded unchanged.
    pub fn is_passthrough(&self) -> bool {
        self.same_rate && self.in_ch == self.out_ch
    }

    /// Appends resampled/adapted output for `input` to `out`.
    pub fn process(&mut self, input: &[i16], out: &mut Vec<i16>) {
        let (in_ch, out_ch) = (self.in_ch, self.out_ch);
        let new_frames = input.len() / in_ch;
        if new_frames == 0 {
            return;
        }
        if self.is_passthrough() {
            out.extend_from_slice(&input[..new_frames * in_ch]);
            return;
        }
        if self.same_rate {
            for f in 0..new_frames {
                for c in 0..out_ch {
                    out.push(frame_sample(input, in_ch, f, c, out_ch) as i16);
                }
            }
            return;
        }

        let offset = usize::from(self.has_last);
        let ext_len = new_frames + offset;
        let last = &self.last;
        let get = |idx: usize, c: usize| -> i32 {
            if offset == 1 && idx == 0 {
                last[c]
            } else {
                frame_sample(input, in_ch, idx - offset, c, out_ch)
            }
        };

        let mut pos = self.pos;
        let limit = (ext_len - 1) as f64;
        while pos < limit {
            let i0 = pos as usize;
            let frac = pos - i0 as f64;
            for c in 0..out_ch {
                out.push(lerp_i16(get(i0, c), get(i0 + 1, c), frac));
            }
            pos += self.step;
        }

        // The extended sequence always ends with the newest input frame.
        self.pos = pos - limit;
        for c in 0..out_ch {
            self.last[c] = frame_sample(input, in_ch, new_frames - 1, c, out_ch);
        }
        self.has_last = true;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mix_respects_participant_volume_and_mute() {
        let mixer = AudioMixer::new(48_000, 1);
        mixer.push_remote_samples("alice", &[1000; 480], 48_000, 1);
        mixer.push_remote_samples("bob", &[3000; 480], 48_000, 1);
        mixer.set_participant_volume("bob", 0.5);

        let mut out = vec![0i16; 480];
        mixer.mix_into(&mut out, 48_000, 1);
        assert!(out.iter().all(|&s| s == 2500), "1000 + 3000*0.5");

        mixer.set_participant_muted("alice", true);
        mixer.push_remote_samples("alice", &[1000; 480], 48_000, 1);
        mixer.push_remote_samples("bob", &[3000; 480], 48_000, 1);
        mixer.mix_into(&mut out, 48_000, 1);
        assert!(out.iter().all(|&s| s == 1500), "alice muted");

        // Overload is limited below full scale instead of hard-clipping.
        const CEILING: i16 = (crate::audio::LIMITER_CEILING * 32768.0) as i16 + 1;
        mixer.set_participant_muted("alice", false);
        mixer.set_participant_volume("bob", 1.0);
        mixer.push_remote_samples("alice", &[30_000; 480], 48_000, 1);
        mixer.push_remote_samples("bob", &[30_000; 480], 48_000, 1);
        mixer.mix_into(&mut out, 48_000, 1);
        assert!(out.iter().all(|&s| s > 20_000 && s <= CEILING), "{:?}", &out[..4]);

        mixer.push_remote_samples("alice", &[-30_000; 480], 48_000, 1);
        mixer.push_remote_samples("bob", &[-30_000; 480], 48_000, 1);
        mixer.mix_into(&mut out, 48_000, 1);
        assert!(out.iter().all(|&s| s < -20_000 && s >= -CEILING));
    }

    #[test]
    fn local_volume_and_mute_survive_track_removal() {
        let mixer = AudioMixer::new(48_000, 1);
        mixer.set_participant_volume("bob", 0.5);
        mixer.set_participant_muted("alice", true);
        mixer.push_remote_samples("alice", &[1000; 480], 48_000, 1);
        mixer.push_remote_samples("bob", &[2000; 480], 48_000, 1);
        // Both unpublish (or reconnect): their tracks are removed…
        mixer.remove_participant("alice");
        mixer.remove_participant("bob");
        // …and the next tracks keep the local mute and volume.
        mixer.push_remote_samples("alice", &[1000; 480], 48_000, 1);
        mixer.push_remote_samples("bob", &[2000; 480], 48_000, 1);
        let mut out = vec![0i16; 480];
        mixer.mix_into(&mut out, 48_000, 1);
        assert!(out.iter().all(|&s| s == 1000), "alice muted, bob at 50 %: {:?}", &out[..4]);

        mixer.set_participant_muted("alice", false);
        mixer.push_remote_samples("alice", &[1000; 480], 48_000, 1);
        mixer.mix_into(&mut out, 48_000, 1);
        assert!(out.iter().all(|&s| s == 1000), "unmuted alice at 100 %");
    }

    #[test]
    fn boost_above_unity_is_real_gain_and_never_clips() {
        let mixer = AudioMixer::new(48_000, 1);
        // Quiet voice at 300 %: amplified 3x, untouched by the limiter.
        mixer.set_participant_volume("quiet", 3.0);
        mixer.push_remote_samples("quiet", &[2000; 480], 48_000, 1);
        let mut out = vec![0i16; 480];
        mixer.mix_into(&mut out, 48_000, 1);
        assert!(out.iter().all(|&s| s == 6000), "{:?}", &out[..4]);

        // Loud voice at 300 % plus master boost: limited, never past the ceiling.
        const CEILING: i16 = (crate::audio::LIMITER_CEILING * 32768.0) as i16 + 1;
        mixer.set_voice_volume(2.0);
        for _ in 0..10 {
            let wave: Vec<i16> = (0..480)
                .map(|i| ((i as f32 * 0.13).sin() * 20_000.0) as i16)
                .collect();
            mixer.push_remote_samples("quiet", &wave, 48_000, 1);
            mixer.mix_into(&mut out, 48_000, 1);
            assert!(out.iter().all(|&s| s.abs() <= CEILING));
        }
        // After the peak the limiter releases back to unity.
        mixer.set_voice_volume(1.0);
        for _ in 0..200 {
            mixer.push_remote_samples("quiet", &[2000; 480], 48_000, 1);
            mixer.mix_into(&mut out, 48_000, 1);
        }
        assert!(out.iter().all(|&s| (s - 6000).abs() <= 2), "{:?}", &out[..4]);
    }

    #[test]
    fn voice_volume_scales_voices_only_and_is_clamped() {
        let mixer = AudioMixer::new(48_000, 1);
        mixer.set_voice_volume(0.5);
        mixer.push_remote_samples("a", &[4000; 480], 48_000, 1);
        mixer.push_remote_samples("b#TR_s", &[1000; 480], 48_000, 1);
        let mut out = vec![0i16; 480];
        mixer.mix_into(&mut out, 48_000, 1);
        assert!(out.iter().all(|&s| s == 2000 + 1000), "{:?}", &out[..4]);
        mixer.set_voice_volume(f32::NAN);
        assert_eq!(mixer.voice_volume(), 1.0);
        mixer.set_voice_volume(99.0);
        assert_eq!(mixer.voice_volume(), MAX_VOICE_VOLUME);
    }

    #[test]
    fn stream_audio_has_its_own_volume_and_never_buries_the_voice() {
        let mixer = AudioMixer::new(48_000, 1);
        let mut out = vec![0i16; 480];

        // Stream volume is per identity, independent of the voice volume.
        mixer.set_participant_volume("ana", 0.5);
        mixer.set_stream_volume("ana", 0.25);
        mixer.push_remote_samples("ana", &[4000; 480], 48_000, 1);
        mixer.push_remote_samples("ana#TR_a", &[4000; 480], 48_000, 1);
        mixer.mix_into(&mut out, 48_000, 1);
        assert!(out.iter().all(|&s| s == 2000 + 1000), "{:?}", &out[..4]);

        // A full-scale stream (mastered music/game) next to a normal voice: the stream
        // is limited on its own, so the voice keeps (almost) all of its level instead of
        // being pulled down by the output limiter.
        mixer.set_participant_volume("ana", 1.0);
        mixer.set_stream_volume("ana", 1.0);
        let voice = 6000i16;
        for _ in 0..100 {
            mixer.push_remote_samples("luis", &[voice; 480], 48_000, 1);
            mixer.push_remote_samples("ana#TR_a", &[32_000; 480], 48_000, 1);
            mixer.mix_into(&mut out, 48_000, 1);
        }
        let stream_alone = (STREAM_LIMIT_LEVEL * 32768.0) as i16;
        let expected = voice as i32 + stream_alone as i32;
        assert!(
            out.iter().all(|&s| (s as i32 - expected).abs() <= 40),
            "voice + limited stream ≈ {expected}, got {:?}",
            &out[..4]
        );

        // The stream setting survives the stream's buffer being removed.
        mixer.remove_participant("ana#TR_a");
        mixer.set_stream_volume("ana", 0.0);
        mixer.push_remote_samples("ana#TR_b", &[4000; 480], 48_000, 1);
        mixer.mix_into(&mut out, 48_000, 1);
        assert!(out.iter().all(|&s| s == 0));
    }

    #[test]
    fn voice_leveling_raises_quiet_microphones_but_not_streams() {
        let mixer = AudioMixer::new(48_000, 1);
        mixer.set_voice_leveling(true);
        let mut out = vec![0i16; 480];
        let quiet: Vec<i16> = (0..480)
            .map(|i| ((i as f32 * 0.2).sin() * 1500.0) as i16)
            .collect();
        // Speech with pauses (the leveler ignores steady background).
        let pause = vec![0i16; 480];
        for i in 0..201 {
            let frame = if i % 50 < 40 { &quiet } else { &pause };
            mixer.push_remote_samples("mic", frame, 48_000, 1);
            mixer.mix_into(&mut out, 48_000, 1);
        }
        let peak_mic = out.iter().map(|s| s.unsigned_abs()).max().unwrap();
        assert!(peak_mic > 3000, "leveled peak {peak_mic}");

        for _ in 0..200 {
            mixer.push_remote_samples("mic#TR_screen", &quiet, 48_000, 1);
            mixer.mix_into(&mut out, 48_000, 1);
        }
        let peak_stream = out.iter().map(|s| s.unsigned_abs()).max().unwrap();
        assert!(peak_stream <= 1500, "stream untouched {peak_stream}");

        mixer.set_voice_leveling(false);
        mixer.push_remote_samples("mic", &quiet, 48_000, 1);
        mixer.mix_into(&mut out, 48_000, 1);
        assert!(out.iter().map(|s| s.unsigned_abs()).max().unwrap() <= 1500);
    }

    #[test]
    fn deafen_zeros_output_and_keeps_recent_snapshot_clean() {
        let mixer = AudioMixer::new(48_000, 1);
        mixer.set_deafened(true);
        assert!(mixer.is_deafened());
        mixer.push_remote_samples("alice", &[5000; 480], 48_000, 1);

        let mut out = vec![123i16; 480];
        mixer.mix_into(&mut out, 48_000, 1);
        assert!(out.iter().all(|&s| s == 0));
        assert!(mixer.recent_output_snapshot(480).iter().all(|&s| s == 0));

        // Buffered audio was drained while deafened: no stale burst afterwards.
        mixer.set_deafened(false);
        mixer.mix_into(&mut out, 48_000, 1);
        assert!(out.iter().all(|&s| s == 0));
    }

    #[test]
    fn resample_linear_converts_44100_stereo_to_48000_mono() {
        let frames = 4410usize;
        let freq = 440.0f64;
        let mut input = Vec::with_capacity(frames * 2);
        for i in 0..frames {
            let v =
                (10_000.0 * (2.0 * std::f64::consts::PI * freq * i as f64 / 44_100.0).sin()) as i16;
            input.push(v);
            input.push(v);
        }
        let out = resample_linear_i16(&input, 44_100, 2, 48_000, 1);
        let expected = (input.len() * 48_000 / 44_100) / 2;
        assert!(
            (out.len() as i64 - expected as i64).abs() <= 1,
            "len {}",
            out.len()
        );

        for (k, &s) in out.iter().enumerate().take(out.len() - 1) {
            let ideal = 10_000.0 * (2.0 * std::f64::consts::PI * freq * k as f64 / 48_000.0).sin();
            assert!(
                (s as f64 - ideal).abs() < 150.0,
                "frame {k}: {s} vs {ideal}"
            );
        }
    }

    #[test]
    fn resample_handles_channel_adaptation_and_empty_input() {
        assert!(resample_linear_i16(&[], 48_000, 1, 48_000, 2).is_empty());
        assert_eq!(
            resample_linear_i16(&[100, 300], 48_000, 2, 48_000, 1),
            vec![200]
        );
        assert_eq!(
            resample_linear_i16(&[7, 9], 48_000, 1, 48_000, 2),
            vec![7, 7, 9, 9]
        );
    }

    #[test]
    fn mix_into_converts_to_output_format() {
        let mixer = AudioMixer::new(48_000, 1);
        mixer.push_remote_samples("a", &[800; 480], 48_000, 1);
        // 10 ms at 44.1 kHz stereo.
        let mut out = vec![0i16; 441 * 2];
        mixer.mix_into(&mut out, 44_100, 2);
        assert!(out.iter().all(|&s| s == 800));
    }

    #[test]
    fn push_resamples_foreign_input_and_bounds_latency() {
        let mixer = AudioMixer::new(48_000, 2);
        // 1 s of 24 kHz mono -> exceeds the 200 ms cap.
        mixer.push_remote_samples("a", &vec![500; 24_000], 24_000, 1);
        let mut out = vec![0i16; 48_000 * 2];
        mixer.mix_into(&mut out, 48_000, 2);
        // 200 ms played; the last 2 ms fade out because the participant runs dry.
        let full = out.iter().filter(|&&s| s == 500).count();
        assert_eq!(full, 48 * 2 * (MAX_BUFFER_MS - GAP_FADE_MS));
        let played = out.iter().filter(|&&s| s != 0).count();
        assert_eq!(played, 48 * 2 * MAX_BUFFER_MS);
        assert_eq!(mixer.take_underruns(), 1);
    }

    /// 10 ms network frames against 25 ms output periods (cpal/ALSA default): after the
    /// first gap the cushion absorbs the mismatch, so the voice plays without holes.
    #[test]
    fn prebuffer_absorbs_period_mismatch_without_repeated_gaps() {
        let mixer = AudioMixer::new(48_000, 1);
        let mut out = vec![0i16; 1200];
        let mut gaps_second_half = 0;
        for t in 0..4000u32 {
            if t % 10 == 0 {
                mixer.push_remote_samples("ana", &[3000; 480], 48_000, 1);
            }
            if t % 25 == 0 {
                mixer.mix_into(&mut out, 48_000, 1);
                if t >= 2000 {
                    gaps_second_half += out.iter().filter(|&&s| s < 3000).count();
                }
            }
        }
        assert_eq!(gaps_second_half, 0, "steady state must have no holes");
        assert!(mixer.take_underruns() <= 2);
    }

    /// Simulates `secs` of 10 ms network frames against 25 ms output periods on a card
    /// whose clock runs `card_ppm` fast (+) or slow (−) relative to the network.
    fn drift_run(secs: u32, card_ppm: f64) -> (PlayoutStats, usize) {
        let mixer = AudioMixer::new(48_000, 1);
        let mut out = vec![0i16; 1200];
        let period_ms = 25.0 / (1.0 + card_ppm * 1e-6);
        let mut next_mix = 0.0f64;
        let mut holes = 0usize;
        let mut playout = PlayoutStats::default();
        for t in 0..(secs * 100) {
            mixer.push_remote_samples("ana", &[3000; 480], 48_000, 1);
            let now = t as f64 * 10.0 + 10.0;
            while next_mix <= now {
                mixer.mix_into(&mut out, 48_000, 1);
                if t >= 300 {
                    holes += out.iter().filter(|&&s| s < 2990).count();
                }
                next_mix += period_ms;
            }
            if t % 3000 == 2999 {
                let st = mixer.take_stats();
                let p = st.tracks[0].playout;
                playout.trims += p.trims;
                playout.underruns += p.underruns;
                playout.speedup_requests += p.speedup_requests;
                playout.slowdown_requests += p.slowdown_requests;
                playout.level_max = playout.level_max.max(p.level_max);
                playout.per_ms = p.per_ms;
            }
        }
        (playout, holes)
    }

    /// A slow card (Bluetooth/USB, −2000 ppm) used to let latency creep up to 200 ms and
    /// then cut; the drift correction keeps it near the target without trimming.
    #[test]
    fn slow_card_drift_is_absorbed_without_trims() {
        let (p, holes) = drift_run(120, -2000.0);
        assert_eq!(p.trims, 0, "{p:?}");
        assert!(p.level_max_ms() < 110.0, "level max {:.1} ms", p.level_max_ms());
        assert!(p.speedup_requests > 0);
        assert_eq!(holes, 0);
    }

    /// A fast card used to run dry every few seconds (a gap); now playback slows a hair.
    #[test]
    fn fast_card_drift_is_absorbed_without_gaps() {
        let (p, holes) = drift_run(120, 2000.0);
        assert_eq!(holes, 0, "{p:?}");
        assert!(p.slowdown_requests > 0);
        assert_eq!(p.trims, 0);
    }

    /// Cutting old audio at the cap cross-fades into the newer audio: no step.
    #[test]
    fn trim_at_the_cap_crossfades_and_is_counted() {
        let mixer = AudioMixer::new(48_000, 1);
        mixer.push_remote_samples("a", &vec![1000; 48 * 50], 48_000, 1);
        mixer.push_remote_samples("a", &vec![-1000; 48 * 200], 48_000, 1);
        let mut out = vec![0i16; 480];
        mixer.mix_into(&mut out, 48_000, 1);
        let max_step = out.windows(2).map(|w| (w[1] as i32 - w[0] as i32).abs()).max().unwrap();
        assert!(max_step < 60, "step of {max_step} at the cut");
        assert!(out[0] > 900, "{}", out[0]);
        assert_eq!(out[200], -1000);
        let st = mixer.take_stats();
        let p = st.tracks[0].playout;
        assert_eq!(p.trims, 1);
        assert!((p.trimmed_ms() - 50.0).abs() < 0.5, "{}", p.trimmed_ms());
        assert_eq!(p.requests, 1);
        assert!((p.level_avg_ms() - 200.0).abs() < 0.5);
    }

    #[test]
    fn output_latency_is_published() {
        let mixer = AudioMixer::new(48_000, 2);
        assert_eq!(mixer.output_latency_us(), 0);
        mixer.set_output_latency_us(31_000);
        assert_eq!(mixer.output_latency_us(), 31_000);
    }

    #[test]
    fn received_stats_measure_level_clipping_and_holes() {
        let mixer = AudioMixer::new(48_000, 1);
        let loud: Vec<i16> = (0..480).map(|i| ((i as f32 * 0.3).sin() * 10_000.0) as i16).collect();
        for i in 0..20 {
            let frame = if i == 10 { vec![0i16; 480] } else { loud.clone() };
            mixer.push_remote_samples("deck", &frame, 48_000, 1);
        }
        mixer.push_remote_samples("deck", &[32_767; 480], 48_000, 1);
        let stats = mixer.take_stats();
        let (key, r) = (&stats.tracks[0].key, &stats.tracks[0].received);
        assert_eq!(key, "deck");
        assert_eq!(r.frames, 21);
        assert_eq!(r.dips, 1, "one 10 ms hole between loud frames");
        assert_eq!(r.near_clip, 480);
        assert!(r.peak_dbfs() > -0.1);
        let level = r.active_dbfs().unwrap();
        assert!(level > -12.0 && level < -5.0, "{level}");
        // Reset after taking.
        assert!(mixer.take_stats().tracks.is_empty());
    }

    /// The limiter catches the onset of a loud burst within 1 ms instead of ramping
    /// down across the whole output block (which pushed the onset into the soft clipper).
    #[test]
    fn limiter_attack_is_fast_even_with_long_output_blocks() {
        let mixer = AudioMixer::new(48_000, 1);
        mixer.set_participant_volume("a", 3.0);
        let mut out = vec![0i16; 1536]; // 32 ms block, as PipeWire/ALSA gives here
        mixer.push_remote_samples("a", &vec![1000; 1536], 48_000, 1);
        mixer.mix_into(&mut out, 48_000, 1);
        // Sudden loud burst: 3 × 20000 would be far above full scale.
        mixer.push_remote_samples("a", &vec![20_000; 1536], 48_000, 1);
        mixer.mix_into(&mut out, 48_000, 1);
        let knee = (LIMITER_KNEE * 32768.0) as i16;
        let over = out.iter().filter(|&&s| s > knee).count();
        assert!(over <= crate::audio::ATTACK_RAMP, "{over} samples in the soft clipper");
        let stats = mixer.take_stats();
        assert!(stats.limited_blocks >= 1);
        assert!(stats.soft_clipped <= crate::audio::ATTACK_RAMP as u64);
    }

    /// A gap fades out and the resumed audio fades in, instead of a hard step.
    #[test]
    fn gaps_fade_instead_of_clicking() {
        let mixer = AudioMixer::new(48_000, 1);
        let mut out = vec![0i16; 960];
        mixer.push_remote_samples("ana", &[10_000; 480], 48_000, 1);
        mixer.mix_into(&mut out, 48_000, 1);
        assert_eq!(out[0], 10_000, "a new track starts at once");
        assert!(out[479] < 200, "fades out before the gap: {}", out[479]);
        assert!(out[480..].iter().all(|&s| s == 0));

        // Not enough queued yet: stays silent while rebuilding the cushion.
        mixer.push_remote_samples("ana", &[10_000; 480], 48_000, 1);
        mixer.mix_into(&mut out, 48_000, 1);
        assert!(out.iter().all(|&s| s == 0));
        for _ in 0..6 {
            mixer.push_remote_samples("ana", &[10_000; 480], 48_000, 1);
        }
        mixer.mix_into(&mut out, 48_000, 1);
        assert!(out[0] < 200, "fades in after the gap: {}", out[0]);
        assert_eq!(out[959], 10_000);
    }

    #[test]
    fn remove_participant_drops_audio_and_snapshot_tracks_output() {
        let mixer = AudioMixer::new(48_000, 1);
        mixer.push_remote_samples("a", &[42; 480], 48_000, 1);
        let mut out = vec![0i16; 480];
        mixer.mix_into(&mut out, 48_000, 1);
        let snap = mixer.recent_output_snapshot(960);
        assert_eq!(snap.len(), 960);
        assert!(snap[..480].iter().all(|&s| s == 0));
        assert!(snap[480..].iter().all(|&s| s == 42));

        mixer.push_remote_samples("a", &[42; 480], 48_000, 1);
        mixer.remove_participant("a");
        mixer.mix_into(&mut out, 48_000, 1);
        assert!(out.iter().all(|&s| s == 0));
    }

    #[test]
    fn output_since_tracks_absolute_positions() {
        let mixer = AudioMixer::new(48_000, 1);
        let mut out = vec![0i16; 480];
        assert_eq!(mixer.output_since(0), (0, Vec::new()));
        mixer.push_remote_samples("a", &[7; 480], 48_000, 1);
        mixer.mix_into(&mut out, 48_000, 1);
        mixer.push_remote_samples("a", &[9; 480], 48_000, 1);
        mixer.mix_into(&mut out, 48_000, 1);
        assert_eq!(mixer.output_since(u64::MAX), (960, Vec::new()));
        let (start, tail) = mixer.output_since(470);
        assert_eq!(start, 470);
        assert_eq!(tail.len(), 490);
        assert!(tail[..10].iter().all(|&s| s == 7));
        assert!(tail[10..].iter().all(|&s| s == 9));
        // Beyond the end: empty, clamped to the end.
        assert_eq!(mixer.output_since(5000), (960, Vec::new()));
        // Older than the retained 1 s history: clamped to the oldest frame.
        for _ in 0..200 {
            mixer.mix_into(&mut out, 48_000, 1);
        }
        let (start, tail) = mixer.output_since(0);
        assert_eq!(start, 202 * 480 - 48_000);
        assert_eq!(tail.len(), 48_000);
    }

    #[test]
    fn streaming_resampler_is_continuous_across_chunks() {
        let mut rs = StreamingResampler::new(44_100, 2, 48_000, 1);
        let mut out = Vec::new();
        let chunk = vec![1234i16; 441 * 2];
        for _ in 0..100 {
            rs.process(&chunk, &mut out);
        }
        // 1 s of input -> ~48000 output frames (one frame of look-ahead latency).
        assert!((out.len() as i64 - 48_000).abs() <= 2, "len {}", out.len());
        assert!(out.iter().all(|&s| s == 1234));

        let mut pass = StreamingResampler::new(48_000, 1, 48_000, 1);
        assert!(pass.is_passthrough());
        let mut out = Vec::new();
        pass.process(&[1, 2, 3], &mut out);
        assert_eq!(out, vec![1, 2, 3]);
    }
}
