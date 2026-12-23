//! DeepFilterNet3 noise suppression for the native microphone (speech mode).
//!
//! DeepFilterNet3 (libDF + tract, vendored in `vendor/deep_filter`) is a full-band
//! 48 kHz speech enhancement network: it removes non-stationary noise (keyboards,
//! clicks, dogs, dishes, background voices) that WebRTC NS cannot and that RNNoise
//! only handles with audible artefacts. It costs ~1-3 ms of CPU per 10 ms frame and
//! allocates while inferring, so it never runs inside the cpal callback:
//!
//! ```text
//! cpal callback ──(10 ms frame, bounded channel)──▶ "native-audio-dfn" thread
//!                                                    DeepFilterNet3 → CaptureTail → pcm_tx
//! ```
//!
//! The worker owns its own [`CaptureTail`] (voice filters, AGC, gate, meter), so frames
//! reach LiveKit without waiting for the next capture callback. The model is loaded in
//! the worker the first time it is asked for (≈ 0.1-0.5 s); until it is ready, and if it
//! ever fails, the callback keeps processing inline (RNNoise), so the microphone never
//! goes silent. A worker that falls behind drops frames instead of building latency.
//!
//! Latency: DeepFilterNet3 adds 40 ms of algorithmic delay (20 ms window, 10 ms hop,
//! 2 frames of look-ahead) versus ~10 ms for RNNoise.
//!
//! Attenuation limit: «Intensidad» in the settings ([`InputControls::ai_attenuation_db`],
//! applied live). `DISCORD2_DFN_ATTEN_DB` overrides it for tests (`100` = unlimited).
//!
//! [`InputControls::ai_attenuation_db`]: super::InputControls::ai_attenuation_db

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender, TrySendError};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Instant;

use tracing::{error, info, warn};

use super::CaptureTail;

/// Samples per frame (10 ms at 48 kHz): DeepFilterNet3's hop size.
pub const DFN_FRAME: usize = 480;
const ATTEN_ENV: &str = "DISCORD2_DFN_ATTEN_DB";
/// libDF's default: frames estimated under −10 dB SNR are treated as pure noise.
pub const DEFAULT_MIN_DB_THRESH: f32 = -10.0;
/// Frames that may wait for the worker (also the channel capacity). More means the
/// worker is not keeping up: frames are dropped so latency never grows.
const MAX_BACKLOG: usize = 4;

/// Counters of the worker, logged with "Mic stats".
#[derive(Debug, Default)]
pub struct DfnStats {
    pub frames: AtomicU64,
    /// Inference time per frame, µs: sum and maximum over the window.
    pub busy_us_sum: AtomicU64,
    pub busy_us_max: AtomicU32,
    /// Frames dropped because the worker fell behind.
    pub dropped: AtomicU64,
    /// Model load time (ms), 0 until loaded.
    pub load_ms: AtomicU32,
    /// Local SNR estimate of the network (dB ×10, offset by +1000 to stay unsigned).
    pub lsnr_sum: AtomicU64,
}

impl DfnStats {
    /// `(frames, avg µs, max µs, dropped, avg lsnr dB)`; resets the window.
    pub fn take(&self) -> (u64, f64, u32, u64, f64) {
        let frames = self.frames.swap(0, Ordering::Relaxed);
        let sum = self.busy_us_sum.swap(0, Ordering::Relaxed);
        let max = self.busy_us_max.swap(0, Ordering::Relaxed);
        let dropped = self.dropped.swap(0, Ordering::Relaxed);
        let lsnr = self.lsnr_sum.swap(0, Ordering::Relaxed);
        if frames == 0 {
            return (0, 0.0, max, dropped, 0.0);
        }
        let avg_lsnr = lsnr as f64 / frames as f64 / 10.0 - 100.0;
        (frames, sum as f64 / frames as f64, max, dropped, avg_lsnr)
    }
}

/// Attenuation limit forced by `DISCORD2_DFN_ATTEN_DB` (dB), if set.
pub fn atten_lim_override() -> Option<f32> {
    static CACHE: std::sync::OnceLock<Option<f32>> = std::sync::OnceLock::new();
    *CACHE.get_or_init(|| {
        std::env::var(ATTEN_ENV)
            .ok()
            .and_then(|v| v.trim().parse::<f32>().ok())
            .filter(|v| v.is_finite() && *v >= 0.0)
    })
}

