// Standalone test for gop_params.h (not part of the cargo build):
//   g++ -std=c++17 -Isrc/vaapi src/vaapi/gop_params_test.cpp -o /tmp/gop_test && /tmp/gop_test
// (from native-client/vendor/webrtc-sys).
#include "gop_params.h"

#include <cassert>
#include <cstdio>

using namespace livekit_ffi::gop;

int main() {
  // Default: one IDR every 4096 frames; never 0 (see the header).
  assert(IdrPeriodFrames(nullptr) == 4096);
  assert(IdrPeriodFrames("") == 4096);
  assert(IdrPeriodFrames("abc") == 4096);
  assert(IdrPeriodFrames("300x") == 4096);

  // Overrides for A/B tests, clamped.
  assert(IdrPeriodFrames("300") == 300);
  assert(IdrPeriodFrames("0") == kMinIdrPeriodFrames);
  assert(IdrPeriodFrames("-5") == kMinIdrPeriodFrames);
  assert(IdrPeriodFrames("1000000") == kMaxIdrPeriodFrames);

  // Invariants the wrapper relies on: frame_num (reset by every IDR) stays
  // below MaxFrameNum = 2^16, and the period is a multiple of ip_period = 1.
  static_assert(kMaxIdrPeriodFrames < (1 << 16), "frame_num must not wrap");
  static_assert(kDefaultIdrPeriodFrames >= kMinIdrPeriodFrames &&
                    kDefaultIdrPeriodFrames <= kMaxIdrPeriodFrames,
                "default within bounds");

  std::printf("gop_params_test: OK\n");
  return 0;
}
