use std::{
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

use windows::{
    Foundation::Metadata::ApiInformation,
    Graphics::Capture::{GraphicsCaptureAccess, GraphicsCaptureAccessKind, GraphicsCaptureSession},
    Security::Authorization::AppCapabilityAccess::AppCapabilityAccessStatus,
    Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize},
    core::{HSTRING, Result},
};
use windows_future::AsyncStatus;

const BORDER_DURATION: Duration = Duration::from_secs(3);
const ACCESS_POLL: Duration = Duration::from_millis(50);

/// Dropping the sender cancels the work for this session. Capturing and frame
/// delivery are independent of the Windows consent dialog.
pub(crate) fn start(session: GraphicsCaptureSession) -> Option<mpsc::Sender<()>> {
    let deadline = Instant::now() + BORDER_DURATION;
    let (cancel, stopped) = mpsc::channel();
    thread::Builder::new()
        .name("wgc-border-consent".into())
        .spawn(move || {
            if let Err(err) = hide_after_consent(&session, deadline, &stopped) {
                eprintln!("Windows capture border stays visible: {err}");
            }
        })
        .ok()?;
    Some(cancel)
}

struct WinRt;

impl Drop for WinRt {
    fn drop(&mut self) {
        unsafe { RoUninitialize() };
    }
}

fn hide_after_consent(
    session: &GraphicsCaptureSession,
    deadline: Instant,
    stopped: &mpsc::Receiver<()>,
) -> Result<()> {
    unsafe { RoInitialize(RO_INIT_MULTITHREADED)? };
    let _winrt = WinRt;
    if !ApiInformation::IsTypePresent(&HSTRING::from(
        "Windows.Graphics.Capture.GraphicsCaptureAccess",
    ))? || !crate::graphics_capture_api::GraphicsCaptureApi::is_border_settings_supported()
        .unwrap_or(false)
        || matches!(stopped.try_recv(), Err(mpsc::TryRecvError::Disconnected))
    {
        return Ok(());
    }

    let access = GraphicsCaptureAccess::RequestAccessAsync(GraphicsCaptureAccessKind::Borderless)?;
    while access.Status()? == AsyncStatus::Started {
        if !matches!(stopped.recv_timeout(ACCESS_POLL), Err(mpsc::RecvTimeoutError::Timeout)) {
            let _ = access.Cancel();
            return Ok(());
        }
    }
    if access.GetResults()? == AppCapabilityAccessStatus::Allowed
        && matches!(
            stopped.recv_timeout(deadline.saturating_duration_since(Instant::now())),
            Err(mpsc::RecvTimeoutError::Timeout)
        )
    {
        session.SetIsBorderRequired(false)?;
    }
    Ok(())
}
