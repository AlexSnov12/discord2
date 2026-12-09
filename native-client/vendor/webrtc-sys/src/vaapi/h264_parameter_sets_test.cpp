// Standalone test for h264_parameter_sets.h (not part of the cargo build).
//   Windows (VS Build Tools prompt): cl /nologo /EHsc /std:c++17 h264_parameter_sets_test.cpp && h264_parameter_sets_test.exe
//   Linux/macOS: c++ -std=c++17 h264_parameter_sets_test.cpp -o /tmp/t && /tmp/t
#include "h264_parameter_sets.h"

#include <cstdio>
#include <cstdlib>
#include <string>

using livekit_ffi::h264_ps::EnsureParameterSets;
using livekit_ffi::h264_ps::SplitAnnexB;

static int failures = 0;
#define CHECK(cond)                                                   \
  do {                                                                \
    if (!(cond)) {                                                    \
      std::printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);     \
      failures++;                                                     \
    }                                                                 \
  } while (0)

static std::string Types(const std::vector<uint8_t>& f) {
  std::string s;
  for (const auto& n : SplitAnnexB(f)) s += std::to_string(n.type) + " ";
  return s;
}

int main() {
  const std::vector<uint8_t> sps = {0, 0, 0, 1, 0x67, 0x42, 0xC0, 0x1F};
  const std::vector<uint8_t> pps = {0, 0, 0, 1, 0x68, 0xCE, 0x3C, 0x80};
  const std::vector<uint8_t> idr = {0, 0, 0, 1, 0x65, 0x88, 0x84, 0x00, 0x10};
  const std::vector<uint8_t> p = {0, 0, 1, 0x41, 0x9A, 0x00};

  std::vector<uint8_t> first = sps;
  first.insert(first.end(), pps.begin(), pps.end());
  first.insert(first.end(), idr.begin(), idr.end());

  // Split: types, 3- and 4-byte start codes, exact boundaries.
  CHECK(Types(first) == "7 8 5 ");
  CHECK(Types(p) == "1 ");
  auto nals = SplitAnnexB(first);
  CHECK(nals.size() == 3 && nals[0].start == 0 && nals[0].end == sps.size());
  CHECK(nals[1].start == sps.size() && nals[1].end == sps.size() + pps.size());
  CHECK(nals[2].end == first.size());
  CHECK(SplitAnnexB({}).empty());
  CHECK(SplitAnnexB({0, 0}).empty());

  std::vector<uint8_t> cache;

  // First IDR from the driver carries SPS/PPS: cached, frame untouched.
  std::vector<uint8_t> f = first;
  CHECK(!EnsureParameterSets(f, cache, true));
  CHECK(f == first);
  std::vector<uint8_t> expected_cache = sps;
  expected_cache.insert(expected_cache.end(), pps.begin(), pps.end());
  CHECK(cache == expected_cache);

  // Delta frames are never changed.
  f = p;
  CHECK(!EnsureParameterSets(f, cache, false));
  CHECK(f == p);

  // A forced IDR without SPS/PPS gets them in front (the bug).
  f = idr;
  CHECK(EnsureParameterSets(f, cache, true));
  CHECK(Types(f) == "7 8 5 ");
  CHECK(f == first);

  // No cache yet: nothing to add.
  std::vector<uint8_t> empty_cache;
  f = idr;
  CHECK(!EnsureParameterSets(f, empty_cache, true));
  CHECK(f == idr);

  // New SPS/PPS (e.g. reconfiguration) replace the cache.
  std::vector<uint8_t> sps2 = {0, 0, 0, 1, 0x67, 0x64, 0x00, 0x28};
  std::vector<uint8_t> second = sps2;
  second.insert(second.end(), pps.begin(), pps.end());
  second.insert(second.end(), idr.begin(), idr.end());
  f = second;
  CHECK(!EnsureParameterSets(f, cache, true));
  f = idr;
  CHECK(EnsureParameterSets(f, cache, true));
  CHECK(f == second);

  if (failures == 0) std::printf("h264_parameter_sets: all tests passed\n");
  return failures == 0 ? EXIT_SUCCESS : EXIT_FAILURE;
}