/// Maps DeepFilterNet's local SNR estimate (dB, about −15..35) to a 0..1 speech
/// probability for the gate and the AGC (same scale as RNNoise's VAD).
pub fn lsnr_to_vad(lsnr: f32) -> f32 {
    ((lsnr + 5.0) / 20.0).clamp(0.0, 1.0)
}

enum Msg {
    /// Load the model now (sent when the engine is selected).
    Warmup,
    Frame { frame: Vec<i16>, muted: bool },
}

/// Synchronous DeepFilterNet3 state: 480-sample i16 frames in and out.
pub struct DeepFilter {
    df: df::tract::DfTract,
    input: ndarray::Array2<f32>,
    output: ndarray::Array2<f32>,
}

impl DeepFilter {
    pub fn new(atten_lim_db: f32) -> anyhow::Result<Self> {
        Self::with_min_snr(atten_lim_db, DEFAULT_MIN_DB_THRESH)
    }

    /// `min_db_thresh`: local SNR (dB) under which libDF treats a whole frame as noise and
    /// lowers it to the attenuation limit.
    pub fn with_min_snr(atten_lim_db: f32, min_db_thresh: f32) -> anyhow::Result<Self> {
        let rp = df::tract::RuntimeParams::default_with_ch(1)
            .with_atten_lim(atten_lim_db)
            .with_thresholds(min_db_thresh, 30.0, 20.0);
        let df = df::tract::DfTract::new(df::tract::DfParams::default(), &rp)?;
        anyhow::ensure!(
            df.hop_size == DFN_FRAME && df.sr == 48_000,
            "unexpected DeepFilterNet model (hop {}, rate {})",
            df.hop_size,
            df.sr
        );
        Ok(Self {
            df,
            input: ndarray::Array2::zeros((1, DFN_FRAME)),
            output: ndarray::Array2::zeros((1, DFN_FRAME)),
        })
    }

    /// Changes the attenuation limit (dB, ≥ 100 = none) without resetting the network.
    pub fn set_atten_lim(&mut self, db: f32) {
        self.df.set_atten_lim(db);
    }

    /// Enhances one frame in place; returns the local SNR estimate (dB).
    pub fn process(&mut self, frame: &mut [i16]) -> anyhow::Result<f32> {
        anyhow::ensure!(frame.len() == DFN_FRAME, "frame of {} samples", frame.len());
        const SCALE: f32 = 1.0 / 32768.0;
        for (d, &s) in self.input.iter_mut().zip(frame.iter()) {
            *d = s as f32 * SCALE;
        }
        let lsnr = self.df.process(self.input.view(), self.output.view_mut())?;
        for (s, &y) in frame.iter_mut().zip(self.output.iter()) {
            *s = (y * 32768.0).round().clamp(i16::MIN as f32, i16::MAX as f32) as i16;
        }
        Ok(lsnr)
    }
}

/// Handle owned by the capture callback.
pub struct DfnWorker {
    tx: Option<SyncSender<Msg>>,
    ready: Arc<AtomicBool>,
    failed: Arc<AtomicBool>,
    backlog: Arc<AtomicUsize>,
    stats: Arc<DfnStats>,
    warmup_sent: bool,
    handle: Option<JoinHandle<()>>,
}

impl DfnWorker {
    /// Spawns the (idle) worker; the model is loaded on [`DfnWorker::warmup`].
    pub fn spawn(tail: CaptureTail, stats: Arc<DfnStats>) -> std::io::Result<Self> {
        let (tx, rx) = sync_channel::<Msg>(MAX_BACKLOG);
        let ready = Arc::new(AtomicBool::new(false));
        let failed = Arc::new(AtomicBool::new(false));
        let backlog = Arc::new(AtomicUsize::new(0));
        let handle = {
            let (ready, failed, backlog, stats) =
                (ready.clone(), failed.clone(), backlog.clone(), stats.clone());
            thread::Builder::new()
                .name("native-audio-dfn".to_string())
                .spawn(move || run_worker(rx, tail, ready, failed, backlog, stats))?
        };
        Ok(Self {
            tx: Some(tx),
            ready,
            failed,
            backlog,
            stats,
            warmup_sent: false,
            handle: Some(handle),
        })
    }

    /// Asks the worker to load the model (once); cheap to call every frame.
    pub fn warmup(&mut self) {
        if self.warmup_sent {
            return;
        }
        if let Some(tx) = &self.tx {
            self.warmup_sent = tx.try_send(Msg::Warmup).is_ok();
        }
    }

