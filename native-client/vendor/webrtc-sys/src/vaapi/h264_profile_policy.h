// Discord 2 (patch 14, T5): which H.264 profile the VAAPI encoder offers and
// which entropy coder goes with each profile. No VA calls, so it can be tested
// without a GPU (h264_profile_policy_test.cpp).
#ifndef DISCORD2_VAAPI_H264_PROFILE_POLICY_H_
#define DISCORD2_VAAPI_H264_PROFILE_POLICY_H_

#include <string.h>

namespace livekit_ffi {
namespace h264_profile {

// Environment variable: "baseline" turns Main off (Constrained Baseline only).
// Unset, empty or any other value ("main") offers Main first.
constexpr const char kProfileEnv[] = "DISCORD2_H264_PROFILE";

inline bool OfferMain(const char* env_value) {
  return env_value == nullptr || strcmp(env_value, "baseline") != 0;
}

// entropy_coding_mode_flag: CABAC (1) is not allowed in (Constrained) Baseline,
// so only Main and High use it. Upstream set CABAC for every profile, which made
// the packed PPS of a Constrained Baseline stream claim CABAC.
inline int EntropyMode(bool constrained_baseline) {
  return constrained_baseline ? 0 : 1;
}

}  // namespace h264_profile
}  // namespace livekit_ffi

#endif  // DISCORD2_VAAPI_H264_PROFILE_POLICY_H_
