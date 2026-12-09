// Discord 2 patch (see DISCORD2_PATCHES.md): keep SPS/PPS in every H.264 key frame.
//
// The D3D12 VA driver (vaon12) only writes SPS/PPS in front of the first IDR of a
// session; IDRs forced later (PLI / keyframe requests) come out as a bare IDR slice.
// LiveKit only treats an H.264 packet as a key frame when it carries an SPS, so a
// subscriber that joins after the first frame never gets its layer locked: black video
// and a PLI every 200 ms. This keeps the last SPS/PPS the driver emitted and puts them
// in front of any key frame that lacks them.
//
// Header-only and free of WebRTC types so it can be unit tested on its own
// (`h264_parameter_sets_test.cpp`).

#pragma once

#include <cstddef>
#include <cstdint>
#include <vector>

namespace livekit_ffi {
namespace h264_ps {

constexpr uint8_t kNalSps = 7;
constexpr uint8_t kNalPps = 8;

struct NalUnit {
  size_t start;  // offset of the start code
  size_t end;    // one past the last byte (next start code or end of buffer)
  uint8_t type;  // nal_unit_type
};

// Splits an Annex B buffer (3- or 4-byte start codes) into NAL units.
inline std::vector<NalUnit> SplitAnnexB(const std::vector<uint8_t>& data) {
  std::vector<NalUnit> nals;
  const size_t n = data.size();
  size_t i = 0;
  while (i + 3 <= n) {
    size_t sc = 0;
    if (data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1) {
      sc = 3;
    } else if (i + 4 <= n && data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 0 &&
               data[i + 3] == 1) {
      sc = 4;
    }
    if (sc == 0) {
      i++;
      continue;
    }
    if (!nals.empty()) nals.back().end = i;
    const size_t header = i + sc;
    if (header >= n) break;
    nals.push_back({i, n, static_cast<uint8_t>(data[header] & 0x1F)});
    i = header + 1;
  }
  return nals;
}

// Updates `cache` with the SPS/PPS found in `frame` (if it has an SPS) and, when
// `key_frame` is true and the frame has no SPS, prepends the cached SPS/PPS to it.
// Returns true when the frame was changed.
inline bool EnsureParameterSets(std::vector<uint8_t>& frame, std::vector<uint8_t>& cache,
                                bool key_frame) {
  const std::vector<NalUnit> nals = SplitAnnexB(frame);
  std::vector<uint8_t> found;
  bool has_sps = false;
  bool has_pps = false;
  for (const NalUnit& nal : nals) {
    if (nal.type == kNalSps || nal.type == kNalPps) {
      found.insert(found.end(), frame.begin() + nal.start, frame.begin() + nal.end);
      has_sps |= nal.type == kNalSps;
      has_pps |= nal.type == kNalPps;
    }
  }
  if (has_sps && has_pps) {
    cache = std::move(found);
    return false;
  }
  if (!key_frame || has_sps || cache.empty()) return false;
  frame.insert(frame.begin(), cache.begin(), cache.end());
  return true;
}

}  // namespace h264_ps
}  // namespace livekit_ffi
