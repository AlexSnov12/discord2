//! Entry point for `discord2-native-client`.
//!
//! Launches the headless native media daemon that bridges the WebView/Tauri UI
//! (over local JSON-RPC WebSocket) with native OS audio (`cpal`), GPU screen
//! capture (`scap`), and LiveKit WebRTC (`livekit`).
//!
//! Wiring: one process-wide [`AudioMixer`] (48 kHz stereo) receives every
//! remote LiveKit audio track, is rendered by the `cpal` output stream of
//! [`audio::AudioPipeline`], and is used as the echo reference by
//! [`system_audio::SystemAudioCapture`] during screen share.

mod audio;
#[cfg(target_os = "linux")]
mod audio_rt;
mod audio_stats;
mod capture;
mod devices;
mod diag_events;
mod encoder_fallback;
mod encoder_stats;
mod gpu;
mod ipc;
mod ipc_auth;
mod livekit_client;
mod mixer;
mod resampler;
mod resolution_adapt;
mod screen_stats;
mod session_stats;
mod system_audio;
#[cfg(target_os = "linux")]
mod system_audio_pipewire;

use std::io::IsTerminal;
use std::net::SocketAddr;

use anyhow::{Context, Result};
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;

use crate::ipc::{serve_ipc, DEFAULT_IPC_ADDR};
use crate::ipc_auth::IpcAuth;
use crate::livekit_client::{
    LiveKitClient, MediaEvent, REMOTE_AUDIO_CHANNELS, REMOTE_AUDIO_SAMPLE_RATE,
};
use crate::mixer::AudioMixer;

#[tokio::main]
async fn main() -> Result<()> {
    // LiveKit enables rustls without a process-wide CryptoProvider when features
    // don't auto-select one; install `ring` explicitly before any `wss://` handshake.
    let _ = rustls::crypto::ring::default_provider().install_default();

    tracing_subscriber::fmt()
        .with_ansi(std::io::stdout().is_terminal() && std::env::var_os("NO_COLOR").is_none())
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("discord2_native_client=info,livekit=warn,libwebrtc=info")),
        )
        .init();

    // Allows diagnosing the installed sidecar without opening IPC or joining a call.
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "--probe-video-encoder")
    {
        gpu::configure_encoder_adapter();
        let (codec, backend) = livekit_client::screen_share_encoder();
        println!("codec={codec:?} backend={backend:?}");
        return Ok(());
    }

    // Before anything else reads stdin or spawns threads: the shell writes the secret there.
    let (auth, parent_pipe) = IpcAuth::from_process()?;
    let (parent_gone_tx, parent_gone_rx) = tokio::sync::oneshot::channel::<()>();
    if parent_pipe {
        // The shell keeps our stdin open while it lives: EOF = it crashed or quit without
        // stopping us. Exit instead of keeping the IPC port busy for the next launch.
        std::thread::spawn(move || {
            ipc_auth::wait_for_parent_exit();
            let _ = parent_gone_tx.send(());
        });
    } else {
        drop(parent_gone_tx);
    }
    let parent_gone = async move {
        if parent_pipe {
            let _ = parent_gone_rx.await;
        } else {
            std::future::pending::<()>().await;
        }
    };

    let raw_addr =
        std::env::var("NATIVE_CLIENT_ADDR").unwrap_or_else(|_| DEFAULT_IPC_ADDR.to_string());
    let addr: SocketAddr = raw_addr
        .parse()
        .with_context(|| format!("Invalid NATIVE_CLIENT_ADDR: {raw_addr}"))?;

    // Windows: pick the GPU for the H.264 encoder before any WebRTC factory exists.
    gpu::configure_encoder_adapter();
    gpu::log_host_device();

    let mixer = AudioMixer::new(REMOTE_AUDIO_SAMPLE_RATE, REMOTE_AUDIO_CHANNELS);
    let (client, mut events_rx) = LiveKitClient::new(mixer);
    let shutdown_client = std::sync::Arc::clone(&client);

    // Mirror engine errors/state into the sidecar log (UI gets them over IPC).
    tokio::spawn(async move {
        loop {
            match events_rx.recv().await {
                Ok(MediaEvent::Error { message }) => warn!(%message, "Media engine error"),
                // Diagnostics repeat what the stats loops already logged.
                Ok(
                    MediaEvent::ActiveSpeakersChanged { .. }
                    | MediaEvent::ScreenPreviewFrame { .. }
                    | MediaEvent::Diagnostics { .. },
                ) => {}
                Ok(event) => info!(?event, "Media event"),
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });

    info!(%addr, "Starting discord2-native-client");

    tokio::select! {
        res = serve_ipc(addr, client, auth) => {
            res?;
        }
        _ = tokio::signal::ctrl_c() => {
            info!("Shutdown signal received; leaving active LiveKit room");
            let _ = shutdown_client.leave_room().await;
        }
        _ = parent_gone => {
            info!("Desktop shell is gone (stdin closed); leaving active LiveKit room and exiting");
            let _ = shutdown_client.leave_room().await;
        }
    }

    Ok(())
}
