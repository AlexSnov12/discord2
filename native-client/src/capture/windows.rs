//! Windows Graphics Capture using the already patched windows-capture library.
//! Decide which frames to read while they are still GPU textures.

use std::ops::{Deref, DerefMut};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering::{Acquire, Relaxed, Release}},
    Arc, Mutex,
};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{anyhow, Context, Result};
use livekit::options::VideoEncoderBackend;
use livekit::webrtc::video_frame::NV12Buffer;
use scap::Target;
use tokio::sync::mpsc;
use tracing::{info, warn};
use windows_capture::{
    capture::{CaptureControl, Context as CaptureContext, GraphicsCaptureApiHandler},
    frame::{Frame, GpuVideoReadback, ReadbackInfo, StagingReadback},
    graphics_capture_api::InternalCaptureControl,
    monitor::Monitor,
    settings::{ColorFormat, CursorCaptureSettings, DrawBorderSettings, MinUpdateInterval, Settings},
    window::Window,
};

use super::{
    pacing::{CaptureCounters, FramePacer, LatestSlot},
    fit_target_dimensions, run_convert_thread, wgc_min_update_fps, CaptureConfig, CaptureFpsCap,
    CaptureRest, CaptureRestMode, CapturedI420Frame, FailureStreak, PendingFrame, PendingPixels,
    ResolutionCap,
};

/// Set to `0` to leave WGC's update interval alone (only the pacer applies the fps cap).
const WGC_MIN_INTERVAL_ENV: &str = "DISCORD2_WGC_MIN_INTERVAL";

const FRAME_PENDING: u8 = 0;
const FRAME_GPU: u8 = 1;
const FRAME_READBACK: u8 = 2;

// The newest-frame mailbox and converter can each hold one readback. Keep
// at most two spare allocations and recycle on every path, including drops.
const MAX_SPARE_READBACKS: usize = 2;

#[derive(Clone, Copy, PartialEq, Eq)]
enum ReadbackLayout {
    Bgra,
    Nv12,
}

#[derive(Default)]
struct ReadbackBuffers {
    key: Option<(u32, u32, ReadbackLayout)>,
    available: Arc<Mutex<Vec<Vec<u8>>>>,
}

impl ReadbackBuffers {
    fn take(&mut self, width: u32, height: u32, layout: ReadbackLayout) -> ReadbackBuffer {
        let key = (width, height, layout);
        if self.key != Some(key) {
            // Outstanding leases stay valid. On resizing or changing layout,
            // their memory returns to the old pool, which is then dropped.
            self.available = Arc::new(Mutex::new(Vec::new()));
            self.key = Some(key);
        }
        let bytes = self.available.lock()
            .unwrap_or_else(|e| e.into_inner())
            .pop()
            .unwrap_or_default();
        ReadbackBuffer {
            bytes,
            available: Arc::clone(&self.available),
        }
    }
}

/// An owned packed readback, returned only when the mailbox/converter is done.
pub(super) struct ReadbackBuffer {
    bytes: Vec<u8>,
    available: Arc<Mutex<Vec<Vec<u8>>>>,
}

impl Deref for ReadbackBuffer {
    type Target = Vec<u8>;

    fn deref(&self) -> &Self::Target {
        &self.bytes
    }
}

impl DerefMut for ReadbackBuffer {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.bytes
    }
}

impl Drop for ReadbackBuffer {
    fn drop(&mut self) {
        if self.bytes.capacity() == 0 {
            return;
        }
        let mut available = self.available.lock().unwrap_or_else(|e| e.into_inner());
        if available.len() < MAX_SPARE_READBACKS {
            self.bytes.clear();
            available.push(std::mem::take(&mut self.bytes));
        }
    }
}

#[derive(Clone)]
struct CaptureFlags {
    fps: u32,
    direct_gpu: bool,
    max_width: u32,
    max_height: u32,
    resolution_cap: ResolutionCap,
    /// Live fps cap (N5), followed by the pacer and by `min_interval`.
    fps_cap: CaptureFpsCap,
    /// `GraphicsCaptureSession.MinUpdateInterval`, applied by the vendored
    /// windows-capture where Windows has it (`None` = disabled by the environment).
    min_interval: Option<MinUpdateInterval>,
    running: Arc<AtomicBool>,
    slot: Arc<LatestSlot<PendingFrame>>,
    counters: Arc<CaptureCounters>,
    rest: CaptureRest,
    rest_mode: CaptureRestMode,
    rested: Arc<AtomicU64>,
    first_frame: Arc<AtomicU8>,
    source_closed: Arc<AtomicBool>,
}

