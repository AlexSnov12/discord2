//! Hardware encoder fallen back to software (P2/P4 of the compatibility plan).
//!
//! The engine asks libwebrtc for a GPU encoder (VAAPI, NVENC, Media Foundation), but
//! each simulcast layer opens its own session and, when that fails (GeForce session
//! limit, driver error), `VideoEncoderSoftwareFallbackWrapper` silently switches that
//! layer to OpenH264. The only trace is `encoderImplementation` in the sender stats,
//! e.g. `SimulcastEncoderAdapter (NVENC, NVENC, OpenH264)`. A 1080p60 share with three
//! OpenH264 layers saturates the CPU (`limited_by=cpu`) and WebRTC drops to 320x180.
//!
//! [`FallbackTracker`] spots the fallback in the stats.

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

#[cfg(test)]
mod tests {
    use super::*;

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
}
