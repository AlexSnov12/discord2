// Discord 2: rate-control parameters for the VAAPI H.264 encoder (patch 11 in
// DISCORD2_PATCHES.md). Pure functions, no libva calls, so they can be tested
// standalone: see rate_control_params_test.cpp.
//
// Why: upstream asked for CBR with min_qp = 0, no max_qp, no HRD buffer and bit
// stuffing enabled. On Mesa (radeonsi, Steam Deck) that means
//   * easy frames are coded at QP 4-12 and then padded with filler data up to
//     the per-frame budget, so the stream never undershoots;
//   * the first complex frame after them starts from that tiny QP and comes out
//     several times the budget, with a 1 s VBV that lets it through;
// so the output sits above WebRTC's target and WebRTC's frame dropper
// (VideoStreamEncoder / FrameDropper) throws frames away: 37-39 fps encoded out
// of 50 captured on a Deck at 720p60 with 16 Mbps of spare bandwidth.
//
// Now: peak-constrained VBR (average 90 % of WebRTC's target, peak = target)
// with a QP floor of ~20, an explicit 500 ms HRD buffer, no filler data and no
// driver frame skipping, re-sent whenever WebRTC changes the target.
#ifndef DISCORD2_VAAPI_RATE_CONTROL_PARAMS_H_
#define DISCORD2_VAAPI_RATE_CONTROL_PARAMS_H_

#include <stdint.h>

#include <cstdlib>
#include <string>

#include <va/va.h>

namespace livekit_ffi {
namespace rate_control {

// QP floor for motion content (games, video: VideoCodecMode::kRealtimeVideo).
// Above ~20 the picture of a game at 720p-1080p is visually unchanged, and the
// encoder can no longer spend 3-5x the frame budget on easy frames.
constexpr uint32_t kMinQpRealtime = 20;
// Screen sharing of text/UI keeps a slightly lower floor for sharpness.
constexpr uint32_t kMinQpScreenshare = 18;
constexpr uint32_t kMaxQp = 51;
constexpr uint32_t kInitialQp = 26;
// VBR: average bitrate as a percentage of WebRTC's target (the peak). The 10 %
// headroom keeps WebRTC's frame dropper empty except on real spikes.
constexpr uint32_t kVbrTargetPercentage = 90;
// HRD/VBV buffer in milliseconds of the target bitrate. Mesa defaults to 1 s
// above 2 Mbps, which lets single frames overshoot by a lot.
constexpr uint32_t kHrdBufferMs = 500;
// Rate-control window (ms), used by some drivers (Intel iHD) for VBR.
constexpr uint32_t kWindowMs = 500;

struct Params {
  uint32_t bits_per_second = 0;    // VAEncMiscParameterRateControl (peak for VBR)
  uint32_t target_percentage = 0;  // average = bits_per_second * pct / 100 (VBR)
  uint32_t window_size = 0;        // ms
  uint32_t initial_qp = 0;
  uint32_t min_qp = 0;
  uint32_t max_qp = 0;  // must be set when min_qp is: Mesa then uses both
  bool disable_bit_stuffing = true;
  bool disable_frame_skip = true;
  uint32_t hrd_buffer_size = 0;  // bits
  uint32_t hrd_initial_fullness = 0;
};

inline Params Compute(int rc_mode, uint32_t target_bps, uint32_t min_qp) {
  Params p;
  p.bits_per_second = target_bps;
  p.target_percentage = rc_mode == VA_RC_VBR ? kVbrTargetPercentage : 100;
  p.window_size = kWindowMs;
  p.initial_qp = kInitialQp;
  p.min_qp = min_qp > kMaxQp ? kMaxQp : min_qp;
  p.max_qp = kMaxQp;
  p.disable_bit_stuffing = true;
  p.disable_frame_skip = true;
  const uint64_t buffer =
      static_cast<uint64_t>(target_bps) * kHrdBufferMs / 1000;
  p.hrd_buffer_size = static_cast<uint32_t>(buffer);
  p.hrd_initial_fullness = static_cast<uint32_t>(buffer * 3 / 4);
  return p;
}

// Parses an override such as DISCORD2_VAAPI_MIN_QP ("0".."51"); returns
// `fallback` when unset, empty or invalid.
inline uint32_t ParseQp(const char* value, uint32_t fallback) {
  if (value == nullptr || *value == '\0') {
    return fallback;
  }
  char* end = nullptr;
  long v = std::strtol(value, &end, 10);
  if (end == value || *end != '\0' || v < 0 || v > static_cast<long>(kMaxQp)) {
    return fallback;
  }
  return static_cast<uint32_t>(v);
}

inline uint32_t DefaultMinQp(bool screensharing, const char* env_override) {
  return ParseQp(env_override,
                 screensharing ? kMinQpScreenshare : kMinQpRealtime);
}

// Requested mode from DISCORD2_VAAPI_RC ("vbr" default, "cbr"; for A/B tests).
inline int RequestedMode(const char* env_override) {
  if (env_override != nullptr) {
    std::string v(env_override);
    if (v == "cbr" || v == "CBR") {
      return VA_RC_CBR;
    }
  }
  return VA_RC_VBR;
}

// The mode to configure: `requested` if the driver supports it, otherwise the
// first supported of VBR, CBR, VBR_CONSTRAINED. CQP (no rate control at all) is
// only taken when nothing else exists. Upstream fell back to CQP second.
inline int ChooseMode(int requested, uint32_t supported) {
  if (requested > 0 && (static_cast<uint32_t>(requested) & supported)) {
    return requested;
  }
  const int order[] = {VA_RC_VBR, VA_RC_CBR, VA_RC_VBR_CONSTRAINED,
                       VA_RC_VCM, VA_RC_CQP, VA_RC_NONE};
  for (int mode : order) {
    if (static_cast<uint32_t>(mode) & supported) {
      return mode;
    }
  }
  return requested;
}

}  // namespace rate_control
}  // namespace livekit_ffi

#endif  // DISCORD2_VAAPI_RATE_CONTROL_PARAMS_H_