struct CaptureHandler {
    flags: CaptureFlags,
    pacer: FramePacer,
    readback: StagingReadback,
    gpu_readback: Option<GpuVideoReadback>,
    dxgi_pool: Option<livekit::webrtc::native::DxgiFramePool>,
    readback_buffers: ReadbackBuffers,
    failures: FailureStreak,
}

impl CaptureHandler {
    fn read_pixels(
        &mut self,
        frame: &Frame<'_>,
    ) -> Result<Option<(PendingPixels, Option<ReadbackInfo>)>, windows_capture::frame::Error> {
        if let Some(gpu) = &mut self.gpu_readback {
            let (max_w, max_h) = self.flags.resolution_cap.bounds(
                self.flags.max_width,
                self.flags.max_height,
            );
            let (width, height) = fit_target_dimensions(frame.width(), frame.height(), max_w, max_h);
            if let Some(pool) = &mut self.dxgi_pool {
                match gpu.process_texture(frame, width, height, self.flags.fps) {
                    Ok(address) => match unsafe { pool.copy(address) } {
                        Ok(Some(texture)) => {
                            self.flags.counters.dxgi_frames.fetch_add(1, Relaxed);
                            return Ok(Some((PendingPixels::Dxgi(texture), None)));
                        }
                        Ok(None) => {
                            self.flags.counters.dxgi_pool_full.fetch_add(1, Relaxed);
                            return Ok(None);
                        }
                        Err(hr) => warn!(hresult = hr, "WGC DXGI transport unavailable; using NV12 readback"),
                    },
                    Err(err) => warn!(error = %err, "WGC DXGI conversion unavailable; using readback"),
                }
                self.dxgi_pool = None;
            }
            let mut data = self.readback_buffers.take(width, height, ReadbackLayout::Nv12);
            match gpu.read(frame, width, height, self.flags.fps, &mut data) {
                Ok(result) => {
                    if result.recreated {
                        info!(width, height, "WGC GPU conversion: D3D11 BGRA to NV12");
                    }
                    self.flags.counters.gpu_readbacks.fetch_add(1, Relaxed);
                    return Ok(Some((
                        PendingPixels::Nv12 { width, height, data },
                        Some(result),
                    )));
                }
                Err(err) => {
                    // Retry the very same frame through the known CPU path.
                    // Release the GPU pipeline and avoid repeatedly probing a
                    // failing driver during the current share.
                    warn!(error = %err, "WGC GPU conversion unavailable; using BGRA readback and CPU conversion for this share");
                    self.gpu_readback = None;
                }
            }
        }
        let mut data = self.readback_buffers.take(frame.width(), frame.height(), ReadbackLayout::Bgra);
        let result = self.readback.read(frame, &mut data)?;
        Ok(Some((PendingPixels::Bgra(data), Some(result))))
    }
}

impl GraphicsCaptureApiHandler for CaptureHandler {
    type Flags = CaptureFlags;
    type Error = anyhow::Error;

