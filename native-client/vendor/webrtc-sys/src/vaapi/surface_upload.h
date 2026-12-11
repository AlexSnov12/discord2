// Discord 2 (patch 13, T4): copy a frame into a mapped VAImage with libyuv.
//
// Upstream interleaved U and V into the NV12 surface one byte at a time, on
// memory that is usually write-combined on a dedicated GPU (scattered writes
// are expensive there). libyuv does the same with SIMD and sequential writes.
// Kept in a header with no VA calls so it can be tested without a GPU
// (surface_upload_test.cpp).
#ifndef DISCORD2_VAAPI_SURFACE_UPLOAD_H_
#define DISCORD2_VAAPI_SURFACE_UPLOAD_H_

#include <stdint.h>
#include <va/va.h>

#include "libyuv/convert.h"
#include "libyuv/convert_from.h"
#include "libyuv/planar_functions.h"

namespace livekit_ffi {
namespace surface_upload {

// Source planes. For NV12 sources `u` is the interleaved UV plane and `v` is
// unused.
struct SourcePlanes {
  const uint8_t* y;
  int stride_y;
  const uint8_t* u;
  int stride_u;
  const uint8_t* v;
  int stride_v;
};

// Writes `width` x `height` pixels of `src` (VA_FOURCC_I420, VA_FOURCC_YV12 or
// VA_FOURCC_NV12) into an image of format `dst_fourcc` (NV12, I420 or YV12)
// mapped at `base`, with the VAImage's `offsets` and `pitches`. Odd sizes are
// handled (chroma is (width + 1) / 2 x (height + 1) / 2). Returns false for an
// unsupported combination, leaving the image untouched.
inline bool CopyToImage(uint32_t src_fourcc,
                        const SourcePlanes& src,
                        int width,
                        int height,
                        uint32_t dst_fourcc,
                        uint8_t* base,
                        const uint32_t offsets[3],
                        const uint32_t pitches[3]) {
  if (!base || !src.y || !src.u || width <= 0 || height <= 0) {
    return false;
  }
  const uint8_t* src_u = src.u;
  const uint8_t* src_v = src.v;
  int stride_u = src.stride_u;
  int stride_v = src.stride_v;
  if (src_fourcc == VA_FOURCC_YV12) {
    // Same layout as I420 with the chroma planes swapped.
    src_u = src.v;
    src_v = src.u;
    stride_u = src.stride_v;
    stride_v = src.stride_u;
    src_fourcc = VA_FOURCC_I420;
  }
  if (src_fourcc == VA_FOURCC_I420 && !src_v) {
    return false;
  }

  uint8_t* dst_y = base + offsets[0];
  const int pitch_y = static_cast<int>(pitches[0]);
  const int chroma_w = (width + 1) / 2;
  const int chroma_h = (height + 1) / 2;

  switch (dst_fourcc) {
    case VA_FOURCC_NV12: {
      uint8_t* dst_uv = base + offsets[1];
      const int pitch_uv = static_cast<int>(pitches[1]);
      if (src_fourcc == VA_FOURCC_I420) {
        return libyuv::I420ToNV12(src.y, src.stride_y, src_u, stride_u, src_v,
                                  stride_v, dst_y, pitch_y, dst_uv, pitch_uv,
                                  width, height) == 0;
      }
      if (src_fourcc == VA_FOURCC_NV12) {
        libyuv::CopyPlane(src.y, src.stride_y, dst_y, pitch_y, width, height);
        libyuv::CopyPlane(src.u, src.stride_u, dst_uv, pitch_uv, chroma_w * 2,
                          chroma_h);
        return true;
      }
      return false;
    }
    case VA_FOURCC_I420:
    case VA_FOURCC_YV12: {
      const int u_index = dst_fourcc == VA_FOURCC_I420 ? 1 : 2;
      const int v_index = dst_fourcc == VA_FOURCC_I420 ? 2 : 1;
      uint8_t* dst_u = base + offsets[u_index];
      uint8_t* dst_v = base + offsets[v_index];
      const int pitch_u = static_cast<int>(pitches[u_index]);
      const int pitch_v = static_cast<int>(pitches[v_index]);
      if (src_fourcc == VA_FOURCC_I420) {
        return libyuv::I420Copy(src.y, src.stride_y, src_u, stride_u, src_v,
                                stride_v, dst_y, pitch_y, dst_u, pitch_u, dst_v,
                                pitch_v, width, height) == 0;
      }
      if (src_fourcc == VA_FOURCC_NV12) {
        return libyuv::NV12ToI420(src.y, src.stride_y, src.u, src.stride_u,
                                  dst_y, pitch_y, dst_u, pitch_u, dst_v,
                                  pitch_v, width, height) == 0;
      }
      return false;
    }
    default:
      return false;
  }
}

}  // namespace surface_upload
}  // namespace livekit_ffi

#endif  // DISCORD2_VAAPI_SURFACE_UPLOAD_H_
