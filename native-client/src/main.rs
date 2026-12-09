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
mod capture;
mod devices;
mod gpu;
mod ipc;
mod livekit_client;
mod mixer;
mod resolution_adapt;
mod screen_stats;
mod system_audio;

use std::net::SocketAddr;

use anyhow::{Context, Result};
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;

use crate::ipc::{serve_ipc, DEFAULT_IPC_ADDR};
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
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("discord2_native_client=info,livekit=warn")),
        )
        .init();

    let raw_addr =
        std::env::var("NATIVE_CLIENT_ADDR").unwrap_or_else(|_| DEFAULT_IPC_ADDR.to_string());
    let addr: SocketAddr = raw_addr
        .parse()
        .with_context(|| format!("Invalid NATIVE_CLIENT_ADDR: {raw_addr}"))?;

    // Windows: pick the GPU for the H.264 encoder before any WebRTC factory exists.
    gpu::configure_encoder_adapter();

    let mixer = AudioMixer::new(REMOTE_AUDIO_SAMPLE_RATE, REMOTE_AUDIO_CHANNELS);
    let (client, mut events_rx) = LiveKitClient::new(mixer);
    let shutdown_client = std::sync::Arc::clone(&client);

    // Mirror engine errors/state into the sidecar log (UI gets them over IPC).
    tokio::spawn(async move {
        loop {
            match events_rx.recv().await {
                Ok(MediaEvent::Error { message }) => warn!(%message, "Media engine error"),
                Ok(MediaEvent::ActiveSpeakersChanged { .. } | MediaEvent::ScreenPreviewFrame { .. }) => {}
                Ok(event) => info!(?event, "Media event"),
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });

    info!(%addr, "Starting discord2-native-client");

    tokio::select! {
        res = serve_ipc(addr, client) => {
            res?;
        }
        _ = tokio::signal::ctrl_c() => {
            info!("Shutdown signal received; leaving active LiveKit room");
            let _ = shutdown_client.leave_room().await;
        }
    }

    Ok(())
}
