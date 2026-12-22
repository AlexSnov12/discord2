//! Counters of our patched VAAPI H.264 encoder (webrtc-sys `src/discord2_encoder_stats.cpp`,
//! patch 11 in `vendor/webrtc-sys/DISCORD2_PATCHES.md`).
//!
//! WebRTC's RTC stats only say how many frames were *encoded*; they do not say whether the
//! missing ones never reached the encoder (WebRTC's frame dropper, which drops when the
//! encoder overshoots its target) or were lost inside it. The encoder counts the frames it
//! receives (`frames_in`) and produces, so `screen_stats` can print both:
//!
//! - `drop_pre_enc_fps` = capture fps − encoder input fps → dropped by WebRTC before the encoder.
//! - `drop_enc_fps` = encoder input fps − encoder output fps → not produced by the encoder.
//!
//! Only VAAPI (Linux, and vaon12 on Windows) registers here; NVENC and software VP8 leave the
//! list empty and the fields blank.

use std::time::Duration;

/// Mirror of `Discord2EncoderStats` in `discord2_encoder_stats.h`.
#[repr(C)]
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct EncoderCounters {
    pub instance_id: u64,
    pub width: u32,
    pub height: u32,
    pub frames_in: u64,
    pub frames_encoded: u64,
    pub frames_failed: u64,
    pub bytes: u64,
    pub qp_sum: u64,
    pub max_frame_bytes: u64,
    pub target_bps: u32,
    pub framerate: u32,
    pub rc_mode: i32,
    pub min_qp: u32,
    pub max_qp: u32,
    pub reserved: u32,
}

extern "C" {
    fn discord2_encoder_stats_snapshot(out: *mut EncoderCounters, max: usize) -> usize;
    fn discord2_encoder_stats_size() -> usize;
}

const MAX_ENCODERS: usize = 8;

/// `true` when [`EncoderCounters`] has the size of the C struct. A field added on one
/// side only would make the snapshot write past our slots (audit N17).
fn layout_matches() -> bool {
    // SAFETY: returns a constant, no arguments.
    unsafe { discord2_encoder_stats_size() == std::mem::size_of::<EncoderCounters>() }
}

/// Live VAAPI encoders right now (empty without VAAPI).
pub fn snapshot() -> Vec<EncoderCounters> {
    static LAYOUT_OK: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    let ok = *LAYOUT_OK.get_or_init(|| {
        let ok = layout_matches();
        if !ok {
            tracing::error!(
                rust = std::mem::size_of::<EncoderCounters>(),
                // SAFETY: as in `layout_matches`.
                c = unsafe { discord2_encoder_stats_size() },
                "EncoderCounters does not match Discord2EncoderStats; encoder counters disabled"
            );
        }
        ok
    });
    if !ok {
        return Vec::new();
    }
    let mut buf = [EncoderCounters::default(); MAX_ENCODERS];
    // SAFETY: `buf` holds MAX_ENCODERS #[repr(C)] slots of the C struct's layout and the
    // C side writes at most `max` of them under its own lock.
    let n = unsafe { discord2_encoder_stats_snapshot(buf.as_mut_ptr(), MAX_ENCODERS) };
    buf[..n.min(MAX_ENCODERS)].to_vec()
}

/// VA_RC_* value as text (`va/va.h`).
pub fn rc_mode_name(mode: i32) -> &'static str {
    match mode {
        0x1 => "none",
        0x2 => "cbr",
        0x4 => "vbr",
        0x8 => "vcm",
        0x10 => "cqp",
        0x20 => "vbr_constrained",
        _ => "?",
    }
}

/// Encoder-side rates of one layer over one interval.
#[derive(Debug, Clone, PartialEq)]
pub struct EncoderRates {
    /// Frames WebRTC handed to the encoder per second.
    pub in_fps: f64,
    /// Frames the encoder produced per second.
    pub out_fps: f64,
    pub kbps: f64,
    pub avg_qp: Option<f64>,
    pub failed: u64,
    pub max_frame_bytes: u64,
    pub target_kbps: f64,
    pub rc_mode: i32,
    pub min_qp: u32,
    pub max_qp: u32,
}

