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
//!
//! Safety net (audit N4): a real-time thread that burns `RLIMIT_RTTIME` of CPU
//! without sleeping gets `SIGXCPU` at the soft limit and `SIGKILL` at the hard
//! one, which would take the whole engine down with no log. The soft limit is
//! set below the hard one and a `SIGXCPU` handler drops every promoted thread
//! back to `SCHED_OTHER` (the PulseAudio/JACK pattern); a watcher logs it.

use std::cell::Cell;
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::Once;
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
/// `SIGXCPU` on x86_64 and aarch64 Linux.
const SIGXCPU: i32 = 24;
const SCHED_OTHER: i32 = 0;
/// Soft `RLIMIT_RTTIME` as a fraction of the hard one: `SIGXCPU` (demote) comes
/// well before `SIGKILL`.
const SOFT_RTTIME_NUM: u64 = 4;
const SOFT_RTTIME_DEN: u64 = 5;
/// Promoted threads the `SIGXCPU` handler demotes (0 = free slot).
const MAX_RT_THREADS: usize = 16;
#[allow(clippy::declare_interior_mutable_const)]
const FREE_SLOT: AtomicI32 = AtomicI32::new(0);
static RT_TIDS: [AtomicI32; MAX_RT_THREADS] = [FREE_SLOT; MAX_RT_THREADS];
/// Set by the signal handler, read and cleared by the watcher thread.
static DEMOTED: AtomicBool = AtomicBool::new(false);
static SIGXCPU_HANDLER: Once = Once::new();

#[repr(C)]
struct SchedParam {
    sched_priority: i32,
}

#[repr(C)]
struct Rlimit {
    rlim_cur: u64,
    rlim_max: u64,
}

extern "C" {
    fn gettid() -> i32;
    fn getrlimit(resource: i32, rlim: *mut Rlimit) -> i32;
    fn setrlimit(resource: i32, rlim: *const Rlimit) -> i32;
    fn signal(signum: i32, handler: usize) -> usize;
    fn sched_setscheduler(pid: i32, policy: i32, param: *const SchedParam) -> i32;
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
    install_sigxcpu_handler();
    let priority = RT_PRIORITY.min(max_priority).max(1) as u32;
    p.method_call::<(), _, _, _>(RTKIT_BUS, "MakeThreadRealtime", (tid as u64, priority))
        .context("MakeThreadRealtime")?;
    remember_rt_thread(tid);
    Ok(priority)
}

fn remember_rt_thread(tid: i32) {
    for slot in &RT_TIDS {
        if slot.compare_exchange(0, tid, Ordering::AcqRel, Ordering::Acquire).is_ok() {
            return;
        }
    }
    warn!(tid, "Too many real-time audio threads to track for SIGXCPU demotion");
}

/// Async-signal-safe: only atomics and the `sched_setscheduler` syscall.
extern "C" fn on_sigxcpu(_signum: i32) {
    let param = SchedParam { sched_priority: 0 };
    for slot in &RT_TIDS {
        let tid = slot.load(Ordering::Acquire);
        if tid != 0 {
            // SAFETY: plain syscall on a TID we promoted; a stale TID just fails.
            unsafe { sched_setscheduler(tid, SCHED_OTHER, &param) };
        }
    }
    DEMOTED.store(true, Ordering::Release);
}

fn install_sigxcpu_handler() {
    SIGXCPU_HANDLER.call_once(|| {
        // SAFETY: `on_sigxcpu` is async-signal-safe; glibc `signal` keeps the handler
        // installed (BSD semantics).
        unsafe { signal(SIGXCPU, on_sigxcpu as extern "C" fn(i32) as usize) };
        let _ = std::thread::Builder::new()
            .name("audio-rt-watch".to_string())
            .spawn(|| loop {
                std::thread::sleep(Duration::from_secs(1));
                if DEMOTED.swap(false, Ordering::AcqRel) {
                    warn!(
                        "An audio thread used up its real-time CPU budget (SIGXCPU); \
                         audio threads dropped to normal priority instead of the engine being killed"
                    );
                }
            });
    });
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
    let Some((rlim_cur, rlim_max)) = rttime_limits((current.rlim_cur, current.rlim_max), max_usec) else {
        return Ok(());
    };
    let limit = Rlimit { rlim_cur, rlim_max };
    if unsafe { setrlimit(RLIMIT_RTTIME, &limit) } != 0 {
        bail!("setrlimit(RLIMIT_RTTIME) failed: {}", std::io::Error::last_os_error());
    }
    Ok(())
}

/// New `(soft, hard)` `RLIMIT_RTTIME` for rtkit's maximum `max_usec`, or `None` when the
/// current limits already qualify: hard at most `max_usec` and soft clearly below hard,
/// so `SIGXCPU` arrives before `SIGKILL`.
fn rttime_limits((cur, max): (u64, u64), max_usec: u64) -> Option<(u64, u64)> {
    let hard = max.min(max_usec).max(2);
    let soft = (hard / SOFT_RTTIME_DEN * SOFT_RTTIME_NUM).max(1);
    if max <= max_usec && cur <= soft {
        return None;
    }
    Some((soft, hard))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rttime_soft_limit_sits_below_the_hard_one() {
        // Unlimited (the usual default) -> rtkit's 200 ms hard, 160 ms soft.
        assert_eq!(rttime_limits((u64::MAX, u64::MAX), 200_000), Some((160_000, 200_000)));
        // The old setting (soft == hard) is corrected.
        assert_eq!(rttime_limits((200_000, 200_000), 200_000), Some((160_000, 200_000)));
        // A stricter hard limit is kept and only the soft one is lowered.
        assert_eq!(rttime_limits((100_000, 100_000), 200_000), Some((80_000, 100_000)));
        // Already fine: left alone.
        assert_eq!(rttime_limits((150_000, 200_000), 200_000), None);
    }

    #[test]
    fn sigxcpu_handler_demotes_only_registered_threads_and_flags_it() {
        // No registered thread: the handler only raises the flag.
        on_sigxcpu(SIGXCPU);
        assert!(DEMOTED.swap(false, Ordering::AcqRel));
    }
}
