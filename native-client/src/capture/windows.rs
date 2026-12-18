//! Windows Graphics Capture using the already patched windows-capture library.
//! Decide which frames to read while they are still GPU textures.

use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering::Relaxed},
    Arc,
};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{anyhow, Context, Result};
use scap::Target;
use tokio::sync::mpsc;
use tracing::{info, warn};
use windows_capture::{
    capture::{CaptureControl, Context as CaptureContext, GraphicsCaptureApiHandler},
    frame::{Frame, StagingReadback},
    graphics_capture_api::InternalCaptureControl,
    monitor::Monitor,
    settings::{ColorFormat, CursorCaptureSettings, DrawBorderSettings, Settings},
    window::Window,
};

use super::{
    pacing::{CaptureCounters, FramePacer, LatestSlot},
    run_convert_thread, CaptureConfig, CaptureRest, CaptureRestMode, CapturedI420Frame,
    FailureStreak, PendingBgraFrame,
};

struct CaptureFlags {
    fps: u32,
    running: Arc<AtomicBool>,
    slot: Arc<LatestSlot<PendingBgraFrame>>,
    counters: Arc<CaptureCounters>,
    rest: CaptureRest,
    rest_mode: CaptureRestMode,
    rested: Arc<AtomicU64>,
}

struct CaptureHandler {
    flags: CaptureFlags,
    pacer: FramePacer,
    readback: StagingReadback,
    failures: FailureStreak,
}

impl GraphicsCaptureApiHandler for CaptureHandler {
    type Flags = CaptureFlags;
    type Error = anyhow::Error;

    fn new(context: CaptureContext<Self::Flags>) -> Result<Self> {
        Ok(Self {
            pacer: FramePacer::new(context.flags.fps),
            flags: context.flags,
            readback: StagingReadback::default(),
            failures: FailureStreak::default(),
        })
    }

    fn on_frame_arrived(
        &mut self,
        frame: &mut Frame,
        control: InternalCaptureControl,
    ) -> Result<()> {
        if !self.flags.running.load(Relaxed) || self.flags.slot.is_closed() {
            control.stop();
            return Ok(());
        }

        let received = Instant::now();
        let width = frame.width();
        let height = frame.height();
        if width == 0 || height == 0 {
            return Ok(());
        }

        self.flags.counters.delivered.fetch_add(1, Relaxed);
        // Crucially, a rejected frame never calls CopyResource or Map.
        if !self.pacer.admit(received) {
            self.flags.counters.paced_out.fetch_add(1, Relaxed);
            return Ok(());
        }

        let mut data = Vec::new();
        let result = match self.readback.read(frame, &mut data) {
            Ok(result) => {
                self.failures.reset();
                result
            }
            Err(err) => {
                if self.failures.record(received) {
                    self.flags.slot.close();
                    return Err(anyhow!("WGC readback failed repeatedly: {err}"));
                }
                if self.failures.count() == 1 {
                    warn!(error = %err, "WGC frame readback failed; trying the next frame");
                }
                return Ok(());
            }
        };
        self.flags.counters.record_readback(
            result.bytes,
            received.elapsed(),
            result.recreated,
        );
        // No unbounded scap channel between the compositor and this mailbox.
        // A slow converter sees the newest available admitted frame.
        if self.flags.slot.put(PendingBgraFrame {
            width,
            height,
            data,
            received,
        }) {
            if self.flags.rest_mode != CaptureRestMode::Off && self.flags.rest.is_resting() {
                self.flags.rested.fetch_add(1, Relaxed);
            } else {
                self.flags.counters.stale_dropped.fetch_add(1, Relaxed);
            }
        }
        Ok(())
    }

    fn on_closed(&mut self) -> Result<()> {
        self.flags.slot.close();
        Ok(())
    }
}

fn start_capture(
    target: Option<Target>,
    show_cursor: bool,
    flags: CaptureFlags,
) -> Result<CaptureControl<CaptureHandler, anyhow::Error>> {
    let cursor = if show_cursor {
        // Windows includes the cursor by default, including versions before
        // the cursor setting was introduced in Windows 10 version 2004.
        CursorCaptureSettings::Default
    } else {
        CursorCaptureSettings::WithoutCursor
    };
    // The vendor's existing permission-aware three-second border worker is
    // enabled by Default, exactly as when scap started the session.
    let border = DrawBorderSettings::Default;
    let color = ColorFormat::Bgra8;
    let capture = match target {
        Some(Target::Window(window)) => CaptureHandler::start_free_threaded(Settings::new(
            Window::from_raw_hwnd(window.raw_handle.0),
            cursor,
            border,
            color,
            flags,
        )),
        Some(Target::Display(display)) => CaptureHandler::start_free_threaded(Settings::new(
            Monitor::from_raw_hmonitor(display.raw_handle.0),
            cursor,
            border,
            color,
            flags,
        )),
        None => CaptureHandler::start_free_threaded(Settings::new(
            Monitor::primary()?,
            cursor,
            border,
            color,
            flags,
        )),
    };
    capture.map_err(|err| anyhow!("Failed to start Windows Graphics Capture: {err}"))
}

pub(super) fn run_capture_thread(
    config: CaptureConfig,
    target: Option<Target>,
    frame_tx: mpsc::Sender<CapturedI420Frame>,
    running: Arc<AtomicBool>,
    ready_tx: &std::sync::mpsc::Sender<Result<()>>,
) -> Result<()> {
    let slot = Arc::new(LatestSlot::new());
    let counters = Arc::new(CaptureCounters::default());
    let rested = Arc::new(AtomicU64::new(0));
    let rest_mode = CaptureRestMode::from_env();
    let flags = CaptureFlags {
        fps: config.fps.max(1),
        running: Arc::clone(&running),
        slot: Arc::clone(&slot),
        counters: Arc::clone(&counters),
        rest: config.rest.clone(),
        rest_mode,
        rested: Arc::clone(&rested),
    };

    let capture = start_capture(target, config.show_cursor, flags)?;
    info!(
        fps = config.fps.max(1),
        max_width = config.width,
        max_height = config.height,
        source_id = ?config.source_id,
        "Native screen capture started (WGC; pacing before readback, reusable staging texture)"
    );
    let converter = {
        let slot = Arc::clone(&slot);
        let running = Arc::clone(&running);
        thread::Builder::new()
            .name("native-screen-convert".to_string())
            .spawn(move || {
                run_convert_thread(config, slot, counters, rested, rest_mode, frame_tx, running)
            })
    };
    let converter = match converter {
        Ok(converter) => converter,
        Err(err) => {
            slot.close();
            let _ = capture.stop();
            return Err(err).context("Failed to spawn screen conversion thread");
        }
    };

    let _ = ready_tx.send(Ok(()));
    // Stop promptly even if the source is static and produces no new frames.
    while running.load(Relaxed)
        && !slot.is_closed()
        && !capture.is_finished()
        && !converter.is_finished()
    {
        thread::sleep(Duration::from_millis(20));
    }
    running.store(false, Relaxed);
    slot.close();
    let capture_result = if capture.is_finished() {
        capture.wait()
    } else {
        capture.stop()
    };
    let converter_result = converter.join();
    converter_result.map_err(|_| anyhow!("Screen conversion thread panicked"))?;
    capture_result.map_err(|err| anyhow!("Windows Graphics Capture stopped with an error: {err}"))?;
    info!("Native screen capture stopped");
    Ok(())
}