/// The encoder of a `width`x`height` layer in `cur`, diffed against the same encoder
/// instance in `prev`. `None` when there is no such encoder, or it was re-created during
/// the interval (counters restarted).
pub fn rates_for_layer(
    prev: &[EncoderCounters],
    cur: &[EncoderCounters],
    width: u32,
    height: u32,
    elapsed: Duration,
) -> Option<EncoderRates> {
    let secs = elapsed.as_secs_f64();
    if secs <= 0.0 {
        return None;
    }
    let c = cur.iter().find(|e| e.width == width && e.height == height)?;
    let p = prev.iter().find(|e| e.instance_id == c.instance_id)?;
    let frames_in = c.frames_in.saturating_sub(p.frames_in);
    let frames_out = c.frames_encoded.saturating_sub(p.frames_encoded);
    let qp = c.qp_sum.saturating_sub(p.qp_sum);
    Some(EncoderRates {
        in_fps: frames_in as f64 / secs,
        out_fps: frames_out as f64 / secs,
        kbps: c.bytes.saturating_sub(p.bytes) as f64 * 8.0 / secs / 1000.0,
        avg_qp: (frames_out > 0 && qp > 0).then(|| qp as f64 / frames_out as f64),
        failed: c.frames_failed.saturating_sub(p.frames_failed),
        max_frame_bytes: c.max_frame_bytes,
        target_kbps: c.target_bps as f64 / 1000.0,
        rc_mode: c.rc_mode,
        min_qp: c.min_qp,
        max_qp: c.max_qp,
    })
}

/// Frames per second lost between two stages (never negative: the stages are sampled a
/// few microseconds apart, and a layer may legitimately run below the capture rate).
pub fn drop_fps(before: f64, after: f64) -> f64 {
    (before - after).max(0.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rust_mirror_matches_the_c_struct_size() {
        assert!(
            layout_matches(),
            "update EncoderCounters together with Discord2EncoderStats (discord2_encoder_stats.h)"
        );
    }

    fn enc(id: u64, w: u32, h: u32, fin: u64, fout: u64, bytes: u64, qp: u64) -> EncoderCounters {
        EncoderCounters {
            instance_id: id,
            width: w,
            height: h,
            frames_in: fin,
            frames_encoded: fout,
            bytes,
            qp_sum: qp,
            target_bps: 6_000_000,
            rc_mode: 0x4,
            min_qp: 20,
            max_qp: 51,
            ..Default::default()
        }
    }

    #[test]
    fn rates_match_the_layer_by_resolution() {
        let prev = vec![enc(1, 1272, 720, 100, 100, 0, 0), enc(2, 636, 360, 50, 50, 0, 0)];
        let cur = vec![
            enc(1, 1272, 720, 100 + 190, 100 + 190, 3_750_000, 190 * 22),
            enc(2, 636, 360, 50 + 150, 50 + 150, 312_500, 0),
        ];
        let five = Duration::from_secs(5);
        let h = rates_for_layer(&prev, &cur, 1272, 720, five).unwrap();
        assert!((h.in_fps - 38.0).abs() < 1e-9);
        assert!((h.out_fps - 38.0).abs() < 1e-9);
        assert!((h.kbps - 6000.0).abs() < 1e-9);
        assert_eq!(h.avg_qp, Some(22.0));
        assert_eq!(rc_mode_name(h.rc_mode), "vbr");
        let q = rates_for_layer(&prev, &cur, 636, 360, five).unwrap();
        assert!((q.in_fps - 30.0).abs() < 1e-9);
        assert_eq!(q.avg_qp, None);
        assert!(rates_for_layer(&prev, &cur, 1920, 1080, five).is_none());
    }

    #[test]
    fn recreated_encoders_and_zero_intervals_are_skipped() {
        let prev = vec![enc(1, 1272, 720, 500, 500, 9, 9)];
        let cur = vec![enc(3, 1272, 720, 10, 10, 1, 1)];
        assert!(rates_for_layer(&prev, &cur, 1272, 720, Duration::from_secs(5)).is_none());
        assert!(rates_for_layer(&prev, &prev, 1272, 720, Duration::ZERO).is_none());
    }

    #[test]
    fn deck_log_reads_as_frames_dropped_before_the_encoder() {
        // 2.6.3 on the Deck: 50 fps captured, 37.6 encoded. With these counters the
        // missing frames never reached the encoder: WebRTC's frame dropper.
        let capture_fps = 50.6;
        let prev = vec![enc(1, 1272, 720, 0, 0, 0, 0)];
        let cur = vec![enc(1, 1272, 720, 188, 188, 3_750_000, 188 * 12)];
        let r = rates_for_layer(&prev, &cur, 1272, 720, Duration::from_secs(5)).unwrap();
        assert!((drop_fps(capture_fps, r.in_fps) - 13.0).abs() < 1e-9);
        assert_eq!(drop_fps(r.in_fps, r.out_fps), 0.0);
        assert_eq!(drop_fps(30.0, 31.0), 0.0, "never negative");
    }

    #[test]
    fn snapshot_without_vaapi_encoders_is_empty() {
        // No encoder registered in the test binary.
        assert!(snapshot().is_empty());
    }
}
