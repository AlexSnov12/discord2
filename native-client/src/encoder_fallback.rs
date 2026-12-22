//! Hardware encoder fallen back to software (P2/P4 of the compatibility plan).
//!
//! The engine asks libwebrtc for a GPU encoder (VAAPI, NVENC, Media Foundation), but
//! each simulcast layer opens its own session and, when that fails (GeForce session
//! limit, driver error), `VideoEncoderSoftwareFallbackWrapper` silently switches that
//! layer to OpenH264. The only trace is `encoderImplementation` in the sender stats,
//! e.g. `SimulcastEncoderAdapter (NVENC, NVENC, OpenH264)`. A 1080p60 share with three
//! OpenH264 layers saturates the CPU (`limited_by=cpu`) and WebRTC drops to 320x180.
//!
//! [`FallbackTracker`] spots the fallback in the stats; [`limit_encodings`] and
//! [`fallback_limit`] describe the cheaper share the engine switches to (720p30, no mid
//! layer) without republishing the track, reusing the software-VP8 clamp
//! ([`clamp_share`]).

use livekit::webrtc::prelude::RtpEncodingParameters;

/// Cap applied when a hardware encoder falls back to software: 720p at 30 fps.
pub const FALLBACK_DEFAULT_LIMIT: (u32, u32, u32) = (1280, 720, 30);
/// Floor for software bitrate clamping (unless the requested bitrate is already lower).
pub const SOFTWARE_MIN_BITRATE_BPS: u64 = 1_500_000;

/// Implementation names libwebrtc reports for its CPU encoders.
const SOFTWARE_ENCODER_NAMES: [&str; 3] = ["openh264", "libvpx", "libaom"];

/// Software and total encoder counts in one `encoderImplementation` string.
/// `SimulcastEncoderAdapter (NVENC, NVENC, OpenH264)` = `(1, 3)`, `OpenH264` = `(1, 1)`,
/// empty (not known yet) = `(0, 0)`.
pub fn software_encoder_count(implementation: &str) -> (usize, usize) {
    let inner = match (implementation.find('('), implementation.rfind(')')) {
        (Some(open), Some(close)) if close > open => &implementation[open + 1..close],
        _ => implementation,
    };
    let names: Vec<&str> = inner.split(',').map(str::trim).filter(|n| !n.is_empty()).collect();
    let software = names
        .iter()
        .filter(|n| {
            let lower = n.to_ascii_lowercase();
            SOFTWARE_ENCODER_NAMES.iter().any(|sw| lower.contains(sw))
        })
        .count();
    (software, names.len())
}

/// What changed since the previous stats interval.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FallbackChange {
    /// A hardware encoder was requested and some layers now run on the CPU.
    Started { implementation: String, software: usize, total: usize },
    /// Every layer is back on the hardware encoder (e.g. after an encoder re-init).
    Recovered { implementation: String },
}

/// Reports each fallback once (and its recovery), from the layers' implementation names.
#[derive(Debug, Default)]
pub struct FallbackTracker {
    in_fallback: bool,
}

impl FallbackTracker {
    /// `requested_hardware` = the engine chose a GPU backend; `implementations` = the
    /// `encoderImplementation` of each outbound layer this interval.
    pub fn update<'a>(
        &mut self,
        requested_hardware: bool,
        implementations: impl IntoIterator<Item = &'a str>,
    ) -> Option<FallbackChange> {
        if !requested_hardware {
            return None;
        }
        // Simulcast layers usually all report the adapter's full string; keep the most
        // informative one (most encoders listed, then most software).
        let mut best: Option<(&str, usize, usize)> = None;
        for imp in implementations {
            let (software, total) = software_encoder_count(imp);
            if total == 0 {
                continue;
            }
            if best.map_or(true, |(_, s, t)| (total, software) > (t, s)) {
                best = Some((imp, software, total));
            }
        }
        let (implementation, software, total) = best?;
        match (self.in_fallback, software > 0) {
            (false, true) => {
                self.in_fallback = true;
                Some(FallbackChange::Started {
                    implementation: implementation.to_string(),
                    software,
                    total,
                })
            }
            (true, false) => {
                self.in_fallback = false;
                Some(FallbackChange::Recovered { implementation: implementation.to_string() })
            }
            _ => None,
        }
    }
}

/// Clamps `(width, height, fps, bitrate)` to a software budget `(max_w, max_h, max_fps)`.
/// `0` width/height means "source size" and takes the limit. The bitrate is capped at
/// 0.1 bit per pixel (never below [`SOFTWARE_MIN_BITRATE_BPS`] unless already lower).
pub fn clamp_share(
    (width, height, fps, bitrate_bps): (u32, u32, u32, u64),
    (lw, lh, lfps): (u32, u32, u32),
) -> (u32, u32, u32, u64) {
    let width = if width == 0 { lw } else { width.min(lw) };
    let height = if height == 0 { lh } else { height.min(lh) };
    let fps = fps.min(lfps);
    let pixels_per_sec = (width as u64).saturating_mul(height as u64).saturating_mul(fps as u64);
    let bitrate_cap = (pixels_per_sec / 10).max(SOFTWARE_MIN_BITRATE_BPS);
    (width, height, fps, bitrate_bps.min(bitrate_cap))
}

