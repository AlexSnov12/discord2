// Standalone test for surface_upload.h and h264_profile_policy.h (not part of the
// cargo build). From native-client/vendor/webrtc-sys, with the libva headers and a
// libwebrtc build (it carries libyuv):
//   W=<libwebrtc dir>
//   g++ -std=c++17 -Isrc/vaapi -I$W/include/third_party/libyuv/include
//     src/vaapi/surface_upload_test.cpp $W/lib/libwebrtc.a -lpthread -o /tmp/su_test
//   /tmp/su_test
#include "surface_upload.h"
#include "h264_profile_policy.h"

#include <cassert>
#include <cstdio>
#include <cstring>
#include <vector>

using livekit_ffi::surface_upload::CopyToImage;
using livekit_ffi::surface_upload::SourcePlanes;

// Upstream's byte-by-byte interleave (the reference), with explicit strides.
static void ReferenceI420ToNV12(const SourcePlanes& s, int w, int h,
                                uint8_t* y, int py, uint8_t* uv, int puv) {
  for (int r = 0; r < h; r++)
    memcpy(y + r * py, s.y + r * s.stride_y, w);
  for (int r = 0; r < (h + 1) / 2; r++)
    for (int j = 0; j < (w + 1) / 2; j++) {
      uv[r * puv + 2 * j] = s.u[r * s.stride_u + j];
      uv[r * puv + 2 * j + 1] = s.v[r * s.stride_v + j];
    }
}

static void CheckSize(int w, int h) {
  const int cw = (w + 1) / 2, ch = (h + 1) / 2;
  // Source with padded strides, filled with a pattern.
  const int sy = w + 7, su = cw + 3, sv = cw + 5;
  std::vector<uint8_t> Y(sy * h), U(su * ch), V(sv * ch);
  for (size_t i = 0; i < Y.size(); i++) Y[i] = static_cast<uint8_t>(i * 7 + 1);
  for (size_t i = 0; i < U.size(); i++) U[i] = static_cast<uint8_t>(i * 13 + 2);
  for (size_t i = 0; i < V.size(); i++) V[i] = static_cast<uint8_t>(i * 29 + 3);
  SourcePlanes src = {Y.data(), sy, U.data(), su, V.data(), sv};

  // Surface image: 64-byte pitch alignment, as drivers do; Y then UV.
  const uint32_t pitch = static_cast<uint32_t>((w + 63) & ~63);
  const uint32_t offsets[3] = {0, pitch * static_cast<uint32_t>(h + 2), 0};
  const uint32_t pitches[3] = {pitch, pitch, 0};
  const size_t size = offsets[1] + pitch * (ch + 1);
  std::vector<uint8_t> got(size, 0xAA), want(size, 0xAA);

  assert(CopyToImage(VA_FOURCC_I420, src, w, h, VA_FOURCC_NV12, got.data(),
                     offsets, pitches));
  ReferenceI420ToNV12(src, w, h, want.data(), pitch, want.data() + offsets[1],
                      pitch);
  assert(got == want);  // same pixels, padding untouched

  // YV12 source = I420 with U and V swapped.
  SourcePlanes yv12 = {Y.data(), sy, V.data(), sv, U.data(), su};
  std::vector<uint8_t> got2(size, 0xAA);
  assert(CopyToImage(VA_FOURCC_YV12, yv12, w, h, VA_FOURCC_NV12, got2.data(),
                     offsets, pitches));
  assert(got2 == want);

  // NV12 source into NV12: plain copy, with independent source pitches.
  const int sy_nv12 = w + 11;
  const int suv_nv12 = cw * 2 + 17;
  std::vector<uint8_t> y_nv12(sy_nv12 * h, 0xCC), uv_nv12(suv_nv12 * ch, 0xCC);
  ReferenceI420ToNV12(src, w, h, y_nv12.data(), sy_nv12, uv_nv12.data(), suv_nv12);
  std::vector<uint8_t> got3(size, 0xAA);
  SourcePlanes nv12 = {y_nv12.data(), sy_nv12, uv_nv12.data(), suv_nv12, nullptr, 0};
  assert(CopyToImage(VA_FOURCC_NV12, nv12, w, h, VA_FOURCC_NV12, got3.data(),
                     offsets, pitches));
  assert(got3 == want);

  // I420 image exposed by some drivers: planar copy.
  const uint32_t cp = static_cast<uint32_t>((cw + 31) & ~31);
  const uint32_t off_i420[3] = {0, pitch * h, pitch * h + cp * ch};
  const uint32_t pit_i420[3] = {pitch, cp, cp};
  std::vector<uint8_t> img(off_i420[2] + cp * ch, 0);
  assert(CopyToImage(VA_FOURCC_I420, src, w, h, VA_FOURCC_I420, img.data(),
                     off_i420, pit_i420));
  // The VA driver may unexpectedly expose a planar surface. Only then split
  // the NV12 chroma planes, and preserve padding and U/V order in both layouts.
  std::vector<uint8_t> from_nv12(img.size(), 0);
  assert(CopyToImage(VA_FOURCC_NV12, nv12, w, h, VA_FOURCC_I420, from_nv12.data(),
                     off_i420, pit_i420));
  assert(from_nv12 == img);
  std::vector<uint8_t> yv12_expected(img.size(), 0xAA), yv12_actual(img.size(), 0xAA);
  assert(CopyToImage(VA_FOURCC_I420, src, w, h, VA_FOURCC_YV12, yv12_expected.data(),
                     off_i420, pit_i420));
  assert(CopyToImage(VA_FOURCC_NV12, nv12, w, h, VA_FOURCC_YV12, yv12_actual.data(),
                     off_i420, pit_i420));
  assert(yv12_actual == yv12_expected);
  for (int r = 0; r < ch; r++)
    for (int j = 0; j < cw; j++) {
      assert(img[off_i420[1] + r * cp + j] == U[r * su + j]);
      assert(img[off_i420[2] + r * cp + j] == V[r * sv + j]);
    }
}

int main() {
  const int sizes[][2] = {{640, 360}, {1280, 720}, {1920, 1080}, {33, 17}, {2, 2}, {1, 1}};
  for (auto& s : sizes) CheckSize(s[0], s[1]);

  // Unsupported formats are refused, image untouched.
  uint8_t y = 0, u = 0, v = 0, img[16] = {0};
  const uint32_t off[3] = {0, 8, 12}, pit[3] = {4, 4, 4};
  SourcePlanes src = {&y, 1, &u, 1, &v, 1};
  assert(!CopyToImage(VA_FOURCC_I420, src, 1, 1, VA_FOURCC_YUY2, img, off, pit));
  assert(!CopyToImage(VA_FOURCC_I420, src, 0, 1, VA_FOURCC_NV12, img, off, pit));

  // Profile policy (patch 14).
  using namespace livekit_ffi::h264_profile;
  assert(OfferMain(nullptr));
  assert(OfferMain("main"));
  assert(OfferMain(""));
  assert(!OfferMain("baseline"));
  assert(EntropyMode(true) == 0);
  assert(EntropyMode(false) == 1);

  printf("surface_upload_test: OK\n");
  return 0;
}