    fn new(context: CaptureContext<Self::Flags>) -> Result<Self> {
        match context.adapter_luid() {
            Ok((high, low)) => info!(luid = %crate::gpu::format_luid(high, low), "WGC capture GPU selected"),
            Err(err) => warn!(error = %err, "Could not identify WGC capture GPU"),
        }
        let gpu_enabled = std::env::var("DISCORD2_WGC_GPU_CONVERSION").as_deref() != Ok("0");
        let direct = gpu_enabled && context.flags.direct_gpu &&
            std::env::var("DISCORD2_WGC_GPU_DIRECT").as_deref() != Ok("0");
        Ok(Self {
            pacer: FramePacer::new(context.flags.fps),
            flags: context.flags,
            readback: StagingReadback::default(),
            gpu_readback: gpu_enabled.then(GpuVideoReadback::default),
            dxgi_pool: direct.then(livekit::webrtc::native::DxgiFramePool::default),
            readback_buffers: ReadbackBuffers::default(),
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
        // N5: follow the live fps cap. WGC otherwise delivers at the monitor's rate
        // (144/240 Hz) and the pacer throws most frames away.
        let fps = self.flags.fps_cap.effective(self.flags.fps);
        self.pacer.set_fps(fps);
        if let Some(interval) = &self.flags.min_interval {
            interval.set_fps(wgc_min_update_fps(fps));
        }
        // Crucially, a rejected frame never calls CopyResource or Map.
        if !self.pacer.admit(received) {
            self.flags.counters.paced_out.fetch_add(1, Relaxed);
            return Ok(());
        }

        let (pixels, result) = match self.read_pixels(frame) {
            Ok(Some(result)) => {
                self.failures.reset();
                result
            }
            Ok(None) => return Ok(()),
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
        if let Some(result) = result {
            self.flags.counters.record_readback(result.bytes, received.elapsed(), result.recreated);
        }
        // No unbounded scap channel between the compositor and this mailbox.
        // A slow converter sees the newest available admitted frame.
        let first_frame_kind = if matches!(&pixels, PendingPixels::Dxgi(_)) {
            FRAME_GPU
        } else {
            FRAME_READBACK
        };
        if self.flags.slot.put(PendingFrame {
            width,
            height,
            pixels,
            received,
        }) {
            if self.flags.rest_mode != CaptureRestMode::Off && self.flags.rest.is_resting() {
                self.flags.rested.fetch_add(1, Relaxed);
            } else {
                self.flags.counters.stale_dropped.fetch_add(1, Relaxed);
            }
        }
        if self.flags.first_frame.load(Relaxed) == FRAME_PENDING {
            self.flags.first_frame.store(first_frame_kind, Release);
        }
        Ok(())
    }

    fn on_closed(&mut self) -> Result<()> {
        self.flags.source_closed.store(true, Release);
        self.flags.slot.close();
        Ok(())
    }
}

fn start_capture(
    target: Option<&Target>,
    show_cursor: bool,
    flags: CaptureFlags,
    adapter_luid: Option<(i32, u32)>,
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
    let interval = flags.min_interval.clone();
    let capture = match target {
        Some(Target::Window(window)) => CaptureHandler::start_free_threaded(with_wgc_interval(Settings::new(
            Window::from_raw_hwnd(window.raw_handle.0),
            cursor,
            border,
            color,
            flags,
        ).with_adapter_luid(adapter_luid), &interval)),
        Some(Target::Display(display)) => CaptureHandler::start_free_threaded(with_wgc_interval(Settings::new(
            Monitor::from_raw_hmonitor(display.raw_handle.0),
            cursor,
            border,
            color,
            flags,
        ).with_adapter_luid(adapter_luid), &interval)),
        None => CaptureHandler::start_free_threaded(with_wgc_interval(Settings::new(
            Monitor::primary()?,
            cursor,
            border,
            color,
            flags,
        ).with_adapter_luid(adapter_luid), &interval)),
    };
    capture.map_err(|err| anyhow!("Failed to start Windows Graphics Capture: {err}"))
}

/// Lets the session follow the live minimum update interval (N5), unless disabled.
fn with_wgc_interval<T>(
    settings: Settings<CaptureFlags, T>,
    interval: &Option<MinUpdateInterval>,
) -> Settings<CaptureFlags, T>
where
    T: TryInto<windows_capture::WindowsCaptureGraphicsCaptureItem>,
{
    match interval {
        Some(interval) => settings.with_min_update_interval(interval.clone()),
        None => settings,
    }
}

pub(super) fn run_capture_thread(
    config: CaptureConfig,
    target: Option<Target>,
    frame_tx: mpsc::Sender<CapturedI420Frame>,
    running: Arc<AtomicBool>,
    ready_tx: &std::sync::mpsc::Sender<Result<()>>,
    encoder_backend: VideoEncoderBackend,
) -> Result<()> {
    let rested = Arc::new(AtomicU64::new(0));
    let rest_mode = CaptureRestMode::from_env();
    let direct_gpu = matches!(encoder_backend, VideoEncoderBackend::Hardware | VideoEncoderBackend::Nvenc) ||
        (encoder_backend == VideoEncoderBackend::Vaapi && crate::gpu::vaon12_direct_enabled());
    let preserve_nv12 = encoder_backend == VideoEncoderBackend::Vaapi &&
        std::env::var("DISCORD2_VAON12_NV12").as_deref() != Ok("0");
    // Each attempt owns its mailbox and counters: closing a failed WGC
    // session must never close the mailbox of the replacement session.
    let new_flags = || CaptureFlags {
        fps: config.fps.max(1),
        direct_gpu,
        max_width: if config.width == 0 { u32::MAX } else { config.width },
        max_height: if config.height == 0 { u32::MAX } else { config.height },
        resolution_cap: config.resolution_cap.clone(),
        fps_cap: config.fps_cap.clone(),
        min_interval: (std::env::var(WGC_MIN_INTERVAL_ENV).as_deref() != Ok("0"))
            .then(MinUpdateInterval::default),
        running: Arc::clone(&running),
        slot: Arc::new(LatestSlot::new()),
        counters: Arc::new(CaptureCounters::default()),
        rest: config.rest.clone(),
        rest_mode,
        rested: Arc::clone(&rested),
        first_frame: Arc::new(AtomicU8::new(FRAME_PENDING)),
        source_closed: Arc::new(AtomicBool::new(false)),
    };

    let mut flags = new_flags();
    let preferred = crate::gpu::capture_adapter_luid(encoder_backend);
    let preferred_capture = if let Some(luid) = preferred {
        match start_capture(target.as_ref(), config.show_cursor, flags.clone(), Some(luid)) {
            Ok(capture) => {
                // Windows may accept the D3D device but never deliver a usable
                // frame on a hybrid GPU. Only wait for the initial frame here.
                let deadline = Instant::now() + Duration::from_secs(3);
                while flags.first_frame.load(Acquire) == FRAME_PENDING && !flags.slot.is_closed() &&
                    !capture.is_finished() && running.load(Relaxed) && Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(20));
                }
                if flags.first_frame.load(Acquire) == FRAME_GPU && !flags.slot.is_closed() && !capture.is_finished() {
                    Some(capture)
                } else {
                    flags.slot.close();
                    let stopped = if capture.is_finished() { capture.wait() } else { capture.stop() };
                    if let Err(err) = stopped {
                        warn!(error = %err, "Preferred WGC session stopped with an error");
                    }
                    warn!("Preferred WGC adapter delivered no initial GPU frame; retrying on the default adapter");
                    None
                }
            }
            Err(err) => {
                warn!(error = %err, "Preferred WGC adapter failed to start; retrying on the default adapter");
                None
            }
        }
    } else {
        None
    };
    let capture = match preferred_capture {
        Some(capture) => capture,
        None => {
            if !running.load(Relaxed) {
                return Err(anyhow!("Screen capture stopped during startup"));
            }
            if flags.source_closed.load(Acquire) {
                return Err(anyhow!("The selected capture source closed during startup"));
            }
            if preferred.is_some() {
                flags = new_flags();
            }
            start_capture(target.as_ref(), config.show_cursor, flags.clone(), None)?
        }
    };
    let slot = flags.slot;
    let counters = flags.counters;
    info!(
        fps = config.fps.max(1),
        max_width = config.width,
        max_height = config.height,
        source_id = ?config.source_id,
        preserve_nv12,
        "Native screen capture started (WGC; GPU conversion when supported, pacing before readback)"
    );
    let converter = {
        let slot = Arc::clone(&slot);
        let running = Arc::clone(&running);
        thread::Builder::new()
            .name("native-screen-convert".to_string())
            .spawn(move || {
                run_convert_thread(config, slot, counters, rested, rest_mode, frame_tx, running, preserve_nv12)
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

/// Convert the packed NV12 plane layout to I420 without a color conversion
/// or resize on the CPU. Both chroma planes must be exactly quarter-size.
pub(super) fn nv12_to_i420(
    data: &[u8],
    width: u32,
    height: u32,
) -> Option<(Vec<u8>, Vec<u8>, Vec<u8>)> {
    let (y, uv) = packed_nv12_planes(data, width, height)?;
    let mut u = Vec::with_capacity(uv.len() / 2);
    let mut v = Vec::with_capacity(uv.len() / 2);
    for pair in uv.chunks_exact(2) {
        u.push(pair[0]);
        v.push(pair[1]);
    }
    Some((y.to_vec(), u, v))
}

fn packed_nv12_planes(data: &[u8], width: u32, height: u32) -> Option<(&[u8], &[u8])> {
    if width == 0 || height == 0 || width % 2 != 0 || height % 2 != 0 {
        return None;
    }
    let y_len = (width as usize).checked_mul(height as usize)?;
    if data.len() != y_len.checked_add(y_len / 2)? {
        return None;
    }
    Some(data.split_at(y_len))
}

/// Copy the packed WGC readback into WebRTC-owned NV12 once. The readback
/// lease can be recycled immediately, even while the encoder or simulcast
/// adapter retains the WebRTC buffer.
pub(super) fn nv12_video_buffer(data: &[u8], width: u32, height: u32) -> Option<NV12Buffer> {
    let (y, uv) = packed_nv12_planes(data, width, height)?;
    let mut buffer = NV12Buffer::new(width, height);
    if buffer.strides() != (width, width) {
        return None;
    }
    let (dst_y, dst_uv) = buffer.data_mut();
    if dst_y.len() != y.len() || dst_uv.len() != uv.len() {
        return None;
    }
    dst_y.copy_from_slice(y);
    dst_uv.copy_from_slice(uv);
    Some(buffer)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packed_nv12_planes_preserve_interleaved_chroma_and_reject_invalid_input() {
        let data = [16, 17, 18, 19, 20, 21, 22, 23, 101, 201, 102, 202];
        assert_eq!(packed_nv12_planes(&data, 4, 2), Some((&data[..8], &data[8..])));
        assert!(packed_nv12_planes(&data[..11], 4, 2).is_none());
        assert!(packed_nv12_planes(&data, 3, 2).is_none());
        assert!(packed_nv12_planes(&data, 4, 0).is_none());
    }

    #[test]
    fn web_rtc_nv12_buffer_keeps_order_and_tight_strides() {
        use livekit::webrtc::video_frame::{VideoBuffer, VideoBufferType};
        use livekit::webrtc::video_frame::native::VideoFrameBufferExt;
        let data = [16, 17, 18, 19, 20, 21, 22, 23, 101, 201, 102, 202];
        let mut buffer = nv12_video_buffer(&data, 4, 2).unwrap();
        assert_eq!(buffer.strides(), (4, 4));
        assert_eq!(buffer.data(), (&data[..8], &data[8..]));
        let scaled = buffer.scale(2, 2);
        assert_eq!(scaled.buffer_type(), VideoBufferType::NV12);
        assert_eq!((scaled.width(), scaled.height()), (2, 2));
        let planar = buffer.to_i420();
        assert_eq!(planar.data(), (&data[..8], &[101, 102][..], &[201, 202][..]));
    }

    #[test]
    fn readback_memory_is_reused_only_after_the_consumer_releases_it() {
        let mut pool = ReadbackBuffers::default();
        let mut first = pool.take(16, 16, ReadbackLayout::Nv12);
        first.resize(384, 17);
        let address = first.as_ptr();
        let mut second = pool.take(16, 16, ReadbackLayout::Nv12);
        second.resize(384, 33);
        assert_ne!(second.as_ptr(), address);
        assert_eq!(first[0], 17);
        // The mailbox dropping a stale frame returns its allocation too.
        drop(first);
        let reused = pool.take(16, 16, ReadbackLayout::Nv12);
        assert_eq!(reused.as_ptr(), address);
        assert!(reused.is_empty());
        assert_eq!(second[0], 33);
    }

    #[test]
    fn readback_pool_drops_old_sizes_and_bounds_spare_memory() {
        let mut pool = ReadbackBuffers::default();
        let mut old = pool.take(16, 16, ReadbackLayout::Nv12);
        old.resize(384, 17);
        let old_pool = Arc::downgrade(&pool.available);
        let mut current = (0..4).map(|_| {
            let mut buffer = pool.take(32, 32, ReadbackLayout::Bgra);
            assert_eq!(buffer.capacity(), 0);
            buffer.resize(4096, 33);
            buffer
        }).collect::<Vec<_>>();
        assert_eq!(old[0], 17);
        current.clear();
        assert_eq!(pool.available.lock().unwrap().len(), MAX_SPARE_READBACKS);
        drop(old);
        assert!(old_pool.upgrade().is_none());
    }

    #[test]
    fn nv12_unpack_preserves_luma_and_chroma_order() {
        let data = [16, 17, 18, 19, 20, 21, 22, 23, 101, 201, 102, 202];
        assert_eq!(
            nv12_to_i420(&data, 4, 2),
            Some((data[..8].to_vec(), vec![101, 102], vec![201, 202])),
        );
        assert!(nv12_to_i420(&data[..11], 4, 2).is_none());
        assert!(nv12_to_i420(&data, 3, 2).is_none());
        assert!(nv12_to_i420(&data, 0, 2).is_none());
    }
}