    /// Model loaded and usable.
    pub fn is_ready(&self) -> bool {
        self.ready.load(Ordering::Acquire) && !self.failed.load(Ordering::Relaxed)
    }

    pub fn has_failed(&self) -> bool {
        self.failed.load(Ordering::Relaxed)
    }

    /// Hands a 10 ms frame to the worker. `false` (frame dropped) when it is behind.
    pub fn submit(&mut self, frame: Vec<i16>, muted: bool) -> bool {
        let Some(tx) = &self.tx else { return false };
        if self.backlog.load(Ordering::Relaxed) >= MAX_BACKLOG {
            self.stats.dropped.fetch_add(1, Ordering::Relaxed);
            return false;
        }
        match tx.try_send(Msg::Frame { frame, muted }) {
            Ok(()) => {
                self.backlog.fetch_add(1, Ordering::Relaxed);
                true
            }
            Err(TrySendError::Full(_)) | Err(TrySendError::Disconnected(_)) => {
                self.stats.dropped.fetch_add(1, Ordering::Relaxed);
                false
            }
        }
    }
}

impl Drop for DfnWorker {
    fn drop(&mut self) {
        // Closing the channel ends the worker loop.
        self.tx.take();
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

fn run_worker(
    rx: Receiver<Msg>,
    mut tail: CaptureTail,
    ready: Arc<AtomicBool>,
    failed: Arc<AtomicBool>,
    backlog: Arc<AtomicUsize>,
    stats: Arc<DfnStats>,
) {
    let mut model: Option<DeepFilter> = None;
    let load = |model: &mut Option<DeepFilter>, lim: f32| {
        if model.is_some() || failed.load(Ordering::Relaxed) {
            return;
        }
        let t0 = Instant::now();
        match DeepFilter::new(lim) {
            Ok(m) => {
                let ms = t0.elapsed().as_millis().min(u32::MAX as u128) as u32;
                stats.load_ms.store(ms.max(1), Ordering::Relaxed);
                info!(load_ms = ms, atten_lim_db = lim, "DeepFilterNet3 noise suppression ready");
                *model = Some(m);
                ready.store(true, Ordering::Release);
            }
            Err(err) => {
                error!(error = %format!("{err:#}"), "DeepFilterNet3 failed to load; staying on RNNoise");
                failed.store(true, Ordering::Relaxed);
            }
        }
    };
    let mut promoted = false;
    let mut lim = f32::NAN;
    while let Ok(msg) = rx.recv() {
        match msg {
            Msg::Warmup => load(&mut model, tail.input.ai_attenuation_db()),
            Msg::Frame { mut frame, muted } => {
                backlog.fetch_sub(1, Ordering::Relaxed);
                if !promoted {
                    // Same priority treatment as the cpal callbacks (rtkit / MMCSS).
                    crate::gpu::register_audio_thread();
                    promoted = true;
                }
                load(&mut model, tail.input.ai_attenuation_db());
                let mut vad = None;
                if !muted {
                    if let Some(m) = model.as_mut() {
                        let want = tail.input.ai_attenuation_db();
                        if want != lim {
                            if lim.is_finite() {
                                info!(atten_lim_db = want, "DeepFilterNet3 attenuation limit changed");
                            }
                            m.set_atten_lim(want);
                            lim = want;
                        }
                        let t0 = Instant::now();
                        match m.process(&mut frame) {
                            Ok(lsnr) => {
                                let us = t0.elapsed().as_micros().min(u32::MAX as u128) as u32;
                                stats.frames.fetch_add(1, Ordering::Relaxed);
                                stats.busy_us_sum.fetch_add(u64::from(us), Ordering::Relaxed);
                                stats.busy_us_max.fetch_max(us, Ordering::Relaxed);
                                let l = ((lsnr.clamp(-100.0, 100.0) + 100.0) * 10.0) as u64;
                                stats.lsnr_sum.fetch_add(l, Ordering::Relaxed);
                                vad = Some(lsnr_to_vad(lsnr));
                            }
                            Err(err) => {
                                warn!(error = %format!("{err:#}"), "DeepFilterNet3 frame failed; falling back to RNNoise");
                                failed.store(true, Ordering::Relaxed);
                                model = None;
                            }
                        }
                    }
                }
                tail.emit(frame, muted, vad);
            }
        }
    }
}
