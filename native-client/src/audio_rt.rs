//! Linux: real-time scheduling for the audio callback threads through rtkit.
//!
//! cpal's ALSA backend runs its callbacks on plain `SCHED_OTHER` threads. While
//! a game and the H.264 encoder keep every core busy (Steam Deck), those
//! threads wake up late, the 25 ms ALSA periods overrun (microphone: lost
//! audio → clicks/"static") or underrun (speakers: gaps). PipeWire's own data
//! threads are already real-time; ours were not.
//!
//! [`promote_current_thread`] records the calling thread's TID once and asks
//! rtkit (`org.freedesktop.RealtimeKit1`, what PipeWire itself uses) from a
//! helper thread, so the RT callback never blocks on D-Bus. rtkit requires
//! `RLIMIT_RTTIME` to be set; the callbacks block in `poll()` every period, far
//! below that limit. Falls back to a high nice level, then gives up with a
//! single warning. `DISCORD2_AUDIO_RT=0` disables it.

use std::cell::Cell;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use tracing::{info, warn};

/// Opt-out environment variable (`0`/`false`/`off`/`no`).
pub const AUDIO_RT_ENV: &str = "DISCORD2_AUDIO_RT";
/// Requested SCHED_RR priority (capped by rtkit's maximum, usually 20; PipeWire's
/// own threads sit at that maximum, so ours stay just below and never preempt them).
const RT_PRIORITY: i32 = 10;
/// Fallback nice level when real-time is refused.
const HIGH_PRIORITY_NICE: i32 = -11;
const RTKIT_BUS: &str = "org.freedesktop.RealtimeKit1";
const RTKIT_PATH: &str = "/org/freedesktop/RealtimeKit1";
const RLIMIT_RTTIME: i32 = 15;

#[repr(C)]
struct Rlimit {
    rlim_cur: u64,
    rlim_max: u64,
}

extern "C" {
    fn gettid() -> i32;
    fn getrlimit(resource: i32, rlim: *mut Rlimit) -> i32;
    fn setrlimit(resource: i32, rlim: *const Rlimit) -> i32;
}

fn enabled_by_env() -> bool {
    match std::env::var(AUDIO_RT_ENV) {
        Ok(v) => !matches!(v.trim().to_ascii_lowercase().as_str(), "0" | "false" | "off" | "no"),
        Err(_) => true,
    }
}

/// Promotes the calling audio thread (once per thread; cheap afterwards).
pub fn promote_current_thread() {
    thread_local! {
        static DONE: Cell<bool> = const { Cell::new(false) };
    }
    if DONE.with(|d| d.replace(true)) || !enabled_by_env() {
        return;
    }
    let tid = unsafe { gettid() };
    let name = std::thread::current().name().unwrap_or("audio").to_string();
    let _ = std::thread::Builder::new()
        .name("audio-rt-request".to_string())
        .spawn(move || match make_realtime(tid) {
            Ok(priority) => info!(thread = %name, tid, priority, "Audio thread promoted to real-time (rtkit)"),
            Err(rt_err) => match make_high_priority(tid) {
                Ok(()) => info!(
                    thread = %name,
                    tid,
                    nice = HIGH_PRIORITY_NICE,
                    error = %format!("{rt_err:#}"),
                    "Real-time refused; audio thread raised to high priority"
                ),
                Err(err) => warn!(
                    thread = %name,
                    tid,
                    rt_error = %format!("{rt_err:#}"),
                    error = %format!("{err:#}"),
                    "Could not raise audio thread priority (rtkit unavailable?)"
                ),
            },
        });
}

fn proxy(conn: &dbus::blocking::Connection) -> dbus::blocking::Proxy<'_, &dbus::blocking::Connection> {
    conn.with_proxy(RTKIT_BUS, RTKIT_PATH, Duration::from_secs(2))
}

fn make_realtime(tid: i32) -> Result<u32> {
    use dbus::blocking::stdintf::org_freedesktop_dbus::Properties;
    let conn = dbus::blocking::Connection::new_system().context("system bus")?;
    let p = proxy(&conn);
    let max_priority: i32 = p.get(RTKIT_BUS, "MaxRealtimePriority").context("MaxRealtimePriority")?;
    let max_rttime: i64 = p.get(RTKIT_BUS, "RTTimeUSecMax").context("RTTimeUSecMax")?;
    if max_priority < 1 || max_rttime <= 0 {
        bail!("rtkit allows no real-time (max priority {max_priority}, rttime {max_rttime})");
    }
    limit_rttime(max_rttime as u64)?;
    let priority = RT_PRIORITY.min(max_priority).max(1) as u32;
    p.method_call::<(), _, _, _>(RTKIT_BUS, "MakeThreadRealtime", (tid as u64, priority))
        .context("MakeThreadRealtime")?;
    Ok(priority)
}

fn make_high_priority(tid: i32) -> Result<()> {
    let conn = dbus::blocking::Connection::new_system().context("system bus")?;
    proxy(&conn)
        .method_call::<(), _, _, _>(RTKIT_BUS, "MakeThreadHighPriority", (tid as u64, HIGH_PRIORITY_NICE))
        .context("MakeThreadHighPriority")
}

/// rtkit refuses threads of processes without an `RLIMIT_RTTIME` at most its maximum.
fn limit_rttime(max_usec: u64) -> Result<()> {
    let mut current = Rlimit { rlim_cur: 0, rlim_max: 0 };
    if unsafe { getrlimit(RLIMIT_RTTIME, &mut current) } != 0 {
        bail!("getrlimit(RLIMIT_RTTIME) failed: {}", std::io::Error::last_os_error());
    }
    if current.rlim_max <= max_usec && current.rlim_cur <= current.rlim_max {
        return Ok(());
    }
    let limit = Rlimit { rlim_cur: max_usec, rlim_max: max_usec };
    if unsafe { setrlimit(RLIMIT_RTTIME, &limit) } != 0 {
        bail!("setrlimit(RLIMIT_RTTIME) failed: {}", std::io::Error::last_os_error());
    }
    Ok(())
}