/// Parses a `WxH@FPS` spec (as in `DISCORD2_SOFTWARE_SHARE_MAX`).
pub fn parse_share_spec(trimmed: &str) -> Option<(u32, u32, u32)> {
    let (res, fps_str) = trimmed.split_once('@')?;
    let (w_str, h_str) = res.split_once(['x', 'X'])?;
    let w: u32 = w_str.trim().parse().ok()?;
    let h: u32 = h_str.trim().parse().ok()?;
    let fps: u32 = fps_str.trim().parse().ok()?;
    (w > 0 && h > 0 && fps > 0).then_some((w, h, fps))
}

/// Cap after a hardware → software fallback. Honours `DISCORD2_SOFTWARE_SHARE_MAX`
/// (`WxH@FPS`, or `off`/`none` to keep the configured quality); otherwise
/// [`FALLBACK_DEFAULT_LIMIT`].
pub fn fallback_limit(spec: Option<&str>) -> Option<(u32, u32, u32)> {
    let raw = spec.map(str::trim).unwrap_or("");
    if raw.eq_ignore_ascii_case("off") || raw.eq_ignore_ascii_case("none") {
        return None;
    }
    Some(parse_share_spec(raw).unwrap_or(FALLBACK_DEFAULT_LIMIT))
}

/// Limits applied to the published encodings (highest layer first, as LiveKit orders them).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct EncodingLimit {
    pub max_fps: f64,
    /// Ceiling for the top layer's bitrate.
    pub top_bitrate_bps: u64,
    /// New downscale of the lowest layer, so it keeps its height once the capture itself
    /// is capped (e.g. 3.0 at 1080p becomes 2.0 at 720p: still 360p).
    pub low_scale: Option<f64>,
}

impl EncodingLimit {
    /// From the share as published (`config_height`, lowest layer's downscale) and the
    /// clamped `(height, fps, bitrate)`.
    pub fn new(config_height: u32, low_scale: Option<f64>, (height, fps, bitrate): (u32, u32, u64)) -> Self {
        let low_scale = low_scale.filter(|_| config_height > 0).map(|scale| {
            let low_height = config_height as f64 / scale;
            (height as f64 / low_height).max(1.0)
        });
        Self { max_fps: fps as f64, top_bitrate_bps: bitrate, low_scale }
    }
}

