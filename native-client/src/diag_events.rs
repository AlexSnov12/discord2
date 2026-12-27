//! Diagnostic figures for the server's logs (docs/registros-diagnostico.md).
//!
//! The stats loops (NetEq, audio I/O, mic meter, screen-share sender, session transport) already log
//! their numbers locally; through [`emit`] they also reach the UI as a `diagnostics` media event,
//! which sends them to the server with the user's session. Only numbers, states and codec/encoder
//! names: never addresses, names of people or devices, or content.
//!
//! The sender is global (set once by [`set_sender`] when the client is created) so the loops, which
//! live in several modules, need no extra parameter. Nothing is sent before that or with no UI.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{Map, Value};
use tokio::sync::broadcast;

use crate::livekit_client::MediaEvent;

static SENDER: OnceLock<broadcast::Sender<MediaEvent>> = OnceLock::new();
static LAST: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();

/// Severity of a diagnostic event, as the server stores it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Level {
    Info,
    Warn,
}

impl Level {
    fn as_str(self) -> &'static str {
        match self {
            Level::Info => "info",
            Level::Warn => "warn",
        }
    }
}

pub fn set_sender(tx: broadcast::Sender<MediaEvent>) {
    let _ = SENDER.set(tx);
}

/// The event as it goes to the UI (kept apart from sending so it can be tested).
pub fn build(area: &str, ev: &str, level: Level, fields: Map<String, Value>) -> MediaEvent {
    MediaEvent::Diagnostics {
        area: area.to_string(),
        ev: ev.to_string(),
        level: level.as_str().to_string(),
        fields: Value::Object(fields),
    }
}

/// Sends one diagnostic event to the UI, if there is one listening.
pub fn emit(area: &str, ev: &str, level: Level, fields: Map<String, Value>) {
    if let Some(tx) = SENDER.get() {
        let _ = tx.send(build(area, ev, level, fields));
    }
}

/// Like [`emit`], but at most once per `every` for the same `key` (a loop that ticks faster than
/// the logs need). Use another key for warnings so they are not held back by the routine ones.
pub fn emit_every(key: &str, every: Duration, area: &str, ev: &str, level: Level, fields: Map<String, Value>) {
    if !due(key, every, Instant::now()) {
        return;
    }
    emit(area, ev, level, fields);
}

fn due(key: &str, every: Duration, now: Instant) -> bool {
    let mut last = LAST.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    match last.get(key) {
        Some(at) if now.duration_since(*at) < every => false,
        _ => {
            last.insert(key.to_string(), now);
            true
        }
    }
}

/// Rounds to `digits` decimals so the logs stay short (`NaN`/infinite become `null`).
pub fn num(v: f64, digits: i32) -> Value {
    if !v.is_finite() {
        return Value::Null;
    }
    let f = 10f64.powi(digits);
    serde_json::Number::from_f64((v * f).round() / f).map(Value::Number).unwrap_or(Value::Null)
}

/// `"user-5#TR_x"` / `"user-5"` → `"user-5"`: the peer's identity without the track id.
pub fn peer_of(key: &str) -> &str {
    key.split('#').next().unwrap_or(key)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn builds_a_diagnostics_event_for_the_ui() {
        let mut f = Map::new();
        f.insert("lossPct".into(), num(2.345, 1));
        let v = serde_json::to_value(build("voz", "native_audio_in", Level::Warn, f)).unwrap();
        assert_eq!(
            v,
            json!({ "event": "diagnostics", "data": {
                "area": "voz", "ev": "native_audio_in", "level": "warn", "fields": { "lossPct": 2.3 }
            } })
        );
    }

    #[test]
    fn throttles_per_key() {
        let t0 = Instant::now();
        assert!(due("k-test", Duration::from_secs(30), t0));
        assert!(!due("k-test", Duration::from_secs(30), t0 + Duration::from_secs(5)));
        assert!(due("k-other", Duration::from_secs(30), t0 + Duration::from_secs(5)));
        assert!(due("k-test", Duration::from_secs(30), t0 + Duration::from_secs(31)));
    }

    #[test]
    fn numbers_and_peers() {
        assert_eq!(num(f64::NAN, 1), Value::Null);
        assert_eq!(num(41.66, 0), json!(42.0));
        assert_eq!(peer_of("user-5#TR_abc"), "user-5");
        assert_eq!(peer_of("user-5"), "user-5");
    }
}
