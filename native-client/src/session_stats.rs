//! Transport and outgoing-microphone figures of the voice session for the server's logs
//! (`native_transport`, every [`INTERVAL`]): round trip, ICE route, upload estimate, the mic bitrate and
//! the loss/jitter the SFU reports for it. They come from the mic track's stats, which carry the
//! publisher transport (the same pair the screen share uses).

use std::sync::Arc;
use std::time::Duration;

use livekit::prelude::*;
use livekit::webrtc::stats::RtcStats;
use serde_json::{Map, Value};

use crate::diag_events::{emit, num, Level};

pub const INTERVAL: Duration = Duration::from_secs(30);
const GET_STATS_TIMEOUT: Duration = Duration::from_secs(4);

/// Bytes the mic has sent so far, to compute the bitrate over the interval.
#[derive(Debug, Default, Clone, Copy, PartialEq)]
pub struct MicCounters {
    pub bytes_sent: u64,
}

/// Fields of one `native_transport` event and whether it is worth a warning, plus the counters to keep.
pub fn transport_fields(stats: &[RtcStats], prev: Option<MicCounters>, elapsed: Duration) -> (Map<String, Value>, bool, MicCounters) {
    let snap = crate::screen_stats::snapshot_from_stats(stats);
    let mut f = Map::new();
    let mut counters = MicCounters::default();
    let mut loss_pct = None;
    for s in stats {
        match s {
            RtcStats::OutboundRtp(o) if o.stream.kind == "audio" => counters.bytes_sent = o.sent.bytes_sent,
            RtcStats::RemoteInboundRtp(r) if r.stream.kind == "audio" => {
                loss_pct = Some(r.remote_inbound.fraction_lost * 100.0);
                f.insert("micLossPct".into(), num(r.remote_inbound.fraction_lost * 100.0, 1));
                f.insert("micJitterMs".into(), num(r.received.jitter * 1000.0, 1));
                f.insert("micRttMs".into(), num(r.remote_inbound.round_trip_time * 1000.0, 0));
            }
            _ => {}
        }
    }
    if let Some(p) = prev {
        let secs = elapsed.as_secs_f64();
        if secs > 0.0 && counters.bytes_sent >= p.bytes_sent {
            f.insert("micKbps".into(), num((counters.bytes_sent - p.bytes_sent) as f64 * 8.0 / 1000.0 / secs, 0));
        }
    }
    f.insert("rttMs".into(), num(snap.rtt_ms, 0));
    f.insert("outKbpsAvail".into(), num(snap.available_outgoing_bitrate / 1000.0, 0));
    if let Some(t) = snap.transport.as_ref() {
        f.insert("localType".into(), t.local_type.clone().into());
        f.insert("remoteType".into(), t.remote_type.clone().into());
        f.insert("proto".into(), t.protocol.clone().into());
        f.insert("route".into(), t.route.clone().into());
        f.insert("localRtc".into(), t.local_rtc.into());
    }
    let troubled = snap.rtt_ms >= 400.0 || loss_pct.is_some_and(|p| p >= 5.0);
    (f, troubled, counters)
}

/// Runs for the whole session (drop it with the session).
pub async fn run_session_stats(room: Arc<Room>) {
    let mut prev: Option<(MicCounters, tokio::time::Instant)> = None;
    let mut ticker = tokio::time::interval(INTERVAL);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    ticker.tick().await; // the first tick is immediate: nothing to compare yet
    loop {
        ticker.tick().await;
        let track = room
            .local_participant()
            .track_publications()
            .values()
            .find(|p| p.source() == TrackSource::Microphone)
            .and_then(|p| p.track());
        let Some(track) = track else {
            continue;
        };
        let Ok(Ok(stats)) = tokio::time::timeout(GET_STATS_TIMEOUT, track.get_stats()).await else {
            continue;
        };
        let now = tokio::time::Instant::now();
        let elapsed = prev.map(|(_, at)| now - at).unwrap_or_default();
        let (fields, troubled, counters) = transport_fields(&stats, prev.map(|(c, _)| c), elapsed);
        prev = Some((counters, now));
        emit("voz", "native_transport", if troubled { Level::Warn } else { Level::Info }, fields);
    }
}
