// Standalone test for rate_control_params.h (not part of the cargo build):
//   g++ -std=c++17 -Isrc/vaapi -DWITH_STATS src/vaapi/rate_control_params_test.cpp src/discord2_encoder_stats.cpp -o /tmp/rc_test && /tmp/rc_test
// (from native-client/vendor/webrtc-sys, with the libva headers installed). Also covers
// the C stats registry (drop -DWITH_STATS and the .cpp to test only the header).
#include "rate_control_params.h"

#include <cassert>
#include <cstdio>

#ifdef WITH_STATS
#include "../discord2_encoder_stats.h"
#endif

using namespace livekit_ffi::rate_control;

int main() {
  // VBR: peak = WebRTC target, average 90 %, QP floor + explicit ceiling,
  // 500 ms HRD, no filler data, no driver frame skipping.
  Params p = Compute(VA_RC_VBR, 6000000, kMinQpRealtime);
  assert(p.bits_per_second == 6000000);
  assert(p.target_percentage == 90);
  assert(p.min_qp == 20 && p.max_qp == 51);
  assert(p.hrd_buffer_size == 3000000);
  assert(p.hrd_initial_fullness == 2250000);
  assert(p.disable_bit_stuffing && p.disable_frame_skip);

  // CBR ignores target_percentage in Mesa, but send 100 anyway.
  p = Compute(VA_RC_CBR, 500000, 18);
  assert(p.target_percentage == 100);
  assert(p.hrd_buffer_size == 250000);

  // No overflow at the top of the range; QP floor clamped.
  p = Compute(VA_RC_VBR, 4000000000u, 99);
  assert(p.hrd_buffer_size == 2000000000u);
  assert(p.min_qp == 51);

  // QP floor by content and overrides.
  assert(DefaultMinQp(false, nullptr) == 20);
  assert(DefaultMinQp(true, nullptr) == 18);
  assert(DefaultMinQp(false, "12") == 12);
  assert(DefaultMinQp(false, "") == 20);
  assert(DefaultMinQp(false, "abc") == 20);
  assert(DefaultMinQp(false, "52") == 20);
  assert(DefaultMinQp(false, "-1") == 20);
  assert(DefaultMinQp(false, "0") == 0);

  // Mode selection: VBR by default, CBR on request, never CQP while a real
  // rate controller exists (upstream fell back to CQP second).
  assert(RequestedMode(nullptr) == VA_RC_VBR);
  assert(RequestedMode("cbr") == VA_RC_CBR);
  assert(RequestedMode("x") == VA_RC_VBR);
  const uint32_t radeonsi = VA_RC_CQP | VA_RC_CBR | VA_RC_VBR;
  assert(ChooseMode(VA_RC_VBR, radeonsi) == VA_RC_VBR);
  assert(ChooseMode(VA_RC_CBR, radeonsi) == VA_RC_CBR);
  assert(ChooseMode(VA_RC_VBR, VA_RC_CQP | VA_RC_CBR) == VA_RC_CBR);
  assert(ChooseMode(VA_RC_CBR, VA_RC_CQP | VA_RC_VBR) == VA_RC_VBR);
  assert(ChooseMode(VA_RC_VBR, VA_RC_CQP) == VA_RC_CQP);

#ifdef WITH_STATS
  Discord2EncoderStats out[8];
  assert(discord2_encoder_stats_snapshot(out, 8) == 0);
  int a = discord2::EncoderStatsRegister(1272, 720);
  int b = discord2::EncoderStatsRegister(636, 360);
  assert(a >= 0 && b >= 0 && a != b);
  discord2::EncoderStatsConfig(a, 6000000, 60, VA_RC_VBR, 20, 51);
  discord2::EncoderStatsFrameIn(a);
  discord2::EncoderStatsFrameIn(a);
  discord2::EncoderStatsFrameOut(a, 1000, 22);
  discord2::EncoderStatsFrameFailed(a);
  discord2::EncoderStatsFrameOut(-1, 5, 5);  // unregistered slots are ignored
  assert(discord2_encoder_stats_snapshot(out, 8) == 2);
  const Discord2EncoderStats& s = out[0].width == 1272 ? out[0] : out[1];
  assert(s.frames_in == 2 && s.frames_encoded == 1 && s.frames_failed == 1);
  assert(s.bytes == 1000 && s.qp_sum == 22 && s.max_frame_bytes == 1000);
  assert(s.target_bps == 6000000 && s.rc_mode == VA_RC_VBR && s.min_qp == 20);
  const uint64_t first_id = s.instance_id;
  discord2::EncoderStatsUnregister(a);
  assert(discord2_encoder_stats_snapshot(out, 8) == 1);
  int c = discord2::EncoderStatsRegister(1272, 720);
  assert(discord2_encoder_stats_snapshot(out, 8) == 2);
  for (auto& e : out) {
    if (e.width == 1272) assert(e.instance_id != first_id && e.frames_in == 0);
  }
  discord2::EncoderStatsUnregister(b);
  discord2::EncoderStatsUnregister(c);
  assert(discord2_encoder_stats_snapshot(out, 1) == 0);
  assert(discord2_encoder_stats_snapshot(nullptr, 8) == 0);
#endif

  std::puts("rate_control_params_test: OK");
  return 0;
}