/// Applies `limit` to the sender's encodings. Idempotent (re-run after every dynacast
/// update): caps every layer's frame rate, the top layer's bitrate, turns the middle
/// layer(s) off and rescales the lowest one.
pub fn limit_encodings(encodings: &mut [RtpEncodingParameters], limit: &EncodingLimit) {
    let n = encodings.len();
    for (i, e) in encodings.iter_mut().enumerate() {
        e.max_framerate = Some(e.max_framerate.map_or(limit.max_fps, |f| f.min(limit.max_fps)));
        if i == 0 {
            e.max_bitrate = Some(e.max_bitrate.map_or(limit.top_bitrate_bps, |b| b.min(limit.top_bitrate_bps)));
        } else if i + 1 < n {
            e.active = false;
        } else if let Some(scale) = limit.low_scale {
            e.scale_resolution_down_by = Some(scale);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use livekit::webrtc::prelude::Priority;

    fn enc(rid: &str, bitrate: u64, fps: f64, scale: f64) -> RtpEncodingParameters {
        RtpEncodingParameters {
            active: true,
            max_bitrate: Some(bitrate),
            max_framerate: Some(fps),
            priority: Priority::Low,
            rid: rid.to_string(),
            scale_resolution_down_by: Some(scale),
            scalability_mode: None,
            has_ssrc: false,
            ssrc: 0,
        }
    }

    #[test]
    fn counts_software_encoders_in_implementation_names() {
        assert_eq!(software_encoder_count("SimulcastEncoderAdapter (NVENC, NVENC, OpenH264)"), (1, 3));
        assert_eq!(software_encoder_count("SimulcastEncoderAdapter (OpenH264, OpenH264, OpenH264)"), (3, 3));
        assert_eq!(software_encoder_count("OpenH264"), (1, 1));
        assert_eq!(software_encoder_count("libvpx"), (1, 1));
        assert_eq!(software_encoder_count("NVIDIA H264 Encoder"), (0, 1));
        assert_eq!(software_encoder_count("SimulcastEncoderAdapter (VAAPI H264, VAAPI H264)"), (0, 2));
        assert_eq!(software_encoder_count(""), (0, 0));
    }

    #[test]
    fn warns_once_per_fallback_and_reports_recovery() {
        let mut t = FallbackTracker::default();
        let hw = "SimulcastEncoderAdapter (NVENC, NVENC, NVENC)";
        let mixed = "SimulcastEncoderAdapter (NVENC, NVENC, OpenH264)";
        assert_eq!(t.update(true, [hw, hw, hw]), None);
        assert_eq!(t.update(true, ["", ""]), None);
        assert_eq!(
            t.update(true, [mixed, mixed]),
            Some(FallbackChange::Started { implementation: mixed.into(), software: 1, total: 3 })
        );
        // Same fallback on the next intervals: no repeat.
        assert_eq!(t.update(true, [mixed]), None);
        assert_eq!(t.update(true, ["OpenH264"]), None);
        assert_eq!(t.update(true, [hw]), Some(FallbackChange::Recovered { implementation: hw.into() }));
        // A new fallback is reported again.
        assert!(matches!(t.update(true, ["OpenH264"]), Some(FallbackChange::Started { .. })));
    }

    #[test]
    fn software_requested_is_never_a_fallback() {
        let mut t = FallbackTracker::default();
        assert_eq!(t.update(false, ["SimulcastEncoderAdapter (libvpx, libvpx, libvpx)"]), None);
    }

    #[test]
    fn fallback_limit_defaults_to_720p30_and_honours_the_env_spec() {
        assert_eq!(fallback_limit(None), Some((1280, 720, 30)));
        assert_eq!(fallback_limit(Some("")), Some((1280, 720, 30)));
        assert_eq!(fallback_limit(Some("garbage")), Some((1280, 720, 30)));
        assert_eq!(fallback_limit(Some("960x540@24")), Some((960, 540, 24)));
        assert_eq!(fallback_limit(Some(" Off ")), None);
        assert_eq!(fallback_limit(Some("none")), None);
    }

    #[test]
    fn clamp_share_caps_size_fps_and_bitrate() {
        // 1080p60 at 8 Mbps → 720p30 at 0.1 bpp = 2.76 Mbps.
        assert_eq!(clamp_share((1920, 1080, 60, 8_000_000), (1280, 720, 30)), (1280, 720, 30, 2_764_800));
        // Already small: untouched, low bitrate kept.
        assert_eq!(clamp_share((1280, 720, 30, 1_000_000), (1280, 720, 30)), (1280, 720, 30, 1_000_000));
        // Source size (0) takes the limit; bitrate floor 1.5 Mbps.
        assert_eq!(clamp_share((0, 0, 60, 8_000_000), (640, 360, 30)), (640, 360, 30, 1_500_000));
    }

    #[test]
    fn three_layers_become_720p30_top_and_360p_low_without_the_mid_layer() {
        let limit = EncodingLimit::new(1080, Some(3.0), (720, 30, 2_764_800));
        assert_eq!(limit.low_scale, Some(2.0));
        let mut e = vec![
            enc("f", 8_000_000, 60.0, 1.0),
            enc("h", 2_500_000, 30.0, 1.5),
            enc("q", 500_000, 30.0, 3.0),
        ];
        limit_encodings(&mut e, &limit);
        assert_eq!((e[0].active, e[0].max_bitrate, e[0].max_framerate), (true, Some(2_764_800), Some(30.0)));
        assert!(!e[1].active);
        assert_eq!((e[2].active, e[2].scale_resolution_down_by, e[2].max_bitrate), (true, Some(2.0), Some(500_000)));
        // Idempotent: dynacast re-applies it after its own changes.
        e[1].active = true;
        limit_encodings(&mut e, &limit);
        limit_encodings(&mut e, &limit);
        assert!(!e[1].active);
        assert_eq!(e[2].scale_resolution_down_by, Some(2.0));
        assert_eq!(e[0].max_bitrate, Some(2_764_800));
    }

    #[test]
    fn two_layers_keep_both_and_single_layer_is_only_capped() {
        // 720p60 share: h (top) + q; no mid layer to drop, q stays 360p.
        let limit = EncodingLimit::new(720, Some(2.0), (720, 30, 2_764_800));
        let mut e = vec![enc("h", 6_000_000, 60.0, 1.0), enc("q", 500_000, 30.0, 2.0)];
        limit_encodings(&mut e, &limit);
        assert!(e.iter().all(|l| l.active));
        assert_eq!(e[0].max_framerate, Some(30.0));
        assert_eq!(e[1].scale_resolution_down_by, Some(2.0));

        let limit = EncodingLimit::new(720, None, (720, 30, 2_000_000));
        let mut single = vec![enc("", 3_000_000, 60.0, 1.0)];
        limit_encodings(&mut single, &limit);
        assert_eq!((single[0].max_bitrate, single[0].max_framerate), (Some(2_000_000), Some(30.0)));
    }
}
