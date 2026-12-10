// Discord 2: GOP length of the VAAPI H.264 encoder (patch 12 in
// DISCORD2_PATCHES.md). Pure functions, no libva calls, so they can be tested
// standalone: see gop_params_test.cpp.
//
// Why: upstream used intra_period = intra_idr_period = 5 s of frames (300 at
// 60 fps). Those periodic IDRs were reported to WebRTC as delta frames, so
// WebRTC's frame dropper counted a key-frame-sized burst against a delta budget
// every 5 s and the picture "pulsed". WebRTC/LiveKit ask for a key frame with a
// PLI whenever a receiver needs one, so periodic IDRs are not needed.
//
// We do not declare a truly infinite GOP (intra_idr_period = 0) to the driver:
//   * older Mesa frontends compute gop_coeff by dividing by intra_idr_period;
//   * Mesa's D3D12 frontend (vaon12, Windows) derives the frame_num and
//     pic_order_cnt_lsb ranges of the SPS it writes from the GOP length, so a
//     GOP of 0 would give it a 4-bit frame_num while we count up to 2^16.
// Instead the GOP is a power of two (4096 frames, ~68 s at 60 fps) that is both
// declared and real: frame_num never wraps (it is reset by every IDR and
// 4096 < MaxFrameNum = 2^16), and vaon12 derives log2_max_frame_num = 12 and
// log2_max_pic_order_cnt_lsb = 13 from it, both valid.
#ifndef DISCORD2_VAAPI_GOP_PARAMS_H_
#define DISCORD2_VAAPI_GOP_PARAMS_H_

#include <stdint.h>

#include <cstdlib>

namespace livekit_ffi {
namespace gop {

// Frames between automatic IDRs. Every other IDR comes from a key frame
// request (PLI/FIR from the SFU, new layer, encoder restart).
constexpr int kDefaultIdrPeriodFrames = 4096;
// Bounds for DISCORD2_VAAPI_IDR_FRAMES (A/B tests; "300" gives back the old
// behaviour at 60 fps). The upper bound keeps frame_num below 2^16 and the
// D3D12-derived log2_max_pic_order_cnt_lsb (log2(2 * period)) within 16.
constexpr int kMinIdrPeriodFrames = 30;
constexpr int kMaxIdrPeriodFrames = 16384;

// IDR period (= intra_period = intra_idr_period, P frames only in between).
inline int IdrPeriodFrames(const char* env_override) {
  if (env_override == nullptr || *env_override == '\0') {
    return kDefaultIdrPeriodFrames;
  }
  char* end = nullptr;
  long value = std::strtol(env_override, &end, 10);
  if (end == env_override || *end != '\0') {
    return kDefaultIdrPeriodFrames;
  }
  if (value < kMinIdrPeriodFrames) {
    return kMinIdrPeriodFrames;
  }
  if (value > kMaxIdrPeriodFrames) {
    return kMaxIdrPeriodFrames;
  }
  return static_cast<int>(value);
}

}  // namespace gop
}  // namespace livekit_ffi

#endif  // DISCORD2_VAAPI_GOP_PARAMS_H_
